/**
 * ============================================================================
 * TERRAIN — heightfield generation, analytic sampling, chunked LOD mesh
 * ============================================================================
 *
 * COMPOSITION
 *   The landscape is AUTHORED first and fractal second. `TERRAIN_FEATURES` in
 *   core/layout.ts is a small set of control primitives (plateau / ridge / mesa
 *   / basin / wadi) that are composed on top of a low-amplitude desert base.
 *   The fractal only ever adds detail; it never decides where anything is.
 *
 *   Order of operations, per sample:
 *     1. base           low fbm swells + dunes + a ridged rocky term
 *     2. additive       plateau / ridge / mesa contributions, smooth-maxed in
 *     3. flatten        hard-edged plateaus and mesas level their own core
 *     4. wadi           channels are carved (subtractive)
 *     5. basin          basins level to their floor
 *     6. compound pad   COMPOUND footprint + padMargin flattened, bevelled out
 *     7. firing nests   a bench at each FIRING_POSITION plus a sightline notch
 *     8. detail         high-frequency noise, attenuated where an authored
 *                       feature dominates so the composition stays crisp
 *
 *   Step 7 is what makes the mission work. The ridge crest is deliberately
 *   asymmetric — a broad back slope facing away from the compound and a steep
 *   escarpment facing it — and each of the four FIRING_POSITIONS gets a level
 *   bench plus a notch cut along its sightline. `terrainSelfTest()` proves,
 *   numerically and against the *sampled* heightfield (not the analytic
 *   function), that all four sit on walkable ground at their authored Y and
 *   have unobstructed line of sight into the compound while prone.
 *
 * SAMPLING
 *   heightAt / normalAt / slopeAt / surfaceAt read a stored Float32Array with
 *   bilinear interpolation. No raycasts, no allocation, no Math.random. They
 *   are called by every combatant and by the player every fixed step.
 *
 * MESH
 *   A 10 x 10 grid of chunks, each 180 m square, each with five prebuilt LOD
 *   geometries and downward skirts to hide LOD cracks. Chunks that can never
 *   come near the playable region never build their fine LODs at all. Chunk
 *   meshes are frustum-culled by Three; LOD selection happens in frameUpdate,
 *   which touches presentation only.
 * ============================================================================
 */
import * as THREE from 'three';

import {
  RENDER_ORDER,
  TERRAIN_CELL,
  WORLD_HALF_EXTENT,
  WORLD_SEED,
} from '../core/constants';
import {
  COMPOUND,
  FIRING_POSITIONS,
  PLAYABLE_BOUNDS,
  TERRAIN_FEATURES,
  type TerrainFeature,
} from '../core/layout';
import type { ITerrain } from '../core/ports';
import { fbm2, ridged2 } from '../core/rng';
import { Surface, type QualitySettings, type System } from '../core/types';
import { clamp, clamp01, lerp, rad, smootherstep } from '../core/units';
import type { WorldChunk } from './chunk';

// ---------------------------------------------------------------------------
// Field geometry
// ---------------------------------------------------------------------------

/** Heightfield cells across the world on each axis. */
export const FIELD_CELLS = Math.round((WORLD_HALF_EXTENT * 2) / TERRAIN_CELL);
/** Heightfield samples across the world on each axis (cells + 1). */
export const FIELD_SIZE = FIELD_CELLS + 1;

const CHUNKS_PER_AXIS = 10;
/** Heightfield cells spanned by one chunk. Must divide FIELD_CELLS exactly. */
const CHUNK_CELLS = FIELD_CELLS / CHUNKS_PER_AXIS;
const CHUNK_SPAN = CHUNK_CELLS * TERRAIN_CELL;

/**
 * Decimation step per LOD, chosen from `quality.terrainSegments`. Every entry
 * must divide CHUNK_CELLS or the chunk grid will not close.
 */
const LOD_LADDERS: readonly (readonly number[])[] = [
  [4, 10, 20, 30, 60],
  [2, 5, 10, 20, 60],
  [1, 3, 6, 15, 30],
  [1, 2, 5, 12, 30],
];
const LOD_COUNT = 5;

/** Camera distance (to the chunk's bounds) at which each LOD takes over. */
const LOD_DISTANCE = [110, 260, 560, 1100] as const;
/** Hysteresis band so a chunk on a boundary does not flip every frame. */
const LOD_HYSTERESIS = 0.12;

/**
 * How much detail a chunk is ALLOWED, by its distance from the region the
 * player can actually reach. Keeps fine geometry out of memory for the 80 % of
 * the world that is only ever a silhouette.
 */
const DETAIL_CAP_DISTANCE = [150, 380, 800] as const;

/** Tiling scale for the terrain material's `uv`, metres per uv unit. */
export const TERRAIN_UV_SCALE = 8;

// ---------------------------------------------------------------------------
// Generation tunables. Every number here was fitted against the authored
// heights in layout.ts — see terrainSelfTest(). Do not adjust casually.
// ---------------------------------------------------------------------------

const GEN = {
  /** Base desert. */
  baseBias: -1.2,
  broadFrequency: 0.00085,
  broadAmplitude: 8.5,
  duneFrequency: 0.0042,
  duneAmplitude: 3.2,
  rockFrequency: 0.0021,
  rockAmplitude: 2.6,
  /** High-frequency surface detail. */
  detailFrequency: 0.035,
  detailAmplitude: 0.9,
  /** Detail retained where an authored feature is at full strength. */
  detailFloor: 0.22,
  /** Smooth-max blend width between the base and a feature toe, metres. */
  softBlend: 2.6,
  /** Crest droop coefficient for ridges: h = H * (1 - drop * u^p). */
  ridgeDrop: 1.45,
  /** Exponent on the slope facing AWAY from the compound (broad back). */
  ridgeBackExponent: 1,
  /** Exponent on the slope facing the compound (steep escarpment). */
  ridgeFrontExponent: 0.15,
  /** Mesa flank erosion depth, as a fraction of the mesa height. */
  mesaErosion: 0.12,
  /** Sharpness above which a radial feature also levels its own core. */
  flattenSharpnessMin: 1.6,
  flattenSharpnessRange: 1.2,
  /** Bevel width from the flattened compound pad down to natural ground. */
  padBevel: 26,
} as const;

/** Firing-nest shaping. See the header note on step 7. */
const NEST = {
  /** Radius of the perfectly level bench, metres. */
  padCore: 4,
  /** Radius at which the bench has blended back into natural ground. */
  padEdge: 10,
  /** Half-width of the sightline notch floor. */
  laneCore: 6,
  /** Half-width at which the notch has blended out. */
  laneEdge: 22,
  /** How far the notch runs toward the compound. */
  laneLength: 110,
  /** Length over which the notch fades out at its far end. */
  laneFade: 30,
  /** Extra headroom cut below the sightline, metres. */
  margin: 0.55,
  /** Distance over which that headroom ramps in, so the lip stays smooth. */
  marginRamp: 6,
} as const;

/**
 * Points inside the compound the nests must be able to see. The notch ceiling
 * follows the steepest of these sightlines, so every one of them is cleared.
 */
const NEST_TARGETS: readonly (readonly [number, number, number])[] = [
  [8, 8, 2.0], // courtyard / map table
  [-46, -18, 2.0], // admin block
  [64, -46, 2.0], // motor pool
  [90, 80, 1.35], // inside the south-east wall corner — the steepest line
  [-6, -80, 1.35], // service gate
];

// ---------------------------------------------------------------------------
// Surface splat thresholds
// ---------------------------------------------------------------------------

const SPLAT = {
  rockSlopeMin: rad(24),
  rockSlopeMax: rad(42),
  gravelSlopeMin: rad(7),
  gravelSlopeMax: rad(20),
  /** Altitude band over which high ground turns rocky regardless of slope. */
  rockAltitudeMin: 38,
  rockAltitudeMax: 62,
  rockAltitudeWeight: 0.75,
  /** Noise that breaks up the slope thresholds so bands are not contour lines. */
  breakupFrequency: 0.02,
  breakupAmount: 0.24,
  /** Sand drifts collect in the flats. */
  driftFrequency: 0.006,
  driftAmount: 0.45,
  /** Graded gravel apron reaching this far beyond the compound pad. */
  apron: 30,
} as const;

// ---------------------------------------------------------------------------
// Precomputed feature frames — built once, read per sample. No allocation
// happens inside heightAt or any of its helpers.
// ---------------------------------------------------------------------------

interface RidgeFrame {
  readonly height: number;
  readonly ax: number;
  readonly az: number;
  /** Unit vector along the ridge axis. */
  readonly ux: number;
  readonly uz: number;
  /** Unit perpendicular pointing AWAY from the compound centre. */
  readonly nx: number;
  readonly nz: number;
  readonly length: number;
  readonly halfWidth: number;
  readonly backExponent: number;
  readonly frontExponent: number;
  readonly tail: number;
}

interface RadialFrame {
  readonly kind: TerrainFeature['kind'];
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly height: number;
  /** Normalised radius at which the additive falloff begins. */
  readonly edge: number;
  /** Normalised radius of the level core. */
  readonly flat: number;
  /** 0..1 — how strongly this feature levels its core. Soft dunes do not. */
  readonly flatten: number;
}

interface WadiFrame {
  readonly depth: number;
  readonly ax: number;
  readonly az: number;
  readonly ux: number;
  readonly uz: number;
  readonly length: number;
  readonly halfWidth: number;
  readonly edge: number;
  readonly tail: number;
}

interface NestFrame {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Unit direction toward the compound. */
  readonly dx: number;
  readonly dz: number;
  /** Steepest required sightline gradient, metres of drop per metre out. */
  readonly slope: number;
}

const featureEdge = (sharpness: number): number => clamp(1 / sharpness, 0.05, 0.9);

function buildRidgeFrames(): RidgeFrame[] {
  const out: RidgeFrame[] = [];
  for (const f of TERRAIN_FEATURES) {
    if (f.kind !== 'ridge' || !f.to) continue;
    const ax = f.at[0];
    const az = f.at[1];
    const dx = f.to[0] - ax;
    const dz = f.to[1] - az;
    const length = Math.hypot(dx, dz);
    if (length < 1e-6) continue;
    const ux = dx / length;
    const uz = dz / length;
    let nx = uz;
    let nz = -ux;
    // Orient the "back" normal away from the compound at the origin.
    const mx = ax + dx * 0.5;
    const mz = az + dz * 0.5;
    if (-mx * nx + -mz * nz > 0) {
      nx = -nx;
      nz = -nz;
    }
    const halfWidth = (f.width ?? f.radius) * 0.5;
    out.push({
      height: f.height,
      ax,
      az,
      ux,
      uz,
      nx,
      nz,
      length,
      halfWidth,
      backExponent: 1 + f.sharpness * GEN.ridgeBackExponent,
      frontExponent: 1 + f.sharpness * GEN.ridgeFrontExponent,
      tail: Math.max(halfWidth, f.radius * 0.35),
    });
  }
  return out;
}

function buildRadialFrames(): RadialFrame[] {
  const out: RadialFrame[] = [];
  for (const f of TERRAIN_FEATURES) {
    if (f.kind !== 'plateau' && f.kind !== 'mesa' && f.kind !== 'basin') continue;
    out.push({
      kind: f.kind,
      x: f.at[0],
      z: f.at[1],
      radius: f.radius,
      height: f.height,
      edge: featureEdge(f.sharpness),
      flat: clamp(1 / f.sharpness, 0.05, 0.75),
      flatten: clamp01((f.sharpness - GEN.flattenSharpnessMin) / GEN.flattenSharpnessRange),
    });
  }
  return out;
}

function buildWadiFrames(): WadiFrame[] {
  const out: WadiFrame[] = [];
  for (const f of TERRAIN_FEATURES) {
    if (f.kind !== 'wadi' || !f.to) continue;
    const ax = f.at[0];
    const az = f.at[1];
    const dx = f.to[0] - ax;
    const dz = f.to[1] - az;
    const length = Math.hypot(dx, dz);
    if (length < 1e-6) continue;
    const halfWidth = (f.width ?? f.radius) * 0.5;
    out.push({
      depth: f.height,
      ax,
      az,
      ux: dx / length,
      uz: dz / length,
      length,
      halfWidth,
      edge: featureEdge(f.sharpness),
      tail: Math.max(halfWidth, f.radius * 0.35),
    });
  }
  return out;
}

function buildNestFrames(): NestFrame[] {
  const out: NestFrame[] = [];
  for (const fp of FIRING_POSITIONS) {
    const x = fp.position[0];
    const y = fp.position[1];
    const z = fp.position[2];
    let slope = 0;
    for (const t of NEST_TARGETS) {
      const d = Math.hypot(t[0] - x, t[1] - z);
      if (d < 1e-3) continue;
      const s = (t[2] - y) / d;
      if (s < slope) slope = s;
    }
    const toCompound = Math.hypot(x, z);
    if (toCompound < 1e-3) continue;
    out.push({ id: fp.id, x, y, z, dx: -x / toCompound, dz: -z / toCompound, slope });
  }
  return out;
}

const RIDGES = buildRidgeFrames();
const RADIALS = buildRadialFrames();
const WADIS = buildWadiFrames();
const NESTS = buildNestFrames();

const PAD_HALF_X = COMPOUND.maxX + COMPOUND.padMargin;
const PAD_HALF_Z = COMPOUND.maxZ + COMPOUND.padMargin;

/** Smooth maximum — blends a feature toe into the base without a crease. */
const smoothMax = (a: number, b: number, k: number): number => {
  const h = clamp01(0.5 + (0.5 * (b - a)) / k);
  return lerp(a, b, h) + k * h * (1 - h);
};

/** 0..1 mask of the flattened compound pad, including its bevel. */
export function compoundPadMask(x: number, z: number): number {
  const dx = Math.abs(x) - PAD_HALF_X;
  const dz = Math.abs(z) - PAD_HALF_Z;
  const outside = Math.hypot(dx > 0 ? dx : 0, dz > 0 ? dz : 0);
  return 1 - smootherstep(0, GEN.padBevel, outside);
}

// ---------------------------------------------------------------------------
// The generator itself
// ---------------------------------------------------------------------------

/** Scratch used only by generate(); never read across calls. */
let genWeight = 0;

/**
 * Analytic ground height for a world position. This is the ONLY definition of
 * the landscape; the heightfield array is just a cache of it.
 */
function generate(x: number, z: number, seeds: Int32Array): number {
  let h =
    GEN.baseBias +
    fbm2(x * GEN.broadFrequency, z * GEN.broadFrequency, { octaves: 4, seed: seeds[0] }) *
      GEN.broadAmplitude +
    (fbm2(x * GEN.duneFrequency, z * GEN.duneFrequency, { octaves: 4, seed: seeds[1] }) - 0.5) *
      GEN.duneAmplitude;
  const rocky = ridged2(x * GEN.rockFrequency, z * GEN.rockFrequency, {
    octaves: 4,
    seed: seeds[2],
  });
  h += rocky * rocky * GEN.rockAmplitude;

  let weight = 0;

  // --- 2. additive ridges ---------------------------------------------------
  for (let i = 0; i < RIDGES.length; i++) {
    const r = RIDGES[i];
    const px = x - r.ax;
    const pz = z - r.az;
    const along = px * r.ux + pz * r.uz;
    const side = px * r.nx + pz * r.nz;
    const u = Math.abs(side) / r.halfWidth;
    const profile =
      1 - GEN.ridgeDrop * Math.pow(u, side >= 0 ? r.backExponent : r.frontExponent);
    if (profile <= 0) continue;
    const over = along < 0 ? -along : along > r.length ? along - r.length : 0;
    const end = over > 0 ? 1 - smootherstep(0, 1, over / r.tail) : 1;
    if (end <= 0) continue;
    const contribution = r.height * profile * end;
    if (contribution > 0) {
      h = smoothMax(h, contribution, GEN.softBlend);
      const m = clamp01(profile * end);
      if (m > weight) weight = m;
    }
  }

  // --- 2b. additive plateaus and mesas --------------------------------------
  for (let i = 0; i < RADIALS.length; i++) {
    const f = RADIALS[i];
    if (f.kind === 'basin') continue;
    const u = Math.hypot(x - f.x, z - f.z) / f.radius;
    const fall = 1 - smootherstep(f.edge, 1, u);
    if (fall <= 0) continue;
    let contribution = f.height * fall;
    if (f.kind === 'mesa') {
      // Gullies down the flanks only — the cap stays clean.
      const band = smootherstep(0.02, 0.4, fall) * smootherstep(1, 0.6, fall);
      if (band > 0) {
        contribution -=
          band * ridged2(x * 0.011, z * 0.011, { octaves: 4, seed: seeds[4] }) * f.height * GEN.mesaErosion;
      }
    }
    if (contribution > 0) {
      h = smoothMax(h, contribution, GEN.softBlend);
      if (fall > weight) weight = fall;
    }
  }

  // --- 3. hard features level their own core --------------------------------
  for (let i = 0; i < RADIALS.length; i++) {
    const f = RADIALS[i];
    if (f.kind === 'basin' || f.flatten <= 0) continue;
    const u = Math.hypot(x - f.x, z - f.z) / f.radius;
    if (u >= f.flat * 2) continue;
    const m = (1 - smootherstep(f.flat, f.flat * 2, u)) * f.flatten;
    if (m > 0) {
      h = lerp(h, f.height, m);
      if (m > weight) weight = m;
    }
  }

  // --- 4. wadis carve -------------------------------------------------------
  for (let i = 0; i < WADIS.length; i++) {
    const w = WADIS[i];
    const px = x - w.ax;
    const pz = z - w.az;
    const along = px * w.ux + pz * w.uz;
    const side = px * -w.uz + pz * w.ux;
    const cross = 1 - smootherstep(w.edge, 1, Math.abs(side) / w.halfWidth);
    if (cross <= 0) continue;
    const over = along < 0 ? -along : along > w.length ? along - w.length : 0;
    const end = over > 0 ? 1 - smootherstep(0, 1, over / w.tail) : 1;
    const m = cross * end;
    if (m > 0) {
      h += w.depth * m;
      if (m > weight) weight = m;
    }
  }

  // --- 5. basins level to their floor ---------------------------------------
  for (let i = 0; i < RADIALS.length; i++) {
    const f = RADIALS[i];
    if (f.kind !== 'basin') continue;
    const u = Math.hypot(x - f.x, z - f.z) / f.radius;
    const m = 1 - smootherstep(f.edge, 1, u);
    if (m > 0) {
      h = lerp(h, f.height, m);
      if (m > weight) weight = m;
    }
  }

  // --- 6. compound pad ------------------------------------------------------
  const pad = compoundPadMask(x, z);
  if (pad > 0) {
    h = lerp(h, COMPOUND.padHeight, pad);
    if (pad > weight) weight = pad;
  }

  // --- 7a. firing nest benches ---------------------------------------------
  for (let i = 0; i < NESTS.length; i++) {
    const n = NESTS[i];
    const r = Math.hypot(x - n.x, z - n.z);
    if (r >= NEST.padEdge) continue;
    const m = 1 - smootherstep(NEST.padCore, NEST.padEdge, r);
    if (m > 0) {
      h = lerp(h, n.y, m);
      if (m > weight) weight = m;
    }
  }

  // --- 7b. firing nest sightline notches ------------------------------------
  for (let i = 0; i < NESTS.length; i++) {
    const n = NESTS[i];
    const px = x - n.x;
    const pz = z - n.z;
    const s = px * n.dx + pz * n.dz;
    if (s <= 0 || s >= NEST.laneLength) continue;
    const lateral = Math.abs(px * -n.dz + pz * n.dx);
    if (lateral >= NEST.laneEdge) continue;
    const m =
      (1 - smootherstep(NEST.laneCore, NEST.laneEdge, lateral)) *
      (1 - smootherstep(NEST.laneLength - NEST.laneFade, NEST.laneLength, s));
    if (m <= 0) continue;
    const ceiling = n.y + n.slope * s - NEST.margin * smootherstep(0, NEST.marginRamp, s);
    if (h > ceiling) {
      h -= m * (h - ceiling);
      if (m > weight) weight = m;
    }
  }

  // --- 8. detail ------------------------------------------------------------
  const scale = (GEN.detailFloor + (1 - GEN.detailFloor) * (1 - clamp01(weight))) * (1 - pad);
  if (scale > 0) {
    h +=
      (fbm2(x * GEN.detailFrequency, z * GEN.detailFrequency, { octaves: 3, seed: seeds[3] }) -
        0.5) *
      GEN.detailAmplitude *
      scale;
  }

  genWeight = weight;
  return h;
}

// ---------------------------------------------------------------------------
// Public sampler contract. Collision depends on this shape, not on the class.
// ---------------------------------------------------------------------------

export interface TerrainSampler extends ITerrain {
  /** Lowest sample in the heightfield, metres. */
  readonly minHeight: number;
  /** Highest sample in the heightfield, metres. */
  readonly maxHeight: number;
  /**
   * Largest |gradient| anywhere in the field. A segment marcher can advance
   * `clearance / (1 + maxGradient)` and be guaranteed not to tunnel.
   */
  readonly maxGradient: number;
  /** Sample spacing, metres. */
  readonly cellSize: number;
  /** Half-extent of the sampled region, metres. */
  readonly halfExtent: number;
  /** Blend weights at (x, z): x = sand, y = gravel, z = rock. Sums to 1. */
  splatAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3;
}

// ---------------------------------------------------------------------------
// Terrain
// ---------------------------------------------------------------------------

export interface TerrainOptions {
  readonly quality: QualitySettings;
  /**
   * The shared terrain material, normally `materials.get('terrain')`. If it is
   * omitted Terrain builds one plain fallback material so the world still
   * renders; that fallback is disposed with the terrain.
   */
  readonly material?: THREE.Material | null;
  readonly seed?: number;
}

interface ChunkRecord {
  readonly mesh: THREE.Mesh;
  readonly geometries: (THREE.BufferGeometry | null)[];
  /** Finest LOD this chunk is permitted to build. */
  readonly minLod: number;
  readonly centreX: number;
  readonly centreZ: number;
  readonly halfSpan: number;
  lod: number;
}

const scratchNormal = new THREE.Vector3();
const scratchSplat = new THREE.Vector3();
const scratchCamera = new THREE.Vector3();

export class Terrain implements ITerrain, TerrainSampler, System {
  readonly name = 'terrain';

  /** Add this to the scene. Also exposed through `chunk` for world/index.ts. */
  readonly group = new THREE.Group();
  /** WorldChunk view. Terrain collision is analytic, so it ships no colliders. */
  readonly chunk: WorldChunk;

  readonly cellSize = TERRAIN_CELL;
  readonly halfExtent = WORLD_HALF_EXTENT;
  readonly size = FIELD_SIZE;

  minHeight = 0;
  maxHeight = 0;
  maxGradient = 0;

  /** Row-major [z * FIELD_SIZE + x] heights, metres. */
  private readonly field: Float32Array;
  /** Authored-feature dominance 0..255, used for the splat and by debug tools. */
  private readonly dominance: Uint8Array;
  private readonly seeds = new Int32Array(5);
  private readonly chunks: ChunkRecord[] = [];
  private readonly lodSteps: readonly number[];
  private readonly material: THREE.Material;
  private readonly ownsMaterial: boolean;
  private viewer: THREE.Object3D | null = null;

  constructor(options: TerrainOptions) {
    const seed = (options.seed ?? WORLD_SEED) >>> 0;
    this.seeds[0] = (seed ^ 0x11) | 0;
    this.seeds[1] = (seed ^ 0x2237) | 0;
    this.seeds[2] = (seed ^ 0x51f1) | 0;
    this.seeds[3] = (seed ^ 0x7a3d) | 0;
    this.seeds[4] = (seed ^ 0x1ce9) | 0;

    if (!Number.isInteger(CHUNK_CELLS)) {
      console.error(
        `[terrain] FIELD_CELLS ${FIELD_CELLS} is not divisible by ${CHUNKS_PER_AXIS}; chunk grid will not close.`,
      );
    }

    this.field = new Float32Array(FIELD_SIZE * FIELD_SIZE);
    this.dominance = new Uint8Array(FIELD_SIZE * FIELD_SIZE);
    this.buildField();

    const segments = options.quality.terrainSegments;
    this.lodSteps =
      segments <= 128
        ? LOD_LADDERS[0]
        : segments <= 192
          ? LOD_LADDERS[1]
          : segments <= 256
            ? LOD_LADDERS[2]
            : LOD_LADDERS[3];

    if (options.material) {
      this.material = options.material;
      this.ownsMaterial = false;
    } else {
      this.material = createFallbackTerrainMaterial();
      this.ownsMaterial = true;
    }

    this.group.name = 'terrain';
    this.buildChunks();

    this.chunk = {
      group: this.group,
      colliders: [],
      shelters: [],
      dispose: () => this.dispose(),
    };
  }

  // -- generation ----------------------------------------------------------

  private buildField(): void {
    const field = this.field;
    const dominance = this.dominance;
    const seeds = this.seeds;
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = 0; j < FIELD_SIZE; j++) {
      const z = -WORLD_HALF_EXTENT + j * TERRAIN_CELL;
      const row = j * FIELD_SIZE;
      for (let i = 0; i < FIELD_SIZE; i++) {
        const h = generate(-WORLD_HALF_EXTENT + i * TERRAIN_CELL, z, seeds);
        field[row + i] = h;
        dominance[row + i] = (clamp01(genWeight) * 255) | 0;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    this.minHeight = lo;
    this.maxHeight = hi;

    // Largest gradient anywhere — the collision marcher relies on this bound.
    let g = 0;
    const inv = 1 / (2 * TERRAIN_CELL);
    for (let j = 1; j < FIELD_SIZE - 1; j++) {
      const row = j * FIELD_SIZE;
      for (let i = 1; i < FIELD_SIZE - 1; i++) {
        const dx = (field[row + i + 1] - field[row + i - 1]) * inv;
        const dz = (field[row + FIELD_SIZE + i] - field[row - FIELD_SIZE + i]) * inv;
        const m = dx * dx + dz * dz;
        if (m > g) g = m;
      }
    }
    this.maxGradient = Math.sqrt(g);
  }

  // -- ITerrain ------------------------------------------------------------

  heightAt(x: number, z: number): number {
    const fx = clamp((x + WORLD_HALF_EXTENT) / TERRAIN_CELL, 0, FIELD_CELLS - 1e-4);
    const fz = clamp((z + WORLD_HALF_EXTENT) / TERRAIN_CELL, 0, FIELD_CELLS - 1e-4);
    const i = fx | 0;
    const j = fz | 0;
    const tx = fx - i;
    const tz = fz - j;
    const row = j * FIELD_SIZE + i;
    const a = this.field[row];
    const b = this.field[row + 1];
    const c = this.field[row + FIELD_SIZE];
    const d = this.field[row + FIELD_SIZE + 1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  }

  normalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const e = TERRAIN_CELL;
    const dx = (this.heightAt(x + e, z) - this.heightAt(x - e, z)) / (2 * e);
    const dz = (this.heightAt(x, z + e) - this.heightAt(x, z - e)) / (2 * e);
    const inv = 1 / Math.sqrt(dx * dx + dz * dz + 1);
    return out.set(-dx * inv, inv, -dz * inv);
  }

  slopeAt(x: number, z: number): number {
    const e = TERRAIN_CELL;
    const dx = (this.heightAt(x + e, z) - this.heightAt(x - e, z)) / (2 * e);
    const dz = (this.heightAt(x, z + e) - this.heightAt(x, z - e)) / (2 * e);
    return Math.atan(Math.hypot(dx, dz));
  }

  splatAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const slope = this.slopeAt(x, z);
    const height = this.heightAt(x, z);
    const breakup =
      (fbm2(x * SPLAT.breakupFrequency, z * SPLAT.breakupFrequency, {
        octaves: 3,
        seed: this.seeds[2],
      }) -
        0.5) *
      SPLAT.breakupAmount;

    let rock = smootherstep(
      SPLAT.rockSlopeMin,
      SPLAT.rockSlopeMax,
      slope + breakup * SPLAT.rockSlopeMax,
    );
    const high =
      smootherstep(SPLAT.rockAltitudeMin, SPLAT.rockAltitudeMax, height) *
      SPLAT.rockAltitudeWeight;
    if (high > rock) rock = high;
    rock = clamp01(rock);

    let gravel =
      smootherstep(
        SPLAT.gravelSlopeMin,
        SPLAT.gravelSlopeMax,
        slope + breakup * SPLAT.gravelSlopeMax,
      ) *
      (1 - rock);

    // Graded apron in and around the compound.
    const apronDx = Math.abs(x) - PAD_HALF_X - SPLAT.apron;
    const apronDz = Math.abs(z) - PAD_HALF_Z - SPLAT.apron;
    const apron =
      1 -
      smootherstep(
        0,
        GEN.padBevel,
        Math.hypot(apronDx > 0 ? apronDx : 0, apronDz > 0 ? apronDz : 0),
      );
    const apronGravel = apron * (1 - rock);
    if (apronGravel > gravel) gravel = apronGravel;

    const drift =
      fbm2(x * SPLAT.driftFrequency, z * SPLAT.driftFrequency, {
        octaves: 3,
        seed: this.seeds[1],
      }) * SPLAT.driftAmount;
    let sand = clamp01(1 - rock - gravel) + drift * (1 - rock);
    if (sand < 0) sand = 0;

    const total = sand + gravel + rock;
    if (total <= 1e-5) return out.set(1, 0, 0);
    return out.set(sand / total, gravel / total, rock / total);
  }

  surfaceAt(x: number, z: number): Surface {
    const s = this.splatAt(x, z, scratchSplat);
    if (s.z >= s.y && s.z >= s.x) return Surface.Rock;
    if (s.y >= s.x) return Surface.Gravel;
    return Surface.Sand;
  }

  /** 0..1 — how completely an authored feature owns this sample. */
  dominanceAt(x: number, z: number): number {
    const fx = clamp((x + WORLD_HALF_EXTENT) / TERRAIN_CELL, 0, FIELD_CELLS);
    const fz = clamp((z + WORLD_HALF_EXTENT) / TERRAIN_CELL, 0, FIELD_CELLS);
    return this.dominance[(Math.round(fz) | 0) * FIELD_SIZE + (Math.round(fx) | 0)] / 255;
  }

  // -- mesh ----------------------------------------------------------------

  private buildChunks(): void {
    for (let cz = 0; cz < CHUNKS_PER_AXIS; cz++) {
      for (let cx = 0; cx < CHUNKS_PER_AXIS; cx++) {
        const originX = -WORLD_HALF_EXTENT + cx * CHUNK_SPAN;
        const originZ = -WORLD_HALF_EXTENT + cz * CHUNK_SPAN;
        const centreX = originX + CHUNK_SPAN * 0.5;
        const centreZ = originZ + CHUNK_SPAN * 0.5;
        const minLod = this.detailCapFor(originX, originZ);
        const geometries: (THREE.BufferGeometry | null)[] = [null, null, null, null, null];
        geometries[minLod] = this.buildChunkGeometry(cx, cz, this.lodSteps[minLod]);
        for (let lod = minLod + 1; lod < LOD_COUNT; lod++) {
          geometries[lod] = this.buildChunkGeometry(cx, cz, this.lodSteps[lod]);
        }

        const mesh = new THREE.Mesh(geometries[minLod] as THREE.BufferGeometry, this.material);
        mesh.name = `terrain_${cx}_${cz}`;
        mesh.position.set(originX, 0, originZ);
        mesh.receiveShadow = true;
        mesh.castShadow = false;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        mesh.renderOrder = RENDER_ORDER.Terrain;
        mesh.userData.terrainChunk = true;
        this.group.add(mesh);

        this.chunks.push({
          mesh,
          geometries,
          minLod,
          centreX,
          centreZ,
          halfSpan: CHUNK_SPAN * 0.5,
          lod: minLod,
        });
      }
    }
  }

  /** Coarsest LOD a chunk must never go finer than, by reachability. */
  private detailCapFor(originX: number, originZ: number): number {
    const dx = Math.max(PLAYABLE_BOUNDS.minX - (originX + CHUNK_SPAN), originX - PLAYABLE_BOUNDS.maxX, 0);
    const dz = Math.max(PLAYABLE_BOUNDS.minZ - (originZ + CHUNK_SPAN), originZ - PLAYABLE_BOUNDS.maxZ, 0);
    const d = Math.hypot(dx, dz);
    if (d < DETAIL_CAP_DISTANCE[0]) return 0;
    if (d < DETAIL_CAP_DISTANCE[1]) return 1;
    if (d < DETAIL_CAP_DISTANCE[2]) return 2;
    return 3;
  }

  private buildChunkGeometry(cx: number, cz: number, step: number): THREE.BufferGeometry {
    const segs = CHUNK_CELLS / step;
    const n = segs + 1;
    const originX = -WORLD_HALF_EXTENT + cx * CHUNK_SPAN;
    const originZ = -WORLD_HALF_EXTENT + cz * CHUNK_SPAN;
    const spacing = step * TERRAIN_CELL;
    const skirtDepth = Math.max(1.5, spacing * 1.2);

    const ringLength = 4 * segs;
    const vertexCount = n * n + ringLength;
    const positions = new Float32Array(vertexCount * 3);
    const normals = new Float32Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const macro = new Float32Array(vertexCount * 2);
    const splat = new Float32Array(vertexCount * 3);

    let lowest = Infinity;
    let highest = -Infinity;

    for (let j = 0; j < n; j++) {
      const wz = originZ + j * spacing;
      for (let i = 0; i < n; i++) {
        const wx = originX + i * spacing;
        const v = j * n + i;
        const h = this.heightAt(wx, wz);
        if (h < lowest) lowest = h;
        if (h > highest) highest = h;
        positions[v * 3] = i * spacing;
        positions[v * 3 + 1] = h;
        positions[v * 3 + 2] = j * spacing;
        this.normalAt(wx, wz, scratchNormal);
        normals[v * 3] = scratchNormal.x;
        normals[v * 3 + 1] = scratchNormal.y;
        normals[v * 3 + 2] = scratchNormal.z;
        uvs[v * 2] = wx / TERRAIN_UV_SCALE;
        uvs[v * 2 + 1] = wz / TERRAIN_UV_SCALE;
        macro[v * 2] = (wx + WORLD_HALF_EXTENT) / (WORLD_HALF_EXTENT * 2);
        macro[v * 2 + 1] = (wz + WORLD_HALF_EXTENT) / (WORLD_HALF_EXTENT * 2);
        this.splatAt(wx, wz, scratchSplat);
        splat[v * 3] = scratchSplat.x;
        splat[v * 3 + 1] = scratchSplat.y;
        splat[v * 3 + 2] = scratchSplat.z;
      }
    }

    // Border ring, clockwise in index space: +i along j=0, +j along i=segs,
    // -i along j=segs, -j along i=0. The skirt quad winding below assumes it.
    const ring = new Int32Array(ringLength);
    let r = 0;
    for (let i = 0; i < segs; i++) ring[r++] = i;
    for (let j = 0; j < segs; j++) ring[r++] = j * n + segs;
    for (let i = segs; i > 0; i--) ring[r++] = segs * n + i;
    for (let j = segs; j > 0; j--) ring[r++] = j * n;

    for (let k = 0; k < ringLength; k++) {
      const src = ring[k];
      const dst = n * n + k;
      positions[dst * 3] = positions[src * 3];
      positions[dst * 3 + 1] = positions[src * 3 + 1] - skirtDepth;
      positions[dst * 3 + 2] = positions[src * 3 + 2];
      normals[dst * 3] = normals[src * 3];
      normals[dst * 3 + 1] = normals[src * 3 + 1];
      normals[dst * 3 + 2] = normals[src * 3 + 2];
      uvs[dst * 2] = uvs[src * 2];
      uvs[dst * 2 + 1] = uvs[src * 2 + 1];
      macro[dst * 2] = macro[src * 2];
      macro[dst * 2 + 1] = macro[src * 2 + 1];
      splat[dst * 3] = splat[src * 3];
      splat[dst * 3 + 1] = splat[src * 3 + 1];
      splat[dst * 3 + 2] = splat[src * 3 + 2];
    }

    const indexCount = segs * segs * 6 + ringLength * 6;
    const indices =
      vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);
    let w = 0;
    for (let j = 0; j < segs; j++) {
      for (let i = 0; i < segs; i++) {
        const a = j * n + i;
        const b = a + 1;
        const c = a + n;
        const d = c + 1;
        indices[w++] = a;
        indices[w++] = c;
        indices[w++] = b;
        indices[w++] = b;
        indices[w++] = c;
        indices[w++] = d;
      }
    }
    for (let k = 0; k < ringLength; k++) {
      const k1 = (k + 1) % ringLength;
      const t0 = ring[k];
      const t1 = ring[k1];
      const s0 = n * n + k;
      const s1 = n * n + k1;
      indices[w++] = t0;
      indices[w++] = t1;
      indices[w++] = s0;
      indices[w++] = t1;
      indices[w++] = s1;
      indices[w++] = s0;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setAttribute('aMacro', new THREE.BufferAttribute(macro, 2));
    geometry.setAttribute('aSplat', new THREE.BufferAttribute(splat, 3));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));

    const half = CHUNK_SPAN * 0.5;
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(0, lowest - skirtDepth, 0),
      new THREE.Vector3(CHUNK_SPAN, highest, CHUNK_SPAN),
    );
    geometry.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(half, (lowest + highest) * 0.5, half),
      Math.hypot(half, (highest - lowest + skirtDepth) * 0.5, half),
    );
    return geometry;
  }

  /** The camera LOD is measured from. Call once at boot. */
  setViewer(viewer: THREE.Object3D | null): void {
    this.viewer = viewer;
  }

  frameUpdate(_dt: number, _alpha: number): void {
    const viewer = this.viewer;
    if (!viewer) return;
    viewer.getWorldPosition(scratchCamera);
    const vx = scratchCamera.x;
    const vz = scratchCamera.z;
    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      const dx = Math.max(Math.abs(vx - c.centreX) - c.halfSpan, 0);
      const dz = Math.max(Math.abs(vz - c.centreZ) - c.halfSpan, 0);
      const d = Math.hypot(dx, dz);
      let lod = LOD_COUNT - 1;
      for (let l = 0; l < LOD_DISTANCE.length; l++) {
        // Hysteresis: coarsening needs the camera to travel a little further.
        const bias = c.lod <= l ? 1 + LOD_HYSTERESIS : 1;
        if (d < LOD_DISTANCE[l] * bias) {
          lod = l;
          break;
        }
      }
      if (lod < c.minLod) lod = c.minLod;
      if (lod !== c.lod) {
        const geometry = c.geometries[lod];
        if (geometry) {
          c.lod = lod;
          c.mesh.geometry = geometry;
        }
      }
    }
  }

  dispose(): void {
    for (const c of this.chunks) {
      for (const g of c.geometries) g?.dispose();
      c.geometries.fill(null);
      this.group.remove(c.mesh);
    }
    this.chunks.length = 0;
    if (this.ownsMaterial) this.material.dispose();
  }
}

// ---------------------------------------------------------------------------
// Fallback material — used only when the material library has not been wired.
// ---------------------------------------------------------------------------

function createFallbackTerrainMaterial(): THREE.Material {
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.97,
    metalness: 0,
  });
  material.name = 'terrainFallback';
  material.onBeforeCompile = (shader) => {
    shader.vertexShader =
      'attribute vec3 aSplat;\nvarying vec3 vSplat;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n  vSplat = aSplat;',
      );
    shader.fragmentShader =
      'varying vec3 vSplat;\n' +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  vec3 sandC   = vec3(0.784, 0.663, 0.475);
  vec3 gravelC = vec3(0.573, 0.529, 0.451);
  vec3 rockC   = vec3(0.443, 0.408, 0.365);
  diffuseColor.rgb *= vSplat.x * sandC + vSplat.y * gravelC + vSplat.z * rockC;`,
      );
  };
  return material;
}

// ---------------------------------------------------------------------------
// Self test
// ---------------------------------------------------------------------------

export interface SelfTestReport {
  readonly name: string;
  passed: boolean;
  readonly failures: string[];
  readonly notes: string[];
}

const FIRING_POSITION_TOLERANCE = 1;
const FIRING_POSITION_MAX_SLOPE = rad(20);
const PRONE_EYE = 0.34;

/**
 * Asserts the properties the mission depends on. Called by the integrator in
 * dev builds. Everything is measured against the SAMPLED heightfield, because
 * that is what the player and the AI actually collide with.
 */
export function terrainSelfTest(terrain: Terrain): SelfTestReport {
  const report: SelfTestReport = {
    name: 'terrain',
    passed: true,
    failures: [],
    notes: [],
  };
  const fail = (message: string): void => {
    report.failures.push(message);
    report.passed = false;
  };

  // 1. Firing positions sit at their authored height on walkable ground.
  for (const fp of FIRING_POSITIONS) {
    const [x, y, z] = fp.position;
    const h = terrain.heightAt(x, z);
    const error = h - y;
    if (Math.abs(error) > FIRING_POSITION_TOLERANCE) {
      fail(`${fp.id}: ground ${h.toFixed(2)} m, authored ${y.toFixed(2)} m (${error.toFixed(2)} m off)`);
    }
    const slope = terrain.slopeAt(x, z);
    if (slope > FIRING_POSITION_MAX_SLOPE) {
      fail(`${fp.id}: slope ${((slope * 180) / Math.PI).toFixed(1)}° is not a firing platform`);
    }
    if (terrain.surfaceAt(x, z) === undefined) fail(`${fp.id}: no surface classification`);
    report.notes.push(
      `${fp.id}: y=${h.toFixed(2)} (${error >= 0 ? '+' : ''}${error.toFixed(2)}) slope=${((slope * 180) / Math.PI).toFixed(1)}° surface=${terrain.surfaceAt(x, z)}`,
    );
  }

  // 2. The compound pad is flat and at padHeight.
  let padLo = Infinity;
  let padHi = -Infinity;
  for (let x = COMPOUND.minX; x <= COMPOUND.maxX; x += 4) {
    for (let z = COMPOUND.minZ; z <= COMPOUND.maxZ; z += 4) {
      const h = terrain.heightAt(x, z);
      if (h < padLo) padLo = h;
      if (h > padHi) padHi = h;
    }
  }
  if (padHi - padLo > 0.02) {
    fail(`compound pad varies by ${(padHi - padLo).toFixed(3)} m; it must be flat`);
  }
  if (Math.abs(padLo - COMPOUND.padHeight) > 0.02) {
    fail(`compound pad at ${padLo.toFixed(3)} m, expected ${COMPOUND.padHeight} m`);
  }
  report.notes.push(`pad ${padLo.toFixed(3)}..${padHi.toFixed(3)} m`);

  // 3. The pad bevels smoothly — no cliff at the wall line.
  let worstBevel = 0;
  for (let a = 0; a < 64; a++) {
    const theta = (a / 64) * Math.PI * 2;
    const dx = Math.cos(theta);
    const dz = Math.sin(theta);
    for (let d = 100; d < 190; d += 2) {
      const x = dx * d;
      const z = dz * d;
      const s = terrain.slopeAt(x, z);
      if (s > worstBevel) worstBevel = s;
    }
  }
  if (worstBevel > rad(52)) {
    fail(`pad bevel reaches ${((worstBevel * 180) / Math.PI).toFixed(1)}° — that is a cliff`);
  }
  report.notes.push(`worst slope around the pad ${((worstBevel * 180) / Math.PI).toFixed(1)}°`);

  // 4. Terrain-only line of sight from every nest into the compound.
  for (const fp of FIRING_POSITIONS) {
    const [x, , z] = fp.position;
    const eye = terrain.heightAt(x, z) + PRONE_EYE;
    for (const t of NEST_TARGETS) {
      const steps = 600;
      let worst = Infinity;
      let worstAt = 0;
      for (let i = 1; i <= steps; i++) {
        const f = i / steps;
        const px = x + (t[0] - x) * f;
        const pz = z + (t[1] - z) * f;
        const line = eye + (t[2] - eye) * f;
        const clearance = line - terrain.heightAt(px, pz);
        if (clearance < worst) {
          worst = clearance;
          worstAt = f;
        }
      }
      if (worst < 0) {
        fail(
          `${fp.id}: terrain blocks the line to [${t[0]}, ${t[1]}] by ${(-worst).toFixed(2)} m at t=${worstAt.toFixed(3)}`,
        );
      }
    }
  }
  report.notes.push('terrain line of sight clear from all four nests to all five compound marks');

  // 5. Determinism — the same query twice must be bit-identical.
  for (let i = 0; i < 32; i++) {
    const x = -800 + i * 51.3;
    const z = 700 - i * 43.7;
    if (terrain.heightAt(x, z) !== terrain.heightAt(x, z)) fail('heightAt is not deterministic');
    if (terrain.surfaceAt(x, z) !== terrain.surfaceAt(x, z)) fail('surfaceAt is not deterministic');
  }

  report.notes.push(
    `height range ${terrain.minHeight.toFixed(1)}..${terrain.maxHeight.toFixed(1)} m, max gradient ${terrain.maxGradient.toFixed(2)}`,
  );

  if (!report.passed) {
    console.error('[terrain] self test FAILED', report.failures);
  }
  return report;
}
