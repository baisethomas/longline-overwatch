/**
 * ============================================================================
 * PROPS — the industrial and human layer of the compound.
 * ============================================================================
 *
 * Everything here is placed deliberately. A prop earns its place by doing one
 * of three jobs:
 *   COMPOSITION — breaks a silhouette, leads the eye, gives the long lens
 *                 something to read against the flat pad.
 *   NAVIGATION  — marks a working route, or *is* the cover the AI runs to.
 *   STORY       — this installation is understaffed, half-maintained, and
 *                 someone has been living in it for a long time.
 *
 * The middle of the courtyard is left deliberately clear. That is the HVT
 * exposure window and it has to stay readable from 400 m.
 *
 * Rendering strategy:
 *   * Repeated archetypes  -> one InstancedMesh per (archetype, material).
 *   * One-off hero pieces  -> merged into a single Mesh per material.
 *   * Collision            -> invisible merged proxy geometry, bucketed by
 *                             (surface, thickness). Cheap to BVH, and it keeps
 *                             the ballistics solver away from InstancedMesh
 *                             raycasting entirely.
 *   * LOD                  -> instance-count rewriting on a throttled distance
 *                             pass, never per-object visibility toggling.
 * ============================================================================
 */
import * as THREE from 'three';

import { COMPOUND, COVER_POINTS, GATES, POINTS_OF_INTEREST } from '../core/layout';
import type { GameContext } from '../core/context';
import type { IPlayer, ITerrain, IWeapon } from '../core/ports';
import type { Rng } from '../core/rng';
import { Surface } from '../core/types';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import type { ColliderEntry, WorldChunk } from './chunk';

// ---------------------------------------------------------------------------
// Module-scope scratch. Nothing in a per-frame or per-step path allocates.
// ---------------------------------------------------------------------------

const _mat4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3(1, 1, 1);
const _camPos = new THREE.Vector3();

/** LOD tier. Drives what the distance pass does with an archetype. */
type Tier = 'small' | 'medium' | 'large';

interface PartDef {
  readonly mat: MaterialKey;
  readonly geo: THREE.BufferGeometry;
}

interface ArchetypeDef {
  readonly tier: Tier;
  readonly parts: readonly PartDef[];
  /** Simplified stand-in used beyond quality.lodDistance. Medium tier only. */
  readonly lod?: PartDef;
}

interface PlacementList {
  /** 16 floats per instance, column-major, matching Matrix4.elements. */
  readonly m: number[];
  /** 3 floats per instance — world centre used by the distance pass. */
  readonly c: number[];
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

const box = (w: number, h: number, d: number): THREE.BufferGeometry =>
  new THREE.BoxGeometry(w, h, d);

const cyl = (
  rTop: number,
  rBot: number,
  h: number,
  seg = 10,
  open = false,
  thetaLength = Math.PI * 2,
): THREE.BufferGeometry =>
  new THREE.CylinderGeometry(rTop, rBot, h, seg, 1, open, 0, thetaLength);

const sph = (r: number, w = 8, h = 6): THREE.BufferGeometry => new THREE.SphereGeometry(r, w, h);

/** Rotate (X, then Y, then Z) and translate a geometry in place. */
function at(
  g: THREE.BufferGeometry,
  x = 0,
  y = 0,
  z = 0,
  ry = 0,
  rx = 0,
  rz = 0,
): THREE.BufferGeometry {
  if (rx !== 0) g.rotateX(rx);
  if (ry !== 0) g.rotateY(ry);
  if (rz !== 0) g.rotateZ(rz);
  if (x !== 0 || y !== 0 || z !== 0) g.translate(x, y, z);
  return g;
}

/**
 * Merge position/normal/uv geometries into one indexed BufferGeometry and
 * dispose the sources. Deliberately minimal — every geometry in this file is
 * produced by a three primitive, so the attribute set is known.
 */
function mergeGeos(geos: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of geos) {
    const p = g.getAttribute('position');
    vertexCount += p.count;
    indexCount += g.index ? g.index.count : p.count;
  }

  const position = new Float32Array(vertexCount * 3);
  const normal = new Float32Array(vertexCount * 3);
  const uv = new Float32Array(vertexCount * 2);
  const index =
    vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  let vo = 0;
  let io = 0;
  for (const g of geos) {
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const t = g.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      const o3 = (vo + i) * 3;
      position[o3] = p.getX(i);
      position[o3 + 1] = p.getY(i);
      position[o3 + 2] = p.getZ(i);
      if (n) {
        normal[o3] = n.getX(i);
        normal[o3 + 1] = n.getY(i);
        normal[o3 + 2] = n.getZ(i);
      } else {
        normal[o3 + 1] = 1;
      }
      const o2 = (vo + i) * 2;
      if (t) {
        uv[o2] = t.getX(i);
        uv[o2 + 1] = t.getY(i);
      }
    }
    if (g.index) {
      const gi = g.index;
      for (let i = 0; i < gi.count; i++) index[io++] = vo + gi.getX(i);
    } else {
      for (let i = 0; i < p.count; i++) index[io++] = vo + i;
    }
    vo += p.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(position, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  return out;
}

function part(mat: MaterialKey, ...geos: THREE.BufferGeometry[]): PartDef {
  return { mat, geo: geos.length === 1 ? geos[0] : mergeGeos(geos) };
}

// ---------------------------------------------------------------------------
// Instanced set with distance-driven LOD
// ---------------------------------------------------------------------------

function copyInstance(
  meshes: readonly THREE.InstancedMesh[],
  src: Float32Array,
  from: number,
  to: number,
): void {
  const s = from * 16;
  const d = to * 16;
  for (let mi = 0; mi < meshes.length; mi++) {
    const a = meshes[mi].instanceMatrix.array as Float32Array;
    for (let k = 0; k < 16; k++) a[d + k] = src[s + k];
  }
}

class InstanceSet {
  constructor(
    readonly tier: Tier,
    readonly near: readonly THREE.InstancedMesh[],
    readonly far: readonly THREE.InstancedMesh[],
    private readonly src: Float32Array,
    private readonly centre: Float32Array,
    private readonly n: number,
  ) {}

  /** Fill every near mesh with the complete instance list. */
  primeFull(): void {
    for (let i = 0; i < this.n; i++) copyInstance(this.near, this.src, i, i);
    for (const m of this.near) {
      m.count = this.n;
      m.instanceMatrix.needsUpdate = true;
    }
    for (const m of this.far) {
      m.count = 0;
      m.instanceMatrix.needsUpdate = true;
    }
  }

  refresh(cx: number, cy: number, cz: number, detail: number, lod: number): void {
    if (this.tier === 'large') return;
    const cull = this.tier === 'small' ? detail * detail : Number.POSITIVE_INFINITY;
    const split = this.far.length > 0 ? lod * lod : Number.POSITIVE_INFINITY;
    let nw = 0;
    let fw = 0;
    const c = this.centre;
    for (let i = 0; i < this.n; i++) {
      const i3 = i * 3;
      const dx = c[i3] - cx;
      const dy = c[i3 + 1] - cy;
      const dz = c[i3 + 2] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > cull) continue;
      if (d2 <= split) {
        copyInstance(this.near, this.src, i, nw);
        nw++;
      } else {
        copyInstance(this.far, this.src, i, fw);
        fw++;
      }
    }
    for (const m of this.near) {
      m.count = nw;
      m.instanceMatrix.needsUpdate = true;
    }
    for (const m of this.far) {
      m.count = fw;
      m.instanceMatrix.needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

interface ColliderBucket {
  readonly surface: Surface;
  readonly thickness: number | undefined;
  readonly geos: THREE.BufferGeometry[];
}

interface PlaceOpts {
  /** World Y of the prop's base. Defaults to the terrain height. */
  readonly y?: number;
  readonly yaw?: number;
  readonly scale?: number;
  /** Rotation about local X — used to lay drums and poles down. */
  readonly tilt?: number;
  /** Rotation about local Z — used for lean. */
  readonly roll?: number;
  /** Vertical bias applied after `y`, e.g. to bed a prop into the sand. */
  readonly sink?: number;
}

class PropBuilder {
  private readonly archetypes = new Map<string, ArchetypeDef>();
  private readonly placements = new Map<string, PlacementList>();
  private readonly unique = new Map<MaterialKey, THREE.BufferGeometry[]>();
  private readonly colliders = new Map<string, ColliderBucket>();

  constructor(
    readonly terrain: ITerrain,
    readonly rng: Rng,
  ) {}

  define(id: string, def: ArchetypeDef): void {
    this.archetypes.set(id, def);
    this.placements.set(id, { m: [], c: [] });
  }

  ground(x: number, z: number): number {
    return this.terrain.heightAt(x, z);
  }

  /** Place an instance of an archetype. Returns the world base Y used. */
  place(id: string, x: number, z: number, opts: PlaceOpts = {}): number {
    const list = this.placements.get(id);
    if (!list) {
      console.warn(`[props] unknown archetype "${id}"`);
      return 0;
    }
    const base = (opts.y ?? this.ground(x, z)) - (opts.sink ?? 0);
    const s = opts.scale ?? 1;
    _euler.set(opts.tilt ?? 0, opts.yaw ?? 0, opts.roll ?? 0, 'YXZ');
    _quat.setFromEuler(_euler);
    _scl.set(s, s, s);
    _pos.set(x, base, z);
    _mat4.compose(_pos, _quat, _scl);
    const e = _mat4.elements;
    for (let i = 0; i < 16; i++) list.m.push(e[i]);
    list.c.push(x, base + 0.5 * s, z);
    return base;
  }

  /** Merge one-off geometry into the shared per-material hero mesh. */
  addUnique(mat: MaterialKey, geo: THREE.BufferGeometry): void {
    let bucket = this.unique.get(mat);
    if (!bucket) {
      bucket = [];
      this.unique.set(mat, bucket);
    }
    bucket.push(geo);
  }

  /** Register an oriented box of collision. `cy` is the box centre, not base. */
  collideBox(
    surface: Surface,
    thickness: number | undefined,
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    yaw = 0,
  ): void {
    const key = `${surface}|${thickness ?? '-'}`;
    let bucket = this.colliders.get(key);
    if (!bucket) {
      bucket = { surface, thickness, geos: [] };
      this.colliders.set(key, bucket);
    }
    bucket.geos.push(at(box(sx, sy, sz), cx, cy, cz, yaw));
  }

  /** Convenience: a box standing on the ground at (x, z). */
  collideStanding(
    surface: Surface,
    thickness: number | undefined,
    x: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    yaw = 0,
    baseY?: number,
  ): void {
    const base = baseY ?? this.ground(x, z);
    this.collideBox(surface, thickness, x, base + sy * 0.5, z, sx, sy, sz, yaw);
  }

  build(materials: MaterialLibrary): {
    group: THREE.Group;
    sets: InstanceSet[];
    colliders: ColliderEntry[];
    geometries: THREE.BufferGeometry[];
  } {
    const group = new THREE.Group();
    group.name = 'props';
    const sets: InstanceSet[] = [];
    const geometries: THREE.BufferGeometry[] = [];

    // --- instanced archetypes ---------------------------------------------
    for (const [id, def] of this.archetypes) {
      const list = this.placements.get(id)!;
      const n = list.c.length / 3;
      if (n === 0) {
        for (const p of def.parts) p.geo.dispose();
        def.lod?.geo.dispose();
        continue;
      }
      const src = new Float32Array(list.m);
      const centre = new Float32Array(list.c);

      const near: THREE.InstancedMesh[] = [];
      for (const p of def.parts) {
        const mesh = new THREE.InstancedMesh(p.geo, materials.get(p.mat), n);
        mesh.name = `prop.${id}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        if (def.tier !== 'large') mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        group.add(mesh);
        geometries.push(p.geo);
        near.push(mesh);
      }

      const far: THREE.InstancedMesh[] = [];
      if (def.lod && def.tier === 'medium') {
        const mesh = new THREE.InstancedMesh(def.lod.geo, materials.get(def.lod.mat), n);
        mesh.name = `prop.${id}.lod`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.count = 0;
        group.add(mesh);
        geometries.push(def.lod.geo);
        far.push(mesh);
      } else if (def.lod) {
        def.lod.geo.dispose();
      }

      const set = new InstanceSet(def.tier, near, far, src, centre, n);
      set.primeFull();
      sets.push(set);
    }

    // --- one-off hero geometry --------------------------------------------
    for (const [mat, geos] of this.unique) {
      if (geos.length === 0) continue;
      const merged = mergeGeos(geos);
      const mesh = new THREE.Mesh(merged, materials.get(mat));
      mesh.name = `props.unique.${mat}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
      geometries.push(merged);
    }

    // --- collision proxies -------------------------------------------------
    const colliders: ColliderEntry[] = [];
    for (const [key, bucket] of this.colliders) {
      if (bucket.geos.length === 0) continue;
      const merged = mergeGeos(bucket.geos);
      const mesh = new THREE.Mesh(merged, materials.get('concreteWall'));
      mesh.name = `props.collision.${key}`;
      mesh.visible = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      group.add(mesh);
      geometries.push(merged);
      colliders.push(
        bucket.thickness === undefined
          ? { object: mesh, surface: bucket.surface }
          : { object: mesh, surface: bucket.surface, thickness: bucket.thickness },
      );
    }

    return { group, sets, colliders, geometries };
  }
}

// ---------------------------------------------------------------------------
// Archetype catalogue
// ---------------------------------------------------------------------------

function defineArchetypes(b: PropBuilder): void {
  // -- wooden crate, the workhorse ----------------------------------------
  {
    const body = at(box(1.14, 0.7, 0.84), 0, 0.35, 0);
    const ribs: THREE.BufferGeometry[] = [];
    for (const y of [0.08, 0.35, 0.62]) {
      ribs.push(at(box(1.18, 0.055, 0.88), 0, y, 0));
    }
    for (const x of [-0.54, 0.54]) {
      ribs.push(at(box(0.06, 0.7, 0.9), x, 0.35, 0));
    }
    b.define('crate', {
      tier: 'medium',
      parts: [part('woodCrate', body), part('woodPallet', ...ribs)],
      lod: part('woodCrate', at(box(1.18, 0.7, 0.88), 0, 0.35, 0)),
    });
  }
  {
    const body = at(box(1.56, 1.02, 1.08), 0, 0.51, 0);
    const ribs: THREE.BufferGeometry[] = [];
    for (const y of [0.1, 0.51, 0.92]) ribs.push(at(box(1.6, 0.06, 1.12), 0, y, 0));
    b.define('crateBig', {
      tier: 'medium',
      parts: [part('woodCrate', body), part('woodPallet', ...ribs)],
      lod: part('woodCrate', at(box(1.6, 1.02, 1.12), 0, 0.51, 0)),
    });
  }
  {
    const body = at(box(0.62, 0.42, 0.48), 0, 0.21, 0);
    const rib = at(box(0.66, 0.05, 0.52), 0, 0.21, 0);
    b.define('crateSmall', {
      tier: 'small',
      parts: [part('woodCrate', body), part('woodPallet', rib)],
    });
  }

  // -- pallet --------------------------------------------------------------
  {
    const g: THREE.BufferGeometry[] = [];
    for (const z of [-0.34, 0, 0.34]) g.push(at(box(1.18, 0.075, 0.1), 0, 0.037, z));
    for (const x of [-0.5, -0.25, 0, 0.25, 0.5]) g.push(at(box(0.11, 0.028, 0.78), x, 0.089, 0));
    b.define('pallet', { tier: 'small', parts: [part('woodPallet', ...g)] });
  }

  // -- oil drums -----------------------------------------------------------
  const drumParts = (): { shell: THREE.BufferGeometry; hoops: THREE.BufferGeometry } => {
    const shell = at(cyl(0.293, 0.293, 0.86, 14), 0, 0.43, 0);
    const hoops = mergeGeos([
      at(cyl(0.305, 0.305, 0.05, 14), 0, 0.28, 0),
      at(cyl(0.305, 0.305, 0.05, 14), 0, 0.58, 0),
      at(cyl(0.3, 0.3, 0.035, 14), 0, 0.845, 0),
      at(cyl(0.3, 0.3, 0.035, 14), 0, 0.018, 0),
    ]);
    return { shell, hoops };
  };
  {
    const p = drumParts();
    b.define('drum', {
      tier: 'medium',
      parts: [part('steelPainted', p.shell), part('steelDark', p.hoops)],
      lod: part('steelPainted', at(cyl(0.3, 0.3, 0.9, 8), 0, 0.45, 0)),
    });
  }
  {
    const p = drumParts();
    b.define('drumRust', {
      tier: 'medium',
      parts: [part('steelRusted', p.shell), part('steelDark', p.hoops)],
      lod: part('steelRusted', at(cyl(0.3, 0.3, 0.9, 8), 0, 0.45, 0)),
    });
  }
  {
    // Rusted through: the side has gone, so it reads as an open shell.
    const shell = at(
      cyl(0.293, 0.293, 0.86, 14, true, Math.PI * 1.5),
      0,
      0.43,
      0,
    );
    const floor = at(cyl(0.29, 0.29, 0.03, 12), 0, 0.03, 0);
    b.define('drumHoled', {
      tier: 'medium',
      parts: [part('steelRusted', mergeGeos([shell, floor]))],
      lod: part('steelRusted', at(cyl(0.3, 0.3, 0.86, 8, true), 0, 0.43, 0)),
    });
  }

  // -- jerry can -----------------------------------------------------------
  {
    const body = at(box(0.35, 0.46, 0.17), 0, 0.23, 0);
    const spout = at(cyl(0.035, 0.04, 0.09, 8), 0.11, 0.49, 0);
    const grip = at(box(0.2, 0.035, 0.05), 0, 0.475, 0);
    b.define('jerryCan', {
      tier: 'small',
      parts: [part('steelPainted', mergeGeos([body, spout, grip]))],
    });
  }

  // -- gas bottle ----------------------------------------------------------
  {
    const body = at(cyl(0.148, 0.152, 1.18, 12), 0, 0.59, 0);
    const dome = at(sph(0.148, 10, 5), 0, 1.18, 0);
    const neck = at(cyl(0.045, 0.045, 0.12, 8), 0, 1.28, 0);
    const collar = at(cyl(0.1, 0.1, 0.18, 10, true), 0, 1.3, 0);
    b.define('gasBottle', {
      tier: 'medium',
      parts: [part('steelPainted', mergeGeos([body, dome, neck])), part('steelGalvanised', collar)],
      lod: part('steelPainted', at(cyl(0.15, 0.15, 1.36, 6), 0, 0.68, 0)),
    });
  }

  // -- cable reel ----------------------------------------------------------
  {
    const flangeA = at(cyl(0.72, 0.72, 0.055, 18), 0, 0.72, -0.31, 0, Math.PI / 2);
    const flangeB = at(cyl(0.72, 0.72, 0.055, 18), 0, 0.72, 0.31, 0, Math.PI / 2);
    const hub = at(cyl(0.24, 0.24, 0.62, 12), 0, 0.72, 0, 0, Math.PI / 2);
    const wrap = at(cyl(0.56, 0.56, 0.52, 16, true), 0, 0.72, 0, 0, Math.PI / 2);
    b.define('cableReel', {
      tier: 'medium',
      parts: [part('woodPallet', mergeGeos([flangeA, flangeB, hub])), part('cableRubber', wrap)],
      lod: part('woodPallet', at(cyl(0.72, 0.72, 0.68, 8), 0, 0.72, 0, 0, Math.PI / 2)),
    });
  }

  // -- pipe trestle --------------------------------------------------------
  {
    const g: THREE.BufferGeometry[] = [];
    for (const x of [-0.34, 0.34]) {
      g.push(at(box(0.07, 0.9, 0.07), x, 0.45, 0, 0, 0, x > 0 ? -0.12 : 0.12));
    }
    g.push(at(box(0.86, 0.07, 0.09), 0, 0.9, 0));
    g.push(at(box(0.62, 0.05, 0.06), 0, 0.4, 0));
    b.define('trestle', { tier: 'small', parts: [part('steelRusted', ...g)] });
  }

  // -- junction box --------------------------------------------------------
  {
    const body = at(box(0.26, 0.34, 0.13), 0, 0.17, 0);
    const lid = at(box(0.28, 0.05, 0.15), 0, 0.335, 0);
    b.define('junctionBox', {
      tier: 'small',
      parts: [part('steelPainted', mergeGeos([body, lid]))],
    });
  }

  // -- floodlight pole -----------------------------------------------------
  {
    const pole = at(cyl(0.07, 0.11, 6.2, 8), 0, 3.1, 0);
    const plate = at(box(0.4, 0.06, 0.4), 0, 0.03, 0);
    const arm = at(box(0.06, 0.06, 1.1), 0, 6.05, 0.45);
    const heads: THREE.BufferGeometry[] = [];
    for (const z of [0.28, 0.86]) {
      heads.push(at(box(0.42, 0.12, 0.3), 0, 5.9, z, 0, 0.42));
      heads.push(at(box(0.4, 0.26, 0.05), 0, 5.78, z + 0.1, 0, 0.42));
    }
    b.define('floodPole', {
      tier: 'large',
      parts: [
        part('steelGalvanised', mergeGeos([pole, plate, arm])),
        part('steelPainted', ...heads),
      ],
    });
  }

  // -- plastic chair -------------------------------------------------------
  {
    const seat = at(box(0.46, 0.05, 0.44), 0, 0.44, 0);
    const back = at(box(0.44, 0.42, 0.045), 0, 0.66, -0.2, 0, -0.14);
    const legs: THREE.BufferGeometry[] = [];
    for (const x of [-0.19, 0.19]) {
      for (const z of [-0.17, 0.17]) legs.push(at(box(0.035, 0.44, 0.035), x, 0.22, z));
    }
    b.define('chair', {
      tier: 'medium',
      parts: [part('plasticCrate', mergeGeos([seat, back, ...legs]))],
      lod: part('plasticCrate', at(box(0.46, 0.9, 0.46), 0, 0.45, 0)),
    });
  }

  // -- folding table -------------------------------------------------------
  {
    const top = at(box(1.42, 0.045, 0.68), 0, 0.73, 0);
    const legs: THREE.BufferGeometry[] = [];
    for (const x of [-0.6, 0.6]) {
      legs.push(at(box(0.04, 0.73, 0.04), x, 0.365, -0.28));
      legs.push(at(box(0.04, 0.73, 0.04), x, 0.365, 0.28));
      legs.push(at(box(0.03, 0.03, 0.6), x, 0.7, 0));
    }
    b.define('foldTable', {
      tier: 'medium',
      parts: [part('plasticCrate', top), part('aluminium', ...legs)],
      lod: part('plasticCrate', at(box(1.42, 0.1, 0.68), 0, 0.7, 0)),
    });
  }

  // -- mop bucket ----------------------------------------------------------
  {
    const tub = at(cyl(0.2, 0.16, 0.31, 10, true), 0, 0.19, 0);
    const floor = at(cyl(0.16, 0.16, 0.02, 10), 0, 0.045, 0);
    const wringer = at(box(0.2, 0.16, 0.14), 0, 0.4, 0.1);
    const wheels: THREE.BufferGeometry[] = [];
    for (const x of [-0.14, 0.14]) {
      for (const z of [-0.12, 0.12]) {
        wheels.push(at(cyl(0.035, 0.035, 0.03, 6), x, 0.035, z, 0, 0, Math.PI / 2));
      }
    }
    b.define('mopBucket', {
      tier: 'small',
      parts: [part('steelGalvanised', mergeGeos([tub, floor, wringer, ...wheels]))],
    });
  }

  // -- sandbag -------------------------------------------------------------
  {
    const bag = sph(0.5, 7, 4);
    bag.scale(1.02, 0.4, 0.62);
    b.define('sandbag', { tier: 'small', parts: [part('canvasSandbag', at(bag, 0, 0.1, 0))] });
  }

  // -- Jersey barrier ------------------------------------------------------
  {
    const g = [
      at(box(2.02, 0.24, 0.62), 0, 0.12, 0),
      at(box(2.0, 0.34, 0.44), 0, 0.4, 0),
      at(box(1.98, 0.36, 0.24), 0, 0.75, 0),
    ];
    b.define('jersey', {
      tier: 'medium',
      parts: [part('concreteKerb', ...g)],
      lod: part('concreteKerb', at(box(2.0, 0.93, 0.5), 0, 0.465, 0)),
    });
  }

  // -- scaffold pole -------------------------------------------------------
  {
    b.define('scaffoldPole', {
      tier: 'small',
      parts: [part('steelGalvanised', at(cyl(0.024, 0.024, 2.6, 6), 0, 1.3, 0))],
    });
  }

  // -- stone chock / kerb block -------------------------------------------
  {
    b.define('kerbBlock', {
      tier: 'small',
      parts: [part('concreteKerb', at(box(0.5, 0.22, 0.24), 0, 0.11, 0))],
    });
  }

  // -- steel pipe (loose stock) -------------------------------------------
  {
    b.define('pipeStock', {
      tier: 'medium',
      parts: [part('steelRusted', at(cyl(0.09, 0.09, 6.0, 8), 0, 0.09, 0, 0, 0, Math.PI / 2))],
      lod: part('steelRusted', at(cyl(0.09, 0.09, 6.0, 4), 0, 0.09, 0, 0, 0, Math.PI / 2)),
    });
  }
}

// ---------------------------------------------------------------------------
// Composite placement helpers
// ---------------------------------------------------------------------------

/** A stack of crates on a pallet, guaranteed to reach at least `minHeight`. */
function crateStack(
  b: PropBuilder,
  x: number,
  z: number,
  minHeight: number,
  yaw: number,
  rng: Rng,
): void {
  const base = b.ground(x, z);
  let y = base;
  b.place('pallet', x, z, { y, yaw });
  y += 0.104;
  let width = 1.2;
  let depth = 0.9;
  while (y - base < minHeight) {
    const big = rng.chance(0.45) && y - base < minHeight - 0.6;
    const id = big ? 'crateBig' : 'crate';
    const h = big ? 1.02 : 0.7;
    if (big) {
      width = Math.max(width, 1.6);
      depth = Math.max(depth, 1.12);
    }
    b.place(id, x + rng.spread(0.07), z + rng.spread(0.07), {
      y,
      yaw: yaw + rng.spread(0.09),
    });
    y += h;
  }
  // A last small crate perched on top reads as "half unpacked".
  if (rng.chance(0.55)) {
    b.place('crateSmall', x + rng.spread(0.2), z + rng.spread(0.2), {
      y,
      yaw: yaw + rng.spread(0.5),
    });
    y += 0.42;
  }
  b.collideStanding(Surface.Wood, undefined, x, z, width, y - base, depth, yaw, base);
}

/** A stacked sandbag bay. `rows` of bags, `len` metres long, facing `yaw`. */
function sandbagWall(
  b: PropBuilder,
  x: number,
  z: number,
  yaw: number,
  len: number,
  rows: number,
  rng: Rng,
): void {
  const base = b.ground(x, z);
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  const perBag = 0.46;
  const count = Math.max(2, Math.round(len / perBag));
  for (let r = 0; r < rows; r++) {
    const y = base + r * 0.19;
    const offset = (r % 2) * 0.23;
    const inset = r * 0.035;
    for (let i = 0; i < count; i++) {
      const t = (i - (count - 1) * 0.5) * perBag + offset;
      const px = x + dx * t + Math.cos(yaw) * rng.spread(0.02) * 0 + Math.sin(yaw) * inset;
      const pz = z + dz * t + Math.cos(yaw) * inset;
      b.place('sandbag', px, pz, {
        y,
        yaw: yaw + rng.spread(0.14),
        scale: rng.range(0.94, 1.06),
      });
    }
  }
  b.collideStanding(Surface.Sand, undefined, x, z, len, rows * 0.19, 0.62, yaw, base);
}

/** Two rows of drums on a pallet run — a fuel point. */
function drumRow(
  b: PropBuilder,
  x: number,
  z: number,
  yaw: number,
  count: number,
  rusty: number,
  rng: Rng,
): void {
  const dx = -Math.sin(yaw);
  const dz = -Math.cos(yaw);
  for (let i = 0; i < count; i++) {
    const t = (i - (count - 1) * 0.5) * 0.66;
    const px = x + dx * t + rng.spread(0.04);
    const pz = z + dz * t + rng.spread(0.04);
    const id = rng.chance(rusty) ? 'drumRust' : 'drum';
    b.place(id, px, pz, { yaw: rng.range(0, Math.PI * 2), sink: rng.range(0, 0.03) });
    b.collideStanding(Surface.MetalThin, 0.006, px, pz, 0.6, 0.9, 0.6);
  }
}

// ---------------------------------------------------------------------------
// Placement — the compound, cluster by cluster
// ---------------------------------------------------------------------------

function placeMotorPool(b: PropBuilder, rng: Rng): void {
  const [mx, mz] = POINTS_OF_INTEREST.vehicle;

  // Fuel drums stacked against the west bay wall, where the mechanic works.
  drumRow(b, mx - 12.5, mz - 5, 0, 5, 0.45, rng);
  b.place('drumHoled', mx - 14.2, mz + 6.5, { yaw: 1.1, tilt: Math.PI / 2, y: b.ground(mx - 14.2, mz + 6.5) + 0.3 });
  b.collideBox(Surface.MetalThin, 0.006, mx - 14.2, b.ground(mx - 14.2, mz + 6.5) + 0.3, mz + 6.5, 0.9, 0.6, 0.6, 1.1);
  b.place('drumRust', mx - 15.4, mz + 7.4, { yaw: 2.3, tilt: Math.PI / 2, y: b.ground(mx - 15.4, mz + 7.4) + 0.3 });

  // Working clutter around the vehicle bay.
  crateStack(b, mx + 7.5, mz - 5.5, 1.1, 0.3, rng);
  b.place('pallet', mx + 9.2, mz - 4.2, { yaw: 1.2 });
  b.place('pallet', mx + 9.4, mz - 4.4, { y: b.ground(mx + 9.4, mz - 4.4) + 0.104, yaw: 1.35 });
  b.place('cableReel', mx + 10.6, mz + 4.5, { yaw: 0.4 });
  b.collideStanding(Surface.Wood, undefined, mx + 10.6, mz + 4.5, 1.5, 1.44, 0.7, 0.4);

  // Jerry cans lined up — someone counts these.
  for (let i = 0; i < 5; i++) {
    b.place('jerryCan', mx - 10 + i * 0.24, mz + 7.8 + rng.spread(0.05), {
      yaw: rng.spread(0.12),
    });
  }
  b.place('jerryCan', mx - 8.4, mz + 8.4, { yaw: 1.4, tilt: Math.PI / 2, y: b.ground(mx - 8.4, mz + 8.4) + 0.09 });

  // Tools and a half-finished job.
  b.place('foldTable', mx - 6, mz + 8.6, { yaw: 0.08 });
  b.place('crateSmall', mx - 6.2, mz + 8.5, { y: b.ground(mx - 6.2, mz + 8.5) + 0.755, yaw: 0.5 });
  b.place('chair', mx - 4.2, mz + 8.2, { yaw: 2.4 });
  b.place('mopBucket', mx + 2.5, mz + 8.9, { yaw: 0.9 });

  // Scaffold poles leaning on the shelter frame.
  for (let i = 0; i < 6; i++) {
    b.place('scaffoldPole', mx + 12.6 + i * 0.1, mz + 6.2 + i * 0.14, {
      yaw: 1.2 + i * 0.05,
      tilt: 0.26 + rng.spread(0.03),
    });
  }
  // ...and a bundle on the ground beside them.
  for (let i = 0; i < 5; i++) {
    b.place('scaffoldPole', mx + 11.2, mz + 4.4 + i * 0.055, {
      y: b.ground(mx + 11.2, mz + 4.4) + 0.024 + (i % 2) * 0.045,
      yaw: 0.12 + rng.spread(0.04),
      tilt: Math.PI / 2,
    });
  }

  // Barriers keeping traffic off the apron edge.
  for (let i = 0; i < 3; i++) {
    const bx = mx - 18 + i * 2.15;
    const bz = mz + 11.5 + i * 0.35;
    b.place('jersey', bx, bz, { yaw: 0.16 });
    b.collideStanding(Surface.Concrete, undefined, bx, bz, 2.02, 0.93, 0.62, 0.16);
  }
}

function placeCourtyard(b: PropBuilder, rng: Rng): void {
  const [tx, tz] = POINTS_OF_INTEREST.mapTable;

  // --- the map table itself: the HVT's reason for standing in the open ---
  const tableY = b.ground(tx, tz);
  const legs: THREE.BufferGeometry[] = [];
  for (const ox of [-0.78, 0.78]) {
    for (const oz of [-0.42, 0.42]) {
      legs.push(at(box(0.05, 0.86, 0.05), tx + ox, tableY + 0.43, tz + oz));
    }
  }
  legs.push(at(box(1.62, 0.04, 0.04), tx, tableY + 0.24, tz - 0.42));
  legs.push(at(box(1.62, 0.04, 0.04), tx, tableY + 0.24, tz + 0.42));
  b.addUnique('steelPainted', mergeGeos(legs));
  b.addUnique('woodPallet', at(box(1.78, 0.05, 1.0), tx, tableY + 0.885, tz, 0.06));
  // The chart, weighted down at three corners against the wind.
  b.addUnique('canvasShade', at(box(1.34, 0.008, 0.82), tx + 0.06, tableY + 0.915, tz - 0.02, 0.11));
  for (const [ox, oz] of [
    [-0.56, -0.3],
    [0.58, -0.28],
    [0.5, 0.32],
  ] as const) {
    b.addUnique('steelDark', at(box(0.14, 0.05, 0.1), tx + ox, tableY + 0.944, tz + oz, rng.range(0, 3)));
  }
  b.collideBox(Surface.Wood, 0.08, tx, tableY + 0.9, tz, 1.78, 0.1, 1.0, 0.06);
  b.collideBox(Surface.Metal, undefined, tx, tableY + 0.44, tz, 1.6, 0.86, 0.9, 0.06);

  // Chairs around it. One is knocked over — nobody sits at a briefing.
  b.place('chair', tx - 1.5, tz + 0.7, { yaw: 1.1 });
  b.place('chair', tx + 1.4, tz - 0.9, { yaw: -1.9 });
  b.place('chair', tx + 0.3, tz + 1.6, {
    yaw: 0.4,
    tilt: Math.PI / 2,
    y: b.ground(tx + 0.3, tz + 1.6) + 0.23,
  });
  b.place('foldTable', tx + 3.4, tz + 2.1, { yaw: -0.5 });
  b.place('crateSmall', tx + 3.2, tz + 2.0, { y: b.ground(tx + 3.2, tz + 2.0) + 0.755, yaw: 0.2 });
  b.place('mopBucket', tx - 2.6, tz + 2.4, { yaw: 2.1 });
  b.place('jerryCan', tx + 4.3, tz - 1.1, { yaw: 0.7 });

  // A drum used as a bin, and one as an ashtray stand.
  b.place('drumRust', tx - 3.6, tz - 2.2, { yaw: 1.7 });
  b.collideStanding(Surface.MetalThin, 0.006, tx - 3.6, tz - 2.2, 0.6, 0.9, 0.6);
}

function placeBarracks(b: PropBuilder, rng: Rng): void {
  // Barracks sits at (26, 44), 42 x 11. Veranda on the north face, z = 38.5.
  const vz = 37.6;

  for (let i = 0; i < 4; i++) {
    b.place('chair', 14 + i * 3.1 + rng.spread(0.4), vz + rng.spread(0.25), {
      yaw: Math.PI + rng.spread(0.7),
    });
  }
  b.place('foldTable', 29.5, vz - 0.2, { yaw: 0.03 });
  b.place('crateSmall', 29.2, vz - 0.3, { y: b.ground(29.2, vz - 0.3) + 0.755, yaw: 0.6 });
  b.place('mopBucket', 33.4, vz + 0.3, { yaw: 1.2 });

  // Stores stacked at the west end where the door is.
  crateStack(b, 9.6, vz - 0.4, 1.2, 0.05, rng);
  b.place('pallet', 11.4, vz + 0.2, { yaw: 0.4 });
  b.place('crateSmall', 11.5, vz + 0.1, { y: b.ground(11.5, vz + 0.1) + 0.104, yaw: 0.55 });
  b.place('drum', 7.4, vz + 0.6, { yaw: 0.9 });
  b.collideStanding(Surface.MetalThin, 0.006, 7.4, vz + 0.6, 0.6, 0.9, 0.6);

  // Water drums on a kerb-block stand at the east end.
  for (let i = 0; i < 2; i++) {
    const dx = 44.5 + i * 0.7;
    b.place('kerbBlock', dx, vz + 0.4, { yaw: 0.2 });
    b.place('drum', dx, vz + 0.4, { y: b.ground(dx, vz + 0.4) + 0.22, yaw: rng.range(0, 6) });
    b.collideStanding(Surface.MetalThin, 0.006, dx, vz + 0.4, 0.6, 1.12, 0.6);
  }

  // Conduit and junction boxes along the veranda wall.
  const conduit: THREE.BufferGeometry[] = [];
  const wallY = b.ground(26, 38.5);
  conduit.push(at(cyl(0.035, 0.035, 40, 6), 26, wallY + 2.55, 38.42, 0, 0, Math.PI / 2));
  for (const x of [8, 18, 30, 42]) {
    conduit.push(at(cyl(0.028, 0.028, 0.95, 5), x, wallY + 2.1, 38.42));
    b.place('junctionBox', x, 38.36, { y: wallY + 1.55, yaw: 0 });
  }
  b.addUnique('steelGalvanised', mergeGeos(conduit));

  // The antenna whip on the barracks roof — a vertical accent on a long, low block.
  const roofY = b.ground(40, 44) + 3.6;
  b.addUnique(
    'steelGalvanised',
    mergeGeos([
      at(box(0.3, 0.06, 0.3), 40, roofY + 0.03, 44),
      at(cyl(0.018, 0.032, 4.4, 5), 40, roofY + 2.23, 44),
      at(cyl(0.008, 0.016, 1.6, 4), 40, roofY + 5.2, 44),
    ]),
  );
  b.collideBox(Surface.Metal, undefined, 40, roofY + 2.2, 44, 0.14, 4.4, 0.14);
}

function placeAdminDoor(b: PropBuilder, rng: Rng): void {
  // Admin block (-46, -18), 34 x 6.9 x 20. South face at z = -8.
  // The door sentry lives here — this is the most inhabited two metres of the map.
  sandbagWall(b, -53.5, -6.4, 0.0, 3.2, 5, rng);
  b.place('crateSmall', -50.2, -6.2, { yaw: 0.4 });
  b.place('chair', -49.2, -5.4, { yaw: 2.9 });
  b.place('chair', -42.6, -5.6, { yaw: -2.6 });
  b.place('crate', -41.4, -6.4, { yaw: 0.25 });
  b.collideStanding(Surface.Wood, undefined, -41.4, -6.4, 1.18, 0.7, 0.88, 0.25);
  b.place('crateSmall', -41.5, -6.3, { y: b.ground(-41.5, -6.3) + 0.7, yaw: 0.8 });
  b.place('mopBucket', -38.6, -6.8, { yaw: 0.4 });
  b.place('drumRust', -37.2, -6.2, { yaw: 1.2 });
  b.collideStanding(Surface.MetalThin, 0.006, -37.2, -6.2, 0.6, 0.9, 0.6);

  // Cable tray and conduit drops down the glazed south face.
  const trays: THREE.BufferGeometry[] = [];
  const wallY = b.ground(-46, -8);
  trays.push(at(box(32, 0.1, 0.22), -46, wallY + 5.4, -7.82));
  trays.push(at(box(32, 0.03, 0.04), -46, wallY + 5.47, -7.7));
  for (const x of [-60, -52, -44, -34]) {
    trays.push(at(cyl(0.03, 0.03, 3.2, 5), x, wallY + 3.8, -7.86));
    b.place('junctionBox', x, -7.92, { y: wallY + 2.0, yaw: 0 });
  }
  b.addUnique('steelGalvanised', mergeGeos(trays));
}

function placeGeneratorYard(b: PropBuilder, rng: Rng): void {
  const [gx, gz] = POINTS_OF_INTEREST.generator;

  drumRow(b, gx + 4.2, gz + 2.0, 1.55, 4, 0.55, rng);
  b.place('cableReel', gx + 3.6, gz - 3.4, { yaw: 1.9 });
  b.collideStanding(Surface.Wood, undefined, gx + 3.6, gz - 3.4, 1.5, 1.44, 0.7, 1.9);
  b.place('jerryCan', gx + 1.4, gz + 3.2, { yaw: 0.6 });
  b.place('jerryCan', gx + 1.7, gz + 3.35, { yaw: 1.1 });

  // Gas bottle cage — bottles chained in a mesh pen.
  const cx = gx - 5.4;
  const cz = gz + 3.6;
  const cageY = b.ground(cx, cz);
  const cage: THREE.BufferGeometry[] = [];
  for (const ox of [-1.1, 1.1]) {
    cage.push(at(box(0.05, 1.9, 0.05), cx + ox, cageY + 0.95, cz - 0.7));
    cage.push(at(box(0.05, 1.9, 0.05), cx + ox, cageY + 0.95, cz + 0.7));
  }
  cage.push(at(box(2.25, 0.05, 0.05), cx, cageY + 1.88, cz - 0.7));
  cage.push(at(box(2.25, 0.05, 0.05), cx, cageY + 1.88, cz + 0.7));
  cage.push(at(box(2.25, 0.05, 0.05), cx, cageY + 0.06, cz - 0.7));
  cage.push(at(box(2.25, 0.05, 0.05), cx, cageY + 0.06, cz + 0.7));
  b.addUnique('steelPainted', mergeGeos(cage));
  b.addUnique(
    'meshFence',
    mergeGeos([
      at(box(2.2, 1.86, 0.01), cx, cageY + 0.95, cz - 0.71),
      at(box(2.2, 1.86, 0.01), cx, cageY + 0.95, cz + 0.71),
      at(box(0.01, 1.86, 1.38), cx - 1.11, cageY + 0.95, cz),
      at(box(0.01, 1.86, 1.38), cx + 1.11, cageY + 0.95, cz),
    ]),
  );
  for (let i = 0; i < 5; i++) {
    b.place('gasBottle', cx - 0.85 + i * 0.42, cz + rng.spread(0.14), {
      yaw: rng.range(0, 6),
    });
  }
  b.collideBox(Surface.Metal, 0.02, cx, cageY + 0.95, cz, 2.3, 1.9, 1.45);

  // Conduit running from the generator toward the admin block — the cable
  // that dies when the player shoots the generator.
  const run: THREE.BufferGeometry[] = [];
  run.push(at(cyl(0.045, 0.045, 3.0, 6), gx + 2.6, b.ground(gx + 2.6, gz) + 1.5, gz - 1.2));
  b.addUnique('steelGalvanised', mergeGeos(run));
}

function placeFuelYard(b: PropBuilder, rng: Rng): void {
  // Fuel tanks at (-90, -58) and (-78, -60). Stock and spares live here.
  for (let row = 0; row < 3; row++) {
    for (let i = 0; i < 4 - row; i++) {
      const px = -74 + i * 0.2;
      const pz = -52 + (i - (3 - row) * 0.5) * 0.19 + row * 0.1;
      b.place('pipeStock', px, pz, {
        y: b.ground(px, pz) + row * 0.165,
        yaw: 0.42,
      });
    }
  }
  b.collideStanding(Surface.Metal, undefined, -74, -52, 6.0, 0.55, 0.9, 0.42);
  b.place('kerbBlock', -76.9, -52.6, { yaw: 0.42 });
  b.place('kerbBlock', -71.1, -51.4, { yaw: 0.42 });

  drumRow(b, -84.5, -50.5, 0.6, 4, 0.7, rng);
  b.place('drumHoled', -80.5, -48.2, { yaw: 2.6 });
  b.collideStanding(Surface.MetalThin, 0.006, -80.5, -48.2, 0.6, 0.9, 0.6);

  // Tarp-covered pile of equipment: the sun-rotted blue that carries the palette.
  const px = -68.5;
  const pz = -50.5;
  const py = b.ground(px, pz);
  const mound = sph(1, 10, 6);
  mound.scale(2.3, 1.05, 1.5);
  b.addUnique('tarpBlue', at(mound, px, py - 0.06, pz, 0.5));
  const ropes: THREE.BufferGeometry[] = [];
  for (const t of [-1.2, 0, 1.2]) {
    ropes.push(
      at(cyl(0.02, 0.02, 3.1, 4), px + Math.cos(0.5) * t, py + 0.55, pz + Math.sin(0.5) * t, 0.5, 0, Math.PI / 2),
    );
  }
  b.addUnique('rope', mergeGeos(ropes));
  b.collideBox(Surface.Fabric, 0.03, px, py + 0.5, pz, 4.4, 1.0, 3.0, 0.5);
}

function placeStore(b: PropBuilder, rng: Rng): void {
  // Store at (-20, 58), 13 x 8. The half-finished maintenance job lives here.
  const mx = -12.5;
  const mz = 62.5;
  const my = b.ground(mx, mz);
  const mixer: THREE.BufferGeometry[] = [];
  mixer.push(at(box(0.9, 0.08, 0.6), mx, my + 0.34, mz));
  mixer.push(at(cyl(0.04, 0.04, 0.7, 6), mx - 0.4, my + 0.35, mz - 0.28));
  mixer.push(at(cyl(0.04, 0.04, 0.7, 6), mx + 0.4, my + 0.35, mz - 0.28));
  mixer.push(at(box(0.9, 0.05, 0.05), mx, my + 0.02, mz + 0.35));
  b.addUnique('steelPainted', mergeGeos(mixer));
  const drumBody = at(cyl(0.34, 0.46, 0.78, 12, true), mx, my + 0.82, mz, 0, -0.5);
  const drumLip = at(cyl(0.34, 0.34, 0.05, 12), mx + 0.19, my + 1.15, mz, 0, -0.5);
  b.addUnique('steelRusted', mergeGeos([drumBody, drumLip]));
  for (const ox of [-0.44, 0.44]) {
    b.addUnique('rubberTyre', at(cyl(0.16, 0.16, 0.1, 10), mx + ox, my + 0.16, mz + 0.32, 0, 0, Math.PI / 2));
  }
  b.collideBox(Surface.Metal, undefined, mx, my + 0.7, mz, 1.0, 1.4, 0.8);

  // Wheelbarrow, tipped up against the wall the way they always are.
  const wx = -15.4;
  const wz = 62.9;
  const wy = b.ground(wx, wz);
  const barrow: THREE.BufferGeometry[] = [];
  const tray = box(0.72, 0.26, 0.56);
  barrow.push(at(tray, wx, wy + 0.62, wz, 0.3, -1.1));
  barrow.push(at(box(0.05, 1.35, 0.05), wx - 0.2, wy + 0.5, wz - 0.1, 0.3, -1.1));
  barrow.push(at(box(0.05, 1.35, 0.05), wx + 0.2, wy + 0.5, wz - 0.1, 0.3, -1.1));
  b.addUnique('steelPainted', mergeGeos(barrow));
  b.addUnique('rubberTyre', at(cyl(0.18, 0.18, 0.08, 10), wx, wy + 0.18, wz + 0.42, 0, 0, Math.PI / 2));
  b.collideBox(Surface.MetalThin, 0.01, wx, wy + 0.5, wz, 0.8, 1.0, 0.9);

  crateStack(b, -24.6, 53.2, 1.0, 1.55, rng);
  b.place('pallet', -22.4, 53.4, { yaw: 1.5 });
  b.place('pallet', -22.5, 53.3, { y: b.ground(-22.5, 53.3) + 0.104, yaw: 1.62 });
  b.place('pallet', -22.35, 53.45, { y: b.ground(-22.35, 53.45) + 0.208, yaw: 1.44 });
  for (let i = 0; i < 4; i++) {
    b.place('scaffoldPole', -16.2, 63.6 + i * 0.05, {
      y: b.ground(-16.2, 63.6) + 0.024 + (i % 2) * 0.045,
      yaw: 1.4 + rng.spread(0.05),
      tilt: Math.PI / 2,
    });
  }
  b.place('mopBucket', -26.4, 54.6, { yaw: 0.3 });
}

function placeComms(b: PropBuilder, rng: Rng): void {
  const [cx, cz] = POINTS_OF_INTEREST.commsMast;

  // Satellite dish on a ballast frame beside the comms shelter.
  const dx = -67.5;
  const dz = 49.5;
  const dy = b.ground(dx, dz);
  const frame: THREE.BufferGeometry[] = [];
  frame.push(at(box(1.9, 0.08, 1.9), dx, dy + 0.04, dz));
  frame.push(at(cyl(0.06, 0.06, 1.5, 8), dx, dy + 0.75, dz));
  frame.push(at(box(0.08, 0.9, 0.08), dx, dy + 1.5, dz - 0.2, 0, -0.5));
  b.addUnique('steelGalvanised', mergeGeos(frame));
  for (const [ox, oz] of [
    [-0.7, -0.7],
    [0.7, -0.7],
    [-0.7, 0.7],
    [0.7, 0.7],
  ] as const) {
    b.addUnique('concreteKerb', at(box(0.5, 0.14, 0.4), dx + ox, dy + 0.15, dz + oz));
  }
  const dish = new THREE.SphereGeometry(0.95, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.28);
  b.addUnique('aluminium', at(dish, dx, dy + 1.85, dz + 0.3, 0.35, Math.PI * 0.62));
  b.addUnique(
    'steelDark',
    mergeGeos([
      at(cyl(0.05, 0.05, 0.85, 6), dx, dy + 2.1, dz + 0.72, 0.35, -0.72),
      at(box(0.16, 0.16, 0.2), dx, dy + 2.32, dz + 1.02),
    ]),
  );
  b.collideBox(Surface.MetalThin, 0.008, dx, dy + 1.9, dz + 0.3, 1.9, 1.5, 0.7);
  b.collideBox(Surface.Concrete, undefined, dx, dy + 0.1, dz, 1.9, 0.2, 1.9);

  // Cable reel and junction boxes at the mast base — the radio net's plumbing.
  b.place('cableReel', cx + 2.8, cz + 2.2, { yaw: 0.7 });
  b.collideStanding(Surface.Wood, undefined, cx + 2.8, cz + 2.2, 1.5, 1.44, 0.7, 0.7);
  for (let i = 0; i < 3; i++) {
    b.place('junctionBox', cx - 1.6 + i * 0.4, cz - 2.1, { yaw: rng.spread(0.1) });
  }
  b.place('crate', cx + 1.4, cz - 2.6, { yaw: 0.9 });
  b.collideStanding(Surface.Wood, undefined, cx + 1.4, cz - 2.6, 1.18, 0.7, 0.88, 0.9);
  b.place('drum', cx - 3.2, cz + 1.4, { yaw: 2.2 });
  b.collideStanding(Surface.MetalThin, 0.006, cx - 3.2, cz + 1.4, 0.6, 0.9, 0.6);
}

function placeAblution(b: PropBuilder, rng: Rng): void {
  // Ablution block (52, 20), 8 x 6.
  b.place('mopBucket', 48.6, 23.6, { yaw: 1.9 });
  b.place('drum', 56.9, 22.3, { yaw: 0.4 });
  b.collideStanding(Surface.MetalThin, 0.006, 56.9, 22.3, 0.6, 0.9, 0.6);
  b.place('kerbBlock', 56.9, 23.1, { yaw: 0.4 });
  b.place('jerryCan', 48.4, 16.6, { yaw: 2.2 });
  b.place('crateSmall', 49.2, 16.4, { yaw: rng.range(0, 3) });
  b.place('pallet', 57.2, 17.4, { yaw: 0.8 });
}

function placeGates(b: PropBuilder, rng: Rng): void {
  const gx = GATES.main.centre;
  const gz = COMPOUND.maxZ;

  // Chicane at the main gate — the barriers force a vehicle to slow and turn.
  const chicane: readonly (readonly [number, number, number])[] = [
    [gx - 6.2, gz + 3.0, 0.1],
    [gx + 5.6, gz + 0.6, -0.16],
    [gx - 5.4, gz - 3.2, 0.06],
    [gx + 6.4, gz - 6.4, -0.1],
  ];
  for (const [bx, bz, byaw] of chicane) {
    b.place('jersey', bx, bz, { yaw: byaw });
    b.collideStanding(Surface.Concrete, undefined, bx, bz, 2.02, 0.93, 0.62, byaw);
  }

  // Vehicle inspection mirror on a pole — pure storytelling, reads at 300 m.
  const mx = gx + 5.4;
  const mz = gz - 1.6;
  const my = b.ground(mx, mz);
  b.addUnique(
    'steelGalvanised',
    mergeGeos([
      at(box(0.28, 0.05, 0.28), mx, my + 0.03, mz),
      at(cyl(0.028, 0.036, 1.35, 6), mx, my + 0.7, mz),
      at(cyl(0.024, 0.024, 0.9, 5), mx, my + 1.3, mz + 0.42, 0, 0.9),
    ]),
  );
  b.addUnique('aluminium', at(cyl(0.24, 0.24, 0.03, 14), mx, my + 1.62, mz + 0.78, 0, 1.35));
  b.collideBox(Surface.Metal, undefined, mx, my + 0.7, mz, 0.12, 1.4, 0.12);

  b.place('crateSmall', gx + 7.4, gz - 0.6, { yaw: 0.3 });
  b.place('chair', gx + 7.9, gz - 1.9, { yaw: -0.6 });
  b.place('drumRust', gx - 8.2, gz - 1.2, { yaw: 1.1 });
  b.collideStanding(Surface.MetalThin, 0.006, gx - 8.2, gz - 1.2, 0.6, 0.9, 0.6);

  // Service gate to the north — two barriers, pushed aside and never put back.
  const sx = GATES.service.centre;
  const sz = COMPOUND.minZ;
  for (const [bx, bz, byaw] of [
    [sx - 6.0, sz + 1.4, 0.9],
    [sx + 5.8, sz + 2.2, -1.2],
  ] as const) {
    b.place('jersey', bx, bz, { yaw: byaw });
    b.collideStanding(Surface.Concrete, undefined, bx, bz, 2.02, 0.93, 0.62, byaw);
  }
  b.place('drumHoled', sx + 4.2, sz + 4.4, { yaw: rng.range(0, 6) });
  b.collideStanding(Surface.MetalThin, 0.006, sx + 4.2, sz + 4.4, 0.6, 0.9, 0.6);
}

function placeTowers(b: PropBuilder, rng: Rng): void {
  // Only the two manned towers get lived-in detail.
  for (const [tx, tz, yaw] of [
    [96, 76, -2.44],
    [96, -76, -1.35],
  ] as const) {
    const ox = -Math.sin(yaw) * 3.4;
    const oz = -Math.cos(yaw) * 3.4;
    sandbagWall(b, tx + ox, tz + oz, yaw + Math.PI / 2, 3.6, 4, rng);
    b.place('crate', tx + ox * 0.4 - 1.6, tz + oz * 0.4 + 1.2, { yaw: rng.range(0, 3) });
    b.collideStanding(Surface.Wood, undefined, tx + ox * 0.4 - 1.6, tz + oz * 0.4 + 1.2, 1.18, 0.7, 0.88);
    b.place('jerryCan', tx + ox * 0.5 + 1.4, tz + oz * 0.5 - 0.9, { yaw: rng.range(0, 3) });
    b.place('drumRust', tx - ox * 0.9, tz - oz * 0.9, { yaw: rng.range(0, 6) });
    b.collideStanding(Surface.MetalThin, 0.006, tx - ox * 0.9, tz - oz * 0.9, 0.6, 0.9, 0.6);
  }
}

/**
 * The open cover points from layout.ts. The AI runs to these and MUST be
 * visually protected when it arrives, so each one gets real solid geometry
 * at least as tall as the declared cover height.
 */
function placeCoverClusters(b: PropBuilder, rng: Rng): void {
  const open: readonly (readonly [number, number])[] = [
    [-2, 16],
    [18, 2],
    [34, -14],
    [-16, -8],
    [62, 34],
    [-56, 20],
  ];
  for (const point of COVER_POINTS) {
    const match = open.find((o) => o[0] === point.at[0] && o[1] === point.at[1]);
    if (!match) continue;
    const [x, z] = point.at;
    const yaw = point.facing + Math.PI / 2 + rng.spread(0.2);
    // Guarantee the declared height with a margin — a guard behind 1.2 m of
    // cover that is only 1.1 m tall is a bug the player will notice instantly.
    crateStack(b, x, z, point.height + 0.25, yaw, rng);
    // Flanking mass so the silhouette is not a bare rectangle.
    if (rng.chance(0.7)) {
      const dx = -Math.sin(yaw + Math.PI / 2) * 1.15;
      const dz = -Math.cos(yaw + Math.PI / 2) * 1.15;
      b.place('drumRust', x + dx, z + dz, { yaw: rng.range(0, 6) });
      b.collideStanding(Surface.MetalThin, 0.006, x + dx, z + dz, 0.6, 0.9, 0.6);
    }
    if (rng.chance(0.5)) {
      const dx = Math.sin(yaw + Math.PI / 2) * 1.35;
      const dz = Math.cos(yaw + Math.PI / 2) * 1.35;
      b.place('pallet', x + dx, z + dz, { yaw: yaw + rng.spread(0.6) });
      b.place('crateSmall', x + dx, z + dz, {
        y: b.ground(x + dx, z + dz) + 0.104,
        yaw: yaw + rng.spread(0.9),
      });
    }
  }
}

/**
 * Floodlight ring plus the drooping catenaries between them. The sag lines are
 * the single best silhouette element in the compound — they cut the sky above
 * the wall and give the long lens something to read distance against.
 */
function placePerimeterLighting(b: PropBuilder): void {
  const poles: readonly (readonly [number, number, number])[] = [
    [-96, -70, 0.7],
    [-46, -80, 0.2],
    [12, -80, -0.2],
    [72, -76, -0.6],
    [100, -34, -1.4],
    [100, 26, -1.7],
    [68, 82, -2.6],
    [16, 84, 3.0],
    [-38, 84, 2.7],
    [-90, 78, 2.2],
    [-102, 22, 1.4],
  ];

  const tops: THREE.Vector3[] = [];
  for (const [px, pz, pyaw] of poles) {
    const base = b.ground(px, pz);
    b.place('floodPole', px, pz, { y: base, yaw: pyaw });
    b.collideBox(Surface.Metal, undefined, px, base + 3.1, pz, 0.22, 6.2, 0.22);
    tops.push(new THREE.Vector3(px, base + 5.75, pz));
  }

  const cables: THREE.BufferGeometry[] = [];
  for (let i = 0; i < tops.length - 1; i++) {
    const a = tops[i];
    const c = tops[i + 1];
    const span = a.distanceTo(c);
    if (span > 90) continue;
    const sag = Math.min(2.2, span * 0.035);
    const pts: THREE.Vector3[] = [];
    const steps = 10;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      pts.push(
        new THREE.Vector3(
          a.x + (c.x - a.x) * t,
          a.y + (c.y - a.y) * t - sag * 4 * t * (1 - t),
          a.z + (c.z - a.z) * t,
        ),
      );
    }
    const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.5);
    cables.push(new THREE.TubeGeometry(curve, 14, 0.035, 3, false));
  }
  if (cables.length > 0) b.addUnique('cableRubber', mergeGeos(cables));
}

/**
 * The pipe run: fuel yard, east across the north side of the yard, ending in a
 * riser at the motor pool. Two expansion loops. It reads as infrastructure and
 * it leads the eye left-to-right across the whole compound.
 */
function placePipeRun(b: PropBuilder): void {
  const RIDE = 0.95;
  interface Node {
    readonly x: number;
    readonly z: number;
    readonly h: number;
  }
  const nodes: Node[] = [
    { x: -86, z: -56.5, h: RIDE },
    { x: -76, z: -56.5, h: RIDE },
    { x: -66, z: -56.6, h: RIDE },
    // expansion loop one
    { x: -61.4, z: -56.6, h: RIDE },
    { x: -60.6, z: -56.6, h: 1.55 },
    { x: -59.6, z: -56.6, h: 1.9 },
    { x: -57.6, z: -56.6, h: 1.9 },
    { x: -56.6, z: -56.6, h: 1.55 },
    { x: -55.8, z: -56.6, h: RIDE },
    { x: -42, z: -57.0, h: RIDE },
    { x: -26, z: -57.6, h: RIDE },
    // expansion loop two
    { x: -12.4, z: -57.9, h: RIDE },
    { x: -11.6, z: -57.9, h: 1.55 },
    { x: -10.6, z: -57.9, h: 1.9 },
    { x: -8.6, z: -57.9, h: 1.9 },
    { x: -7.6, z: -57.9, h: 1.55 },
    { x: -6.8, z: -57.9, h: RIDE },
    { x: 8, z: -57.6, h: RIDE },
    { x: 26, z: -56.2, h: RIDE },
    { x: 40, z: -54.0, h: RIDE },
    { x: 48, z: -51.5, h: RIDE },
    { x: 50.5, z: -50.2, h: 1.4 },
    { x: 51.5, z: -49.6, h: 2.6 },
  ];

  const pts = nodes.map((n) => new THREE.Vector3(n.x, b.ground(n.x, n.z) + n.h, n.z));
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.5);
  b.addUnique('steelRusted', new THREE.TubeGeometry(curve, 180, 0.085, 7, false));

  // Trestles on the flat sections only.
  const flats: readonly (readonly [number, number, number, number])[] = [
    [-86, -56.5, -66, -56.6],
    [-55.8, -56.6, -12.4, -57.9],
    [-6.8, -57.9, 48, -51.5],
  ];
  for (const [ax, az, bx, bz] of flats) {
    const len = Math.hypot(bx - ax, bz - az);
    const count = Math.max(2, Math.round(len / 6));
    const yaw = Math.atan2(-(bx - ax), -(bz - az)) + Math.PI / 2;
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const px = ax + (bx - ax) * t;
      const pz = az + (bz - az) * t;
      b.place('trestle', px, pz, { yaw });
      b.collideBox(Surface.Metal, undefined, px, b.ground(px, pz) + 0.45, pz, 0.9, 0.9, 0.2, yaw);
    }
  }

  // Collision for the pipe itself, sampled coarsely along the curve.
  const segments = 26;
  for (let i = 0; i < segments; i++) {
    const a = curve.getPointAt(i / segments);
    const c = curve.getPointAt((i + 1) / segments);
    const mid = a.clone().add(c).multiplyScalar(0.5);
    const len = a.distanceTo(c);
    const yaw = Math.atan2(-(c.x - a.x), -(c.z - a.z));
    b.collideBox(Surface.MetalThin, 0.012, mid.x, mid.y, mid.z, 0.18, 0.24, len + 0.1, yaw);
  }
}

/** A bowser trailer parked where water is actually drawn. */
function placeWaterBowser(b: PropBuilder): void {
  const x = 78.5;
  const z = -36.0;
  const y = b.ground(x, z);
  const yaw = 0.42;
  const tank = at(cyl(0.72, 0.72, 2.9, 14), 0, 0, 0, 0, 0, Math.PI / 2);
  const capA = at(sph(0.72, 12, 6), -1.45, 0, 0);
  const capB = at(sph(0.72, 12, 6), 1.45, 0, 0);
  const hatch = at(cyl(0.22, 0.22, 0.12, 10), 0.2, 0.72, 0);
  const body = mergeGeos([tank, capA, capB, hatch]);
  b.addUnique('steelPainted', at(body, x, y + 1.15, z, yaw));

  const chassis: THREE.BufferGeometry[] = [];
  chassis.push(at(box(3.5, 0.14, 0.16), 0, 0.36, -0.55));
  chassis.push(at(box(3.5, 0.14, 0.16), 0, 0.36, 0.55));
  chassis.push(at(box(0.5, 0.12, 1.26), -1.6, 0.36, 0));
  chassis.push(at(cyl(0.05, 0.05, 1.5, 6), -2.35, 0.42, 0, 0, 0, Math.PI / 2 + 0.25));
  chassis.push(at(box(0.06, 0.55, 0.06), -2.1, 0.1, 0));
  b.addUnique('steelDark', at(mergeGeos(chassis), x, y, z, yaw));

  const tyres: THREE.BufferGeometry[] = [];
  for (const oz of [-0.72, 0.72]) {
    tyres.push(at(cyl(0.36, 0.36, 0.22, 12), 0.35, 0.36, oz, 0, 0, Math.PI / 2));
  }
  b.addUnique('rubberTyre', at(mergeGeos(tyres), x, y, z, yaw));

  b.collideBox(Surface.MetalThin, 0.008, x, y + 1.15, z, 3.2, 1.5, 1.5, yaw);
  b.collideBox(Surface.Metal, undefined, x, y + 0.36, z, 3.6, 0.5, 1.3, yaw);
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Build the compound's prop layer.
 *
 * The returned chunk carries a `frameUpdate` that runs the LOD distance pass:
 * small props are culled beyond `quality.detailDistance`, medium props swap to
 * a simplified instanced version beyond `quality.lodDistance`. Both distances
 * are scaled by the scope magnification so that detail comes back when the
 * player is actually looking at it through 8x glass.
 */
export function buildProps(
  ctx: GameContext,
  materials: MaterialLibrary,
  terrain: ITerrain,
): WorldChunk {
  const rng = ctx.worldRng.fork(0x50_52_4f_50);
  const builder = new PropBuilder(terrain, rng);

  defineArchetypes(builder);

  placeMotorPool(builder, rng);
  placeCourtyard(builder, rng);
  placeBarracks(builder, rng);
  placeAdminDoor(builder, rng);
  placeGeneratorYard(builder, rng);
  placeFuelYard(builder, rng);
  placeStore(builder, rng);
  placeComms(builder, rng);
  placeAblution(builder, rng);
  placeGates(builder, rng);
  placeTowers(builder, rng);
  placeCoverClusters(builder, rng);
  placePerimeterLighting(builder);
  placePipeRun(builder);
  placeWaterBowser(builder);

  const built = builder.build(materials);

  // -- LOD pass -----------------------------------------------------------
  const sets = built.sets;
  let timer = 0;
  let lastZoom = -1;
  let lastX = Number.NaN;
  let lastY = 0;
  let lastZ = 0;
  let primed = false;

  const frameUpdate = (dt: number): void => {
    timer += dt;
    if (timer < 0.18) return;
    timer = 0;

    const player = ctx.player as IPlayer | undefined;
    if (!player) return;
    player.camera.getWorldPosition(_camPos);

    const weapon = ctx.weapon as IWeapon | undefined;
    let zoom = 1;
    if (weapon) {
      const snap = weapon.snapshot;
      zoom = 1 + Math.max(0, snap.magnification - 1) * Math.max(0, Math.min(1, snap.adsProgress)) * 0.55;
    }

    const moved =
      !primed ||
      Math.abs(_camPos.x - lastX) > 1.2 ||
      Math.abs(_camPos.y - lastY) > 1.2 ||
      Math.abs(_camPos.z - lastZ) > 1.2;
    if (!moved && Math.abs(zoom - lastZoom) < 0.05) return;

    primed = true;
    lastX = _camPos.x;
    lastY = _camPos.y;
    lastZ = _camPos.z;
    lastZoom = zoom;

    const quality = ctx.quality;
    const detail = quality.detailDistance * zoom;
    const lod = quality.lodDistance * zoom;
    for (let i = 0; i < sets.length; i++) {
      sets[i].refresh(_camPos.x, _camPos.y, _camPos.z, detail, lod);
    }
  };

  const dispose = (): void => {
    for (const geo of built.geometries) geo.dispose();
    built.group.clear();
  };

  return {
    group: built.group,
    colliders: built.colliders,
    shelters: [],
    frameUpdate,
    dispose,
  };
}
