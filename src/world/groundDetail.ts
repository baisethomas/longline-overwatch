/**
 * ============================================================================
 * GROUND DETAIL — the layer that sells "this place is used".
 * ============================================================================
 *
 *   TYRE TRACKS  ribbons of decal geometry along the routes vehicles actually
 *                drive: main gate to motor pool, motor pool to service gate,
 *                and a turning circle on the apron.
 *   FOOTPATHS    worn desire lines between the barracks, the ablution block,
 *                the admin door, the store and the gate. Compacted, darker,
 *                the loose sand blown clear of them.
 *   DEBRIS       pebble fields, a broken pallet, wind-collected litter in the
 *                north-east inside corner, dropped rebar, a rusted tin, and
 *                cigarette-butt-scale detail ONLY where a guard actually
 *                stands. A small pile of butts at a sentry post is worth ten
 *                random props.
 *   SAND DRIFTS  low wedges banked against the windward face of every wall and
 *                building, keyed off the WIND constants. This single detail
 *                does more for "believable desert installation" than almost
 *                anything else in the scene.
 *
 * Everything conforms to the terrain height. Everything decal-like carries a
 * polygon offset so it cannot z-fight with the ground it lies on.
 * ============================================================================
 */
import * as THREE from 'three';

import { RENDER_ORDER, WIND } from '../core/constants';
import { COMPOUND, GATES, POINTS_OF_INTEREST, STRUCTURES } from '../core/layout';
import type { GameContext } from '../core/context';
import type { IPlayer, ITerrain, IWeapon } from '../core/ports';
import type { Rng } from '../core/rng';
import { fbm2 } from '../core/rng';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import type { WorldChunk } from './chunk';

// ---------------------------------------------------------------------------
// Scratch
// ---------------------------------------------------------------------------

const _mat4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _pos = new THREE.Vector3();
const _scl = new THREE.Vector3(1, 1, 1);
const _camPos = new THREE.Vector3();
const _normal = new THREE.Vector3();

interface Pt {
  readonly x: number;
  readonly z: number;
}

// ---------------------------------------------------------------------------
// Ribbon builder — terrain-conforming decal strips with per-vertex alpha
// ---------------------------------------------------------------------------

class RibbonBuilder {
  readonly pos: number[] = [];
  readonly nrm: number[] = [];
  readonly uv: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];

  constructor(private readonly terrain: ITerrain) {}

  get empty(): boolean {
    return this.idx.length === 0;
  }

  /**
   * Lay a strip along `samples`, offset sideways by `lateral` metres.
   * Four columns give a soft edge: alpha ramps 0 -> a -> a -> 0 across width.
   */
  addStrip(
    samples: readonly Pt[],
    lateral: number,
    halfWidth: number,
    lift: number,
    alpha: number,
    uvScale: number,
    tint: readonly [number, number, number],
    noiseSeed: number,
  ): void {
    if (samples.length < 2) return;
    const cols = [-1, -0.48, 0.48, 1];
    const colAlpha = [0, 1, 1, 0];
    const base = this.pos.length / 3;
    let travelled = 0;

    for (let i = 0; i < samples.length; i++) {
      const p = samples[i];
      const prev = samples[Math.max(0, i - 1)];
      const next = samples[Math.min(samples.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const tl = Math.hypot(tx, tz) || 1;
      tx /= tl;
      tz /= tl;
      const px = -tz;
      const pz = tx;

      if (i > 0) travelled += Math.hypot(p.x - prev.x, p.z - prev.z);

      // Ends fade out; the middle is modulated so tracks thin where they
      // cross older ground and where the surface has blown back over.
      const total = samples.length - 1;
      const t = i / total;
      const endFade = Math.min(1, Math.min(t, 1 - t) * 12);
      const wear =
        0.45 +
        0.55 * fbm2(p.x * 0.05 + noiseSeed, p.z * 0.05 - noiseSeed, { octaves: 3, seed: noiseSeed });
      const a = alpha * endFade * wear;

      for (let c = 0; c < 4; c++) {
        const off = lateral + cols[c] * halfWidth;
        const vx = p.x + px * off;
        const vz = p.z + pz * off;
        const vy = this.terrain.heightAt(vx, vz) + lift;
        this.terrain.normalAt(vx, vz, _normal);
        this.pos.push(vx, vy, vz);
        this.nrm.push(_normal.x, _normal.y, _normal.z);
        this.uv.push(c / 3, travelled * uvScale);
        this.col.push(tint[0], tint[1], tint[2], a * colAlpha[c]);
      }
    }

    for (let i = 0; i < samples.length - 1; i++) {
      const r0 = base + i * 4;
      const r1 = r0 + 4;
      for (let c = 0; c < 3; c++) {
        this.idx.push(r0 + c, r1 + c, r1 + c + 1, r0 + c, r1 + c + 1, r0 + c + 1);
      }
    }
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    // itemSize 4 => three enables USE_COLOR_ALPHA, giving per-vertex opacity.
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 4));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** Resample a coarse route into evenly spaced samples. */
function resample(route: readonly (readonly [number, number])[], spacing: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < route.length - 1; i++) {
    const [ax, az] = route[i];
    const [bx, bz] = route[i + 1];
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.round(len / spacing));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push({ x: ax + (bx - ax) * t, z: az + (bz - az) * t });
    }
  }
  const last = route[route.length - 1];
  out.push({ x: last[0], z: last[1] });
  return out;
}

/** A closed circular route — the turning circle on the apron. */
function circleRoute(cx: number, cz: number, radius: number, steps: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    out.push({ x: cx + Math.cos(a) * radius, z: cz + Math.sin(a) * radius });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sand drifts
// ---------------------------------------------------------------------------

class DriftBuilder {
  readonly pos: number[] = [];
  readonly uv: number[] = [];
  readonly idx: number[] = [];

  constructor(private readonly terrain: ITerrain) {}

  get empty(): boolean {
    return this.idx.length === 0;
  }

  /**
   * Bank a wedge of sand along an edge. `ox, oz` is the outward direction the
   * drift piles onto — always the windward face.
   */
  addEdge(
    ax: number,
    az: number,
    bx: number,
    bz: number,
    ox: number,
    oz: number,
    peak: number,
    reach: number,
    seed: number,
  ): void {
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.6) return;
    const steps = Math.max(2, Math.round(len / 2.4));
    const base = this.pos.length / 3;

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = ax + (bx - ax) * t;
      const z = az + (bz - az) * t;
      // Drifts are lumpy along their length and taper toward the corners.
      const n = fbm2(x * 0.09 + seed, z * 0.09 - seed, { octaves: 3, seed });
      const taper = Math.min(1, Math.min(t, 1 - t) * 6 + 0.25);
      const h = peak * (0.42 + 0.78 * n) * taper;
      const w = reach * (0.6 + 0.7 * n);
      const ground = this.terrain.heightAt(x, z);

      // Three columns: at the wall, mid slope, and the feathered toe.
      this.pos.push(x, ground + h, z);
      this.pos.push(x + ox * w * 0.45, ground + h * 0.48, z + oz * w * 0.45);
      this.pos.push(x + ox * w, this.terrain.heightAt(x + ox * w, z + oz * w) + 0.012, z + oz * w);
      this.uv.push(t * 0.5, 0, t * 0.5, 0.5, t * 0.5, 1);
    }

    for (let i = 0; i < steps; i++) {
      const r0 = base + i * 3;
      const r1 = r0 + 3;
      this.idx.push(r0, r1, r1 + 1, r0, r1 + 1, r0 + 1);
      this.idx.push(r0 + 1, r1 + 1, r1 + 2, r0 + 1, r1 + 2, r0 + 2);
    }
  }

  toGeometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }
}

// ---------------------------------------------------------------------------
// Instanced debris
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

class DebrisSet {
  private src!: Float32Array;
  private centre!: Float32Array;
  private n = 0;

  constructor(
    readonly mesh: THREE.InstancedMesh,
    src: Float32Array,
    centre: Float32Array,
    n: number,
  ) {
    this.src = src;
    this.centre = centre;
    this.n = n;
  }

  primeFull(): void {
    for (let i = 0; i < this.n; i++) copyInstance([this.mesh], this.src, i, i);
    this.mesh.count = this.n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  refresh(cx: number, cy: number, cz: number, detail: number): void {
    const limit = detail * detail;
    let w = 0;
    const c = this.centre;
    for (let i = 0; i < this.n; i++) {
      const i3 = i * 3;
      const dx = c[i3] - cx;
      const dy = c[i3 + 1] - cy;
      const dz = c[i3 + 2] - cz;
      if (dx * dx + dy * dy + dz * dz > limit) continue;
      copyInstance([this.mesh], this.src, i, w);
      w++;
    }
    this.mesh.count = w;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}

interface DebrisPlacement {
  x: number;
  y: number;
  z: number;
  yaw: number;
  tilt: number;
  roll: number;
  scale: number;
}

function makeDebrisSet(
  name: string,
  geo: THREE.BufferGeometry,
  material: THREE.Material,
  placements: readonly DebrisPlacement[],
): { set: DebrisSet; mesh: THREE.InstancedMesh } {
  const n = placements.length;
  const src = new Float32Array(n * 16);
  const centre = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const p = placements[i];
    _euler.set(p.tilt, p.yaw, p.roll, 'YXZ');
    _quat.setFromEuler(_euler);
    _scl.set(p.scale, p.scale, p.scale);
    _pos.set(p.x, p.y, p.z);
    _mat4.compose(_pos, _quat, _scl);
    src.set(_mat4.elements, i * 16);
    centre[i * 3] = p.x;
    centre[i * 3 + 1] = p.y;
    centre[i * 3 + 2] = p.z;
  }
  const mesh = new THREE.InstancedMesh(geo, material, Math.max(1, n));
  mesh.name = `groundDetail.${name}`;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const set = new DebrisSet(mesh, src, centre, n);
  set.primeFull();
  return { set, mesh };
}

// ---------------------------------------------------------------------------
// Merge helper for one-off debris geometry
// ---------------------------------------------------------------------------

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
  const index = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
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
      for (let i = 0; i < g.index.count; i++) index[io++] = vo + g.index.getX(i);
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

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Vehicle routes. Vehicles never cut the courtyard — they hug the east side. */
const VEHICLE_ROUTES: readonly (readonly (readonly [number, number])[])[] = [
  // Main gate -> east side of the yard -> motor pool.
  [
    [GATES.main.centre, COMPOUND.maxZ + 24],
    [GATES.main.centre + 1, COMPOUND.maxZ + 2],
    [12, 76],
    [34, 68],
    [62, 56],
    [82, 30],
    [88, -4],
    [84, -30],
    [72, -40],
    [POINTS_OF_INTEREST.vehicle[0], POINTS_OF_INTEREST.vehicle[1]],
  ],
  // Motor pool -> service gate. Mirrors the HVT's escape route exactly.
  [
    [POINTS_OF_INTEREST.vehicle[0], POINTS_OF_INTEREST.vehicle[1]],
    [30, -62],
    [-6, -80],
    [GATES.service.centre, COMPOUND.minZ - 26],
  ],
  // A short spur to the admin block for deliveries.
  [
    [10, 74],
    [-6, 56],
    [-24, 28],
    [-38, 4],
    [-44, -4],
  ],
];

/** Worn desire lines. People take the shortest walk, always. */
const FOOT_ROUTES: readonly (readonly (readonly [number, number])[])[] = [
  // Barracks door -> ablution block.
  [
    [24, 38],
    [33, 32],
    [43, 25],
    [50, 21.5],
  ],
  // Barracks -> courtyard map table.
  [
    [22, 38],
    [17, 27],
    [12, 16],
    [9, 10],
  ],
  // Admin door -> map table. The HVT's own walk, worn in over months.
  [
    [-45, -7],
    [-31, 1],
    [-14, 5],
    [4, 7.5],
  ],
  // Admin door -> main gate.
  [
    [-44, -5],
    [-30, 20],
    [-12, 48],
    [0, 74],
    [GATES.main.centre, COMPOUND.maxZ - 1],
  ],
  // Store -> courtyard.
  [
    [-19, 53],
    [-15, 36],
    [-6, 20],
    [5, 10],
  ],
  // Comms shelter -> admin.
  [
    [-70, 43],
    [-61, 20],
    [-53, 2],
    [-48, -5],
  ],
  // Barracks -> motor pool, cutting the corner the way people do.
  [
    [40, 38],
    [52, 20],
    [60, -6],
    [62, -32],
    [63, -38],
  ],
];

/** Sentry posts. Only these get the small human debris. */
const SENTRY_POSTS: readonly (readonly [number, number])[] = [
  [-40, -6],
  [-52, -6],
  [96, 76],
  [96, -76],
  [GATES.main.centre + 6, COMPOUND.maxZ - 2],
];

// ---------------------------------------------------------------------------
// Debris scatter
// ---------------------------------------------------------------------------

function scatterPebbles(terrain: ITerrain, rng: Rng): DebrisPlacement[] {
  const out: DebrisPlacement[] = [];
  const fields: readonly (readonly [number, number, number])[] = [
    [-70, -30, 9],
    [-14, -40, 7],
    [40, -22, 8],
    [78, 8, 7],
    [30, 62, 6],
    [-34, 66, 7],
    [-96, 8, 8],
    [70, -66, 9],
    [-20, -74, 7],
    [130, 150, 14],
    [190, 236, 16],
    [236, 300, 15],
    [258, 344, 13],
    [300, 380, 16],
  ];
  for (const [cx, cz, radius] of fields) {
    const count = Math.round(radius * 3.4);
    for (let i = 0; i < count; i++) {
      const a = rng.range(0, Math.PI * 2);
      const r = Math.sqrt(rng.next()) * radius;
      const x = cx + Math.cos(a) * r;
      const z = cz + Math.sin(a) * r;
      out.push({
        x,
        y: terrain.heightAt(x, z) + 0.01,
        z,
        yaw: rng.range(0, Math.PI * 2),
        tilt: rng.spread(0.5),
        roll: rng.spread(0.5),
        scale: rng.range(0.55, 1.5),
      });
    }
  }
  return out;
}

function scatterLitter(terrain: ITerrain, rng: Rng): DebrisPlacement[] {
  const out: DebrisPlacement[] = [];
  // The wind-collected drift in the north-east inside corner of the wall.
  for (let i = 0; i < 34; i++) {
    const x = COMPOUND.maxX - Math.abs(rng.gaussian()) * 3.4 - 0.4;
    const z = COMPOUND.minZ + Math.abs(rng.gaussian()) * 3.8 + 0.4;
    out.push({
      x,
      y: terrain.heightAt(x, z) + 0.012 + rng.range(0, 0.05),
      z,
      yaw: rng.range(0, Math.PI * 2),
      tilt: rng.spread(0.6),
      roll: rng.spread(0.6),
      scale: rng.range(0.7, 1.7),
    });
  }
  // A thinner scatter caught along the inside of the east wall.
  for (let i = 0; i < 16; i++) {
    const x = COMPOUND.maxX - rng.range(0.3, 2.2);
    const z = rng.range(COMPOUND.minZ + 6, COMPOUND.minZ + 52);
    out.push({
      x,
      y: terrain.heightAt(x, z) + 0.012,
      z,
      yaw: rng.range(0, Math.PI * 2),
      tilt: rng.spread(0.5),
      roll: rng.spread(0.5),
      scale: rng.range(0.6, 1.3),
    });
  }
  return out;
}

function scatterButts(terrain: ITerrain, rng: Rng): DebrisPlacement[] {
  const out: DebrisPlacement[] = [];
  for (const [px, pz] of SENTRY_POSTS) {
    // A tight pile where the boots go, and a looser spray around it.
    const count = rng.int(14, 24);
    for (let i = 0; i < count; i++) {
      const a = rng.range(0, Math.PI * 2);
      const r = Math.abs(rng.gaussian()) * 0.42 + 0.1;
      const x = px + Math.cos(a) * r + 0.55;
      const z = pz + Math.sin(a) * r - 0.35;
      out.push({
        x,
        y: terrain.heightAt(x, z) + 0.006,
        z,
        yaw: rng.range(0, Math.PI * 2),
        tilt: Math.PI / 2,
        roll: rng.spread(0.25),
        scale: rng.range(0.85, 1.15),
      });
    }
  }
  return out;
}

function scatterTins(terrain: ITerrain, rng: Rng): DebrisPlacement[] {
  const out: DebrisPlacement[] = [];
  const spots: readonly (readonly [number, number])[] = [
    [-38.4, -4.2],
    [-51.6, -8.1],
    [12.6, 12.4],
    [30.5, 36.8],
    [61.4, -34.2],
    [93.2, 73.5],
    [93.8, -73.1],
    [-70.6, 42.4],
    [-14.2, 52.6],
    [50.2, 23.4],
  ];
  for (const [x, z] of spots) {
    out.push({
      x,
      y: terrain.heightAt(x, z) + 0.033,
      z,
      yaw: rng.range(0, Math.PI * 2),
      tilt: Math.PI / 2,
      roll: rng.spread(0.4),
      scale: rng.range(0.85, 1.15),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Build tyre tracks, footpaths, sand drifts and scattered debris.
 *
 * Returns no colliders: everything here is either flat decal geometry or a
 * drift under half a metre tall. Registering it would only fight the terrain
 * sampler that movement and ballistics already agree on.
 */
export function buildGroundDetail(
  ctx: GameContext,
  materials: MaterialLibrary,
  terrain: ITerrain,
): WorldChunk {
  const rng = ctx.worldRng.fork(0x47_52_4e_44);

  const group = new THREE.Group();
  group.name = 'groundDetail';
  const geometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const sets: DebrisSet[] = [];

  /** Clone a library decal material into a terrain-conforming decal. */
  const decalMaterial = (key: MaterialKey, offset: number): THREE.Material => {
    const mat = materials.get(key).clone();
    mat.name = `groundDetail.${key}`;
    mat.transparent = true;
    mat.depthWrite = false;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = offset;
    mat.polygonOffsetUnits = offset * 2;
    mat.side = THREE.FrontSide;
    // A 4-component colour attribute drives per-vertex opacity.
    (mat as THREE.Material & { vertexColors: boolean }).vertexColors = true;
    mat.needsUpdate = true;
    ownedMaterials.push(mat);
    return mat;
  };

  // -- tyre tracks ---------------------------------------------------------
  {
    const rb = new RibbonBuilder(terrain);
    const gauge = 0.94;
    let seed = 3;
    for (const route of VEHICLE_ROUTES) {
      const samples = resample(route, 1.8);
      rb.addStrip(samples, -gauge, 0.15, 0.028, 0.9, 0.42, [1, 1, 1], seed++);
      rb.addStrip(samples, gauge, 0.15, 0.028, 0.9, 0.42, [1, 1, 1], seed++);
    }
    // Turning circle on the motor pool apron, plus a tighter one in the yard.
    for (const [cx, cz, r] of [
      [POINTS_OF_INTEREST.vehicle[0] - 8, POINTS_OF_INTEREST.vehicle[1] + 11, 8.5],
      [26, -34, 6.5],
    ] as const) {
      const ring = circleRoute(cx, cz, r, 30);
      rb.addStrip(ring, -gauge, 0.15, 0.028, 0.72, 0.42, [1, 1, 1], seed++);
      rb.addStrip(ring, gauge, 0.15, 0.028, 0.72, 0.42, [1, 1, 1], seed++);
    }
    // Two deeper ruts where vehicles always stop in the same spot.
    const rutRoute: readonly (readonly [number, number])[] = [
      [POINTS_OF_INTEREST.vehicle[0] - 6, POINTS_OF_INTEREST.vehicle[1] + 2],
      [POINTS_OF_INTEREST.vehicle[0] + 6, POINTS_OF_INTEREST.vehicle[1] + 2],
    ];
    const ruts = resample(rutRoute, 1.2);
    rb.addStrip(ruts, -gauge, 0.19, 0.03, 1, 0.42, [0.86, 0.84, 0.8], seed++);
    rb.addStrip(ruts, gauge, 0.19, 0.03, 1, 0.42, [0.86, 0.84, 0.8], seed++);

    if (!rb.empty) {
      const geo = rb.toGeometry();
      const mesh = new THREE.Mesh(geo, decalMaterial('decalTyreTrack', -4));
      mesh.name = 'groundDetail.tyreTracks';
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.renderOrder = RENDER_ORDER.Decals;
      group.add(mesh);
      geometries.push(geo);
    }
  }

  // -- footpaths -----------------------------------------------------------
  {
    const rb = new RibbonBuilder(terrain);
    let seed = 71;
    for (const route of FOOT_ROUTES) {
      const samples = resample(route, 1.6);
      // Slightly darker and compacted; the sand has been walked clear of it.
      rb.addStrip(samples, 0, 0.42, 0.022, 0.62, 0.3, [0.72, 0.68, 0.62], seed++);
    }
    // A short, heavily worn patch at the map table and at the barracks door.
    for (const [cx, cz, r] of [
      [POINTS_OF_INTEREST.mapTable[0], POINTS_OF_INTEREST.mapTable[1], 2.6],
      [24, 38.2, 2.0],
      [-46, -7.4, 2.2],
    ] as const) {
      rb.addStrip(circleRoute(cx, cz, r, 16), 0, 0.75, 0.022, 0.5, 0.3, [0.72, 0.68, 0.62], seed++);
    }

    if (!rb.empty) {
      const geo = rb.toGeometry();
      const mesh = new THREE.Mesh(geo, decalMaterial('decalStain', -6));
      mesh.name = 'groundDetail.footpaths';
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.renderOrder = RENDER_ORDER.Decals + 1;
      group.add(mesh);
      geometries.push(geo);
    }
  }

  // -- scattered footprints at the posts -----------------------------------
  {
    const rb = new RibbonBuilder(terrain);
    let seed = 210;
    for (const [px, pz] of SENTRY_POSTS) {
      // A shuffled arc where a bored sentry has paced back and forth.
      const a0 = rng.range(0, Math.PI * 2);
      const route: [number, number][] = [];
      for (let i = 0; i <= 5; i++) {
        const t = i / 5;
        route.push([
          px + Math.cos(a0) * (t - 0.5) * 4.2 + rng.spread(0.3),
          pz + Math.sin(a0) * (t - 0.5) * 4.2 + rng.spread(0.3),
        ]);
      }
      rb.addStrip(resample(route, 1.1), 0, 0.34, 0.024, 0.55, 1.4, [1, 1, 1], seed++);
    }
    if (!rb.empty) {
      const geo = rb.toGeometry();
      const mesh = new THREE.Mesh(geo, decalMaterial('decalFootprint', -8));
      mesh.name = 'groundDetail.footprints';
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.renderOrder = RENDER_ORDER.Decals + 2;
      group.add(mesh);
      geometries.push(geo);
    }
  }

  // -- sand drifts ---------------------------------------------------------
  {
    // WIND.baseDirection is the yaw the wind blows TOWARD. Sand banks against
    // the face that meets the wind, so the windward direction is its negation.
    const blowX = -Math.sin(WIND.baseDirection);
    const blowZ = -Math.cos(WIND.baseDirection);
    const windwardX = -blowX;
    const windwardZ = -blowZ;

    const db = new DriftBuilder(terrain);
    let seed = 401;

    const faceDrift = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      ox: number,
      oz: number,
      peak: number,
      reach: number,
    ): void => {
      // Only faces that actually meet the wind collect a drift.
      if (ox * windwardX + oz * windwardZ < 0.22) return;
      db.addEdge(ax, az, bx, bz, ox, oz, peak, reach, seed++);
    };

    const t = COMPOUND.wallThickness;
    const oX = COMPOUND.maxX + t;
    const oZ = COMPOUND.minZ - t;

    // Outside of the perimeter wall: the faces the desert blows onto.
    faceDrift(oX, COMPOUND.minZ - t, oX, COMPOUND.maxZ + t, 1, 0, 0.72, 2.4);
    faceDrift(COMPOUND.minX - t, oZ, COMPOUND.maxX + t, oZ, 0, -1, 0.68, 2.3);
    // Inside the compound the same wind piles sand against the far walls.
    faceDrift(COMPOUND.minX, COMPOUND.minZ, COMPOUND.minX, COMPOUND.maxZ, 1, 0, 0.5, 1.9);
    faceDrift(COMPOUND.minX, COMPOUND.maxZ, COMPOUND.maxX, COMPOUND.maxZ, 0, -1, 0.46, 1.8);

    // Every solid building gets a drift on its windward faces.
    for (const s of STRUCTURES) {
      if (s.kind === 'canopy' || s.kind === 'sandbag') continue;
      const [cx, cz] = s.position;
      const hx = s.size[0] * 0.5;
      const hz = s.size[2] * 0.5;
      const peak = s.kind === 'tower' || s.kind === 'fuelTank' ? 0.42 : 0.55;
      const reach = peak * 3.2;
      faceDrift(cx + hx, cz - hz, cx + hx, cz + hz, 1, 0, peak, reach);
      faceDrift(cx - hx, cz - hz, cx + hx, cz - hz, 0, -1, peak, reach);
      faceDrift(cx - hx, cz - hz, cx - hx, cz + hz, -1, 0, peak * 0.6, reach * 0.7);
      faceDrift(cx - hx, cz + hz, cx + hx, cz + hz, 0, 1, peak * 0.6, reach * 0.7);
    }

    if (!db.empty) {
      const geo = db.toGeometry();
      const mesh = new THREE.Mesh(geo, materials.get('sandDrift'));
      mesh.name = 'groundDetail.sandDrifts';
      mesh.receiveShadow = true;
      mesh.castShadow = true;
      group.add(mesh);
      geometries.push(geo);
    }
  }

  // -- pebbles -------------------------------------------------------------
  {
    const geo = new THREE.IcosahedronGeometry(0.075, 0);
    geo.scale(1, 0.62, 1.15);
    const { set, mesh } = makeDebrisSet('pebbles', geo, materials.get('cliff'), scatterPebbles(terrain, rng));
    group.add(mesh);
    geometries.push(geo);
    sets.push(set);
  }

  // -- litter --------------------------------------------------------------
  {
    const geo = mergeGeos([
      new THREE.BoxGeometry(0.11, 0.014, 0.08),
      (() => {
        const g = new THREE.BoxGeometry(0.07, 0.012, 0.05);
        g.rotateY(0.7);
        g.translate(0.05, 0.012, 0.03);
        return g;
      })(),
    ]);
    const { set, mesh } = makeDebrisSet('litter', geo, materials.get('canvasShade'), scatterLitter(terrain, rng));
    mesh.castShadow = false;
    group.add(mesh);
    geometries.push(geo);
    sets.push(set);
  }

  // -- cigarette butts -----------------------------------------------------
  {
    const geo = new THREE.CylinderGeometry(0.0045, 0.0045, 0.022, 5);
    const { set, mesh } = makeDebrisSet('butts', geo, materials.get('canvasShade'), scatterButts(terrain, rng));
    mesh.castShadow = false;
    group.add(mesh);
    geometries.push(geo);
    sets.push(set);
  }

  // -- rusted tins ---------------------------------------------------------
  {
    const geo = mergeGeos([
      new THREE.CylinderGeometry(0.036, 0.036, 0.1, 8),
      (() => {
        const g = new THREE.CylinderGeometry(0.038, 0.038, 0.004, 8);
        g.translate(0, 0.052, 0);
        return g;
      })(),
    ]);
    const { set, mesh } = makeDebrisSet('tins', geo, materials.get('steelRusted'), scatterTins(terrain, rng));
    group.add(mesh);
    geometries.push(geo);
    sets.push(set);
  }

  // -- one-off debris: a broken pallet and dropped rebar --------------------
  {
    const px = 44.5;
    const pz = -18.5;
    const py = terrain.heightAt(px, pz);
    const boards: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 6; i++) {
      const g = new THREE.BoxGeometry(0.13, 0.028, rng.range(0.55, 0.82));
      g.rotateY(rng.spread(0.5));
      g.rotateX(rng.spread(0.06));
      g.translate(px + rng.spread(0.65), py + 0.016 + rng.range(0, 0.05), pz + rng.spread(0.6));
      boards.push(g);
    }
    // The bearer it broke off, still half-nailed.
    const bearer = new THREE.BoxGeometry(1.18, 0.075, 0.1);
    bearer.rotateY(0.5);
    bearer.rotateZ(0.14);
    bearer.translate(px - 0.35, py + 0.06, pz + 0.15);
    boards.push(bearer);
    const geo = mergeGeos(boards);
    const mesh = new THREE.Mesh(geo, materials.get('woodPallet'));
    mesh.name = 'groundDetail.brokenPallet';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    geometries.push(geo);
  }
  {
    const bars: THREE.BufferGeometry[] = [];
    for (const [bx, bz, yaw, len] of [
      [-30.5, 44.2, 0.9, 2.6],
      [-29.8, 44.6, 1.05, 2.2],
      [66.4, -30.2, 2.3, 3.1],
    ] as const) {
      const g = new THREE.CylinderGeometry(0.009, 0.009, len, 5);
      g.rotateZ(Math.PI / 2);
      g.rotateY(yaw);
      g.translate(bx, terrain.heightAt(bx, bz) + 0.009, bz);
      bars.push(g);
    }
    const geo = mergeGeos(bars);
    const mesh = new THREE.Mesh(geo, materials.get('steelRusted'));
    mesh.name = 'groundDetail.rebar';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    geometries.push(geo);
  }

  // -- per-frame -----------------------------------------------------------
  let timer = 0;
  let lastX = Number.NaN;
  let lastY = 0;
  let lastZ = 0;
  let lastZoom = -1;
  let primed = false;

  const frameUpdate = (dt: number): void => {
    timer += dt;
    if (timer < 0.25) return;
    timer = 0;

    const player = ctx.player as IPlayer | undefined;
    if (!player) return;
    player.camera.getWorldPosition(_camPos);

    const weapon = ctx.weapon as IWeapon | undefined;
    let zoom = 1;
    if (weapon) {
      const snap = weapon.snapshot;
      zoom =
        1 +
        Math.max(0, snap.magnification - 1) * Math.max(0, Math.min(1, snap.adsProgress)) * 0.55;
    }

    const moved =
      !primed ||
      Math.abs(_camPos.x - lastX) > 2 ||
      Math.abs(_camPos.y - lastY) > 2 ||
      Math.abs(_camPos.z - lastZ) > 2;
    if (!moved && Math.abs(zoom - lastZoom) < 0.05) return;

    primed = true;
    lastX = _camPos.x;
    lastY = _camPos.y;
    lastZ = _camPos.z;
    lastZoom = zoom;

    const detail = ctx.quality.detailDistance * zoom;
    for (let i = 0; i < sets.length; i++) {
      sets[i].refresh(_camPos.x, _camPos.y, _camPos.z, detail);
    }
  };

  const dispose = (): void => {
    for (const geo of geometries) geo.dispose();
    for (const mat of ownedMaterials) mat.dispose();
    ownedMaterials.length = 0;
    group.clear();
  };

  return {
    group,
    colliders: [],
    shelters: [],
    frameUpdate,
    dispose,
  };
}
