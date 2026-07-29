/**
 * ============================================================================
 * VEGETATION — sparse desert plants only.
 * ============================================================================
 *
 * This is not a garden. The brief is individual plants reading against bleached
 * sand, never a carpet. Four archetypes, all authored in code:
 *
 *   tussock   dry bunch-grass, splayed tapered blades, bleached straw
 *   scrub     low woody bush, fine dark twigs, almost no leaf
 *   thorn     larger dead thorn bush, arching whips
 *   acacia    stunted tree with a flat, wind-shorn crown
 *
 * Scatter is a seeded jittered-grid (Poisson-ish) pass weighted by terrain:
 * denser in hollows and at slope breaks where water would collect, absent on
 * rock faces and on the compound pad, sparse on the flats.
 *
 * Wind: a vertex-shader sway keyed on world position and time, driven by the
 * WIND constants. It therefore agrees with the ballistic wind the player is
 * dialling for — watching the grass tell you the gust has come up is a real
 * readability win, not decoration.
 *
 * Colliders are Surface.Foliage with a thin thickness hint. They must degrade
 * visibilityFraction, never block a bullet or a line of sight outright.
 * ============================================================================
 */
import * as THREE from 'three';

import { RENDER_ORDER, WIND } from '../core/constants';
import { COMPOUND, FIRING_POSITIONS } from '../core/layout';
import type { GameContext } from '../core/context';
import type { IPlayer, ITerrain, IWeapon } from '../core/ports';
import type { Rng } from '../core/rng';
import { fbm2 } from '../core/rng';
import { Surface } from '../core/types';
import type { MaterialKey, MaterialLibrary } from '../materials/library';
import type { ColliderEntry, WorldChunk } from './chunk';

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

// ---------------------------------------------------------------------------
// Scatter region and tuning
// ---------------------------------------------------------------------------

/**
 * The band of desert the player can actually resolve: the compound, the ground
 * between it and the ridge, and the ridge itself. Beyond this, aerial
 * perspective does the work and individual plants are sub-pixel.
 */
const REGION = { minX: -230, maxX: 580, minZ: -230, maxZ: 580 } as const;
/** Jittered-grid cell. One candidate per cell, so this is the minimum spacing. */
const CELL = 6.4;
/** Hard ceiling on plants — a budget guard, not an aesthetic target. */
const MAX_PLANTS = 3000;

/** Above this slope nothing takes root: bare rock and scree. */
const MAX_SLOPE = 0.62;

interface Archetype {
  readonly id: string;
  readonly tier: 'small' | 'large';
  /** Sub-geometries keyed by which sway material they use. */
  readonly parts: readonly { readonly mat: MaterialKey; readonly geo: THREE.BufferGeometry }[];
  /** Collision proxy half-extents [radius, height]; null for plants too small to matter. */
  readonly proxy: readonly [number, number] | null;
  readonly baseScale: readonly [number, number];
}

// ---------------------------------------------------------------------------
// Geometry construction
// ---------------------------------------------------------------------------

interface Mesh3 {
  readonly pos: number[];
  readonly nrm: number[];
  readonly uv: number[];
  readonly idx: number[];
}

const newMesh = (): Mesh3 => ({ pos: [], nrm: [], uv: [], idx: [] });

function toGeometry(m: Mesh3): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(m.pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(m.nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(m.uv, 2));
  g.setIndex(m.idx);
  g.computeBoundingSphere();
  return g;
}

/**
 * A tapered blade: a strip of quads narrowing to a point, arcing outward from
 * the base and drooping under its own weight. `segments` controls the curve.
 */
function addBlade(
  m: Mesh3,
  ox: number,
  oz: number,
  azimuth: number,
  length: number,
  width: number,
  droop: number,
  lean: number,
  segments: number,
): void {
  const dx = Math.cos(azimuth);
  const dz = Math.sin(azimuth);
  // Side vector, perpendicular in plan.
  const sx = -dz;
  const sz = dx;
  const base = m.pos.length / 3;

  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    // Arc: rises fast, then droops as t grows.
    const reach = length * lean * (t - t * t * 0.35);
    const height = length * (t - droop * t * t * t);
    const w = width * (1 - t) * (1 - t * 0.35);
    const px = ox + dx * reach;
    const pz = oz + dz * reach;
    const py = Math.max(0, height);
    m.pos.push(px - sx * w, py, pz - sz * w);
    m.pos.push(px + sx * w, py, pz + sz * w);
    // Blades face mostly up so they catch the low sun the way dry grass does.
    m.nrm.push(-sx * 0.35, 0.94, -sz * 0.35);
    m.nrm.push(sx * 0.35, 0.94, sz * 0.35);
    m.uv.push(0, t, 1, t);
  }
  for (let s = 0; s < segments; s++) {
    const a = base + s * 2;
    m.idx.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }
}

/** A flat foliage card, used for acacia crown and scrub leaf mass. */
function addCard(
  m: Mesh3,
  cx: number,
  cy: number,
  cz: number,
  w: number,
  d: number,
  yaw: number,
  tiltY: number,
): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const base = m.pos.length / 3;
  const corners: readonly (readonly [number, number])[] = [
    [-w, -d],
    [w, -d],
    [w, d],
    [-w, d],
  ];
  for (let i = 0; i < 4; i++) {
    const [lx, lz] = corners[i];
    const px = cx + lx * c - lz * s;
    const pz = cz + lx * s + lz * c;
    const py = cy + (lx * 0.12 + lz * 0.12) * tiltY;
    m.pos.push(px, py, pz);
    m.nrm.push(0, 1, 0);
  }
  m.uv.push(0, 0, 1, 0, 1, 1, 0, 1);
  m.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

/** A tapered twig: a 3-sided prism is overkill, so this is a crossed strip. */
function addTwig(
  m: Mesh3,
  ox: number,
  oy: number,
  oz: number,
  azimuth: number,
  elevation: number,
  length: number,
  width: number,
  curl: number,
): void {
  const segments = 3;
  const base = m.pos.length / 3;
  const dx = Math.cos(azimuth);
  const dz = Math.sin(azimuth);
  const sx = -dz;
  const sz = dx;
  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    const el = elevation - curl * t * t;
    const horiz = Math.cos(el) * length * t;
    const py = oy + Math.sin(el) * length * t;
    const px = ox + dx * horiz;
    const pz = oz + dz * horiz;
    const w = width * (1 - t * 0.85);
    m.pos.push(px - sx * w, py, pz - sz * w);
    m.pos.push(px + sx * w, py, pz + sz * w);
    m.nrm.push(0, 1, 0, 0, 1, 0);
    m.uv.push(0, t, 1, t);
  }
  for (let s = 0; s < segments; s++) {
    const a = base + s * 2;
    m.idx.push(a, a + 1, a + 3, a, a + 3, a + 2);
  }
}

function buildTussock(rng: Rng): Archetype {
  const m = newMesh();
  const blades = rng.int(10, 14);
  for (let i = 0; i < blades; i++) {
    const az = (i / blades) * Math.PI * 2 + rng.spread(0.35);
    addBlade(
      m,
      rng.spread(0.035),
      rng.spread(0.035),
      az,
      rng.range(0.34, 0.62),
      rng.range(0.012, 0.021),
      rng.range(0.55, 0.95),
      rng.range(0.55, 1.05),
      3,
    );
  }
  // A few dead, fully collapsed blades at the skirt.
  for (let i = 0; i < 4; i++) {
    addBlade(
      m,
      rng.spread(0.05),
      rng.spread(0.05),
      rng.range(0, Math.PI * 2),
      rng.range(0.22, 0.36),
      0.014,
      1.25,
      1.5,
      2,
    );
  }
  return {
    id: 'tussock',
    tier: 'small',
    parts: [{ mat: 'foliageDry', geo: toGeometry(m) }],
    proxy: null,
    baseScale: [0.8, 1.35],
  };
}

function buildScrub(rng: Rng): Archetype {
  const woody = newMesh();
  const leaf = newMesh();
  // Short woody stem.
  addTwig(woody, 0, 0, 0, 0, Math.PI / 2, 0.16, 0.035, 0);
  const twigs = rng.int(14, 20);
  for (let i = 0; i < twigs; i++) {
    const az = rng.range(0, Math.PI * 2);
    addTwig(
      woody,
      rng.spread(0.04),
      rng.range(0.05, 0.16),
      rng.spread(0.04),
      az,
      rng.range(0.75, 1.35),
      rng.range(0.3, 0.62),
      0.011,
      rng.range(0.3, 0.9),
    );
  }
  // Almost no leaf — a handful of small cards clinging on.
  for (let i = 0; i < 5; i++) {
    const az = rng.range(0, Math.PI * 2);
    const r = rng.range(0.1, 0.3);
    addCard(
      leaf,
      Math.cos(az) * r,
      rng.range(0.24, 0.52),
      Math.sin(az) * r,
      rng.range(0.05, 0.1),
      rng.range(0.05, 0.1),
      az,
      rng.spread(1),
    );
  }
  return {
    id: 'scrub',
    tier: 'small',
    parts: [
      { mat: 'foliageScrub', geo: toGeometry(woody) },
      { mat: 'foliageScrub', geo: toGeometry(leaf) },
    ],
    proxy: [0.35, 0.6],
    baseScale: [0.85, 1.4],
  };
}

function buildThorn(rng: Rng): Archetype {
  const m = newMesh();
  // Dead thorn bush: long arching whips from a tight base, no leaf at all.
  const whips = rng.int(22, 30);
  for (let i = 0; i < whips; i++) {
    const az = rng.range(0, Math.PI * 2);
    addTwig(
      m,
      rng.spread(0.06),
      rng.range(0, 0.1),
      rng.spread(0.06),
      az,
      rng.range(0.9, 1.4),
      rng.range(0.55, 1.15),
      0.013,
      rng.range(0.7, 1.5),
    );
  }
  // Secondary spray higher up to thicken the silhouette.
  for (let i = 0; i < 10; i++) {
    const az = rng.range(0, Math.PI * 2);
    const r = rng.range(0.1, 0.28);
    addTwig(
      m,
      Math.cos(az) * r,
      rng.range(0.35, 0.7),
      Math.sin(az) * r,
      az + rng.spread(0.8),
      rng.range(0.1, 0.7),
      rng.range(0.25, 0.5),
      0.009,
      rng.range(0.2, 0.7),
    );
  }
  return {
    id: 'thorn',
    tier: 'large',
    parts: [{ mat: 'foliageDry', geo: toGeometry(m) }],
    proxy: [0.55, 1.1],
    baseScale: [0.85, 1.3],
  };
}

function buildAcacia(rng: Rng): Archetype {
  const bark = newMesh();
  const crown = newMesh();

  const trunkH = rng.range(1.5, 2.1);
  const lean = rng.spread(0.13);
  const leanAz = rng.range(0, Math.PI * 2);

  // Trunk as a tapered 5-sided tube, leaning away from the prevailing wind.
  const segs = 4;
  const sides = 5;
  const baseIndex = bark.pos.length / 3;
  for (let s = 0; s <= segs; s++) {
    const t = s / segs;
    const r = 0.115 * (1 - t * 0.62);
    const cx = Math.cos(leanAz) * lean * trunkH * t;
    const cz = Math.sin(leanAz) * lean * trunkH * t;
    const cy = trunkH * t;
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * Math.PI * 2;
      bark.pos.push(cx + Math.cos(a) * r, cy, cz + Math.sin(a) * r);
      bark.nrm.push(Math.cos(a), 0.15, Math.sin(a));
      bark.uv.push(k / sides, t * 2);
    }
  }
  for (let s = 0; s < segs; s++) {
    for (let k = 0; k < sides; k++) {
      const a = baseIndex + s * sides + k;
      const b = baseIndex + s * sides + ((k + 1) % sides);
      const c = a + sides;
      const d = b + sides;
      bark.idx.push(a, c, d, a, d, b);
    }
  }

  // Primary branches fanning out to hold up a flat crown.
  const topX = Math.cos(leanAz) * lean * trunkH;
  const topZ = Math.sin(leanAz) * lean * trunkH;
  const branches = rng.int(4, 6);
  for (let i = 0; i < branches; i++) {
    const az = (i / branches) * Math.PI * 2 + rng.spread(0.4);
    addTwig(bark, topX, trunkH * 0.82, topZ, az, rng.range(0.45, 0.8), rng.range(0.8, 1.25), 0.035, 0.55);
  }

  // Flat, wind-shorn crown: overlapping near-horizontal cards.
  const crownY = trunkH + rng.range(0.35, 0.55);
  const radius = rng.range(1.25, 1.75);
  const cards = rng.int(11, 15);
  for (let i = 0; i < cards; i++) {
    const az = rng.range(0, Math.PI * 2);
    const r = Math.sqrt(rng.next()) * radius * 0.78;
    addCard(
      crown,
      topX + Math.cos(az) * r,
      crownY + rng.spread(0.11),
      topZ + Math.sin(az) * r,
      rng.range(0.35, 0.62),
      rng.range(0.28, 0.5),
      rng.range(0, Math.PI),
      rng.spread(0.7),
    );
  }
  // A thin skirt of hanging twigs under the crown edge.
  for (let i = 0; i < 8; i++) {
    const az = rng.range(0, Math.PI * 2);
    addTwig(
      bark,
      topX + Math.cos(az) * radius * 0.65,
      crownY - 0.05,
      topZ + Math.sin(az) * radius * 0.65,
      az,
      -rng.range(0.4, 1.1),
      rng.range(0.2, 0.42),
      0.01,
      0.2,
    );
  }

  return {
    id: 'acacia',
    tier: 'large',
    parts: [
      { mat: 'woodPallet', geo: toGeometry(bark) },
      { mat: 'foliageScrub', geo: toGeometry(crown) },
    ],
    proxy: [0.9, 2.6],
    baseScale: [0.85, 1.45],
  };
}

// ---------------------------------------------------------------------------
// Wind sway material
// ---------------------------------------------------------------------------

interface SwayUniforms {
  readonly uWindTime: { value: number };
  readonly uWindDir: { value: THREE.Vector2 };
  readonly uWindSpeed: { value: number };
  readonly uWindGust: { value: number };
  readonly uSwayScale: { value: number };
}

const SWAY_VERTEX = /* glsl */ `
#include <begin_vertex>
{
  #ifdef USE_INSTANCING
    vec3 swayOrigin = ( modelMatrix * instanceMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
  #else
    vec3 swayOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
  #endif
  float swayH = max( transformed.y, 0.0 );
  float phase = swayOrigin.x * 0.184 + swayOrigin.z * 0.229;
  float t = uWindTime;
  float gust = uWindSpeed + uWindGust
    * ( 0.5 + 0.5 * sin( t * 0.5560 + phase ) )
    * ( 0.5 + 0.5 * sin( t * 1.3369 - phase * 1.7 ) );
  float amp = uSwayScale * swayH * swayH * gust;
  float wave = sin( t * 1.9 + phase + swayH * 1.15 ) * 0.72
             + sin( t * 3.7 + phase * 2.3 ) * 0.28;
  transformed.xz += uWindDir * ( amp * wave );
  transformed.y -= amp * abs( wave ) * 0.22;
}
`;

/**
 * Clone a library material and inject the sway. Cloning is deliberate: the
 * library instance is shared with props and structures and must not acquire a
 * vertex program that displaces geometry.
 */
function makeSwayMaterial(
  materials: MaterialLibrary,
  key: MaterialKey,
  uniforms: SwayUniforms,
): THREE.Material {
  const mat = materials.get(key).clone();
  mat.name = `vegetation.${key}`;
  // Alpha-tested, never blended: correct sorting and real shadow casting.
  mat.transparent = false;
  mat.depthWrite = true;
  mat.alphaTest = 0.42;
  mat.side = THREE.DoubleSide;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = uniforms.uWindTime;
    shader.uniforms.uWindDir = uniforms.uWindDir;
    shader.uniforms.uWindSpeed = uniforms.uWindSpeed;
    shader.uniforms.uWindGust = uniforms.uWindGust;
    shader.uniforms.uSwayScale = uniforms.uSwayScale;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uWindTime;
uniform vec2 uWindDir;
uniform float uWindSpeed;
uniform float uWindGust;
uniform float uSwayScale;`,
      )
      .replace('#include <begin_vertex>', SWAY_VERTEX);
  };
  mat.needsUpdate = true;
  return mat;
}

// ---------------------------------------------------------------------------
// Scatter
// ---------------------------------------------------------------------------

interface Placement {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly scale: number;
  readonly archetype: number;
}

/** True inside the flattened compound pad, where nothing grows. */
function onPad(x: number, z: number): boolean {
  const m = COMPOUND.padMargin;
  return (
    x > COMPOUND.minX - m &&
    x < COMPOUND.maxX + m &&
    z > COMPOUND.minZ - m &&
    z < COMPOUND.maxZ + m
  );
}

function nearFiringPosition(x: number, z: number): boolean {
  for (const fp of FIRING_POSITIONS) {
    const dx = x - fp.position[0];
    const dz = z - fp.position[2];
    if (dx * dx + dz * dz < 42) return true;
  }
  return false;
}

function scatter(terrain: ITerrain, rng: Rng): Placement[] {
  const out: Placement[] = [];
  const cols = Math.floor((REGION.maxX - REGION.minX) / CELL);
  const rows = Math.floor((REGION.maxZ - REGION.minZ) / CELL);

  for (let r = 0; r < rows && out.length < MAX_PLANTS; r++) {
    for (let c = 0; c < cols && out.length < MAX_PLANTS; c++) {
      const x = REGION.minX + (c + 0.5) * CELL + rng.spread(CELL * 0.44);
      const z = REGION.minZ + (r + 0.5) * CELL + rng.spread(CELL * 0.44);

      if (onPad(x, z)) continue;
      if (nearFiringPosition(x, z)) continue;

      const slope = terrain.slopeAt(x, z);
      if (slope > MAX_SLOPE) continue;

      const surface = terrain.surfaceAt(x, z);
      let density = surface === Surface.Rock ? 0.05 : surface === Surface.Gravel ? 0.4 : 0.3;

      // Broad patchiness so plants clump the way they really do.
      density *= 0.25 + 1.5 * fbm2(x * 0.0075, z * 0.0075, { octaves: 4, seed: 9173 });

      // Water collects in hollows: a positive discrete Laplacian means concave.
      const h = terrain.heightAt(x, z);
      const lap =
        (terrain.heightAt(x + 5, z) +
          terrain.heightAt(x - 5, z) +
          terrain.heightAt(x, z + 5) +
          terrain.heightAt(x, z - 5)) *
          0.25 -
        h;
      if (lap > 0) density *= 1 + Math.min(3.2, lap * 5.5);
      else density *= Math.max(0.28, 1 + lap * 1.4);

      // Slope breaks — the toe of a bank — hold moisture too.
      density *= 1 + Math.min(1.1, slope * 1.35);

      // Thin out hard on steep ground regardless.
      if (slope > 0.42) density *= 0.35;

      if (!rng.chance(Math.min(0.55, density))) continue;

      // Archetype mix: overwhelmingly grass, a scattering of woody plants,
      // and the occasional tree where the ground is wettest.
      const roll = rng.next();
      const wet = lap > 0.06;
      let archetype: number;
      if (roll < 0.56) archetype = 0;
      else if (roll < 0.82) archetype = 1;
      else if (roll < 0.96 || !wet) archetype = 2;
      else archetype = 3;
      if (wet && rng.chance(0.055)) archetype = 3;
      // Acacias never grow on the pad edge or on rock.
      if (archetype === 3 && (surface === Surface.Rock || slope > 0.3)) archetype = 2;

      out.push({
        x,
        y: h,
        z,
        yaw: rng.range(0, Math.PI * 2),
        scale: 1,
        archetype,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Instanced set with distance culling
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

class VegetationSet {
  constructor(
    readonly cull: boolean,
    readonly meshes: readonly THREE.InstancedMesh[],
    private readonly src: Float32Array,
    private readonly centre: Float32Array,
    private readonly n: number,
  ) {}

  primeFull(): void {
    for (let i = 0; i < this.n; i++) copyInstance(this.meshes, this.src, i, i);
    for (const m of this.meshes) {
      m.count = this.n;
      m.instanceMatrix.needsUpdate = true;
    }
  }

  refresh(cx: number, cy: number, cz: number, detail: number): void {
    if (!this.cull) return;
    const limit = detail * detail;
    let w = 0;
    const c = this.centre;
    for (let i = 0; i < this.n; i++) {
      const i3 = i * 3;
      const dx = c[i3] - cx;
      const dy = c[i3 + 1] - cy;
      const dz = c[i3 + 2] - cz;
      if (dx * dx + dy * dy + dz * dz > limit) continue;
      copyInstance(this.meshes, this.src, i, w);
      w++;
    }
    for (const m of this.meshes) {
      m.count = w;
      m.instanceMatrix.needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Build the vegetation layer.
 *
 * The chunk's `frameUpdate` drives the wind uniform (shared by every sway
 * material) and runs a throttled distance cull on the small archetypes.
 */
export function buildVegetation(
  ctx: GameContext,
  materials: MaterialLibrary,
  terrain: ITerrain,
): WorldChunk {
  const rng = ctx.worldRng.fork(0x56_45_47_31);

  // -- shared wind uniforms ------------------------------------------------
  // WIND.baseDirection is the yaw the wind blows TOWARD (see core/units.ts).
  const windX = -Math.sin(WIND.baseDirection);
  const windZ = -Math.cos(WIND.baseDirection);
  const uniforms: SwayUniforms = {
    uWindTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(windX, windZ) },
    uWindSpeed: { value: WIND.baseSpeed },
    uWindGust: { value: WIND.gustAmplitude },
    // Metres of tip deflection per (m/s of wind) per (metre of height)².
    uSwayScale: { value: 0.011 },
  };

  const materialKeys: MaterialKey[] = ['foliageDry', 'foliageScrub', 'woodPallet'];
  const swayMaterials = new Map<MaterialKey, THREE.Material>();
  for (const key of materialKeys) {
    swayMaterials.set(key, makeSwayMaterial(materials, key, uniforms));
  }

  // -- archetypes ----------------------------------------------------------
  const archetypes: Archetype[] = [
    buildTussock(rng.fork(11)),
    buildScrub(rng.fork(22)),
    buildThorn(rng.fork(33)),
    buildAcacia(rng.fork(44)),
  ];

  // -- scatter -------------------------------------------------------------
  const placements = scatter(terrain, rng);

  const group = new THREE.Group();
  group.name = 'vegetation';
  const geometries: THREE.BufferGeometry[] = [];
  const sets: VegetationSet[] = [];
  const proxyGeos: THREE.BufferGeometry[] = [];

  for (let ai = 0; ai < archetypes.length; ai++) {
    const arch = archetypes[ai];
    const mine = placements.filter((p) => p.archetype === ai);
    if (mine.length === 0) {
      for (const p of arch.parts) p.geo.dispose();
      continue;
    }

    const src = new Float32Array(mine.length * 16);
    const centre = new Float32Array(mine.length * 3);
    for (let i = 0; i < mine.length; i++) {
      const p = mine[i];
      const scale = rng.range(arch.baseScale[0], arch.baseScale[1]) * p.scale;
      // Tip the plant slightly to match the ground it grew on.
      terrain.normalAt(p.x, p.z, _normal);
      const tiltX = Math.atan2(-_normal.z, _normal.y) * 0.55;
      const tiltZ = Math.atan2(_normal.x, _normal.y) * 0.55;
      _euler.set(tiltX, p.yaw, tiltZ, 'YXZ');
      _quat.setFromEuler(_euler);
      _scl.set(scale, scale, scale);
      _pos.set(p.x, p.y - 0.03 * scale, p.z);
      _mat4.compose(_pos, _quat, _scl);
      src.set(_mat4.elements, i * 16);
      centre[i * 3] = p.x;
      centre[i * 3 + 1] = p.y + 0.4 * scale;
      centre[i * 3 + 2] = p.z;

      if (arch.proxy) {
        const [pr, ph] = arch.proxy;
        const g = new THREE.BoxGeometry(pr * 2 * scale, ph * scale, pr * 2 * scale);
        g.translate(p.x, p.y + ph * 0.5 * scale, p.z);
        proxyGeos.push(g);
      }
    }

    const meshes: THREE.InstancedMesh[] = [];
    for (const p of arch.parts) {
      const material = swayMaterials.get(p.mat)!;
      const mesh = new THREE.InstancedMesh(p.geo, material, mine.length);
      mesh.name = `vegetation.${arch.id}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.renderOrder = RENDER_ORDER.Vegetation;
      if (arch.tier === 'small') mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      group.add(mesh);
      geometries.push(p.geo);
      meshes.push(mesh);
    }

    const set = new VegetationSet(arch.tier === 'small', meshes, src, centre, mine.length);
    set.primeFull();
    sets.push(set);
  }

  // -- collision -----------------------------------------------------------
  // Foliage does not stop bullets and must not fully block line of sight.
  // A thin thickness hint lets visibilityFraction degrade rather than block.
  const colliders: ColliderEntry[] = [];
  if (proxyGeos.length > 0) {
    const merged = mergeBoxes(proxyGeos);
    const proxy = new THREE.Mesh(merged, materials.get('foliageScrub'));
    proxy.name = 'vegetation.collision';
    proxy.visible = false;
    proxy.castShadow = false;
    proxy.receiveShadow = false;
    proxy.matrixAutoUpdate = false;
    proxy.updateMatrix();
    group.add(proxy);
    geometries.push(merged);
    colliders.push({ object: proxy, surface: Surface.Foliage, thickness: 0.06 });
  }

  // -- per-frame -----------------------------------------------------------
  let timer = 0;
  let lastX = Number.NaN;
  let lastY = 0;
  let lastZ = 0;
  let lastZoom = -1;
  let primed = false;

  const frameUpdate = (dt: number, elapsed: number): void => {
    uniforms.uWindTime.value = elapsed;

    timer += dt;
    if (timer < 0.22) return;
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
      Math.abs(_camPos.x - lastX) > 1.5 ||
      Math.abs(_camPos.y - lastY) > 1.5 ||
      Math.abs(_camPos.z - lastZ) > 1.5;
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
    for (const mat of swayMaterials.values()) mat.dispose();
    swayMaterials.clear();
    group.clear();
  };

  return {
    group,
    colliders,
    shelters: [],
    frameUpdate,
    dispose,
  };
}

/** Minimal merge for the box collision proxies (position/normal/uv, indexed). */
function mergeBoxes(geos: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  let vertexCount = 0;
  let indexCount = 0;
  for (const g of geos) {
    vertexCount += g.getAttribute('position').count;
    indexCount += g.index ? g.index.count : g.getAttribute('position').count;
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
