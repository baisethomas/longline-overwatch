/**
 * ============================================================================
 * THE COMPOUND — all built architecture inside (and forming) the perimeter.
 * ============================================================================
 *
 * Everything here is authored in code. No imported models, no imported
 * textures. Shading comes entirely from the shared MaterialLibrary.
 *
 * TECHNIQUE
 *   * Static geometry is accumulated into per-material buckets and merged once
 *     with BufferGeometryUtils.mergeGeometries. One draw call per material per
 *     merge target, rather than one per plank.
 *   * Repeated elements (form ties, razor wire, stair treads, lattice braces,
 *     sandbags, tyres, deck planks) are InstancedMesh.
 *   * UVs are regenerated from world position with a dominant-axis projection
 *     at a fixed UV_TILE metres per texture tile, so texel density is identical
 *     across the whole compound. That consistency is what stops a procedural
 *     kitbash from reading as a kitbash.
 *   * Colliders are returned per merged mesh with the surface the material
 *     represents. Thin sheet (corrugated roofing, drums, vehicle panels,
 *     ducting, glazing) is reported as MetalThin/Glass with a thickness hint so
 *     the ballistics solver can punch through it.
 *
 * NAMED OBJECTS the rest of the game looks up with getObjectByName:
 *   'escapeVehicle'  — the HVT's utility pickup, driven by the mission system.
 *   'commsMast'      — the 31 m lattice tower, destructible.
 *   'generatorHut'   — shooting it kills the yard lights.
 * ============================================================================
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

import type { GameContext } from '../core/context';
import type { ITerrain } from '../core/ports';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import { Surface } from '../core/types';
import { RENDER_ORDER } from '../core/constants';
import {
  COMMS_MAST,
  COMPOUND,
  GATES,
  STRUCTURES,
  type StructureDef,
} from '../core/layout';
import { Rng, valueNoise2 } from '../core/rng';
import { aabb, type Aabb, type ColliderEntry, type WorldChunk } from './chunk';

// ---------------------------------------------------------------------------
// Authoring constants local to the compound. Nothing here duplicates a value
// that lives in core/constants.ts or core/layout.ts.
// ---------------------------------------------------------------------------

/** Metres of world covered by one texture tile. 2 m over a 512 px standard
 *  texture is 256 px/m, which is the density every surface here is built to. */
const UV_TILE = 2;

/** How far structures are sunk into the pad so no gap can open at the base. */
const EMBED = 0.14;

const STOREY = 3.2;
const WALL_T = 0.3;

/** Wall thickness used by `simpleBlock` for the smaller structures. */
const SIMPLE_BLOCK_T = 0.24;

/**
 * Margin, metres, kept clear either side of a doorway when placing windows.
 * `buildFacade` cuts wall panels around openings but never tests openings
 * against each other, so two that overlap silently glaze the doorway shut —
 * which is exactly what stranded the coordinator inside the admin block. A
 * doorway needs a navigation capsule of radius AI.radius (0.32 m) plus its
 * frame to fit, so keep window glazing a comfortable margin clear of it.
 */
const DOOR_CLEARANCE = 0.45;

/** Corrugation pitch and depth for profiled steel roofing. */
const CORRUGATION_PITCH = 0.16;
const CORRUGATION_AMPLITUDE = 0.021;

/** Thickness hints, metres, for penetrable elements. */
const THICKNESS = {
  corrugated: 0.0009,
  sheet: 0.0016,
  mesh: 0.0028,
  wire: 0.0012,
  glass: 0.005,
  canvas: 0.0011,
  vehiclePanel: 0.0013,
  drum: 0.0014,
} as const;

// ---------------------------------------------------------------------------
// Module-scope scratch. Build-time only, but keeping the allocation count low
// here matters for load time and keeps the habit honest.
// ---------------------------------------------------------------------------

const UP = new THREE.Vector3(0, 1, 0);
const FWD = new THREE.Vector3(0, 0, 1);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();

// ---------------------------------------------------------------------------
// Geometry utilities
// ---------------------------------------------------------------------------

/** Strip everything the merger cannot reconcile and guarantee an index. */
function normalizeGeo(g: THREE.BufferGeometry): THREE.BufferGeometry {
  for (const name of Object.keys(g.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') g.deleteAttribute(name);
  }
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  g.clearGroups();
  if (!g.getIndex()) {
    const count = g.getAttribute('position').count;
    const array = count > 65535 ? new Uint32Array(count) : new Uint16Array(count);
    for (let i = 0; i < count; i++) array[i] = i;
    g.setIndex(new THREE.BufferAttribute(array, 1));
  }
  return g;
}

/**
 * Dominant-axis planar projection at a fixed metres-per-tile. Applied after the
 * geometry has been placed, so the projection is in world space and adjacent
 * pieces of the same wall share a continuous texture.
 */
function projectUvs(g: THREE.BufferGeometry, tile = UV_TILE): THREE.BufferGeometry {
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const n = pos.count;
  const uv = new Float32Array(n * 2);
  const s = 1 / tile;
  for (let i = 0; i < n; i++) {
    const nx = Math.abs(nrm.getX(i));
    const ny = Math.abs(nrm.getY(i));
    const nz = Math.abs(nrm.getZ(i));
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    let u: number;
    let v: number;
    if (ny >= nx && ny >= nz) {
      u = x;
      v = z;
    } else if (nx >= nz) {
      u = z;
      v = y;
    } else {
      u = x;
      v = y;
    }
    uv[i * 2] = u * s;
    uv[i * 2 + 1] = v * s;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Reverse winding and normals — makes a back face out of a front face. */
function flipGeo(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const idx = g.getIndex();
  if (idx) {
    const arr = idx.array as Uint16Array | Uint32Array;
    for (let i = 0; i < arr.length; i += 3) {
      const t = arr[i];
      arr[i] = arr[i + 2];
      arr[i + 2] = t;
    }
    idx.needsUpdate = true;
  }
  const nrm = g.getAttribute('normal');
  if (nrm) {
    for (let i = 0; i < nrm.count; i++) {
      nrm.setXYZ(i, -nrm.getX(i), -nrm.getY(i), -nrm.getZ(i));
    }
    nrm.needsUpdate = true;
  }
  return g;
}

function boxAt(
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
  yaw = 0,
  tilt = 0,
): THREE.BufferGeometry {
  const g: THREE.BufferGeometry = new THREE.BoxGeometry(sx, sy, sz);
  if (tilt) g.rotateZ(tilt);
  if (yaw) g.rotateY(yaw);
  g.translate(x, y, z);
  return g;
}

/** Cylinder spanning two points. */
function tube(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  radius: number,
  segments = 6,
  capped = true,
): THREE.BufferGeometry {
  _a.set(bx - ax, by - ay, bz - az);
  const len = _a.length();
  const g: THREE.BufferGeometry = new THREE.CylinderGeometry(
    radius,
    radius,
    Math.max(len, 1e-4),
    segments,
    1,
    !capped,
  );
  if (len > 1e-6) {
    _q.setFromUnitVectors(UP, _b.copy(_a).divideScalar(len));
    g.applyQuaternion(_q);
  }
  g.translate((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  return g;
}

/** Rectangular bar spanning two points, `w` across and `d` deep. */
function bar(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  w: number,
  d: number,
): THREE.BufferGeometry {
  _a.set(bx - ax, by - ay, bz - az);
  const len = _a.length();
  const g: THREE.BufferGeometry = new THREE.BoxGeometry(w, Math.max(len, 1e-4), d);
  if (len > 1e-6) {
    _q.setFromUnitVectors(UP, _b.copy(_a).divideScalar(len));
    g.applyQuaternion(_q);
  }
  g.translate((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  return g;
}

function cylinderAt(
  x: number,
  y: number,
  z: number,
  rTop: number,
  rBottom: number,
  h: number,
  segments = 12,
  openEnded = false,
): THREE.BufferGeometry {
  const g: THREE.BufferGeometry = new THREE.CylinderGeometry(
    rTop,
    rBottom,
    h,
    segments,
    1,
    openEnded,
  );
  g.translate(x, y, z);
  return g;
}

/**
 * A plane lying in a vertical face. `nx,nz` is the outward normal; the plane's
 * local +X runs along the face direction (normal rotated -90 degrees).
 */
function facePlane(
  cx: number,
  cz: number,
  nx: number,
  nz: number,
  u: number,
  y: number,
  width: number,
  height: number,
  offset: number,
): THREE.BufferGeometry {
  const yaw = Math.atan2(nx, nz);
  const dirX = nz;
  const dirZ = -nx;
  const g: THREE.BufferGeometry = new THREE.PlaneGeometry(width, height);
  g.rotateY(yaw);
  g.translate(cx + dirX * u + nx * offset, y, cz + dirZ * u + nz * offset);
  return g;
}

/** Parametric quad grid in [0,1]^2. `skip` punches holes. */
function grid(
  nu: number,
  nv: number,
  point: (u: number, v: number, out: THREE.Vector3) => void,
  skip?: (i: number, j: number) => boolean,
): THREE.BufferGeometry {
  const vertCount = (nu + 1) * (nv + 1);
  const positions = new Float32Array(vertCount * 3);
  const p = new THREE.Vector3();
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      point(i / nu, j / nv, p);
      const o = (j * (nu + 1) + i) * 3;
      positions[o] = p.x;
      positions[o + 1] = p.y;
      positions[o + 2] = p.z;
    }
  }
  const indices: number[] = [];
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      if (skip && skip(i, j)) continue;
      const a = j * (nu + 1) + i;
      const b = a + 1;
      const c = a + nu + 1;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setIndex(vertCount > 65535 ? new THREE.Uint32BufferAttribute(indices, 1) : indices);
  g.computeVertexNormals();
  return g;
}

/**
 * Profiled steel roofing sheet. Ribs run along local Z; the corrugation is a
 * hard zig-zag so the faceted normals catch the low sun the way real roofing
 * does. `height` returns the sheet's Y at (u,v) in [0,1] before corrugation.
 */
function corrugatedSheet(
  width: number,
  depth: number,
  height: (u: number, v: number) => number,
  vSegments = 4,
): THREE.BufferGeometry {
  const ribs = Math.max(2, Math.round(width / CORRUGATION_PITCH));
  const nu = ribs * 2;
  const top = grid(nu, vSegments, (u, v, out) => {
    const rib = ((u * nu) % 2 < 1 ? 0 : 1) === 0 ? -1 : 1;
    out.set((u - 0.5) * width, height(u, v) + rib * CORRUGATION_AMPLITUDE, (v - 0.5) * depth);
  });
  const under = flipGeo(
    grid(2, vSegments, (u, v, out) => {
      out.set((u - 0.5) * width, height(u, v) - 0.035, (v - 0.5) * depth);
    }),
  );
  const merged = mergeGeometries([normalizeGeo(top), normalizeGeo(under)], false);
  top.dispose();
  under.dispose();
  return merged;
}

/** Surface of revolution about +Y from a 2D profile. */
function lathe(points: readonly THREE.Vector2[], segments = 16): THREE.BufferGeometry {
  return new THREE.LatheGeometry(points as THREE.Vector2[], segments);
}

// ---------------------------------------------------------------------------
// Merge sink — accumulates geometry per material and flushes to one mesh each.
// ---------------------------------------------------------------------------

interface Bucket {
  readonly key: MaterialKey;
  readonly surface: Surface | null;
  readonly thickness: number | undefined;
  readonly parts: THREE.BufferGeometry[];
  castShadow: boolean;
  receiveShadow: boolean;
}

interface AddOptions {
  /** Report this piece as penetrable sheet with the given thickness. */
  readonly surface?: Surface;
  readonly thickness?: number;
  readonly cast?: boolean;
  readonly receive?: boolean;
  /** Skip world-space UV projection (already-authored UVs are kept). */
  readonly keepUvs?: boolean;
}

class MergeSink {
  private readonly buckets = new Map<string, Bucket>();

  add(key: MaterialKey, geo: THREE.BufferGeometry, opts: AddOptions = {}): void {
    if (!opts.keepUvs) {
      if (!geo.getAttribute('normal')) geo.computeVertexNormals();
      projectUvs(geo);
    }
    normalizeGeo(geo);
    const id = `${key}|${opts.surface ?? ''}|${opts.thickness ?? ''}`;
    let bucket = this.buckets.get(id);
    if (!bucket) {
      bucket = {
        key,
        surface: opts.surface ?? null,
        thickness: opts.thickness,
        parts: [],
        castShadow: true,
        receiveShadow: true,
      };
      this.buckets.set(id, bucket);
    }
    if (opts.cast === false) bucket.castShadow = false;
    if (opts.receive === false) bucket.receiveShadow = false;
    bucket.parts.push(geo);
  }

  /** Merge every bucket, parent the meshes and emit collider entries. */
  flush(
    mats: MaterialLibrary,
    parent: THREE.Object3D,
    colliders: ColliderEntry[],
    owned: THREE.BufferGeometry[],
    namePrefix: string,
  ): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.parts.length === 0) continue;
      const merged =
        bucket.parts.length === 1 ? bucket.parts[0] : mergeGeometries(bucket.parts, false);
      if (bucket.parts.length > 1) for (const part of bucket.parts) part.dispose();
      merged.computeBoundingSphere();
      merged.computeBoundingBox();
      const mesh = new THREE.Mesh(merged, mats.get(bucket.key));
      mesh.name = `${namePrefix}_${bucket.key}`;
      mesh.castShadow = bucket.castShadow;
      mesh.receiveShadow = bucket.receiveShadow;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.renderOrder = RENDER_ORDER.Structures;
      parent.add(mesh);
      owned.push(merged);
      const entry: ColliderEntry =
        bucket.thickness === undefined
          ? { object: mesh, surface: bucket.surface ?? mats.surfaceOf(bucket.key) }
          : {
              object: mesh,
              surface: bucket.surface ?? mats.surfaceOf(bucket.key),
              thickness: bucket.thickness,
            };
      colliders.push(entry);
      bucket.parts.length = 0;
    }
    this.buckets.clear();
  }
}

// ---------------------------------------------------------------------------
// Facade builder — a wall with rectangular openings, plus deep reveals.
// ---------------------------------------------------------------------------

interface Opening {
  /** Along-face offsets from the face centre, metres. */
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
  /** Glazing material, or null for a doorway. */
  readonly glass?: MaterialKey | null;
  /** Depth the glass sits behind the outer face. */
  readonly recess?: number;
  readonly sill?: boolean;
}

interface FacadeSpec {
  readonly key: MaterialKey;
  /** Centre of the face on the ground plane. */
  readonly cx: number;
  readonly cz: number;
  /** Outward normal, unit, axis aligned. */
  readonly nx: number;
  readonly nz: number;
  readonly length: number;
  readonly yBase: number;
  readonly yTop: number;
  readonly thickness: number;
  readonly openings?: readonly Opening[];
  /** Material for the proud reveal band around each opening. */
  readonly trim?: MaterialKey;
}

const EPS = 1e-4;

function buildFacade(sink: MergeSink, spec: FacadeSpec): void {
  const { cx, cz, nx, nz, length, yBase, yTop, thickness } = spec;
  const yaw = Math.atan2(nx, nz);
  const dirX = nz;
  const dirZ = -nx;
  const half = length / 2;
  const openings = spec.openings ?? [];

  const cuts = new Set<number>([-half, half]);
  for (const o of openings) {
    cuts.add(Math.max(-half, o.u0));
    cuts.add(Math.min(half, o.u1));
  }
  const columns = Array.from(cuts).sort((a, b) => a - b);

  for (let c = 0; c < columns.length - 1; c++) {
    const ua = columns[c];
    const ub = columns[c + 1];
    if (ub - ua < EPS) continue;
    const inColumn = openings
      .filter((o) => o.u0 <= ua + EPS && o.u1 >= ub - EPS)
      .slice()
      .sort((p, q) => p.y0 - q.y0);
    let y = yBase;
    for (const o of inColumn) {
      const oy0 = Math.max(yBase, o.y0);
      const oy1 = Math.min(yTop, o.y1);
      if (oy0 - y > EPS) emitPanel(sink, spec, yaw, dirX, dirZ, ua, ub, y, oy0);
      y = Math.max(y, oy1);
    }
    if (yTop - y > EPS) emitPanel(sink, spec, yaw, dirX, dirZ, ua, ub, y, yTop);
  }

  // Glazing, reveals and sills.
  for (const o of openings) {
    const w = o.u1 - o.u0;
    const h = o.y1 - o.y0;
    const uc = (o.u0 + o.u1) / 2;
    const yc = (o.y0 + o.y1) / 2;
    const recess = o.recess ?? thickness * 0.72;
    if (o.glass) {
      const glassKey = o.glass;
      sink.add(glassKey, facePlane(cx, cz, nx, nz, uc, yc, w - 0.06, h - 0.06, -recess), {
        surface: Surface.Glass,
        thickness: THICKNESS.glass,
        cast: false,
      });
      // Frame: a light section around the glass so the opening reads glazed.
      const fx = 0.05;
      sink.add(
        'steelDark',
        boxAt(
          cx + dirX * uc + nx * (-recess + 0.015),
          o.y0 + fx / 2,
          cz + dirZ * uc + nz * (-recess + 0.015),
          w - 0.06,
          fx,
          0.05,
          yaw,
        ),
        { cast: false },
      );
      sink.add(
        'steelDark',
        boxAt(
          cx + dirX * uc + nx * (-recess + 0.015),
          o.y1 - fx / 2,
          cz + dirZ * uc + nz * (-recess + 0.015),
          w - 0.06,
          fx,
          0.05,
          yaw,
        ),
        { cast: false },
      );
      sink.add(
        'steelDark',
        boxAt(
          cx + dirX * uc + nx * (-recess + 0.015),
          yc,
          cz + dirZ * uc + nz * (-recess + 0.015),
          fx,
          h - 0.06,
          0.05,
          yaw,
        ),
        { cast: false },
      );
    }
    const trim = spec.trim;
    if (trim) {
      // Proud band: this is what throws the raking shadow across the glass.
      const band = 0.11;
      const proud = 0.1;
      const ox = cx + dirX * uc + nx * (thickness / 2 + proud / 2);
      const oz = cz + dirZ * uc + nz * (thickness / 2 + proud / 2);
      sink.add(trim, boxAt(ox, o.y1 + band / 2, oz, w + band * 2, band, proud, yaw));
      sink.add(trim, boxAt(ox, o.y0 - band / 2, oz, w + band * 2, band, proud, yaw));
      sink.add(
        trim,
        boxAt(
          cx + dirX * (o.u0 - band / 2) + nx * (thickness / 2 + proud / 2),
          yc,
          cz + dirZ * (o.u0 - band / 2) + nz * (thickness / 2 + proud / 2),
          band,
          h,
          proud,
          yaw,
        ),
      );
      sink.add(
        trim,
        boxAt(
          cx + dirX * (o.u1 + band / 2) + nx * (thickness / 2 + proud / 2),
          yc,
          cz + dirZ * (o.u1 + band / 2) + nz * (thickness / 2 + proud / 2),
          band,
          h,
          proud,
          yaw,
        ),
      );
      if (o.sill !== false && o.glass) {
        sink.add(
          trim,
          boxAt(
            cx + dirX * uc + nx * (thickness / 2 + 0.07),
            o.y0 - 0.09,
            cz + dirZ * uc + nz * (thickness / 2 + 0.07),
            w + 0.34,
            0.07,
            0.24,
            yaw,
          ),
        );
      }
    }
  }
}

function emitPanel(
  sink: MergeSink,
  spec: FacadeSpec,
  yaw: number,
  dirX: number,
  dirZ: number,
  ua: number,
  ub: number,
  y0: number,
  y1: number,
): void {
  const uc = (ua + ub) / 2;
  sink.add(
    spec.key,
    boxAt(
      spec.cx + dirX * uc,
      (y0 + y1) / 2,
      spec.cz + dirZ * uc,
      ub - ua,
      y1 - y0,
      spec.thickness,
      yaw,
    ),
  );
}

// ---------------------------------------------------------------------------
// Opening sets — exactly one pure source of truth per facade.
//
// `buildFacade` cuts a hole for every opening but never tests openings against
// each other. A glazed opening that overlaps a doorway therefore has its pane
// and steel frame drawn straight across the doorway: the hole is genuinely
// there, but it has a window in it, so it looks like a door, passes a casual
// look, and is completely solid to a navigation capsule. That is exactly what
// stranded the coordinator inside the admin block.
//
// Every facade that carries openings computes its list here, once. The builders
// call these helpers and so does `facadeSelfTest`, so a re-spaced window run can
// no longer glaze a doorway shut without something saying so out loud.
//
// All of them take the structure's `base` (world Y of its pad) and are pure:
// same inputs, same openings, no THREE, no context, no randomness.
// ---------------------------------------------------------------------------

/** Layout lookup, so a facade helper and the self-test cannot disagree on size. */
function sizeOf(id: string): StructureDef['size'] {
  const s = STRUCTURES.find((d) => d.id === id);
  if (!s) throw new Error(`compound: layout has no structure "${id}"`);
  return s.size;
}

/**
 * True when two openings overlap in BOTH u and y — i.e. they fight over the
 * same piece of wall. `pad` widens the first range in u only, which is how a
 * doorway keeps its clearance margin.
 */
function openingsOverlap(a: Opening, b: Opening, pad = 0): boolean {
  return a.u1 > b.u0 - pad && a.u0 < b.u1 + pad && a.y1 > b.y0 && a.y0 < b.y1;
}

/** A glazed opening may only be kept if it clears every doorway on the face. */
function clearsDoors(o: Opening, doors: readonly Opening[]): boolean {
  return !doors.some((d) => openingsOverlap(o, d, DOOR_CLEARANCE));
}

/** A doorway: unglazed, no sill, sitting on the floor it opens onto. */
function doorway(u: number, halfWidth: number, floor: number, height = 2.1): Opening {
  return {
    u0: u - halfWidth,
    u1: u + halfWidth,
    y0: floor,
    y1: floor + height,
    glass: null,
    sill: false,
  };
}

// --- Admin block -----------------------------------------------------------

/**
 * South face (the face the ridge sees). Ground floor is the lit office, first
 * floor is dark glazing, and there is one doorway on the centreline.
 *
 * The doorway is built FIRST so the window run can be tested against it.
 * Declaring it afterwards is what caused the original defect: the seven
 * ground-floor windows step by (sx − 5.2)/6 = 4.8 m from u = −14.4, so i = 3
 * lands at u = 0.0 — dead on the door. Its pane (u ±1.05, y +0.95 to +2.55) and
 * steel frame sat straight across the opening, and nobody could walk through
 * the south face anywhere along its 34 m.
 */
function adminSouthOpenings(base: number): Opening[] {
  const [sx] = sizeOf('admin');
  const slabTop = base + STOREY + 0.25;
  const doors = [doorway(0, 0.62, base)];
  const out: Opening[] = [...doors];
  const count = 7;
  for (let i = 0; i < count; i++) {
    const u = -sx / 2 + 2.6 + (i * (sx - 5.2)) / (count - 1);
    // Ground floor, office glazing — wide and low so the interior shows.
    // Skipped where it would cross the doorway; a real building puts a door
    // where a window would otherwise go, it does not glaze over it.
    if (u < 4.5) {
      const w: Opening = {
        u0: u - 1.05,
        u1: u + 1.05,
        y0: base + 0.95,
        y1: base + 2.55,
        glass: 'glassWindow',
        recess: 0.24,
      };
      if (clearsDoors(w, doors)) out.push(w);
    }
    // First floor sits well above the 2.1 m door head, so it never clashes.
    out.push({
      u0: u - 0.8,
      u1: u + 0.8,
      y0: slabTop + 1.0,
      y1: slabTop + 2.45,
      glass: 'glassDark',
      recess: 0.24,
    });
  }
  return out;
}

/** East face — glazed both storeys, no doorway. */
function adminEastOpenings(base: number): Opening[] {
  const [, , sz] = sizeOf('admin');
  const slabTop = base + STOREY + 0.25;
  const out: Opening[] = [];
  for (let i = 0; i < 4; i++) {
    const u = -sz / 2 + 2.8 + (i * (sz - 5.6)) / 3;
    out.push({
      u0: u - 0.85,
      u1: u + 0.85,
      y0: base + 1.0,
      y1: base + 2.5,
      glass: 'glassWindow',
      recess: 0.24,
    });
    out.push({
      u0: u - 0.85,
      u1: u + 0.85,
      y0: slabTop + 1.0,
      y1: slabTop + 2.45,
      glass: 'glassDark',
      recess: 0.24,
    });
  }
  return out;
}

/** North face — service door only, the face the guards use. */
function adminNorthOpenings(base: number): Opening[] {
  return [doorway(0, 0.6, base)];
}

// --- Barracks --------------------------------------------------------------

const BARRACKS_WINDOWS = 9;

/** Window centres in face-local u for the long faces, west to east. */
function barracksWindowUs(): number[] {
  const [sx] = sizeOf('barracks');
  const us: number[] = [];
  for (let i = 0; i < BARRACKS_WINDOWS; i++) {
    us.push(-sx / 2 + 2.4 + (i * (sx - 4.8)) / (BARRACKS_WINDOWS - 1));
  }
  return us;
}

/**
 * North face — the veranda side. Two doors open onto the veranda, and the
 * window run is mirrored (u runs the opposite way on this face).
 *
 * The doors are built first for the same reason as the admin south face, and
 * it matters here too: the window run steps 4.65 m from u = −18.6, putting a
 * window centre at u = −4.65 (u −5.27 to −4.03) while the eastern veranda door
 * sits at u = −5 (u −5.55 to −4.45). They overlapped by 0.82 m in u and from
 * y +1.15 to +2.10 in height, so that doorway was glazed shut exactly the way
 * the admin door was. The window is dropped; the door stays where the veranda
 * bay and the roof posts put it.
 */
function barracksNorthOpenings(base: number): Opening[] {
  // Veranda doors, in face-local u.
  const doors = [-11, 5].map((dx) => doorway(-dx, 0.55, base));
  const out: Opening[] = [...doors];
  for (const u of barracksWindowUs()) {
    const w: Opening = {
      u0: -u - 0.62,
      u1: -u + 0.62,
      y0: base + 1.15,
      y1: base + 2.35,
      glass: 'glassDark',
      recess: 0.2,
    };
    if (clearsDoors(w, doors)) out.push(w);
  }
  return out;
}

/** South face — window run only, no doors. */
function barracksSouthOpenings(base: number): Opening[] {
  return barracksWindowUs().map((u) => ({
    u0: u - 0.62,
    u1: u + 0.62,
    y0: base + 1.15,
    y1: base + 2.35,
    glass: 'glassDark' as const,
    recess: 0.2,
  }));
}

// --- Small buildings -------------------------------------------------------

/** Store shed, north face — high strip lights, no door. */
function storeNorthOpenings(base: number): Opening[] {
  const [sx] = sizeOf('store');
  const out: Opening[] = [];
  for (let i = 0; i < 3; i++) {
    const u = -sx / 2 + 2.4 + i * 4.1;
    out.push({
      u0: -u - 0.5,
      u1: -u + 0.5,
      y0: base + 1.7,
      y1: base + 2.5,
      glass: 'glassDark',
      recess: 0.18,
    });
  }
  return out;
}

/** Store shed, south face — the roller-shutter opening, unglazed. */
function storeSouthOpenings(base: number): Opening[] {
  return [doorway(0, 1.5, base, 2.5)];
}

/** Ablution block, south face — high-level lights above head height. */
function ablutionSouthOpenings(base: number): Opening[] {
  const [sx] = sizeOf('ablution');
  const out: Opening[] = [];
  for (let i = 0; i < 3; i++) {
    const u = -sx / 2 + 1.6 + i * 2.4;
    out.push({
      u0: u - 0.34,
      u1: u + 0.34,
      y0: base + 2.0,
      y1: base + 2.5,
      glass: 'glassDark',
      recess: 0.16,
    });
  }
  return out;
}

/** Ablution block, west face — the doorway onto the wash trough. */
/** Half-width of the ablution west doorway. Shared so fittings can clear it. */
const ABLUTION_DOOR_HALF = 0.6;

function ablutionWestOpenings(base: number): Opening[] {
  return [doorway(0, ABLUTION_DOOR_HALF, base)];
}

/** Generator hut, south face — steel door, off the plinth top. */
function generatorSouthOpenings(base: number): Opening[] {
  return [doorway(0, 0.85, base + 0.25)];
}

// ---------------------------------------------------------------------------
// Self-test
// ---------------------------------------------------------------------------

interface FacadeCase {
  readonly id: string;
  /** Half the face length; openings must stay inside ±this. */
  readonly halfLength: number;
  readonly openings: readonly Opening[];
}

/**
 * Every facade in the compound, with the opening set the builder will use.
 * Faces with no openings are listed too, so the audit covers the whole
 * envelope rather than just the interesting parts.
 */
function facadeCases(base: number): FacadeCase[] {
  const [adminX, , adminZ] = sizeOf('admin');
  const [barracksX, , barracksZ] = sizeOf('barracks');
  const [storeX, , storeZ] = sizeOf('store');
  const [ablutionX, , ablutionZ] = sizeOf('ablution');
  const [generatorX, , generatorZ] = sizeOf('generator');
  return [
    { id: 'admin/south', halfLength: adminX / 2, openings: adminSouthOpenings(base) },
    { id: 'admin/east', halfLength: adminZ / 2, openings: adminEastOpenings(base) },
    { id: 'admin/north', halfLength: adminX / 2, openings: adminNorthOpenings(base) },
    { id: 'admin/west', halfLength: (adminZ - WALL_T * 2) / 2, openings: [] },
    { id: 'barracks/north', halfLength: barracksX / 2, openings: barracksNorthOpenings(base) },
    { id: 'barracks/south', halfLength: barracksX / 2, openings: barracksSouthOpenings(base) },
    { id: 'barracks/west', halfLength: (barracksZ - 0.52) / 2, openings: [] },
    { id: 'barracks/east', halfLength: (barracksZ - 0.52) / 2, openings: [] },
    { id: 'store/north', halfLength: storeX / 2, openings: storeNorthOpenings(base) },
    { id: 'store/south', halfLength: storeX / 2, openings: storeSouthOpenings(base) },
    { id: 'store/east', halfLength: (storeZ - SIMPLE_BLOCK_T * 2) / 2, openings: [] },
    { id: 'store/west', halfLength: (storeZ - SIMPLE_BLOCK_T * 2) / 2, openings: [] },
    { id: 'ablution/south', halfLength: ablutionX / 2, openings: ablutionSouthOpenings(base) },
    { id: 'ablution/north', halfLength: ablutionX / 2, openings: [] },
    {
      id: 'ablution/west',
      halfLength: (ablutionZ - SIMPLE_BLOCK_T * 2) / 2,
      openings: ablutionWestOpenings(base),
    },
    { id: 'ablution/east', halfLength: (ablutionZ - SIMPLE_BLOCK_T * 2) / 2, openings: [] },
    { id: 'generator/south', halfLength: generatorX / 2, openings: generatorSouthOpenings(base) },
    { id: 'generator/north', halfLength: generatorX / 2, openings: [] },
    { id: 'generator/east', halfLength: (generatorZ - 0.44) / 2, openings: [] },
    { id: 'generator/west', halfLength: (generatorZ - 0.44) / 2, openings: [] },
  ];
}

function describe(o: Opening): string {
  const kind = o.glass ? `glazed(${o.glass})` : 'doorway';
  return `${kind} u[${o.u0.toFixed(2)}, ${o.u1.toFixed(2)}] y[${o.y0.toFixed(2)}, ${o.y1.toFixed(2)}]`;
}

/**
 * Pure geometric audit of every facade opening set. No GameContext, no
 * renderer, no terrain — it recomputes the opening lists the builders use and
 * checks each face's openings against each other.
 *
 * Fails on:
 *   * a doorway overlapping a glazed opening — the pane and its steel frame
 *     would be drawn across the door and seal it against navigation;
 *   * two glazed openings overlapping — double glass and z-fighting;
 *   * two doorways overlapping — a wall column with two conflicting heads;
 *   * an opening extending past the face half-length, which `buildFacade`
 *     silently clamps when cutting but not when glazing.
 *
 * Notes record near-misses inside DOOR_CLEARANCE, which are legal but are the
 * thing to look at first if a door starts feeling tight.
 */
export function facadeSelfTest(): { passed: boolean; failures: string[]; notes: string[] } {
  const failures: string[] = [];
  const notes: string[] = [];

  for (const f of facadeCases(0)) {
    const doors = f.openings.filter((o) => !o.glass);
    const glazed = f.openings.filter((o) => !!o.glass);
    notes.push(
      `${f.id}: ${doors.length} doorway(s), ${glazed.length} glazed, half-length ${f.halfLength.toFixed(2)} m`,
    );

    for (const d of doors) {
      for (const g of glazed) {
        if (openingsOverlap(d, g)) {
          failures.push(`${f.id}: ${describe(d)} is glazed shut by ${describe(g)}`);
        } else if (openingsOverlap(d, g, DOOR_CLEARANCE)) {
          notes.push(
            `${f.id}: ${describe(g)} clears ${describe(d)} by less than DOOR_CLEARANCE`,
          );
        }
      }
    }

    for (let i = 0; i < glazed.length; i++) {
      for (let j = i + 1; j < glazed.length; j++) {
        if (openingsOverlap(glazed[i], glazed[j])) {
          failures.push(`${f.id}: ${describe(glazed[i])} overlaps ${describe(glazed[j])}`);
        }
      }
    }

    for (let i = 0; i < doors.length; i++) {
      for (let j = i + 1; j < doors.length; j++) {
        if (openingsOverlap(doors[i], doors[j])) {
          failures.push(`${f.id}: ${describe(doors[i])} overlaps ${describe(doors[j])}`);
        }
      }
    }

    for (const o of f.openings) {
      if (o.u1 - o.u0 <= EPS || o.y1 - o.y0 <= EPS) {
        failures.push(`${f.id}: degenerate opening ${describe(o)}`);
      }
      if (o.u0 < -f.halfLength - EPS || o.u1 > f.halfLength + EPS) {
        failures.push(
          `${f.id}: ${describe(o)} extends past the face half-length ${f.halfLength.toFixed(2)} m`,
        );
      }
    }
  }

  return { passed: failures.length === 0, failures, notes };
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

class CompoundBuilder {
  readonly root = new THREE.Group();
  readonly colliders: ColliderEntry[] = [];
  readonly shelters: Aabb[] = [];
  readonly owned: THREE.BufferGeometry[] = [];
  readonly localMaterials: THREE.Material[] = [];

  readonly sink = new MergeSink();
  private readonly rng: Rng;
  private readonly structures = new Map<string, StructureDef>();

  /** Presentation-only animation targets. */
  private warningLight: THREE.Mesh | null = null;
  private interiorLamp: THREE.PointLight | null = null;
  private interiorLampBase = 0;

  private readonly lampMaterial: THREE.MeshBasicMaterial;
  private readonly lensMaterial: THREE.MeshBasicMaterial;
  private readonly beaconMaterial: THREE.MeshBasicMaterial;

  constructor(
    private readonly ctx: GameContext,
    private readonly mats: MaterialLibrary,
    private readonly terrain: ITerrain,
  ) {
    this.root.name = 'compound';
    this.rng = ctx.worldRng.fork(0x0c071a2b);
    for (const s of STRUCTURES) this.structures.set(s.id, s);

    // MaterialKey has no self-luminous entry, and a lamp filament / lens is a
    // light source rather than shaded world geometry, so these three unlit
    // materials are created and disposed locally. See the report note.
    this.lampMaterial = new THREE.MeshBasicMaterial({ color: 0xffd8a4, fog: true });
    this.lensMaterial = new THREE.MeshBasicMaterial({ color: 0xdfe6ee, fog: true });
    this.beaconMaterial = new THREE.MeshBasicMaterial({ color: 0xff3a24, fog: true });
    this.localMaterials.push(this.lampMaterial, this.lensMaterial, this.beaconMaterial);
  }

  private def(id: string): StructureDef {
    const s = this.structures.get(id);
    if (!s) throw new Error(`compound: layout has no structure "${id}"`);
    return s;
  }

  private ground(x: number, z: number): number {
    return this.terrain.heightAt(x, z);
  }

  // -------------------------------------------------------------------------
  // Instancing helper
  // -------------------------------------------------------------------------

  private instance(
    key: MaterialKey,
    geo: THREE.BufferGeometry,
    matrices: readonly THREE.Matrix4[],
    name: string,
    opts: { surface?: Surface; thickness?: number; cast?: boolean; receive?: boolean } = {},
  ): void {
    if (matrices.length === 0) {
      geo.dispose();
      return;
    }
    projectUvs(geo);
    normalizeGeo(geo);
    const mesh = new THREE.InstancedMesh(geo, this.mats.get(key), matrices.length);
    for (let i = 0; i < matrices.length; i++) mesh.setMatrixAt(i, matrices[i]);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.name = name;
    mesh.castShadow = opts.cast !== false;
    mesh.receiveShadow = opts.receive !== false;
    mesh.renderOrder = RENDER_ORDER.Structures;
    mesh.computeBoundingSphere();
    this.root.add(mesh);
    this.owned.push(geo);
    const surface = opts.surface ?? this.mats.surfaceOf(key);
    this.colliders.push(
      opts.thickness === undefined
        ? { object: mesh, surface }
        : { object: mesh, surface, thickness: opts.thickness },
    );
  }

  // =========================================================================
  // PERIMETER WALL
  // =========================================================================

  private buildPerimeter(): void {
    const t = COMPOUND.wallThickness;
    const halfX = COMPOUND.maxX + t / 2;
    const halfZ = COMPOUND.maxZ + t / 2;
    const rng = this.rng.fork(0x5711);

    const tieMatrices: THREE.Matrix4[] = [];
    const wireMatrices: THREE.Matrix4[] = [];

    interface Run {
      readonly name: 'north' | 'south' | 'east' | 'west';
      /** Centre of the run and its outward normal. */
      readonly cx: number;
      readonly cz: number;
      readonly nx: number;
      readonly nz: number;
      readonly length: number;
      readonly gaps: readonly (readonly [number, number])[];
      readonly wire: boolean;
    }

    // Gate gaps expressed in run-local u (u increases along the run direction,
    // which is the outward normal rotated -90 degrees).
    const mainGap: readonly [number, number] = [
      GATES.main.centre - GATES.main.width / 2,
      GATES.main.centre + GATES.main.width / 2,
    ];
    const serviceWorld: readonly [number, number] = [
      GATES.service.centre - GATES.service.width / 2,
      GATES.service.centre + GATES.service.width / 2,
    ];
    // North run direction is world −X, so u = −worldX.
    const serviceGap: readonly [number, number] = [-serviceWorld[1], -serviceWorld[0]];

    const runs: Run[] = [
      {
        name: 'south',
        cx: 0,
        cz: halfZ,
        nx: 0,
        nz: 1,
        length: (halfX + t / 2) * 2,
        gaps: [mainGap],
        wire: false,
      },
      {
        name: 'north',
        cx: 0,
        cz: -halfZ,
        nx: 0,
        nz: -1,
        length: (halfX + t / 2) * 2,
        gaps: [serviceGap],
        wire: true,
      },
      {
        name: 'east',
        cx: halfX,
        cz: 0,
        nx: 1,
        nz: 0,
        length: (halfZ - t / 2) * 2,
        gaps: [],
        wire: false,
      },
      {
        name: 'west',
        cx: -halfX,
        cz: 0,
        nx: -1,
        nz: 0,
        length: (halfZ - t / 2) * 2,
        gaps: [],
        wire: true,
      },
    ];

    for (const run of runs) {
      const yaw = Math.atan2(run.nx, run.nz);
      const dirX = run.nz;
      const dirZ = -run.nx;
      const half = run.length / 2;

      // Split the run into contiguous spans around the gate gaps.
      const spans: [number, number][] = [];
      let cursor = -half;
      const sorted = run.gaps.slice().sort((a, b) => a[0] - b[0]);
      for (const [g0, g1] of sorted) {
        if (g0 > cursor) spans.push([cursor, g0]);
        cursor = Math.max(cursor, g1);
      }
      if (cursor < half) spans.push([cursor, half]);

      for (const [s0, s1] of spans) {
        const spanLen = s1 - s0;
        const panels = Math.max(1, Math.round(spanLen / 4.1));
        const panelLen = spanLen / panels;
        for (let i = 0; i < panels; i++) {
          const u0 = s0 + i * panelLen;
          const uc = u0 + panelLen / 2;
          const px = run.cx + dirX * uc;
          const pz = run.cz + dirZ * uc;
          const base = this.ground(px, pz) - EMBED;
          const h = COMPOUND.wallHeight + rng.spread(0.055) + EMBED;
          const tilt = rng.spread(0.0075);

          this.sink.add(
            'concreteWall',
            boxAt(px, base + h / 2, pz, panelLen + 0.02, h, t, yaw, tilt),
          );
          // Coping cap.
          this.sink.add(
            'concreteKerb',
            boxAt(px, base + h + 0.045, pz, panelLen + 0.04, 0.09, t + 0.09, yaw, tilt),
          );

          // Form-tie marks, two rows, both faces.
          const ties = Math.max(1, Math.floor(panelLen / 2));
          for (let k = 0; k < ties; k++) {
            const tu = u0 + ((k + 0.5) / ties) * panelLen;
            for (let row = 0; row < 2; row++) {
              const ty = base + EMBED + 1.0 + row * 1.35;
              for (const side of [1, -1]) {
                _q.setFromAxisAngle(UP, yaw);
                _a.set(
                  run.cx + dirX * tu + run.nx * side * (t / 2 + 0.008),
                  ty,
                  run.cz + dirZ * tu + run.nz * side * (t / 2 + 0.008),
                );
                _b.set(1, 1, 1);
                _q.setFromAxisAngle(UP, yaw + (side > 0 ? 0 : Math.PI));
                tieMatrices.push(new THREE.Matrix4().compose(_a, _q, _b));
              }
            }
          }

          // Sand drifted against the outside face.
          const driftHeight = 0.28 + valueNoise2(uc * 0.09, run.name.length * 3.7, 91) * 0.62;
          const driftWidth = 1.5 + driftHeight * 2.6;
          const driftGeo = grid(
            4,
            1,
            (u, v, out) => {
              const uu = u0 + u * panelLen;
              const local = valueNoise2(uu * 0.13 + run.cx * 0.01, run.cz * 0.01, 517);
              const hh = driftHeight * (0.55 + local * 0.9);
              const ww = driftWidth * (0.6 + local * 0.8);
              const off = t / 2 + v * ww;
              const gx = run.cx + dirX * uu + run.nx * off;
              const gz = run.cz + dirZ * uu + run.nz * off;
              out.set(gx, this.ground(gx, gz) + (1 - v) * hh + 0.02, gz);
            },
          );
          this.sink.add('sandDrift', driftGeo, { cast: false });

          if (run.wire) {
            const coils = Math.max(2, Math.round(panelLen / 0.52));
            for (let k = 0; k < coils; k++) {
              const wu = u0 + ((k + 0.5) / coils) * panelLen;
              _a.set(
                run.cx + dirX * wu,
                base + h + 0.42 + rng.spread(0.03),
                run.cz + dirZ * wu,
              );
              _q.setFromAxisAngle(UP, yaw + rng.spread(0.25));
              _b.set(1, 1, 1);
              wireMatrices.push(new THREE.Matrix4().compose(_a, _q, _b));
            }
          }
        }

        // Pilasters at every panel joint including the span ends.
        for (let i = 0; i <= panels; i++) {
          const pu = s0 + i * panelLen;
          const px = run.cx + dirX * pu;
          const pz = run.cz + dirZ * pu;
          const base = this.ground(px, pz) - EMBED;
          const h = COMPOUND.wallHeight + 0.24 + EMBED + rng.spread(0.03);
          this.sink.add('concreteWall', boxAt(px, base + h / 2, pz, 0.52, h, t + 0.2, yaw));
          this.sink.add(
            'concreteKerb',
            boxAt(px, base + h + 0.05, pz, 0.6, 0.1, t + 0.28, yaw),
          );
        }
      }
    }

    const tieGeo = new THREE.CylinderGeometry(0.038, 0.045, 0.022, 6);
    tieGeo.rotateX(Math.PI / 2);
    this.instance('concreteKerb', tieGeo, tieMatrices, 'wallFormTies', { cast: false });

    const wireGeo = new THREE.TorusGeometry(0.31, 0.011, 3, 7);
    wireGeo.rotateY(Math.PI / 2);
    this.instance('razorWire', wireGeo, wireMatrices, 'razorWire', {
      surface: Surface.MetalThin,
      thickness: THICKNESS.wire,
    });

    this.buildGates(halfZ, t);
  }

  private buildGates(halfZ: number, t: number): void {
    // --- Main gate, south wall. Twin swing leaves, closed. -------------------
    const gz = halfZ;
    const g0 = GATES.main.centre - GATES.main.width / 2;
    const g1 = GATES.main.centre + GATES.main.width / 2;
    const gy = this.ground(GATES.main.centre, gz);
    const leafH = COMPOUND.wallHeight - 0.35;

    for (const [lx0, lx1, hingeX] of [
      [g0 + 0.1, GATES.main.centre, g0 + 0.1],
      [GATES.main.centre, g1 - 0.1, g1 - 0.1],
    ] as const) {
      const w = lx1 - lx0;
      const cxLeaf = (lx0 + lx1) / 2;
      // Frame.
      this.sink.add('steelPainted', boxAt(cxLeaf, gy + 0.08, gz, w, 0.14, 0.09));
      this.sink.add('steelPainted', boxAt(cxLeaf, gy + leafH - 0.08, gz, w, 0.14, 0.09));
      this.sink.add('steelPainted', boxAt(cxLeaf, gy + leafH / 2, gz, 0.12, leafH, 0.09));
      this.sink.add('steelPainted', boxAt(hingeX, gy + leafH / 2, gz, 0.12, leafH, 0.09));
      // Diagonal brace.
      this.sink.add(
        'steelPainted',
        bar(lx0 + 0.1, gy + 0.15, gz, lx1 - 0.1, gy + leafH - 0.15, gz, 0.07, 0.07),
      );
      // Mesh infill.
      this.sink.add(
        'meshFence',
        boxAt(cxLeaf, gy + leafH / 2, gz, w - 0.2, leafH - 0.2, 0.02),
        { surface: Surface.MetalThin, thickness: THICKNESS.mesh, cast: false },
      );
      // Kick plate — sheet steel along the bottom.
      this.sink.add('steelRusted', boxAt(cxLeaf, gy + 0.44, gz, w - 0.2, 0.6, 0.025), {
        surface: Surface.MetalThin,
        thickness: THICKNESS.sheet,
      });
    }

    // Boom barrier, inside the gate.
    const boomX = g1 + 0.9;
    const boomZ = gz - 2.4;
    const boomY = this.ground(boomX, boomZ);
    this.sink.add('concreteFloor', boxAt(boomX, boomY + 0.1, boomZ, 1.0, 0.2, 1.0));
    this.sink.add('steelPainted', cylinderAt(boomX, boomY + 0.62, boomZ, 0.14, 0.17, 1.05, 8));
    this.sink.add('steelPainted', boxAt(boomX, boomY + 1.2, boomZ, 0.42, 0.42, 0.42));
    // Banded boom across the opening: alternating segments read as hazard bands.
    const boomLen = GATES.main.width + 1.4;
    const segments = 8;
    for (let i = 0; i < segments; i++) {
      const sx = boomX - 0.3 - ((i + 0.5) / segments) * boomLen;
      const seg = boomLen / segments;
      this.sink.add(i % 2 === 0 ? 'steelPainted' : 'aluminium', boxAt(sx, boomY + 1.2, boomZ, seg, 0.13, 0.09), {
        surface: Surface.MetalThin,
        thickness: THICKNESS.sheet,
      });
    }
    // Counterweight tail.
    this.sink.add('steelDark', boxAt(boomX + 0.55, boomY + 1.2, boomZ, 0.9, 0.11, 0.08));
    this.sink.add('steelDark', boxAt(boomX + 0.95, boomY + 1.05, boomZ, 0.26, 0.34, 0.26));
    // Free end rest post.
    this.sink.add(
      'steelGalvanised',
      cylinderAt(boomX - 0.3 - boomLen, boomY + 0.62, boomZ, 0.05, 0.06, 1.24, 6),
    );

    // Gate sandbag position.
    this.buildSandbagPost();

    // --- Service gate, north wall. Sliding leaf, parked open. ----------------
    const sz = -halfZ;
    const s0 = GATES.service.centre - GATES.service.width / 2;
    const s1 = GATES.service.centre + GATES.service.width / 2;
    const sy = this.ground(GATES.service.centre, sz);
    // Track and rollers.
    this.sink.add('steelDark', boxAt(s1 + 3.6, sy + 0.03, sz + 0.1, 8.4, 0.06, 0.14), {
      cast: false,
    });
    const slideW = GATES.service.width + 0.4;
    const slideC = s1 + slideW / 2 + 0.5;
    const slideH = COMPOUND.wallHeight - 0.5;
    this.sink.add('steelPainted', boxAt(slideC, sy + 0.09, sz + 0.1, slideW, 0.16, 0.1));
    this.sink.add('steelPainted', boxAt(slideC, sy + slideH, sz + 0.1, slideW, 0.16, 0.1));
    for (let i = 0; i <= 5; i++) {
      const px = slideC - slideW / 2 + (i / 5) * slideW;
      this.sink.add('steelPainted', boxAt(px, sy + slideH / 2, sz + 0.1, 0.09, slideH, 0.09));
    }
    this.sink.add(
      'meshFence',
      boxAt(slideC, sy + slideH / 2, sz + 0.1, slideW - 0.2, slideH - 0.3, 0.02),
      { surface: Surface.MetalThin, thickness: THICKNESS.mesh, cast: false },
    );
    // Gate posts either side of the opening.
    for (const px of [s0 - 0.3, s1 + 0.3]) {
      const py = this.ground(px, sz);
      this.sink.add(
        'concreteWall',
        boxAt(px, py + (COMPOUND.wallHeight + 0.6) / 2 - EMBED, sz, 0.6, COMPOUND.wallHeight + 0.6, t + 0.3),
      );
    }
    for (const px of [g0 - 0.35, g1 + 0.35]) {
      const py = this.ground(px, gz);
      this.sink.add(
        'concreteWall',
        boxAt(px, py + (COMPOUND.wallHeight + 0.75) / 2 - EMBED, gz, 0.7, COMPOUND.wallHeight + 0.75, t + 0.34),
      );
      this.sink.add('concreteKerb', boxAt(px, py + COMPOUND.wallHeight + 0.78, gz, 0.82, 0.12, t + 0.46));
    }

    // Apron slabs so the gates do not sit on bare sand.
    this.sink.add(
      'concreteFloor',
      boxAt(GATES.main.centre, gy - 0.05, gz, GATES.main.width + 4, 0.12, 9),
      { cast: false },
    );
    this.sink.add(
      'concreteFloor',
      boxAt(GATES.service.centre, sy - 0.05, sz, GATES.service.width + 4, 0.12, 8),
      { cast: false },
    );
  }

  private buildSandbagPost(): void {
    const s = this.def('gateSandbag');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);
    const rng = this.rng.fork(0x5b0a);
    const mats: THREE.Matrix4[] = [];
    const bagW = 0.46;
    const bagH = 0.19;

    const courses = Math.max(2, Math.round(sy / bagH));
    // U shape open to the north (into the compound).
    const legs: { x0: number; z0: number; x1: number; z1: number }[] = [
      { x0: cx - sx / 2, z0: cz + sz / 2, x1: cx + sx / 2, z1: cz + sz / 2 },
      { x0: cx - sx / 2, z0: cz - sz / 2, x1: cx - sx / 2, z1: cz + sz / 2 },
      { x0: cx + sx / 2, z0: cz - sz / 2, x1: cx + sx / 2, z1: cz + sz / 2 },
    ];
    for (const leg of legs) {
      const dx = leg.x1 - leg.x0;
      const dz = leg.z1 - leg.z0;
      const len = Math.hypot(dx, dz);
      const yaw = Math.atan2(dx / len, dz / len) + Math.PI / 2;
      const n = Math.max(1, Math.round(len / (bagW * 0.92)));
      for (let c = 0; c < courses; c++) {
        const stagger = c % 2 === 0 ? 0 : 0.5;
        for (let i = 0; i < n; i++) {
          const f = (i + 0.5 + stagger) / n;
          if (f > 1) continue;
          _a.set(
            leg.x0 + dx * f,
            base + bagH * (c + 0.5) + rng.spread(0.012),
            leg.z0 + dz * f,
          );
          _q.setFromAxisAngle(UP, yaw + rng.spread(0.12));
          _b.set(1, 1, 1);
          mats.push(new THREE.Matrix4().compose(_a, _q, _b));
        }
      }
    }
    const bag = new THREE.SphereGeometry(0.5, 7, 4);
    bag.scale(bagW, bagH * 0.62, 0.3);
    // Sandbags stop bullets: report them as sand, not fabric.
    this.instance('canvasSandbag', bag, mats, 'gateSandbags', { surface: Surface.Sand });

    // A steel table and a swing-arm mirror at the checkpoint.
    this.sink.add('steelPainted', boxAt(cx + sx / 2 + 1.1, base + 0.78, cz - 0.4, 1.2, 0.06, 0.7));
    for (const [ox, oz] of [
      [-0.5, -0.28],
      [0.5, -0.28],
      [-0.5, 0.28],
      [0.5, 0.28],
    ] as const) {
      this.sink.add(
        'steelDark',
        boxAt(cx + sx / 2 + 1.1 + ox, base + 0.39, cz - 0.4 + oz, 0.05, 0.78, 0.05),
      );
    }
  }

  // =========================================================================
  // ADMIN BLOCK — the HVT building. Two storeys, glazed south and east faces,
  // lit ground-floor office genuinely visible from the ridge.
  // =========================================================================

  private buildAdmin(): void {
    const s = this.def('admin');
    const [cx, cz] = s.position;
    const [sx, , sz] = s.size;
    const base = this.ground(cx, cz);
    const x0 = cx - sx / 2;
    const x1 = cx + sx / 2;
    const z0 = cz - sz / 2;
    const z1 = cz + sz / 2;
    const roofY = base + 6.6;
    const parapetTop = roofY + 0.95;
    const slabTop = base + STOREY + 0.25;

    // --- Openings -----------------------------------------------------------
    // Computed by the pure helpers above, which are also what facadeSelfTest()
    // audits. South (z1) is the face the ridge sees: lit office below, dark
    // glazing above, one doorway on the centreline that the window run is
    // tested against. North is the guards' service door.
    const southOpenings = adminSouthOpenings(base);
    const eastOpenings = adminEastOpenings(base);
    const northOpenings = adminNorthOpenings(base);

    buildFacade(this.sink, {
      key: 'plasterWall',
      cx,
      cz: z1,
      nx: 0,
      nz: 1,
      length: sx,
      yBase: base - EMBED,
      yTop: roofY,
      thickness: WALL_T,
      openings: southOpenings,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx: x1,
      cz,
      nx: 1,
      nz: 0,
      length: sz,
      yBase: base - EMBED,
      yTop: roofY,
      thickness: WALL_T,
      openings: eastOpenings,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx,
      cz: z0,
      nx: 0,
      nz: -1,
      length: sx,
      yBase: base - EMBED,
      yTop: roofY,
      thickness: WALL_T,
      openings: northOpenings,
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx: x0,
      cz,
      nx: -1,
      nz: 0,
      length: sz - WALL_T * 2,
      yBase: base - EMBED,
      yTop: roofY,
      thickness: WALL_T,
    });

    // --- Slabs --------------------------------------------------------------
    this.sink.add('concreteFloor', boxAt(cx, base - 0.06, cz, sx, 0.24, sz), { cast: false });
    // Intermediate floor: blocks any view up into an empty shell.
    this.sink.add('concreteFloor', boxAt(cx, base + STOREY + 0.125, cz, sx - 0.2, 0.25, sz - 0.2));
    this.sink.add('roofConcrete', boxAt(cx, roofY - 0.14, cz, sx, 0.28, sz));

    // Parapet with a coping.
    for (const [px, pz, pw, pd] of [
      [cx, z1 - 0.13, sx, 0.26],
      [cx, z0 + 0.13, sx, 0.26],
      [x1 - 0.13, cz, 0.26, sz - 0.52],
      [x0 + 0.13, cz, 0.26, sz - 0.52],
    ] as const) {
      this.sink.add('plasterWall', boxAt(px, (roofY + parapetTop) / 2, pz, pw, parapetTop - roofY, pd));
      this.sink.add('plasterTrim', boxAt(px, parapetTop + 0.045, pz, pw + 0.1, 0.09, pd + 0.1));
    }

    // Ground-floor band course — catches the low sun across the whole facade.
    this.sink.add('plasterTrim', boxAt(cx, base + STOREY + 0.3, z1 + 0.09, sx + 0.18, 0.16, WALL_T + 0.18));
    this.sink.add('plasterTrim', boxAt(x1 + 0.09, base + STOREY + 0.3, cz, WALL_T + 0.18, 0.16, sz + 0.18));

    this.buildAdminInterior(cx, cz, base, x0, z1);
    this.buildAdminStair(x0, z0, base, roofY);
    this.buildAdminRoof(cx, cz, x0, x1, z0, z1, roofY);

    this.shelters.push(aabb(x0, base, z0, x1, base + STOREY, z1));
    this.shelters.push(aabb(x0, slabTop, z0, x1, roofY, z1));
  }

  /**
   * The lit office. This is a required feature: from 400 m on the ridge the
   * player must be able to watch the HVT move around behind the glass before
   * he steps outside. So the room is real — floor, ceiling, back wall, desk,
   * hanging lamp and a light that actually illuminates them.
   */
  private buildAdminInterior(
    cx: number,
    cz: number,
    base: number,
    x0: number,
    z1: number,
  ): void {
    const roomX0 = x0 + WALL_T;
    const roomX1 = cx + 8;
    const roomZ0 = cz - 4;
    const roomZ1 = z1 - WALL_T;

    // Back wall and side partition — without these you would see straight
    // through the building and the interior would read as a hole.
    this.sink.add(
      'plasterWall',
      boxAt(
        (roomX0 + roomX1) / 2,
        base + STOREY / 2,
        roomZ0,
        roomX1 - roomX0,
        STOREY,
        0.16,
      ),
    );
    this.sink.add(
      'plasterWall',
      boxAt(roomX1, base + STOREY / 2, (roomZ0 + roomZ1) / 2, 0.16, STOREY, roomZ1 - roomZ0),
    );
    // Skirting and a dado line so the interior has depth cues at range.
    this.sink.add(
      'plasterTrim',
      boxAt((roomX0 + roomX1) / 2, base + 0.09, roomZ0 + 0.1, roomX1 - roomX0, 0.18, 0.04),
      { cast: false },
    );

    // Desk facing the windows, where the HVT works.
    const deskX = cx - 4;
    const deskZ = cz - 2.2;
    this.sink.add('woodCrate', boxAt(deskX, base + 0.74, deskZ, 1.9, 0.06, 0.82));
    this.sink.add('steelDark', boxAt(deskX - 0.85, base + 0.37, deskZ, 0.06, 0.72, 0.74));
    this.sink.add('steelDark', boxAt(deskX + 0.85, base + 0.37, deskZ, 0.06, 0.72, 0.74));
    this.sink.add('steelDark', boxAt(deskX, base + 0.36, deskZ - 0.36, 1.7, 0.04, 0.05));
    // Papers and a monitor block on the desk.
    this.sink.add('plasterTrim', boxAt(deskX - 0.4, base + 0.78, deskZ + 0.05, 0.32, 0.02, 0.24), {
      cast: false,
    });
    this.sink.add('steelDark', boxAt(deskX + 0.35, base + 0.98, deskZ - 0.18, 0.52, 0.36, 0.05));
    this.sink.add('steelDark', boxAt(deskX + 0.35, base + 0.79, deskZ - 0.18, 0.16, 0.02, 0.16));
    // Chair.
    this.sink.add('steelDark', boxAt(deskX, base + 0.45, deskZ + 0.75, 0.46, 0.05, 0.44));
    this.sink.add('steelDark', boxAt(deskX, base + 0.72, deskZ + 0.96, 0.44, 0.5, 0.05));
    this.sink.add('steelDark', cylinderAt(deskX, base + 0.22, deskZ + 0.75, 0.05, 0.05, 0.44, 6));
    // Filing cabinet against the back wall.
    this.sink.add('steelPainted', boxAt(cx + 1.2, base + 0.66, roomZ0 + 0.45, 0.9, 1.32, 0.62));
    // Shelving.
    for (let i = 0; i < 3; i++) {
      this.sink.add(
        'woodCrate',
        boxAt(roomX0 + 1.4, base + 1.0 + i * 0.52, roomZ0 + 0.28, 2.2, 0.04, 0.4),
        { cast: false },
      );
    }

    // Hanging lamp: flex, shade, and a genuine light.
    const lampX = deskX + 0.2;
    const lampZ = deskZ - 0.1;
    const lampY = base + 2.42;
    this.sink.add('cableRubber', tube(lampX, lampY + 0.72, lampZ, lampX, lampY, lampZ, 0.012, 4));
    this.sink.add(
      'aluminium',
      lathe(
        [
          new THREE.Vector2(0.01, 0.16),
          new THREE.Vector2(0.13, 0.1),
          new THREE.Vector2(0.24, 0),
          new THREE.Vector2(0.245, -0.012),
        ],
        10,
      ).translate(lampX, lampY, lampZ),
      { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
    );
    const bulb = new THREE.SphereGeometry(0.055, 6, 4);
    bulb.translate(lampX, lampY - 0.03, lampZ);
    const bulbMesh = new THREE.Mesh(bulb, this.lampMaterial);
    bulbMesh.name = 'adminLampBulb';
    bulbMesh.renderOrder = RENDER_ORDER.Structures;
    this.root.add(bulbMesh);
    this.owned.push(bulb);

    const lamp = new THREE.PointLight(0xffc98a, 26, 13, 2);
    lamp.position.set(lampX, lampY - 0.08, lampZ);
    lamp.castShadow = false;
    lamp.name = 'adminInteriorLight';
    this.root.add(lamp);
    this.interiorLamp = lamp;
    this.interiorLampBase = lamp.intensity;
  }

  private buildAdminStair(
    x0: number,
    z0: number,
    base: number,
    roofY: number,
  ): void {
    // External stair on the north face — the guards' route, and the reason the
    // roof is reachable at all.
    const sx = x0 + 4.5;
    const flightZ = z0 - 1.55;
    const landingY = base + 3.45;
    const treads: THREE.Matrix4[] = [];

    const flights: { y0: number; y1: number; x0: number; x1: number }[] = [
      { y0: base, y1: landingY, x0: sx, x1: sx + 4.4 },
      { y0: landingY, y1: roofY, x0: sx + 4.4, x1: sx },
    ];
    for (const f of flights) {
      const steps = 11;
      for (let i = 0; i < steps; i++) {
        const t = (i + 1) / steps;
        _a.set(f.x0 + (f.x1 - f.x0) * t, f.y0 + (f.y1 - f.y0) * t, flightZ);
        _q.setFromAxisAngle(UP, 0);
        _b.set(1, 1, 1);
        treads.push(new THREE.Matrix4().compose(_a, _q, _b));
      }
      // Stringers.
      for (const off of [-0.62, 0.62]) {
        this.sink.add(
          'steelPainted',
          bar(f.x0, f.y0 - 0.1, flightZ + off, f.x1, f.y1 - 0.1, flightZ + off, 0.05, 0.24),
        );
      }
      // Handrail.
      for (const off of [-0.62, 0.62]) {
        this.sink.add(
          'steelGalvanised',
          tube(f.x0, f.y0 + 0.95, flightZ + off, f.x1, f.y1 + 0.95, flightZ + off, 0.026, 5),
        );
      }
    }
    // Landing and its supports.
    this.sink.add('steelPainted', boxAt(sx + 4.85, landingY - 0.06, flightZ, 1.5, 0.12, 1.5));
    for (const [ox, oz] of [
      [-0.6, -0.6],
      [0.6, -0.6],
      [-0.6, 0.6],
      [0.6, 0.6],
    ] as const) {
      this.sink.add(
        'steelPainted',
        boxAt(sx + 4.85 + ox, (base + landingY) / 2, flightZ + oz, 0.09, landingY - base, 0.09),
      );
    }
    // Roof landing guard rail.
    this.sink.add(
      'steelGalvanised',
      tube(sx - 0.9, roofY + 0.95, flightZ, sx - 0.9, roofY + 0.95, flightZ + 1.4, 0.026, 5),
    );

    const tread = new THREE.BoxGeometry(0.34, 0.05, 1.24);
    this.instance('steelGalvanised', tread, treads, 'adminStairTreads', {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
  }

  private buildAdminRoof(
    cx: number,
    cz: number,
    x0: number,
    x1: number,
    z0: number,
    z1: number,
    roofY: number,
  ): void {
    // AC condensers on anti-vibration feet.
    for (let i = 0; i < 2; i++) {
      const ax = cx - 6 + i * 3.4;
      const az = cz + 4.4;
      for (const [ox, oz] of [
        [-0.6, -0.42],
        [0.6, -0.42],
        [-0.6, 0.42],
        [0.6, 0.42],
      ] as const) {
        this.sink.add('steelDark', boxAt(ax + ox, roofY + 0.09, az + oz, 0.14, 0.18, 0.14));
      }
      this.sink.add('steelPainted', boxAt(ax, roofY + 0.62, az, 1.6, 0.88, 1.1));
      // Louvre stack on the sides.
      for (let l = 0; l < 5; l++) {
        this.sink.add(
          'aluminium',
          boxAt(ax - 0.81, roofY + 0.3 + l * 0.15, az, 0.03, 0.1, 1.0, 0, 0.28),
          { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
        );
      }
      // Fan guard.
      this.sink.add(
        'steelGalvanised',
        cylinderAt(ax, roofY + 1.08, az, 0.42, 0.42, 0.03, 12),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
      );
      // Refrigerant lines down to the parapet.
      this.sink.add('cableRubber', tube(ax + 0.7, roofY + 0.45, az, ax + 0.7, roofY + 0.08, az + 1.6, 0.035, 5));
    }

    // Water tank on a steel stand.
    const tx = x0 + 4.2;
    const tz = z0 + 4.0;
    for (const [ox, oz] of [
      [-0.9, -0.9],
      [0.9, -0.9],
      [-0.9, 0.9],
      [0.9, 0.9],
    ] as const) {
      this.sink.add('steelRusted', boxAt(tx + ox, roofY + 0.75, tz + oz, 0.09, 1.5, 0.09));
    }
    this.sink.add('steelRusted', boxAt(tx, roofY + 1.46, tz, 2.0, 0.08, 2.0));
    this.sink.add(
      'steelGalvanised',
      cylinderAt(tx, roofY + 2.28, tz, 0.92, 0.92, 1.56, 14),
      { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
    );
    this.sink.add(
      'steelGalvanised',
      lathe(
        [
          new THREE.Vector2(0.92, 0),
          new THREE.Vector2(0.86, 0.14),
          new THREE.Vector2(0.5, 0.24),
          new THREE.Vector2(0, 0.28),
        ],
        14,
      ).translate(tx, roofY + 3.06, tz),
      { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
    );
    this.sink.add('cableRubber', tube(tx + 0.9, roofY + 1.6, tz, tx + 0.9, roofY + 0.06, tz, 0.04, 5));

    // Cable trays running the length of the roof, with cable in them.
    const trayZ = cz - 1.2;
    this.sink.add('steelGalvanised', boxAt(cx, roofY + 0.36, trayZ, x1 - x0 - 3, 0.02, 0.34), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    for (const off of [-0.16, 0.16]) {
      this.sink.add(
        'steelGalvanised',
        boxAt(cx, roofY + 0.42, trayZ + off, x1 - x0 - 3, 0.12, 0.02),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
      );
    }
    for (let i = 0; i < 7; i++) {
      const px = x0 + 2.5 + (i * (x1 - x0 - 5)) / 6;
      this.sink.add('steelGalvanised', boxAt(px, roofY + 0.18, trayZ, 0.06, 0.36, 0.3));
    }
    for (const off of [-0.09, 0, 0.09]) {
      this.sink.add(
        'cableRubber',
        tube(x0 + 1.5, roofY + 0.4, trayZ + off, x1 - 1.5, roofY + 0.4, trayZ + off, 0.024, 5),
        { cast: false },
      );
    }

    // Satellite dish on a ballasted tripod, pointed low to the south-east.
    const dx = x1 - 3.4;
    const dz = z1 - 3.2;
    this.sink.add('concreteKerb', boxAt(dx, roofY + 0.1, dz, 1.5, 0.2, 1.5), { cast: false });
    for (const [ox, oz] of [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0, 0.55],
    ] as const) {
      this.sink.add('steelGalvanised', bar(dx + ox, roofY + 0.2, dz + oz, dx, roofY + 1.15, dz, 0.06, 0.06));
    }
    this.sink.add('steelGalvanised', cylinderAt(dx, roofY + 1.3, dz, 0.07, 0.07, 0.4, 8));
    const dishProfile: THREE.Vector2[] = [];
    for (let i = 0; i <= 8; i++) {
      const r = (i / 8) * 0.98;
      dishProfile.push(new THREE.Vector2(r, (r * r) / 2.1));
    }
    const dish = lathe(dishProfile, 18);
    dish.rotateX(Math.PI / 2 - 0.42);
    dish.rotateY(-2.4);
    dish.translate(dx, roofY + 1.62, dz);
    this.sink.add('aluminium', dish, {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    // Feed horn on its arm.
    this.sink.add('steelDark', tube(dx, roofY + 1.62, dz, dx + 0.5, roofY + 1.94, dz + 0.42, 0.03, 5));
    this.sink.add('steelDark', cylinderAt(dx + 0.52, roofY + 1.96, dz + 0.44, 0.06, 0.09, 0.22, 8));
  }

  // =========================================================================
  // BARRACKS
  // =========================================================================

  private buildBarracks(): void {
    const s = this.def('barracks');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);
    const x0 = cx - sx / 2;
    const x1 = cx + sx / 2;
    const z0 = cz - sz / 2; // north face
    const z1 = cz + sz / 2; // south face
    const eaves = base + sy;

    // Openings come from the pure helpers, which put the two veranda doors in
    // first and drop any window that would be glazed across one. The eastern
    // door at u = −5 and the window at u = −4.65 did exactly that.
    const north = barracksNorthOpenings(base);
    const south = barracksSouthOpenings(base);

    buildFacade(this.sink, {
      key: 'plasterWall',
      cx,
      cz: z0,
      nx: 0,
      nz: -1,
      length: sx,
      yBase: base - EMBED,
      yTop: eaves,
      thickness: 0.26,
      openings: north,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx,
      cz: z1,
      nx: 0,
      nz: 1,
      length: sx,
      yBase: base - EMBED,
      yTop: eaves,
      thickness: 0.26,
      openings: south,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx: x0,
      cz,
      nx: -1,
      nz: 0,
      length: sz - 0.52,
      yBase: base - EMBED,
      yTop: eaves,
      thickness: 0.26,
    });
    buildFacade(this.sink, {
      key: 'plasterWall',
      cx: x1,
      cz,
      nx: 1,
      nz: 0,
      length: sz - 0.52,
      yBase: base - EMBED,
      yTop: eaves,
      thickness: 0.26,
    });
    this.sink.add('concreteFloor', boxAt(cx, base - 0.05, cz, sx + 0.5, 0.22, sz + 0.5), {
      cast: false,
    });
    // Ceiling so the interior reads dark rather than open to the roof.
    this.sink.add('plasterWall', boxAt(cx, eaves - 0.12, cz, sx - 0.5, 0.14, sz - 0.5));

    // --- Roof: shallow duo-pitch with a real sag along the ridge -------------
    const ridgeRise = 0.62;
    const sag = (u: number): number => -0.19 * Math.sin(Math.PI * u) - 0.05 * Math.sin(Math.PI * u * 3);
    const roofDepth = sz + 1.5;
    const roof = corrugatedSheet(
      sx + 1.2,
      roofDepth,
      (u, v) => {
        const pitch = (1 - Math.abs(v * 2 - 1)) * ridgeRise;
        return eaves + 0.1 + pitch + sag(u);
      },
      10,
    );
    roof.translate(cx, 0, cz);
    this.sink.add('roofCorrugated', roof, {
      surface: Surface.MetalThin,
      thickness: THICKNESS.corrugated,
    });
    // Ridge capping and barge boards.
    this.sink.add(
      'steelRusted',
      grid(24, 1, (u, v, out) => {
        out.set(
          cx - sx / 2 - 0.6 + u * (sx + 1.2),
          eaves + 0.13 + ridgeRise + sag(u),
          cz + (v - 0.5) * 0.44,
        );
      }),
      { surface: Surface.MetalThin, thickness: THICKNESS.corrugated },
    );

    // --- Veranda on the north face ------------------------------------------
    const vDepth = 2.6;
    const vz = z0 - vDepth / 2;
    const vRoofY = eaves - 0.35;
    const posts: THREE.Matrix4[] = [];
    const bays = 8;
    for (let i = 0; i <= bays; i++) {
      const px = x0 + 0.4 + (i * (sx - 0.8)) / bays;
      _a.set(px, base + (vRoofY - base) / 2 - 0.1, z0 - vDepth + 0.25);
      _q.identity();
      _b.set(1, (vRoofY - base) / 3, 1);
      posts.push(new THREE.Matrix4().compose(_a, _q, _b));
      // Head plate connection.
      this.sink.add(
        'steelRusted',
        boxAt(px, vRoofY - 0.16, z0 - vDepth + 0.25, 0.16, 0.16, 0.16),
        { cast: false },
      );
    }
    const postGeo = new THREE.CylinderGeometry(0.062, 0.07, 3, 7);
    this.instance('steelRusted', postGeo, posts, 'barracksVerandaPosts');
    // Head beam.
    this.sink.add(
      'steelRusted',
      boxAt(cx, vRoofY - 0.08, z0 - vDepth + 0.25, sx - 0.6, 0.16, 0.1),
    );
    // Veranda roof: mono-pitch, sagging between posts.
    const vRoof = corrugatedSheet(
      sx - 0.4,
      vDepth + 0.5,
      (u, v) => vRoofY + 0.32 - v * 0.34 - 0.06 * Math.sin(u * Math.PI * bays),
      6,
    );
    vRoof.translate(cx, 0, vz - 0.15);
    this.sink.add('roofCorrugated', vRoof, {
      surface: Surface.MetalThin,
      thickness: THICKNESS.corrugated,
    });
    // Veranda slab and step.
    this.sink.add('concreteFloor', boxAt(cx, base + 0.06, vz, sx, 0.2, vDepth), { cast: false });
    this.sink.add('concreteKerb', boxAt(cx, base - 0.03, z0 - vDepth - 0.12, sx, 0.16, 0.3), {
      cast: false,
    });

    // --- Window AC units on the south face -----------------------------------
    // Same centres the south glazing uses, so a unit can never drift off its
    // window when the run is re-spaced.
    const acUs = barracksWindowUs();
    for (let i = 1; i < acUs.length; i += 3) {
      const ux = cx + acUs[i];
      this.sink.add('aluminium', boxAt(ux, base + 1.62, z1 + 0.4, 0.72, 0.46, 0.6), {
        surface: Surface.MetalThin,
        thickness: THICKNESS.sheet,
      });
      this.sink.add('steelRusted', boxAt(ux, base + 1.34, z1 + 0.62, 0.62, 0.1, 0.16));
      // Rust bleed bracket.
      this.sink.add('steelRusted', bar(ux - 0.3, base + 1.38, z1 + 0.14, ux - 0.3, base + 1.1, z1 + 0.62, 0.04, 0.04));
    }

    // --- Water tank on a stand at the east end -------------------------------
    const wx = x1 + 2.4;
    const wz = cz - 2.4;
    const wy = this.ground(wx, wz);
    for (const [ox, oz] of [
      [-0.85, -0.85],
      [0.85, -0.85],
      [-0.85, 0.85],
      [0.85, 0.85],
    ] as const) {
      this.sink.add('steelRusted', boxAt(wx + ox, wy + 1.55, wz + oz, 0.1, 3.1, 0.1));
      // Knee braces.
      this.sink.add(
        'steelRusted',
        bar(wx + ox, wy + 1.6, wz + oz, wx + ox * 0.15, wy + 3.0, wz + oz * 0.15, 0.05, 0.05),
      );
    }
    this.sink.add('steelRusted', boxAt(wx, wy + 3.14, wz, 1.9, 0.1, 1.9));
    this.sink.add('steelGalvanised', cylinderAt(wx, wy + 3.9, wz, 0.86, 0.86, 1.42, 14), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    this.sink.add(
      'steelGalvanised',
      lathe(
        [new THREE.Vector2(0.86, 0), new THREE.Vector2(0.78, 0.13), new THREE.Vector2(0, 0.26)],
        14,
      ).translate(wx, wy + 4.61, wz),
      { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
    );
    this.sink.add('cableRubber', tube(wx + 0.8, wy + 3.3, wz, wx + 0.8, wy + 0.1, wz, 0.04, 5));

    // --- Laundry line between the veranda and the tank stand -----------------
    const lineY = base + 1.85;
    const lx0 = x0 + 3;
    const lx1 = x0 + 17;
    const lz = z0 - vDepth - 3.2;
    for (const px of [lx0, lx1]) {
      this.sink.add('steelRusted', cylinderAt(px, this.ground(px, lz) + 1.05, lz, 0.045, 0.055, 2.1, 6));
    }
    const line = grid(16, 1, (u, v, out) => {
      const px = lx0 + u * (lx1 - lx0);
      out.set(px, lineY - 0.22 * Math.sin(Math.PI * u) + v * 0.014, lz + v * 0.014);
    });
    this.sink.add('rope', line, { cast: false });
    // Hanging clothes.
    const rng = this.rng.fork(0x1a2d);
    for (let i = 0; i < 6; i++) {
      const u = 0.1 + i * 0.14;
      const px = lx0 + u * (lx1 - lx0);
      const py = lineY - 0.22 * Math.sin(Math.PI * u);
      const w = rng.range(0.4, 0.72);
      const h = rng.range(0.55, 1.0);
      const key: MaterialKey = i % 3 === 0 ? 'tarpBlue' : 'canvasShade';
      this.sink.add(
        key,
        grid(2, 3, (uu, vv, out) => {
          out.set(
            px + (uu - 0.5) * w * (1 - vv * 0.15),
            py - vv * h,
            lz + Math.sin(vv * 2.4 + i) * 0.05,
          );
        }),
        { surface: Surface.Fabric, thickness: THICKNESS.canvas, cast: false },
      );
    }

    // --- Boot rack under the veranda -----------------------------------------
    const bx = x0 + 2.2;
    const bz = z0 - 1.1;
    this.sink.add('woodPallet', boxAt(bx, base + 0.44, bz, 2.4, 0.05, 0.3));
    this.sink.add('woodPallet', boxAt(bx, base + 0.16, bz, 2.4, 0.05, 0.3));
    for (const ox of [-1.15, 1.15]) {
      this.sink.add('woodPallet', boxAt(bx + ox, base + 0.3, bz, 0.06, 0.6, 0.3));
    }
    for (let i = 0; i < 5; i++) {
      const px = bx - 0.95 + i * 0.48;
      this.sink.add('bootLeather', boxAt(px, base + 0.61, bz, 0.13, 0.29, 0.3));
      this.sink.add('bootLeather', boxAt(px + 0.16, base + 0.61, bz, 0.13, 0.29, 0.3));
    }

    this.shelters.push(aabb(x0, base, z0, x1, eaves, z1));
    this.shelters.push(aabb(x0, base, z0 - vDepth, x1, vRoofY, z0));
  }

  // =========================================================================
  // MOTOR POOL
  // =========================================================================

  private buildMotorPool(): void {
    const s = this.def('motorpool');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);
    const x0 = cx - sx / 2;
    const x1 = cx + sx / 2;
    const z0 = cz - sz / 2;
    const z1 = cz + sz / 2;

    // Oil-stained slab, kerbed.
    this.sink.add('concreteFloor', boxAt(cx, base - 0.04, cz, sx + 2.4, 0.2, sz + 2.4), {
      cast: false,
    });
    this.sink.add('concreteKerb', boxAt(cx, base + 0.06, z1 + 1.2, sx + 2.4, 0.12, 0.22), {
      cast: false,
    });

    // Portal frames: columns and rafters.
    const bays = 4;
    const colHeight = sy;
    for (let i = 0; i <= bays; i++) {
      const px = x0 + (i * sx) / bays;
      for (const pz of [z0, z1]) {
        this.sink.add('steelPainted', boxAt(px, base + colHeight / 2, pz, 0.2, colHeight, 0.24));
        this.sink.add('concreteKerb', boxAt(px, base + 0.14, pz, 0.5, 0.28, 0.5), { cast: false });
      }
      // Rafter with a small apex.
      const apex = base + colHeight + 0.8;
      this.sink.add('steelPainted', bar(px, base + colHeight, z0, px, apex, cz, 0.16, 0.14));
      this.sink.add('steelPainted', bar(px, apex, cz, px, base + colHeight, z1, 0.16, 0.14));
      // Knee braces.
      this.sink.add('steelPainted', bar(px, base + colHeight - 1.1, z0, px, base + colHeight, z0 + 1.1, 0.1, 0.1));
      this.sink.add('steelPainted', bar(px, base + colHeight - 1.1, z1, px, base + colHeight, z1 - 1.1, 0.1, 0.1));
    }
    // Purlins.
    for (let i = 0; i <= 6; i++) {
      const f = i / 6;
      const pz = z0 + f * sz;
      const py = base + colHeight + 0.8 * (1 - Math.abs(f * 2 - 1));
      this.sink.add('steelGalvanised', boxAt(cx, py + 0.1, pz, sx, 0.12, 0.07), {
        surface: Surface.MetalThin,
        thickness: THICKNESS.sheet,
        cast: false,
      });
    }
    // Roof.
    const roof = corrugatedSheet(
      sx + 1.0,
      sz + 1.2,
      (u, v) =>
        base + colHeight + 0.98 * (1 - Math.abs(v * 2 - 1)) - 0.1 * Math.sin(u * Math.PI * bays),
      12,
    );
    roof.translate(cx, 0, cz);
    this.sink.add('roofCorrugated', roof, {
      surface: Surface.MetalThin,
      thickness: THICKNESS.corrugated,
    });
    // Back wall (north side) is sheeted; the other three sides stay open.
    this.sink.add(
      'roofCorrugated',
      corrugatedSheet(sx, colHeight, (u) => -0.06 * Math.sin(u * Math.PI * bays), 4)
        .rotateX(Math.PI / 2)
        .translate(cx, base + colHeight / 2, z0 - 0.14),
      { surface: Surface.MetalThin, thickness: THICKNESS.corrugated },
    );

    // Work bench along the back wall.
    const wbx = x0 + 5;
    this.sink.add('steelPainted', boxAt(wbx, base + 0.88, z0 + 0.6, 4.2, 0.08, 0.78));
    for (const ox of [-1.95, 0, 1.95]) {
      this.sink.add('steelDark', boxAt(wbx + ox, base + 0.44, z0 + 0.6, 0.08, 0.88, 0.7));
    }
    this.sink.add('woodPallet', boxAt(wbx, base + 0.5, z0 + 0.6, 4.0, 0.04, 0.66), { cast: false });
    // Pegboard and tools.
    this.sink.add('woodCrate', boxAt(wbx, base + 1.6, z0 + 0.18, 3.0, 1.2, 0.04));
    for (let i = 0; i < 6; i++) {
      this.sink.add(
        'steelDark',
        boxAt(wbx - 1.2 + i * 0.48, base + 1.5 + (i % 2) * 0.28, z0 + 0.24, 0.05, 0.34, 0.05),
        { cast: false },
      );
    }
    // Vice.
    this.sink.add('steelDark', boxAt(wbx + 1.8, base + 1.02, z0 + 0.75, 0.24, 0.2, 0.32));

    // Tyre stacks.
    const tyre = new THREE.TorusGeometry(0.36, 0.155, 5, 12);
    tyre.rotateX(Math.PI / 2);
    const tyreMats: THREE.Matrix4[] = [];
    const rng = this.rng.fork(0x7c31);
    for (let stack = 0; stack < 3; stack++) {
      const px = x1 - 2.2 - stack * 1.15;
      const pz = z1 - 1.4;
      const count = 3 + (stack % 2);
      for (let i = 0; i < count; i++) {
        _a.set(px + rng.spread(0.04), base + 0.16 + i * 0.31, pz + rng.spread(0.04));
        _q.setFromAxisAngle(UP, rng.range(0, Math.PI));
        _b.set(1, 1, 1);
        tyreMats.push(new THREE.Matrix4().compose(_a, _q, _b));
      }
    }
    this.instance('rubberTyre', tyre, tyreMats, 'motorPoolTyres');

    // Drum rack — two tiers of drums on a steel cradle.
    const drx = x0 + 1.9;
    const drz = z1 - 2.2;
    for (const oz of [-0.7, 0.7]) {
      for (const ox of [-1.5, 1.5]) {
        this.sink.add('steelPainted', boxAt(drx + ox, base + 0.55, drz + oz, 0.08, 1.1, 0.08));
      }
      this.sink.add('steelPainted', boxAt(drx, base + 0.56, drz + oz, 3.1, 0.09, 0.09));
      this.sink.add('steelPainted', boxAt(drx, base + 1.08, drz + oz, 3.1, 0.09, 0.09));
    }
    for (let i = 0; i < 4; i++) {
      const py = base + (i < 2 ? 0.86 : 1.38);
      const px = drx - 0.75 + (i % 2) * 1.5;
      const drum = cylinderAt(px, py, drz, 0.29, 0.29, 0.88, 12);
      drum.rotateX(Math.PI / 2);
      drum.translate(0, 0, 0);
      const oriented = cylinderAt(0, 0, 0, 0.29, 0.29, 0.88, 12);
      oriented.rotateZ(Math.PI / 2);
      oriented.translate(px, py, drz);
      drum.dispose();
      this.sink.add(i % 2 === 0 ? 'steelRusted' : 'steelPainted', oriented, {
        surface: Surface.MetalThin,
        thickness: THICKNESS.drum,
      });
      // Rolling hoops.
      for (const ox of [-0.24, 0.24]) {
        const hoop = new THREE.TorusGeometry(0.3, 0.022, 4, 12);
        hoop.rotateY(Math.PI / 2);
        hoop.translate(px + ox, py, drz);
        this.sink.add('steelRusted', hoop, {
          surface: Surface.MetalThin,
          thickness: THICKNESS.drum,
          cast: false,
        });
      }
    }
    // Drip tray and a jerrycan row.
    this.sink.add('steelRusted', boxAt(drx, base + 0.09, drz, 3.2, 0.1, 1.7), { cast: false });
    for (let i = 0; i < 4; i++) {
      this.sink.add(
        'steelPainted',
        boxAt(drx - 1.2 + i * 0.42, base + 0.32, drz + 1.5, 0.34, 0.46, 0.19),
      );
    }

    // Engine hoist skeleton — reads as a workshop from 400 m.
    const hx = cx + 2.5;
    const hz = cz + 2.0;
    this.sink.add('steelPainted', boxAt(hx, base + 0.1, hz, 0.14, 0.2, 2.6));
    this.sink.add('steelPainted', boxAt(hx, base + 1.2, hz - 1.1, 0.14, 2.2, 0.14));
    this.sink.add('steelPainted', bar(hx, base + 2.3, hz - 1.1, hx, base + 1.9, hz + 1.0, 0.13, 0.13));
    this.sink.add('steelDark', tube(hx, base + 1.92, hz + 0.95, hx, base + 1.2, hz + 0.95, 0.02, 5));

    this.buildEscapeVehicle(cx, cz, base);

    this.shelters.push(aabb(x0 - 0.5, base, z0 - 0.5, x1 + 0.5, base + colHeight + 1.1, z1 + 0.5));
  }

  /**
   * The HVT's escape vehicle. A plain utility pickup with a canvas tilt over
   * the bed — deliberately generic, no badging, no recognisable silhouette.
   * Returned as a named Object3D so the mission system can drive it.
   */
  private buildEscapeVehicle(px: number, pz: number, base: number): void {
    const group = new THREE.Group();
    group.name = 'escapeVehicle';
    const sink = new MergeSink();
    const owned: THREE.BufferGeometry[] = [];
    const colliders: ColliderEntry[] = [];

    const panel = { surface: Surface.MetalThin, thickness: THICKNESS.vehiclePanel } as const;
    const W = 1.94;
    const halfW = W / 2;

    // Chassis rails and cross members.
    for (const ox of [-0.62, 0.62]) {
      sink.add('steelDark', boxAt(ox, 0.56, 0, 0.11, 0.17, 4.5));
    }
    for (const oz of [-1.9, -0.4, 1.1, 2.2]) {
      sink.add('steelDark', boxAt(0, 0.56, oz, 1.35, 0.1, 0.1));
    }

    // Front: bumper, grille panel, bonnet.
    sink.add('steelRusted', boxAt(0, 0.62, -2.52, W - 0.06, 0.22, 0.14), panel);
    sink.add('steelPainted', boxAt(0, 1.02, -2.44, W - 0.14, 0.56, 0.1), panel);
    for (let i = 0; i < 6; i++) {
      sink.add('steelDark', boxAt(0, 0.84 + i * 0.07, -2.4, W - 0.3, 0.03, 0.06), { cast: false });
    }
    sink.add('steelPainted', boxAt(0, 1.3, -1.95, W - 0.08, 0.1, 1.05), panel);
    sink.add('steelPainted', boxAt(-halfW + 0.05, 1.02, -1.95, 0.1, 0.62, 1.05), panel);
    sink.add('steelPainted', boxAt(halfW - 0.05, 1.02, -1.95, 0.1, 0.62, 1.05), panel);
    // Headlights.
    for (const ox of [-0.68, 0.68]) {
      const l = cylinderAt(0, 0, 0, 0.15, 0.15, 0.08, 10);
      l.rotateX(Math.PI / 2);
      l.translate(ox, 1.03, -2.47);
      sink.add('glassWindow', l, { surface: Surface.Glass, thickness: THICKNESS.glass });
    }

    // Cab.
    sink.add('steelPainted', boxAt(0, 1.16, -0.62, W, 0.72, 1.62), panel);
    sink.add('steelPainted', boxAt(-halfW + 0.04, 1.78, -0.62, 0.08, 0.62, 1.62), panel);
    sink.add('steelPainted', boxAt(halfW - 0.04, 1.78, -0.62, 0.08, 0.62, 1.62), panel);
    sink.add('steelPainted', boxAt(0, 2.12, -0.62, W, 0.08, 1.62), panel);
    sink.add('steelPainted', boxAt(0, 1.78, 0.16, W, 0.62, 0.08), panel);
    // Windscreen, raked.
    const windscreen = new THREE.PlaneGeometry(W - 0.16, 0.78);
    windscreen.rotateX(-0.34);
    windscreen.translate(0, 1.8, -1.4);
    sink.add('glassDark', windscreen, {
      surface: Surface.Glass,
      thickness: THICKNESS.glass,
      cast: false,
    });
    // Side glass.
    for (const ox of [-halfW + 0.02, halfW - 0.02]) {
      const sg = new THREE.PlaneGeometry(1.4, 0.56);
      sg.rotateY(Math.PI / 2);
      sg.translate(ox, 1.8, -0.66);
      sink.add('glassDark', sg, { surface: Surface.Glass, thickness: THICKNESS.glass, cast: false });
    }
    // A-pillars and mirrors.
    for (const ox of [-halfW + 0.06, halfW - 0.06]) {
      sink.add('steelPainted', bar(ox, 1.5, -1.55, ox, 2.12, -1.2, 0.07, 0.07), panel);
      sink.add('steelDark', boxAt(ox * 1.16, 1.86, -1.32, 0.12, 0.2, 0.06));
      sink.add('steelDark', tube(ox, 1.82, -1.34, ox * 1.16, 1.86, -1.32, 0.02, 4));
    }
    // Snorkel-free simple exhaust and a mud flap.
    sink.add('steelDark', tube(0.5, 0.5, 1.0, 0.62, 0.42, 2.5, 0.045, 6));
    sink.add('rubberTyre', boxAt(0.75, 0.24, 2.45, 0.3, 0.34, 0.03), { cast: false });

    // Bed with dropside panels.
    sink.add('steelPainted', boxAt(0, 0.86, 1.42, W, 0.08, 2.3), panel);
    sink.add('steelPainted', boxAt(-halfW + 0.04, 1.14, 1.42, 0.08, 0.62, 2.3), panel);
    sink.add('steelPainted', boxAt(halfW - 0.04, 1.14, 1.42, 0.08, 0.62, 2.3), panel);
    sink.add('steelPainted', boxAt(0, 1.14, 2.55, W, 0.62, 0.08), panel);
    // Tilt hoops and canvas.
    for (const oz of [0.4, 1.1, 1.8, 2.5]) {
      const hoopPts: THREE.Vector3[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        const ang = Math.PI * t;
        hoopPts.push(new THREE.Vector3(-Math.cos(ang) * (halfW - 0.06), 1.42 + Math.sin(ang) * 0.62, oz));
      }
      for (let i = 0; i < hoopPts.length - 1; i++) {
        const p = hoopPts[i];
        const q = hoopPts[i + 1];
        sink.add('steelGalvanised', tube(p.x, p.y, p.z, q.x, q.y, q.z, 0.024, 4));
      }
    }
    const tilt = grid(10, 8, (u, v, out) => {
      const ang = Math.PI * u;
      const z = 0.4 + v * 2.1;
      const droop = 0.045 * Math.sin(Math.PI * ((z - 0.4) / 2.1)) * Math.sin(ang);
      out.set(
        -Math.cos(ang) * (halfW - 0.04),
        1.42 + Math.sin(ang) * 0.64 - droop,
        z,
      );
    });
    sink.add('canvasShade', tilt, {
      surface: Surface.Fabric,
      thickness: THICKNESS.canvas,
    });
    // Tail flap, rolled and tied.
    sink.add(
      'canvasShade',
      grid(8, 3, (u, v, out) => {
        const ang = Math.PI * u;
        out.set(-Math.cos(ang) * (halfW - 0.06), 1.42 + Math.sin(ang) * 0.6 - v * 0.42, 2.52 + v * 0.05);
      }),
      { surface: Surface.Fabric, thickness: THICKNESS.canvas, cast: false },
    );

    // Wheels: tyre plus a rim face.
    for (const [ox, oz] of [
      [-halfW + 0.16, -1.62],
      [halfW - 0.16, -1.62],
      [-halfW + 0.16, 1.58],
      [halfW - 0.16, 1.58],
    ] as const) {
      const tyre = new THREE.TorusGeometry(0.33, 0.135, 6, 14);
      tyre.rotateY(Math.PI / 2);
      tyre.translate(ox, 0.44, oz);
      sink.add('rubberTyre', tyre);
      const rim = cylinderAt(0, 0, 0, 0.2, 0.2, 0.14, 10);
      rim.rotateZ(Math.PI / 2);
      rim.translate(ox, 0.44, oz);
      sink.add('steelGalvanised', rim, panel);
      // Arch.
      const arch = new THREE.TorusGeometry(0.44, 0.05, 4, 10, Math.PI);
      arch.rotateY(Math.PI / 2);
      arch.translate(ox * 0.99, 0.44, oz);
      sink.add('steelPainted', arch, panel);
    }
    // Spare wheel flat in the bed.
    const spare = new THREE.TorusGeometry(0.33, 0.135, 5, 12);
    spare.rotateX(Math.PI / 2);
    spare.translate(-0.5, 1.02, 2.1);
    sink.add('rubberTyre', spare);

    sink.flush(this.mats, group, colliders, owned, 'vehicle');
    for (const g of owned) this.owned.push(g);
    for (const c of colliders) this.colliders.push(c);

    // Point it at the first leg of the escape route (toward [30, −62]).
    group.position.set(px, base, pz);
    group.rotation.y = Math.atan2(34, 16);
    group.updateMatrixWorld(true);
    this.root.add(group);
  }

  // =========================================================================
  // GUARD TOWERS
  // =========================================================================

  private buildTowers(): void {
    const deckPlanks: THREE.Matrix4[] = [];
    const stairTreads: THREE.Matrix4[] = [];
    const sandbags: THREE.Matrix4[] = [];

    const towerIds = ['towerNE', 'towerSE', 'towerNW', 'towerSW'] as const;
    for (let ti = 0; ti < towerIds.length; ti++) {
      const id = towerIds[ti];
      const s = this.def(id);
      const [cx, cz] = s.position;
      const [footprint, deckH] = s.size;
      const base = this.ground(cx, cz);
      const manned = id === 'towerNE' || id === 'towerSE';
      const rng = this.rng.fork(0x70_11 + ti * 977);

      const legBottom = footprint / 2;
      const legTop = footprint / 2 - 0.5;
      const deckY = base + deckH;

      // Splayed legs, braced.
      const corners: [number, number][] = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ];
      for (const [sxq, szq] of corners) {
        this.sink.add(
          'steelPainted',
          bar(
            cx + sxq * legBottom,
            base - EMBED,
            cz + szq * legBottom,
            cx + sxq * legTop,
            deckY,
            cz + szq * legTop,
            0.15,
            0.15,
          ),
        );
        // Pad footing.
        this.sink.add(
          'concreteKerb',
          boxAt(cx + sxq * legBottom, base + 0.12, cz + szq * legBottom, 0.6, 0.3, 0.6),
          { cast: false },
        );
      }
      // Horizontal belts and diagonals on each face.
      for (let level = 1; level <= 3; level++) {
        const f = level / 4;
        const y = base + deckH * f;
        const spread = legBottom + (legTop - legBottom) * f;
        for (let i = 0; i < 4; i++) {
          const a0 = corners[i];
          const a1 = corners[(i + 1) % 4];
          this.sink.add(
            'steelPainted',
            bar(
              cx + a0[0] * spread,
              y,
              cz + a0[1] * spread,
              cx + a1[0] * spread,
              y,
              cz + a1[1] * spread,
              0.08,
              0.08,
            ),
          );
          if (level < 3) {
            const yNext = base + deckH * ((level + 1) / 4);
            const spreadNext = legBottom + (legTop - legBottom) * ((level + 1) / 4);
            const flip = (i + level) % 2 === 0;
            const p0 = flip ? a0 : a1;
            const p1 = flip ? a1 : a0;
            this.sink.add(
              'steelPainted',
              bar(
                cx + p0[0] * spread,
                y,
                cz + p0[1] * spread,
                cx + p1[0] * spreadNext,
                yNext,
                cz + p1[1] * spreadNext,
                0.06,
                0.06,
              ),
            );
          }
        }
      }
      // Bottom belt.
      for (let i = 0; i < 4; i++) {
        const a0 = corners[i];
        const a1 = corners[(i + 1) % 4];
        this.sink.add(
          'steelPainted',
          bar(
            cx + a0[0] * legBottom,
            base + 0.35,
            cz + a0[1] * legBottom,
            cx + a1[0] * legBottom,
            base + 0.35,
            cz + a1[1] * legBottom,
            0.07,
            0.07,
          ),
        );
      }

      // Deck bearers.
      for (const oz of [-legTop, 0, legTop]) {
        this.sink.add(
          'steelPainted',
          boxAt(cx, deckY - 0.11, cz + oz, footprint + 0.5, 0.16, 0.14),
        );
      }
      // Plank deck. The unmanned towers are missing a plank.
      const plankCount = 15;
      const missing = manned ? -1 : 6;
      for (let i = 0; i < plankCount; i++) {
        if (i === missing) continue;
        const pz = cz - (footprint + 0.4) / 2 + ((i + 0.5) / plankCount) * (footprint + 0.4);
        _a.set(cx, deckY + rng.spread(0.006), pz);
        _q.setFromAxisAngle(FWD, rng.spread(0.012));
        _b.set(1, 1, 1);
        deckPlanks.push(new THREE.Matrix4().compose(_a, _q, _b));
      }

      // Ladder-stair up the inward face.
      const inwardX = cx > 0 ? -1 : 1;
      const stairX0 = cx + inwardX * (legBottom + 1.5);
      const stairX1 = cx + inwardX * (legTop + 0.15);
      for (const off of [-0.5, 0.5]) {
        this.sink.add(
          'steelPainted',
          bar(stairX0, base, cz + off, stairX1, deckY, cz + off, 0.06, 0.2),
        );
        this.sink.add(
          'steelGalvanised',
          tube(stairX0, base + 1.0, cz + off, stairX1, deckY + 1.0, cz + off, 0.024, 5),
        );
      }
      const steps = 16;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        _a.set(stairX0 + (stairX1 - stairX0) * t, base + deckH * t, cz);
        _q.setFromAxisAngle(UP, Math.PI / 2);
        _b.set(1, 1, 1);
        stairTreads.push(new THREE.Matrix4().compose(_a, _q, _b));
      }

      // Parapet: sandbags on three sides, plate on the fourth.
      const parapetH = manned ? 0.9 : 0.62;
      const courses = Math.max(2, Math.round(parapetH / 0.19));
      const sides: [number, number, number, number][] = [
        [-1, -1, 1, -1],
        [1, -1, 1, 1],
        [-1, 1, 1, 1],
      ];
      for (const [ax, az, bx, bz] of sides) {
        const p0x = cx + ax * (footprint / 2 + 0.15);
        const p0z = cz + az * (footprint / 2 + 0.15);
        const p1x = cx + bx * (footprint / 2 + 0.15);
        const p1z = cz + bz * (footprint / 2 + 0.15);
        const len = Math.hypot(p1x - p0x, p1z - p0z);
        const yaw = Math.atan2((p1x - p0x) / len, (p1z - p0z) / len) + Math.PI / 2;
        const n = Math.max(2, Math.round(len / 0.42));
        for (let c = 0; c < courses; c++) {
          if (!manned && c === courses - 1 && rng.chance(0.5)) continue;
          for (let i = 0; i < n; i++) {
            const f = (i + 0.5 + (c % 2) * 0.5) / n;
            if (f > 1) continue;
            const slump = manned ? 0 : rng.range(0, 0.09);
            _a.set(
              p0x + (p1x - p0x) * f,
              deckY + 0.1 + c * 0.185 - slump,
              p0z + (p1z - p0z) * f,
            );
            _q.setFromAxisAngle(UP, yaw + rng.spread(manned ? 0.08 : 0.3));
            _b.set(1, 1, 1);
            sandbags.push(new THREE.Matrix4().compose(_a, _q, _b));
          }
        }
      }
      // Steel plate on the fourth (inward) side, so the ladder side is shielded.
      this.sink.add(
        'steelRusted',
        boxAt(
          cx + inwardX * (footprint / 2 + 0.12),
          deckY + parapetH / 2 + 0.1,
          cz,
          0.04,
          parapetH,
          footprint + 0.3,
        ),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
      );

      // Roof on four posts.
      const roofY = deckY + 2.05;
      for (const [sxq, szq] of corners) {
        this.sink.add(
          'steelGalvanised',
          boxAt(cx + sxq * (legTop - 0.1), deckY + 1.05, cz + szq * (legTop - 0.1), 0.09, 2.0, 0.09),
        );
      }
      const roof = corrugatedSheet(
        footprint + 0.9,
        footprint + 0.9,
        (_u, v) => roofY + 0.22 * (1 - v) - (manned ? 0 : 0.06),
        4,
      );
      roof.translate(cx, 0, cz);
      this.sink.add('roofCorrugated', roof, {
        surface: Surface.MetalThin,
        thickness: THICKNESS.corrugated,
      });

      // Spotlight — only on the two manned towers. The dead ones have the
      // bracket still bolted on and nothing in it.
      const lx = cx + (cx > 0 ? -0.9 : 0.9);
      const lz = cz + (cz > 0 ? -0.9 : 0.9);
      this.sink.add('steelPainted', cylinderAt(lx, deckY + 0.55, lz, 0.05, 0.06, 1.1, 6));
      this.sink.add('steelPainted', boxAt(lx, deckY + 1.16, lz, 0.34, 0.06, 0.06));
      if (manned) {
        const housing = cylinderAt(0, 0, 0, 0.24, 0.26, 0.36, 12);
        housing.rotateZ(Math.PI / 2);
        housing.rotateY(cx > 0 ? -2.4 : 2.4);
        housing.translate(lx, deckY + 1.28, lz);
        this.sink.add('steelPainted', housing, {
          surface: Surface.MetalThin,
          thickness: THICKNESS.sheet,
        });
        const lens = cylinderAt(0, 0, 0, 0.22, 0.22, 0.03, 12);
        lens.rotateZ(Math.PI / 2);
        lens.rotateY(cx > 0 ? -2.4 : 2.4);
        lens.translate(
          lx + Math.sin(cx > 0 ? -2.4 : 2.4) * 0.19,
          deckY + 1.28,
          lz + Math.cos(cx > 0 ? -2.4 : 2.4) * 0.19,
        );
        projectUvs(lens);
        normalizeGeo(lens);
        const lensMesh = new THREE.Mesh(lens, this.lensMaterial);
        lensMesh.name = `${id}_spotlightLens`;
        lensMesh.renderOrder = RENDER_ORDER.Structures;
        this.root.add(lensMesh);
        this.owned.push(lens);
        this.sink.add('cableRubber', tube(lx, deckY + 1.1, lz, lx + 0.3, deckY + 0.02, lz + 0.3, 0.022, 4));
      }

      this.shelters.push(
        aabb(
          cx - footprint / 2 - 0.45,
          deckY,
          cz - footprint / 2 - 0.45,
          cx + footprint / 2 + 0.45,
          roofY + 0.3,
          cz + footprint / 2 + 0.45,
        ),
      );
    }

    const plank = new THREE.BoxGeometry(4.1, 0.055, 0.22);
    this.instance('woodPallet', plank, deckPlanks, 'towerDeckPlanks');
    const tread = new THREE.BoxGeometry(0.28, 0.045, 1.0);
    this.instance('steelGalvanised', tread, stairTreads, 'towerStairTreads', {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    const bag = new THREE.SphereGeometry(0.5, 7, 4);
    bag.scale(0.44, 0.12, 0.29);
    this.instance('canvasSandbag', bag, sandbags, 'towerSandbags', { surface: Surface.Sand });
  }

  // =========================================================================
  // COMMS MAST — the compound's landmark silhouette.
  // =========================================================================

  private buildMast(): void {
    const group = new THREE.Group();
    group.name = 'commsMast';
    const sink = new MergeSink();
    const owned: THREE.BufferGeometry[] = [];
    const colliders: ColliderEntry[] = [];

    const [mx, mz] = COMMS_MAST.position;
    const base = this.ground(mx, mz);
    const H = COMMS_MAST.height;
    const levels = 20;
    const halfAt = (t: number): number =>
      (COMMS_MAST.baseWidth + (COMMS_MAST.topWidth - COMMS_MAST.baseWidth) * t) / 2;

    // Concrete pad and pier blocks.
    sink.add('concreteFloor', boxAt(0, 0.12, 0, 4.6, 0.3, 4.6), { cast: false });
    const corners: [number, number][] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    for (const [sx, sz] of corners) {
      sink.add(
        'concreteKerb',
        boxAt(sx * halfAt(0), 0.36, sz * halfAt(0), 0.55, 0.72, 0.55),
      );
    }

    // Legs — tapered tube per level so the taper is continuous.
    for (const [sx, sz] of corners) {
      for (let i = 0; i < levels; i++) {
        const t0 = i / levels;
        const t1 = (i + 1) / levels;
        sink.add(
          'steelGalvanised',
          tube(
            sx * halfAt(t0),
            0.6 + t0 * (H - 0.6),
            sz * halfAt(t0),
            sx * halfAt(t1),
            0.6 + t1 * (H - 0.6),
            sz * halfAt(t1),
            0.075,
            6,
          ),
        );
      }
    }

    // Bracing as instanced bars: horizontal belts and alternating diagonals.
    const braceMats: THREE.Matrix4[] = [];
    const pushBrace = (
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number,
    ): void => {
      _a.set(bx - ax, by - ay, bz - az);
      const len = _a.length();
      if (len < 1e-4) return;
      _q.setFromUnitVectors(UP, _b.copy(_a).divideScalar(len));
      _a.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
      _b.set(1, len, 1);
      braceMats.push(new THREE.Matrix4().compose(_a, _q, _b));
    };
    for (let i = 0; i <= levels; i++) {
      const t = i / levels;
      const y = 0.6 + t * (H - 0.6);
      const h = halfAt(t);
      for (let c = 0; c < 4; c++) {
        const a0 = corners[c];
        const a1 = corners[(c + 1) % 4];
        pushBrace(a0[0] * h, y, a0[1] * h, a1[0] * h, y, a1[1] * h);
      }
      if (i < levels) {
        const t1 = (i + 1) / levels;
        const y1 = 0.6 + t1 * (H - 0.6);
        const h1 = halfAt(t1);
        for (let c = 0; c < 4; c++) {
          const a0 = corners[c];
          const a1 = corners[(c + 1) % 4];
          const flip = (i + c) % 2 === 0;
          const p = flip ? a0 : a1;
          const q = flip ? a1 : a0;
          pushBrace(p[0] * h, y, p[1] * h, q[0] * h1, y1, q[1] * h1);
        }
      }
    }
    const braceGeo = new THREE.CylinderGeometry(0.032, 0.032, 1, 4, 1, false);
    projectUvs(braceGeo);
    normalizeGeo(braceGeo);
    const braceMesh = new THREE.InstancedMesh(
      braceGeo,
      this.mats.get('steelGalvanised'),
      braceMats.length,
    );
    for (let i = 0; i < braceMats.length; i++) braceMesh.setMatrixAt(i, braceMats[i]);
    braceMesh.instanceMatrix.needsUpdate = true;
    braceMesh.name = 'commsMastBracing';
    braceMesh.castShadow = true;
    braceMesh.receiveShadow = true;
    braceMesh.renderOrder = RENDER_ORDER.Structures;
    braceMesh.computeBoundingSphere();
    group.add(braceMesh);
    this.owned.push(braceGeo);
    colliders.push({ object: braceMesh, surface: this.mats.surfaceOf('steelGalvanised') });

    // Climbing ladder with a safety hoop cage on one face.
    const ladderX = halfAt(0.5) * 0.0;
    for (const off of [-0.2, 0.2]) {
      sink.add('steelGalvanised', tube(ladderX + off, 0.7, -halfAt(0) + 0.2, ladderX + off, H - 1.2, -halfAt(1) + 0.1, 0.026, 5));
    }
    for (let i = 0; i < 44; i++) {
      const t = (i + 1) / 46;
      const y = 0.7 + t * (H - 2.0);
      const z = -halfAt(0) + 0.2 + t * (halfAt(0) - halfAt(1) + (-0.1));
      sink.add('steelGalvanised', tube(ladderX - 0.2, y, z, ladderX + 0.2, y, z, 0.016, 4), {
        cast: false,
      });
    }

    // Guy wires to three anchor blocks.
    const anchorRadius = 19;
    const attachHeights = [11.5, 21.5, 28.5];
    for (let a = 0; a < 3; a++) {
      const ang = (a / 3) * Math.PI * 2 + 0.5;
      const ax = Math.cos(ang) * anchorRadius;
      const az = Math.sin(ang) * anchorRadius;
      const ay = this.ground(mx + ax, mz + az) - base;
      sink.add('concreteKerb', boxAt(ax, ay + 0.28, az, 1.5, 0.7, 1.5, ang));
      sink.add('steelRusted', boxAt(ax, ay + 0.78, az, 0.12, 0.42, 0.12, ang));
      for (const h of attachHeights) {
        const t = (h - 0.6) / (H - 0.6);
        const hw = halfAt(t);
        const dirX = Math.cos(ang);
        const dirZ = Math.sin(ang);
        sink.add(
          'razorWire',
          tube(ax, ay + 0.82, az, dirX * hw, h, dirZ * hw, 0.021, 4, false),
          { surface: Surface.MetalThin, thickness: THICKNESS.wire, receive: false },
        );
      }
    }

    // Dishes at the layout heights, plus a panel antenna array.
    const dishProfile: THREE.Vector2[] = [];
    for (let i = 0; i <= 7; i++) {
      const r = (i / 7) * 0.85;
      dishProfile.push(new THREE.Vector2(r, (r * r) / 1.9));
    }
    COMMS_MAST.dishHeights.forEach((h, i) => {
      const t = (h - 0.6) / (H - 0.6);
      const hw = halfAt(t);
      const ang = -2.2 + i * 1.35;
      const dirX = Math.sin(ang);
      const dirZ = Math.cos(ang);
      const scale = i === 1 ? 1.25 : 0.9;
      const dish = lathe(dishProfile, 16);
      dish.scale(scale, scale, scale);
      dish.rotateX(Math.PI / 2 - 0.06);
      dish.rotateY(ang);
      dish.translate(dirX * (hw + 0.9), h, dirZ * (hw + 0.9));
      sink.add('aluminium', dish, { surface: Surface.MetalThin, thickness: THICKNESS.sheet });
      sink.add(
        'steelGalvanised',
        tube(dirX * hw, h, dirZ * hw, dirX * (hw + 0.95), h, dirZ * (hw + 0.95), 0.05, 6),
      );
      sink.add(
        'steelDark',
        tube(
          dirX * (hw + 0.9),
          h,
          dirZ * (hw + 0.9),
          dirX * (hw + 0.9 + scale * 0.55),
          h + 0.06,
          dirZ * (hw + 0.9 + scale * 0.55),
          0.028,
          5,
        ),
      );
      // Feed waveguide down the leg.
      sink.add(
        'cableRubber',
        tube(dirX * hw, h - 0.05, dirZ * hw, dirX * halfAt(0) * 0.9, 0.8, dirZ * halfAt(0) * 0.9, 0.026, 4),
        { cast: false },
      );
    });
    // Panel antennas near the top.
    for (let i = 0; i < 3; i++) {
      const ang = (i / 3) * Math.PI * 2;
      const t = (26.5 - 0.6) / (H - 0.6);
      const hw = halfAt(t) + 0.35;
      sink.add(
        'aluminium',
        boxAt(Math.sin(ang) * hw, 26.5, Math.cos(ang) * hw, 0.22, 1.3, 0.1, ang),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
      );
    }

    // Whip antenna and the aircraft warning light.
    sink.add('steelDark', tube(0, H, 0, 0, H + 3.4, 0, 0.022, 4));
    sink.add('steelDark', tube(0, H - 0.2, 0, 0, H + 0.4, 0, 0.05, 6));
    const beacon = new THREE.SphereGeometry(0.19, 8, 6);
    beacon.translate(0, H + 0.62, 0);
    projectUvs(beacon);
    normalizeGeo(beacon);
    const beaconMesh = new THREE.Mesh(beacon, this.beaconMaterial);
    beaconMesh.name = 'commsMastBeacon';
    beaconMesh.renderOrder = RENDER_ORDER.Structures;
    // frameUpdate flashes this one mesh, so it must survive the static merge
    // as an object in its own right.
    beaconMesh.userData.noStaticMerge = true;
    group.add(beaconMesh);
    this.owned.push(beacon);
    this.warningLight = beaconMesh;

    sink.flush(this.mats, group, colliders, owned, 'mast');
    for (const g of owned) this.owned.push(g);
    for (const c of colliders) this.colliders.push(c);

    group.position.set(mx, base, mz);
    group.updateMatrixWorld(true);
    this.root.add(group);
  }

  // =========================================================================
  // SMALL BUILDINGS
  // =========================================================================

  private buildStore(): void {
    const s = this.def('store');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);
    this.simpleBlock(cx, cz, sx, sy, sz, base, 'blockUnpainted', {
      north: storeNorthOpenings(base),
      south: storeSouthOpenings(base),
      roof: 'corrugated',
      roofPitch: 0.5,
      name: 'store',
    });
    // Roller-shutter doors on the south face.
    this.sink.add('steelRusted', boxAt(cx, base + 1.28, cz + sz / 2 + 0.09, 3.0, 2.46, 0.05), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    for (let i = 0; i < 12; i++) {
      this.sink.add(
        'steelRusted',
        boxAt(cx, base + 0.12 + i * 0.2, cz + sz / 2 + 0.12, 3.0, 0.06, 0.03),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
      );
    }
    // Pallets and a crate stack against the west gable.
    this.sink.add('woodPallet', boxAt(cx - sx / 2 - 1.0, base + 0.08, cz + 1.2, 1.2, 0.14, 1.0));
    this.sink.add('woodCrate', boxAt(cx - sx / 2 - 1.0, base + 0.52, cz + 1.2, 1.1, 0.75, 0.9));
    this.sink.add('woodCrate', boxAt(cx - sx / 2 - 1.0, base + 1.2, cz + 1.15, 0.9, 0.6, 0.8));
    this.sink.add(
      'tarpBlue',
      grid(4, 4, (u, v, out) => {
        out.set(
          cx - sx / 2 - 1.0 + (u - 0.5) * 1.5,
          base + 1.56 - Math.max(0, v - 0.45) * 1.9 - 0.06 * Math.sin(u * 3.1),
          cz + 1.15 + (v - 0.5) * 1.5,
        );
      }),
      { surface: Surface.Fabric, thickness: THICKNESS.canvas },
    );
  }

  private buildAblution(): void {
    const s = this.def('ablution');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);
    this.simpleBlock(cx, cz, sx, sy, sz, base, 'blockUnpainted', {
      south: ablutionSouthOpenings(base),
      west: ablutionWestOpenings(base),
      roof: 'flat',
      name: 'ablution',
    });
    // Roof tank and vent stacks.
    this.sink.add('steelRusted', boxAt(cx - 1.6, base + sy + 0.2, cz, 1.6, 0.12, 1.6));
    this.sink.add('tarpBlue', cylinderAt(cx - 1.6, base + sy + 0.8, cz, 0.7, 0.7, 1.1, 12), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    for (const ox of [1.6, 2.4]) {
      this.sink.add('cableRubber', cylinderAt(cx + ox, base + sy + 0.45, cz + 1.2, 0.05, 0.05, 0.9, 6));
    }
    // Wash trough, BESIDE the west door rather than across it.
    //
    // It used to sit on the door centreline (z = cz, 2.4 m long) with its three
    // taps at cz ±0.8, which parked a 0.84 m concrete kerb and a row of pipes
    // squarely in the 1.2 m opening. The doorway itself was cut clean, so no
    // facade audit could see it — only walking a capsule at it finds this, and
    // tools/doorcheck.ts classifies it as APPROACH BLOCKED rather than a clash
    // for exactly that reason: nothing is drawn ACROSS the hole, something is
    // parked IN FRONT of it.
    //
    // Shifted north by half the door width plus half the trough, so the trough
    // ends where the reveal begins and the fitting still reads as belonging to
    // the door it serves.
    const troughLength = 1.8;
    const troughZ = cz + ABLUTION_DOOR_HALF + troughLength / 2 + 0.12;
    this.sink.add(
      'concreteKerb',
      boxAt(cx - sx / 2 - 1.2, base + 0.42, troughZ, 0.6, 0.84, troughLength),
    );
    for (let i = 0; i < 3; i++) {
      const tapZ = troughZ - 0.6 + i * 0.6;
      this.sink.add(
        'steelGalvanised',
        tube(
          cx - sx / 2 - 0.4,
          base + 1.25,
          tapZ,
          cx - sx / 2 - 1.0,
          base + 1.05,
          tapZ,
          0.02,
          5,
        ),
      );
    }
  }

  private buildGeneratorHut(): void {
    const s = this.def('generator');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);

    const group = new THREE.Group();
    group.name = 'generatorHut';
    const sink = new MergeSink();
    const owned: THREE.BufferGeometry[] = [];
    const colliders: ColliderEntry[] = [];

    // Plinth, walls, flat roof.
    sink.add('concreteFloor', boxAt(cx, base + 0.1, cz, sx + 0.9, 0.34, sz + 0.9), { cast: false });
    for (const [fx, fz, nx, nz, len] of [
      [cx, cz + sz / 2, 0, 1, sx],
      [cx, cz - sz / 2, 0, -1, sx],
      [cx + sx / 2, cz, 1, 0, sz - 0.44],
      [cx - sx / 2, cz, -1, 0, sz - 0.44],
    ] as const) {
      const openings: Opening[] = nz === 1 ? generatorSouthOpenings(base) : [];
      buildFacade(sink, {
        key: 'blockUnpainted',
        cx: fx,
        cz: fz,
        nx,
        nz,
        length: len,
        yBase: base + 0.24,
        yTop: base + sy,
        thickness: 0.22,
        openings,
      });
    }
    sink.add('roofConcrete', boxAt(cx, base + sy + 0.09, cz, sx + 0.4, 0.18, sz + 0.4));
    // Louvred vents on the east gable — the heat has to go somewhere.
    for (let i = 0; i < 7; i++) {
      sink.add(
        'aluminium',
        boxAt(cx + sx / 2 + 0.06, base + 1.3 + i * 0.16, cz, 0.05, 0.12, sz - 1.2, 0, 0.3),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
      );
    }
    // Steel door in the south face.
    sink.add('steelPainted', boxAt(cx, base + 1.3, cz + sz / 2 + 0.13, 1.6, 2.1, 0.06), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    // Exhaust stack with a rain cap.
    sink.add('steelRusted', tube(cx - 1.6, base + sy, cz - 1.2, cx - 1.6, base + sy + 2.6, cz - 1.2, 0.13, 8));
    sink.add('steelRusted', cylinderAt(cx - 1.6, base + sy + 2.74, cz - 1.2, 0.22, 0.15, 0.14, 8), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    for (const [bx, bz] of [
      [-0.4, 0],
      [0, -0.4],
    ] as const) {
      sink.add(
        'steelRusted',
        bar(cx - 1.6, base + sy + 1.9, cz - 1.2, cx - 1.6 + bx, base + sy + 1.2, cz - 1.2 + bz, 0.04, 0.04),
      );
    }
    // Day tank on a bund, and the cable trench cover running toward the yard.
    sink.add('steelPainted', boxAt(cx + sx / 2 + 1.3, base + 0.9, cz + 1.0, 1.1, 1.3, 0.9));
    sink.add('concreteKerb', boxAt(cx + sx / 2 + 1.3, base + 0.28, cz + 1.0, 1.7, 0.3, 1.5), {
      cast: false,
    });
    sink.add('cableRubber', tube(cx + sx / 2 + 1.3, base + 1.2, cz + 1.0, cx + sx / 2 + 0.1, base + 0.9, cz + 0.4, 0.035, 5));
    for (let i = 0; i < 6; i++) {
      sink.add(
        'concreteKerb',
        boxAt(cx + 1.0 + i * 1.4, base + 0.06, cz + sz / 2 + 1.4, 1.3, 0.12, 0.7),
        { cast: false },
      );
    }

    sink.flush(this.mats, group, colliders, owned, 'generator');
    for (const g of owned) this.owned.push(g);
    for (const c of colliders) this.colliders.push(c);
    this.root.add(group);

    this.shelters.push(
      aabb(cx - sx / 2, base, cz - sz / 2, cx + sx / 2, base + sy, cz + sz / 2),
    );
  }

  private buildCommsShelter(): void {
    const s = this.def('commsShelter');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const base = this.ground(cx, cz);

    // Container-style steel shelter on a low plinth.
    this.sink.add('concreteFloor', boxAt(cx, base + 0.16, cz, sx + 0.8, 0.4, sz + 0.8), {
      cast: false,
    });
    this.sink.add('steelPainted', boxAt(cx, base + 0.36 + sy / 2, cz, sx, sy, sz));
    // Ribbed side panels.
    for (let i = 0; i < 10; i++) {
      const px = cx - sx / 2 + 0.35 + (i * (sx - 0.7)) / 9;
      for (const oz of [-sz / 2 - 0.03, sz / 2 + 0.03]) {
        this.sink.add('steelPainted', boxAt(px, base + 0.36 + sy / 2, cz + oz, 0.1, sy - 0.2, 0.06), {
          cast: false,
        });
      }
    }
    // Roof with a slight fall and a drip edge.
    this.sink.add('roofFelt', boxAt(cx, base + 0.36 + sy + 0.05, cz, sx + 0.24, 0.1, sz + 0.24));
    // Door and step.
    this.sink.add('steelDark', boxAt(cx + 1.4, base + 1.4, cz + sz / 2 + 0.05, 0.95, 2.05, 0.06), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    this.sink.add('steelGalvanised', boxAt(cx + 1.4, base + 0.24, cz + sz / 2 + 0.55, 1.2, 0.08, 0.9));
    // Wall AC and its condensate stain, plus cable entry gland plate.
    this.sink.add('aluminium', boxAt(cx - 1.6, base + 2.3, cz + sz / 2 + 0.32, 0.9, 0.6, 0.6), {
      surface: Surface.MetalThin,
      thickness: THICKNESS.sheet,
    });
    this.sink.add('steelGalvanised', boxAt(cx - 2.4, base + 1.9, cz + sz / 2 + 0.08, 0.5, 0.5, 0.05));
    for (const off of [-0.14, 0, 0.14]) {
      this.sink.add(
        'cableRubber',
        tube(cx - 2.4 + off, base + 1.7, cz + sz / 2 + 0.09, cx - 2.4 + off, base + 0.4, cz + sz / 2 + 0.5, 0.028, 4),
      );
    }
    this.shelters.push(
      aabb(cx - sx / 2, base + 0.36, cz - sz / 2, cx + sx / 2, base + 0.36 + sy, cz + sz / 2),
    );
  }

  /** Shared block-building shell for the smaller structures. */
  private simpleBlock(
    cx: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    base: number,
    key: MaterialKey,
    opts: {
      north?: readonly Opening[];
      south?: readonly Opening[];
      east?: readonly Opening[];
      west?: readonly Opening[];
      roof: 'flat' | 'corrugated';
      roofPitch?: number;
      name: string;
    },
  ): void {
    const t = SIMPLE_BLOCK_T;
    buildFacade(this.sink, {
      key,
      cx,
      cz: cz + sz / 2,
      nx: 0,
      nz: 1,
      length: sx,
      yBase: base - EMBED,
      yTop: base + sy,
      thickness: t,
      openings: opts.south,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key,
      cx,
      cz: cz - sz / 2,
      nx: 0,
      nz: -1,
      length: sx,
      yBase: base - EMBED,
      yTop: base + sy,
      thickness: t,
      openings: opts.north,
      trim: 'plasterTrim',
    });
    buildFacade(this.sink, {
      key,
      cx: cx + sx / 2,
      cz,
      nx: 1,
      nz: 0,
      length: sz - t * 2,
      yBase: base - EMBED,
      yTop: base + sy,
      thickness: t,
      openings: opts.east,
    });
    buildFacade(this.sink, {
      key,
      cx: cx - sx / 2,
      cz,
      nx: -1,
      nz: 0,
      length: sz - t * 2,
      yBase: base - EMBED,
      yTop: base + sy,
      thickness: t,
      openings: opts.west,
    });
    this.sink.add('concreteFloor', boxAt(cx, base - 0.05, cz, sx + 0.6, 0.22, sz + 0.6), {
      cast: false,
    });
    if (opts.roof === 'flat') {
      this.sink.add('roofConcrete', boxAt(cx, base + sy + 0.1, cz, sx + 0.3, 0.2, sz + 0.3));
      this.sink.add('plasterTrim', boxAt(cx, base + sy + 0.24, cz + sz / 2 + 0.1, sx + 0.5, 0.16, 0.16));
    } else {
      const pitch = opts.roofPitch ?? 0.4;
      const roof = corrugatedSheet(
        sx + 0.9,
        sz + 0.8,
        (u, v) => base + sy + 0.12 + v * pitch - 0.05 * Math.sin(u * Math.PI * 5),
        6,
      );
      roof.translate(cx, 0, cz);
      this.sink.add('roofCorrugated', roof, {
        surface: Surface.MetalThin,
        thickness: THICKNESS.corrugated,
      });
      // Ceiling so the interior stays dark.
      this.sink.add(key, boxAt(cx, base + sy - 0.08, cz, sx - 0.4, 0.12, sz - 0.4));
    }
    this.shelters.push(aabb(cx - sx / 2, base, cz - sz / 2, cx + sx / 2, base + sy, cz + sz / 2));
  }

  // =========================================================================
  // FUEL TANKS
  // =========================================================================

  private buildFuelTanks(): void {
    const rungMats: THREE.Matrix4[] = [];
    const tanks = [this.def('fuelA'), this.def('fuelB')];

    // Bund wall around the pair.
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const t of tanks) {
      minX = Math.min(minX, t.position[0] - t.size[0] / 2 - 2.6);
      maxX = Math.max(maxX, t.position[0] + t.size[0] / 2 + 2.6);
      minZ = Math.min(minZ, t.position[1] - t.size[2] / 2 - 2.6);
      maxZ = Math.max(maxZ, t.position[1] + t.size[2] / 2 + 2.6);
    }
    const bx = (minX + maxX) / 2;
    const bz = (minZ + maxZ) / 2;
    const bw = maxX - minX;
    const bd = maxZ - minZ;
    const by = this.ground(bx, bz);
    this.sink.add('concreteFloor', boxAt(bx, by + 0.04, bz, bw, 0.2, bd), { cast: false });
    for (const [wx, wz, ww, wd] of [
      [bx, bz - bd / 2, bw, 0.3],
      [bx, bz + bd / 2, bw, 0.3],
      [bx - bw / 2, bz, 0.3, bd],
      [bx + bw / 2, bz, 0.3, bd],
    ] as const) {
      this.sink.add('concreteWall', boxAt(wx, by + 0.55, wz, ww, 1.1, wd));
      this.sink.add('concreteKerb', boxAt(wx, by + 1.14, wz, ww + 0.08, 0.08, wd + 0.08));
    }

    for (let ti = 0; ti < tanks.length; ti++) {
      const t = tanks[ti];
      const [cx, cz] = t.position;
      const [dia, height] = t.size;
      const r = dia / 2;
      const base = this.ground(cx, cz);
      const shellBottom = base + 0.55;
      const shellTop = shellBottom + height - 0.9;

      // Saddle ring and shell.
      this.sink.add('concreteKerb', cylinderAt(cx, base + 0.28, cz, r + 0.25, r + 0.35, 0.56, 20), {
        cast: false,
      });
      this.sink.add(
        'steelPainted',
        cylinderAt(cx, (shellBottom + shellTop) / 2, cz, r, r, shellTop - shellBottom, 22, true),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
      );
      // Domed roof and a floor plate.
      this.sink.add(
        'steelPainted',
        lathe(
          [
            new THREE.Vector2(r, 0),
            new THREE.Vector2(r * 0.96, 0.16),
            new THREE.Vector2(r * 0.7, 0.42),
            new THREE.Vector2(0, 0.58),
          ],
          22,
        ).translate(cx, shellTop, cz),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
      );
      this.sink.add('steelRusted', cylinderAt(cx, shellBottom + 0.01, cz, r, r, 0.02, 20), {
        cast: false,
      });
      // Weld strakes — horizontal bands the low sun picks out.
      for (let i = 1; i < 4; i++) {
        const y = shellBottom + ((shellTop - shellBottom) * i) / 4;
        const band = new THREE.TorusGeometry(r + 0.005, 0.022, 4, 24);
        band.rotateX(Math.PI / 2);
        band.translate(cx, y, cz);
        this.sink.add('steelRusted', band, {
          surface: Surface.MetalThin,
          thickness: THICKNESS.sheet,
          cast: false,
        });
      }

      // External cage ladder on the outward side.
      const lang = ti === 0 ? Math.PI * 0.75 : Math.PI * 1.15;
      const lx = cx + Math.cos(lang) * (r + 0.35);
      const lz = cz + Math.sin(lang) * (r + 0.35);
      for (const off of [-0.24, 0.24]) {
        const ox = Math.cos(lang + Math.PI / 2) * off;
        const oz = Math.sin(lang + Math.PI / 2) * off;
        this.sink.add(
          'steelGalvanised',
          tube(lx + ox, base + 0.2, lz + oz, lx + ox, shellTop + 0.6, lz + oz, 0.026, 5),
        );
      }
      const rungs = Math.max(6, Math.round((shellTop - base) / 0.3));
      for (let i = 1; i < rungs; i++) {
        const y = base + 0.3 + ((shellTop - base) * i) / rungs;
        _a.set(lx, y, lz);
        _q.setFromAxisAngle(UP, lang);
        _b.set(1, 1, 1);
        rungMats.push(new THREE.Matrix4().compose(_a, _q, _b));
        // Cage hoops every fourth rung.
        if (i % 4 === 0 && y > base + 2.4) {
          const hoop = new THREE.TorusGeometry(0.38, 0.016, 3, 10, Math.PI * 1.35);
          hoop.rotateX(Math.PI / 2);
          hoop.rotateY(-lang + Math.PI * 0.32);
          hoop.translate(lx, y, lz);
          this.sink.add('steelGalvanised', hoop, {
            surface: Surface.MetalThin,
            thickness: THICKNESS.wire,
            cast: false,
          });
        }
      }
      // Top platform and rail.
      this.sink.add(
        'steelGalvanised',
        boxAt(lx, shellTop + 0.62, lz, 1.0, 0.05, 1.0, lang),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet },
      );
      this.sink.add(
        'steelGalvanised',
        tube(lx - 0.5, shellTop + 1.6, lz, lx + 0.5, shellTop + 1.6, lz, 0.022, 4),
      );

      // Pipework: a fill line down to the manifold and a vent on the crown.
      const px = cx + Math.cos(lang + Math.PI) * (r + 0.1);
      const pz = cz + Math.sin(lang + Math.PI) * (r + 0.1);
      this.sink.add('steelRusted', tube(px, shellBottom + 0.4, pz, px, base + 0.7, pz, 0.09, 8));
      this.sink.add('steelRusted', tube(px, base + 0.7, pz, bx, base + 0.7, bz + bd / 2 + 1.4, 0.09, 8));
      this.sink.add('steelRusted', cylinderAt(px, shellBottom + 0.55, pz, 0.14, 0.14, 0.18, 8));
      this.sink.add('steelDark', boxAt(px, shellBottom + 0.75, pz, 0.2, 0.24, 0.2));
      this.sink.add('steelGalvanised', tube(cx, shellTop + 0.58, cz, cx, shellTop + 1.5, cz, 0.05, 6));
      this.sink.add('steelGalvanised', cylinderAt(cx, shellTop + 1.58, cz, 0.13, 0.09, 0.12, 8));
      // Warning placard.
      this.sink.add(
        'steelPainted',
        boxAt(
          cx + Math.cos(lang + 2.4) * (r + 0.03),
          shellBottom + 1.5,
          cz + Math.sin(lang + 2.4) * (r + 0.03),
          0.7,
          0.5,
          0.03,
          -lang - 2.4 + Math.PI / 2,
        ),
        { surface: Surface.MetalThin, thickness: THICKNESS.sheet, cast: false },
      );
    }

    const rung = new THREE.CylinderGeometry(0.016, 0.016, 0.48, 4);
    rung.rotateX(Math.PI / 2);
    this.instance('steelGalvanised', rung, rungMats, 'fuelLadderRungs', {
      surface: Surface.MetalThin,
      thickness: THICKNESS.wire,
      cast: false,
    });
  }

  // =========================================================================
  // COURTYARD SHADE CANOPY
  // =========================================================================

  private buildCanopy(): void {
    const s = this.def('canopy');
    const [cx, cz] = s.position;
    const [sx, sy, sz] = s.size;
    const yaw = s.yaw;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const base = this.ground(cx, cz);
    const rng = this.rng.fork(0xca09);

    /** Local (u,v) in the canopy plane → world. */
    const toWorld = (u: number, v: number, out: THREE.Vector3, y: number): void => {
      const lx = u * sx;
      const lz = v * sz;
      out.set(cx + lx * cosY + lz * sinY, y, cz - lx * sinY + lz * cosY);
    };

    // Poles: 3 x 2 grid, leaning very slightly because nothing here is plumb.
    const poleUs = [-0.5, 0, 0.5];
    const poleVs = [-0.5, 0.5];
    const cornerHeight = sy;
    for (const u of poleUs) {
      for (const v of poleVs) {
        toWorld(u, v, _a, 0);
        const px = _a.x;
        const pz = _a.z;
        const gy = this.ground(px, pz);
        const lean = rng.spread(0.03);
        const topX = px + Math.sin(lean) * cornerHeight;
        const topZ = pz + Math.cos(lean * 1.7) * 0.001;
        this.sink.add('steelGalvanised', tube(px, gy - 0.2, pz, topX, gy + cornerHeight, topZ, 0.055, 7));
        this.sink.add('concreteKerb', boxAt(px, gy + 0.08, pz, 0.5, 0.22, 0.5), { cast: false });
        // Guy rope to a peg.
        const pegX = px + (u === 0 ? 0 : Math.sign(u) * 2.2);
        const pegZ = pz + Math.sign(v) * 2.2;
        if (u !== 0) {
          this.sink.add(
            'rope',
            tube(topX, gy + cornerHeight - 0.1, topZ, pegX, this.ground(pegX, pegZ) + 0.05, pegZ, 0.014, 4),
            { cast: false },
          );
          this.sink.add(
            'steelRusted',
            tube(pegX, this.ground(pegX, pegZ) - 0.2, pegZ, pegX, this.ground(pegX, pegZ) + 0.22, pegZ, 0.02, 4),
          );
        }
      }
    }

    // Ridge cables between the pole tops give the fabric something to hang from.
    for (const v of poleVs) {
      toWorld(-0.5, v, _a, 0);
      toWorld(0.5, v, _b, 0);
      this.sink.add(
        'rope',
        tube(_a.x, base + cornerHeight - 0.06, _a.z, _b.x, base + cornerHeight - 0.06, _b.z, 0.012, 4),
        { cast: false },
      );
    }

    // The fabric itself: catenary sag in both directions, plus sun-rot holes
    // along the west edge where the afternoon sun has been hitting it for years.
    const nu = 26;
    const nv = 18;
    const sagAt = (u: number, v: number): number => {
      // Two-way catenary, deepest between the poles.
      const su = Math.cos(Math.PI * u * 2) * 0.5 + 0.5;
      const sv = Math.cos(Math.PI * v) * 0.5 + 0.5;
      return -(0.42 * (1 - su) + 0.3 * (1 - sv));
    };
    const rot = (i: number, j: number): boolean => {
      const u = i / nu;
      const v = j / nv;
      const n = valueNoise2(u * 7.5, v * 5.5, 3311);
      // Only the west third rots through.
      return u < 0.3 && n > 0.62 - (0.3 - u) * 0.55;
    };
    const top = grid(
      nu,
      nv,
      (u, v, out) => {
        toWorld(u - 0.5, v - 0.5, out, base + cornerHeight + sagAt(u - 0.5, v - 0.5));
      },
      rot,
    );
    const under = flipGeo(
      grid(
        nu,
        nv,
        (u, v, out) => {
          toWorld(u - 0.5, v - 0.5, out, base + cornerHeight + sagAt(u - 0.5, v - 0.5) - 0.018);
        },
        rot,
      ),
    );
    this.sink.add('canvasShade', top, {
      surface: Surface.Fabric,
      thickness: THICKNESS.canvas,
    });
    this.sink.add('canvasShade', under, {
      surface: Surface.Fabric,
      thickness: THICKNESS.canvas,
      cast: false,
    });
    // Frayed edge rope sewn into the perimeter.
    for (const v of [-0.5, 0.5]) {
      const edge = grid(nu, 1, (u, w, out) => {
        toWorld(u - 0.5, v, out, base + cornerHeight + sagAt(u - 0.5, v) - w * 0.03);
      });
      this.sink.add('rope', edge, { cast: false });
    }

    // The map table the HVT stops at — layout POINTS_OF_INTEREST.mapTable.
    const tx = cx;
    const tz = cz;
    const ty = this.ground(tx, tz);
    this.sink.add('woodPallet', boxAt(tx, ty + 0.78, tz, 2.2, 0.06, 1.2, yaw));
    for (const [ox, oz] of [
      [-1.0, -0.5],
      [1.0, -0.5],
      [-1.0, 0.5],
      [1.0, 0.5],
    ] as const) {
      const wx = tx + ox * cosY + oz * sinY;
      const wz = tz - ox * sinY + oz * cosY;
      this.sink.add('steelDark', boxAt(wx, ty + 0.38, wz, 0.06, 0.76, 0.06));
    }
    // Map, weighted down at the corners.
    this.sink.add('plasterTrim', boxAt(tx, ty + 0.815, tz, 1.5, 0.008, 0.95, yaw), { cast: false });
    for (const [ox, oz] of [
      [-0.68, -0.42],
      [0.68, 0.42],
    ] as const) {
      const wx = tx + ox * cosY + oz * sinY;
      const wz = tz - ox * sinY + oz * cosY;
      this.sink.add('steelDark', cylinderAt(wx, ty + 0.85, wz, 0.05, 0.05, 0.06, 6), { cast: false });
    }
    // Folding chairs.
    for (let i = 0; i < 3; i++) {
      const ang = yaw + 1.1 + i * 1.9;
      const wx = tx + Math.sin(ang) * 1.8;
      const wz = tz + Math.cos(ang) * 1.8;
      this.sink.add('steelPainted', boxAt(wx, ty + 0.45, wz, 0.44, 0.04, 0.42, ang));
      this.sink.add('steelPainted', boxAt(wx - Math.sin(ang) * 0.2, ty + 0.7, wz - Math.cos(ang) * 0.2, 0.42, 0.46, 0.04, ang));
      for (const [ox, oz] of [
        [-0.18, -0.16],
        [0.18, -0.16],
        [-0.18, 0.16],
        [0.18, 0.16],
      ] as const) {
        this.sink.add(
          'steelPainted',
          boxAt(wx + ox, ty + 0.22, wz + oz, 0.03, 0.44, 0.03),
          { cast: false },
        );
      }
    }

    this.shelters.push(
      aabb(cx - sx / 2 - 0.6, base, cz - sz / 2 - 0.6, cx + sx / 2 + 0.6, base + sy + 0.2, cz + sz / 2 + 0.6),
    );
  }

  // =========================================================================

  build(): void {
    this.buildPerimeter();
    this.buildAdmin();
    this.buildBarracks();
    this.buildMotorPool();
    this.buildTowers();
    this.buildStore();
    this.buildAblution();
    this.buildGeneratorHut();
    this.buildCommsShelter();
    this.buildFuelTanks();
    this.buildCanopy();
    this.buildMast();

    this.sink.flush(this.mats, this.root, this.colliders, this.owned, 'compound');
    this.root.updateMatrixWorld(true);
  }

  frameUpdate(_dt: number, elapsed: number): void {
    if (this.warningLight) {
      // 24 flashes a minute, short on-period — the standard obstruction rhythm.
      const phase = (elapsed % 2.5) / 2.5;
      this.warningLight.visible = phase < 0.16;
    }
    if (this.interiorLamp) {
      const flicker =
        0.94 +
        0.06 * Math.sin(elapsed * 11.3) * Math.sin(elapsed * 2.7) +
        0.02 * Math.sin(elapsed * 37.1);
      this.interiorLamp.intensity = this.interiorLampBase * flicker;
    }
  }

  dispose(): void {
    for (const g of this.owned) g.dispose();
    this.owned.length = 0;
    for (const m of this.localMaterials) m.dispose();
    this.localMaterials.length = 0;
    this.root.clear();
  }

  get context(): GameContext {
    return this.ctx;
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Build every structure inside the compound: the perimeter wall and both
 * gates, the admin block with its lit interior, barracks, motor pool and the
 * escape vehicle, four guard towers, the comms mast, the ancillary buildings,
 * the fuel farm and the courtyard canopy.
 */
export function buildCompound(
  ctx: GameContext,
  materials: MaterialLibrary,
  terrain: ITerrain,
): WorldChunk {
  const builder = new CompoundBuilder(ctx, materials, terrain);
  builder.build();
  return {
    group: builder.root,
    colliders: builder.colliders,
    shelters: builder.shelters,
    frameUpdate: (dt, elapsed) => builder.frameUpdate(dt, elapsed),
    dispose: () => builder.dispose(),
  };
}
