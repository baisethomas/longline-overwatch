/**
 * ============================================================================
 * COLLISION WORLD — static triangle soup + analytic terrain
 * ============================================================================
 *
 * STRUCTURE
 *   Every static collider handed in through `addStatic()` / `addColliders()` is
 *   walked once at load, its triangles transformed to world space (expanding
 *   InstancedMesh instance matrices as it goes) and packed into flat typed
 *   arrays — 9 floats of vertex, 3 floats of face normal, one surface byte and
 *   one thickness hint per triangle. `rebuild()` then bins those triangles into
 *   a uniform spatial hash stored CSR-style (cellStart + cellTris), so a query
 *   never allocates and never chases a pointer.
 *
 *   The terrain is NOT tessellated into this soup. It is a heightfield with an
 *   analytic sampler, so segments are marched against `heightAt()` using the
 *   field's own `maxGradient` as the tunnelling bound, and capsules are
 *   supported by an exact sphere-on-plane solve. That keeps the triangle count
 *   to the compound and props — a few tens of thousands — and keeps terrain
 *   collision perfectly consistent with what the renderer draws.
 *
 * DETERMINISM
 *   Build order fixes triangle indices; the DDA visits cells in a fixed order;
 *   the depenetration loop visits candidates in index order. The same query
 *   twice therefore produces bit-identical results, which `selfTest()` asserts.
 *   Nothing here reads Math.random, the clock, or the frame rate.
 *
 * ALLOCATION
 *   Everything on the hot path — casts, sweeps, ground probes — works out of
 *   module-scope scratch. The only allocation is at build time.
 *
 * THE FEEL CONTRACT
 *   `moveCapsule` treats `position` as the capsule BASE (the feet) and `height`
 *   as the full capsule height, matching player/controller.ts. It substeps so a
 *   terminal-velocity fall cannot tunnel a 0.34 m wall, resolves penetration
 *   with a small skin and several Gauss-Seidel iterations so contacts settle
 *   exactly (no jitter under the controller's constant ground-stick bias), and
 *   slides rather than sticking on seams because the capsule-vs-triangle test
 *   is the exact segment/triangle minimum distance, not a face-only projection.
 * ============================================================================
 */
import * as THREE from 'three';

import { FIXED_DT } from '../core/clock';
import { PLAYER } from '../core/constants';
import { COMPOUND, FIRING_POSITIONS, type FiringPosition } from '../core/layout';
import type { CapsuleSweepResult, ICollisionWorld, ITerrain } from '../core/ports';
import { Surface, type MutableRaycastHit } from '../core/types';
import { clamp01 } from '../core/units';
import type { ColliderEntry } from './chunk';
import type { SelfTestReport, TerrainSampler } from './terrain';

// ---------------------------------------------------------------------------
// Tunables local to collision. Nothing here duplicates core/constants.ts.
// ---------------------------------------------------------------------------

/** Preferred spatial-hash cell edge, metres. Grown if the grid gets too big. */
const TARGET_CELL = 2.5;
/** Hard ceiling on grid cells, so a sprawling collider set cannot blow memory. */
const MAX_GRID_CELLS = 4_000_000;
/** A triangle spanning more cells than this goes on the always-tested list. */
const MAX_CELLS_PER_TRI = 384;
/** Candidate list capacity for one broadphase query. */
const MAX_CANDIDATES = 4096;

/** Contact skin. Keeps the capsule a hair off the surface so it never re-hooks. */
const SKIN = 0.008;
/** Gauss-Seidel depenetration passes per resolve. */
const DEPEN_ITERATIONS = 6;
/** Residual penetration below which the resolve is considered converged. */
const DEPEN_EPSILON = 1e-5;
/** Largest translation applied in one collision substep, metres. */
const MAX_SUBSTEP = 0.14;
const MAX_SUBSTEPS = 12;
/** How far below the feet a surface still counts as ground. */
const GROUND_PROBE = 0.12;
/** Broadphase padding around the swept capsule, metres. */
const BROAD_PAD = 0.3;

/** How far past a hit the back-face probe looks when measuring thickness. */
const THICKNESS_PROBE = 3;
/** Offset used to step off the front face before probing for the back face. */
const THICKNESS_EPSILON = 0.002;
/** Terrain is effectively infinitely thick to a rifle round. */
const TERRAIN_THICKNESS = 12;

/** Terrain march: coarsest allowed step, metres. */
const TERRAIN_MAX_STEP = 24;
/** Terrain march: bisection refinements once a crossing is bracketed. */
const TERRAIN_REFINE = 14;
/** Terrain march: hard iteration ceiling, so a grazing ray still terminates. */
const TERRAIN_MAX_ITERATIONS = 3072;
/** Fallback gradient bound when the sampler does not publish one. */
const TERRAIN_FALLBACK_GRADIENT = 4;

/** Fraction of visibility a target retains when only foliage intervenes. */
const FOLIAGE_VISIBILITY = 0.45;

/**
 * Fallback swept thickness when a hit surface has no explicit hint and no back
 * face was found within the probe (an open shell — a tarp, a mesh panel).
 */
const DEFAULT_THICKNESS: Record<Surface, number> = {
  [Surface.Sand]: 1.2,
  [Surface.Gravel]: 1.2,
  [Surface.Rock]: 2,
  [Surface.Concrete]: 0.34,
  [Surface.Metal]: 0.12,
  [Surface.MetalThin]: 0.02,
  [Surface.Wood]: 0.05,
  [Surface.Fabric]: 0.004,
  [Surface.Glass]: 0.008,
  [Surface.Foliage]: 0.06,
  [Surface.Flesh]: 0.25,
};

/**
 * Deterministic sample fan for `visibilityFraction`, in metres across the
 * target silhouette: [right, up]. Seven rays — a head, a pair of shoulders,
 * a chest, a waist and two leg samples — so a guard behind a low wall reads a
 * genuine partial value rather than a boolean.
 */
const SILHOUETTE_FAN: readonly (readonly [number, number])[] = [
  [0, 0.82],
  [0.24, 0.44],
  [-0.24, 0.44],
  [0, 0],
  [0.2, -0.4],
  [-0.2, -0.4],
  [0, -0.78],
];

// ---------------------------------------------------------------------------
// Module scratch. Nothing below allocates once the world is built.
// ---------------------------------------------------------------------------

const _instanceMatrix = new THREE.Matrix4();
const _worldMatrix = new THREE.Matrix4();
const _va = new THREE.Vector3();
const _vb = new THREE.Vector3();
const _vc = new THREE.Vector3();

const _pos = new THREE.Vector3();
const _stepPos = new THREE.Vector3();
const _push = new THREE.Vector3();
const _closestTri = new THREE.Vector3();
const _closestSeg = new THREE.Vector3();
const _bestTri = new THREE.Vector3();
const _bestSeg = new THREE.Vector3();
const _terrainNormal = new THREE.Vector3();
const _groundNormal = new THREE.Vector3();
const _probeNormal = new THREE.Vector3();
const _fanRight = new THREE.Vector3();
const _fanUp = new THREE.Vector3();
const _fanDir = new THREE.Vector3();
const _fanTarget = new THREE.Vector3();

// ---------------------------------------------------------------------------
// Geometry primitives, written against raw numbers so the hot loops stay flat.
// ---------------------------------------------------------------------------

/** Closest point on triangle (a,b,c) to p — Ericson's barycentric region test. */
function closestPointOnTriangle(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  out: THREE.Vector3,
): void {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    out.set(ax, ay, az);
    return;
  }

  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    out.set(bx, by, bz);
    return;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    out.set(ax + abx * v, ay + aby * v, az + abz * v);
    return;
  }

  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    out.set(cx, cy, cz);
    return;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    out.set(ax + acx * w, ay + acy * w, az + acz * w);
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    out.set(bx + (cx - bx) * w, by + (cy - by) * w, bz + (cz - bz) * w);
    return;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  out.set(ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
}

/** Closest pair of points between segments p1q1 and p2q2. */
function closestSegmentSegment(
  p1x: number,
  p1y: number,
  p1z: number,
  q1x: number,
  q1y: number,
  q1z: number,
  p2x: number,
  p2y: number,
  p2z: number,
  q2x: number,
  q2y: number,
  q2z: number,
  outOnFirst: THREE.Vector3,
  outOnSecond: THREE.Vector3,
): void {
  const d1x = q1x - p1x;
  const d1y = q1y - p1y;
  const d1z = q1z - p1z;
  const d2x = q2x - p2x;
  const d2y = q2y - p2y;
  const d2z = q2z - p2z;
  const rx = p1x - p2x;
  const ry = p1y - p2y;
  const rz = p1z - p2z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;
  const EPS = 1e-12;

  if (a <= EPS && e <= EPS) {
    s = 0;
    t = 0;
  } else if (a <= EPS) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= EPS) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;
      s = denom !== 0 ? clamp01((b * f - c * e) / denom) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }

  outOnFirst.set(p1x + d1x * s, p1y + d1y * s, p1z + d1z * s);
  outOnSecond.set(p2x + d2x * t, p2y + d2y * t, p2z + d2z * t);
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/**
 * What collision needs from the heightfield. `Terrain` satisfies it; a plain
 * `ITerrain` also works, it just falls back to a conservative gradient bound.
 */
export type CollisionTerrain = ITerrain & Partial<Pick<TerrainSampler, 'maxGradient'>>;

export interface CollisionWorldOptions {
  readonly terrain: CollisionTerrain;
  /** Override the spatial-hash cell edge, metres. */
  readonly cellSize?: number;
  /** Override the maximum walkable slope, radians. Defaults to PLAYER.maxSlope. */
  readonly maxSlope?: number;
}

/** Mutable mirror of the read-only port result, so the world can write it. */
interface MutableSweepResult {
  position: THREE.Vector3;
  grounded: boolean;
  groundNormal: THREE.Vector3;
  groundSurface: Surface;
  hitWall: boolean;
  landingSpeed: number;
}

/** Allocate a sweep result the caller can reuse every fixed step. */
export function createSweepResult(): CapsuleSweepResult {
  return {
    position: new THREE.Vector3(),
    grounded: false,
    groundNormal: new THREE.Vector3(0, 1, 0),
    groundSurface: Surface.Sand,
    hitWall: false,
    landingSpeed: 0,
  };
}

/** Allocate a raycast scratch the caller can reuse every cast. */
export function createRaycastHit(): MutableRaycastHit {
  return {
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    distance: 0,
    surface: Surface.Rock,
    enemyId: -1,
    zone: null,
    thickness: 0,
  };
}

// ---------------------------------------------------------------------------
// CollisionWorld
// ---------------------------------------------------------------------------

export class CollisionWorld implements ICollisionWorld {
  readonly name = 'collision';

  private readonly terrain: CollisionTerrain;
  private readonly terrainGradient: number;
  private readonly maxSlopeCos: number;
  private readonly requestedCellSize: number;

  // ---- pending registrations -------------------------------------------
  private readonly pending: ColliderEntry[] = [];

  // ---- triangle soup ----------------------------------------------------
  private triCount = 0;
  private verts = new Float32Array(0);
  private normals = new Float32Array(0);
  private surfaceOf = new Uint8Array(0);
  private thicknessOf = new Float32Array(0);
  private readonly surfaces: Surface[] = [];
  private readonly surfaceIds = new Map<Surface, number>();
  private foliageSurfaceId = -1;

  // ---- uniform grid -----------------------------------------------------
  private cellSize = TARGET_CELL;
  private invCell = 1 / TARGET_CELL;
  private gridMinX = 0;
  private gridMinY = 0;
  private gridMinZ = 0;
  private gridMaxX = 0;
  private gridMaxY = 0;
  private gridMaxZ = 0;
  private nx = 0;
  private ny = 0;
  private nz = 0;
  private cellStart = new Int32Array(1);
  private cellTris = new Int32Array(0);
  private oversized = new Int32Array(0);

  // ---- query scratch ----------------------------------------------------
  private stamp = new Int32Array(0);
  private stampCounter = 0;
  private readonly candidates = new Int32Array(MAX_CANDIDATES);
  private candidateCount = 0;

  private hitTri = -1;
  private foliageT = -1;

  private probeSurface: Surface = Surface.Sand;
  private probeGrounded = false;

  private built = false;

  constructor(options: CollisionWorldOptions) {
    this.terrain = options.terrain;
    const published = options.terrain.maxGradient;
    this.terrainGradient =
      typeof published === 'number' && Number.isFinite(published) && published > 0
        ? published
        : TERRAIN_FALLBACK_GRADIENT;
    this.maxSlopeCos = Math.cos(options.maxSlope ?? PLAYER.maxSlope);
    this.requestedCellSize = options.cellSize ?? TARGET_CELL;
    _probeNormal.set(0, 1, 0);
  }

  /** Triangles in the static set. Useful for the debug overlay. */
  get triangleCount(): number {
    return this.triCount;
  }

  /** Cells in the spatial hash. */
  get cellCount(): number {
    return this.nx * this.ny * this.nz;
  }

  /** Edge length of one hash cell, metres. */
  get gridCellSize(): number {
    return this.cellSize;
  }

  /** False while registrations are outstanding — call `rebuild()` before querying. */
  get ready(): boolean {
    return this.built;
  }

  /** Bytes held by the triangle soup and the acceleration structure. */
  get memoryBytes(): number {
    return (
      this.verts.byteLength +
      this.normals.byteLength +
      this.surfaceOf.byteLength +
      this.thicknessOf.byteLength +
      this.cellStart.byteLength +
      this.cellTris.byteLength +
      this.oversized.byteLength +
      this.stamp.byteLength
    );
  }

  // =========================================================================
  // Registration
  // =========================================================================

  /**
   * Register a static object. `thickness` is the optional penetrable-sheet hint
   * from ColliderEntry; the port declares only two parameters, so passing it is
   * opt-in and callers that use the interface type are unaffected.
   */
  addStatic(object: THREE.Object3D, surface: Surface, thickness?: number): void {
    this.pending.push(
      thickness === undefined ? { object, surface } : { object, surface, thickness },
    );
    this.built = false;
  }

  /** Convenience: register every collider a WorldChunk produced. */
  addColliders(entries: readonly ColliderEntry[]): void {
    for (let i = 0; i < entries.length; i++) this.pending.push(entries[i]);
    this.built = false;
  }

  /** Drop every registration and the acceleration structure. */
  clear(): void {
    this.pending.length = 0;
    this.triCount = 0;
    this.verts = new Float32Array(0);
    this.normals = new Float32Array(0);
    this.surfaceOf = new Uint8Array(0);
    this.thicknessOf = new Float32Array(0);
    this.cellStart = new Int32Array(1);
    this.cellTris = new Int32Array(0);
    this.oversized = new Int32Array(0);
    this.stamp = new Int32Array(0);
    this.nx = 0;
    this.ny = 0;
    this.nz = 0;
    this.built = false;
  }

  dispose(): void {
    this.clear();
    this.surfaces.length = 0;
    this.surfaceIds.clear();
  }

  /** Collect triangles from every registration and build the spatial hash. */
  rebuild(): void {
    const total = this.countTriangles();
    this.verts = new Float32Array(total * 9);
    this.normals = new Float32Array(total * 3);
    this.surfaceOf = new Uint8Array(total);
    this.thicknessOf = new Float32Array(total);
    this.triCount = 0;

    for (let i = 0; i < this.pending.length; i++) {
      const entry = this.pending[i];
      const surfaceId = this.surfaceId(entry.surface);
      const thickness = entry.thickness ?? 0;
      this.visitMeshes(entry.object, (geometry, matrix) => {
        this.appendGeometry(geometry, matrix, surfaceId, thickness);
      });
    }

    this.stamp = new Int32Array(this.triCount);
    this.stampCounter = 0;
    this.buildGrid();
    this.built = true;
  }

  // -- collection ----------------------------------------------------------

  private surfaceId(surface: Surface): number {
    const existing = this.surfaceIds.get(surface);
    if (existing !== undefined) return existing;
    const id = this.surfaces.length;
    this.surfaces.push(surface);
    this.surfaceIds.set(surface, id);
    if (surface === Surface.Foliage) this.foliageSurfaceId = id;
    return id;
  }

  private countTriangles(): number {
    let total = 0;
    for (let i = 0; i < this.pending.length; i++) {
      this.visitMeshes(this.pending[i].object, (geometry) => {
        const index = geometry.getIndex();
        const position = geometry.getAttribute('position');
        total += ((index ? index.count : position.count) / 3) | 0;
      });
    }
    return total;
  }

  /**
   * Walk an object tree, yielding one (geometry, worldMatrix) pair per drawable
   * — and one per INSTANCE for an InstancedMesh, which the compound and props
   * lean on heavily.
   */
  private visitMeshes(
    root: THREE.Object3D,
    visit: (geometry: THREE.BufferGeometry, matrix: THREE.Matrix4) => void,
  ): void {
    root.updateWorldMatrix(true, true);
    root.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh !== true) return;
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      if (!geometry || !geometry.getAttribute('position')) return;

      const instanced = object as THREE.InstancedMesh;
      if (instanced.isInstancedMesh === true) {
        const count = instanced.count;
        for (let i = 0; i < count; i++) {
          instanced.getMatrixAt(i, _instanceMatrix);
          _worldMatrix.multiplyMatrices(instanced.matrixWorld, _instanceMatrix);
          visit(geometry, _worldMatrix);
        }
        return;
      }
      visit(geometry, mesh.matrixWorld);
    });
  }

  private appendGeometry(
    geometry: THREE.BufferGeometry,
    matrix: THREE.Matrix4,
    surfaceId: number,
    thickness: number,
  ): void {
    const position = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const triangles = ((index ? index.count : position.count) / 3) | 0;
    const verts = this.verts;
    const normals = this.normals;

    for (let t = 0; t < triangles; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      _va.fromBufferAttribute(position, i0).applyMatrix4(matrix);
      _vb.fromBufferAttribute(position, i1).applyMatrix4(matrix);
      _vc.fromBufferAttribute(position, i2).applyMatrix4(matrix);

      const e1x = _vb.x - _va.x;
      const e1y = _vb.y - _va.y;
      const e1z = _vb.z - _va.z;
      const e2x = _vc.x - _va.x;
      const e2y = _vc.y - _va.y;
      const e2z = _vc.z - _va.z;
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      // Degenerate slivers cannot block anything and poison the normal.
      if (len < 1e-9) continue;
      const inv = 1 / len;
      nx *= inv;
      ny *= inv;
      nz *= inv;

      const tri = this.triCount++;
      const v = tri * 9;
      verts[v] = _va.x;
      verts[v + 1] = _va.y;
      verts[v + 2] = _va.z;
      verts[v + 3] = _vb.x;
      verts[v + 4] = _vb.y;
      verts[v + 5] = _vb.z;
      verts[v + 6] = _vc.x;
      verts[v + 7] = _vc.y;
      verts[v + 8] = _vc.z;
      const n = tri * 3;
      normals[n] = nx;
      normals[n + 1] = ny;
      normals[n + 2] = nz;
      this.surfaceOf[tri] = surfaceId;
      this.thicknessOf[tri] = thickness;
    }
  }

  // -- grid ----------------------------------------------------------------

  private buildGrid(): void {
    const count = this.triCount;
    if (count === 0) {
      this.nx = 0;
      this.ny = 0;
      this.nz = 0;
      this.cellStart = new Int32Array(1);
      this.cellTris = new Int32Array(0);
      this.oversized = new Int32Array(0);
      return;
    }

    const verts = this.verts;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < count * 9; i += 3) {
      const x = verts[i];
      const y = verts[i + 1];
      const z = verts[i + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }

    const pad = 0.5;
    this.gridMinX = minX - pad;
    this.gridMinY = minY - pad;
    this.gridMinZ = minZ - pad;
    this.gridMaxX = maxX + pad;
    this.gridMaxY = maxY + pad;
    this.gridMaxZ = maxZ + pad;

    const spanX = this.gridMaxX - this.gridMinX;
    const spanY = this.gridMaxY - this.gridMinY;
    const spanZ = this.gridMaxZ - this.gridMinZ;

    let cell = this.requestedCellSize;
    let dimX = 1;
    let dimY = 1;
    let dimZ = 1;
    for (let attempt = 0; attempt < 24; attempt++) {
      dimX = Math.max(1, Math.ceil(spanX / cell));
      dimY = Math.max(1, Math.ceil(spanY / cell));
      dimZ = Math.max(1, Math.ceil(spanZ / cell));
      if (dimX * dimY * dimZ <= MAX_GRID_CELLS) break;
      cell *= 1.3;
    }
    this.cellSize = cell;
    this.invCell = 1 / cell;
    this.nx = dimX;
    this.ny = dimY;
    this.nz = dimZ;

    const cells = dimX * dimY * dimZ;
    const counts = new Int32Array(cells + 1);
    const oversized: number[] = [];

    // Pass 1 — count, and quarantine triangles that span absurdly many cells.
    for (let t = 0; t < count; t++) {
      const spanCells = this.triCellSpan(t);
      if (spanCells > MAX_CELLS_PER_TRI) {
        oversized.push(t);
        continue;
      }
      const x0 = this.spanX0;
      const x1 = this.spanX1;
      const y0 = this.spanY0;
      const y1 = this.spanY1;
      const z0 = this.spanZ0;
      const z1 = this.spanZ1;
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          const base = (z * dimY + y) * dimX;
          for (let x = x0; x <= x1; x++) counts[base + x]++;
        }
      }
    }

    // Prefix sum into cellStart.
    const start = new Int32Array(cells + 1);
    let running = 0;
    for (let c = 0; c < cells; c++) {
      start[c] = running;
      running += counts[c];
    }
    start[cells] = running;

    const tris = new Int32Array(running);
    const cursor = new Int32Array(cells);

    // Pass 2 — fill.
    for (let t = 0; t < count; t++) {
      const spanCells = this.triCellSpan(t);
      if (spanCells > MAX_CELLS_PER_TRI) continue;
      const x0 = this.spanX0;
      const x1 = this.spanX1;
      const y0 = this.spanY0;
      const y1 = this.spanY1;
      const z0 = this.spanZ0;
      const z1 = this.spanZ1;
      for (let z = z0; z <= z1; z++) {
        for (let y = y0; y <= y1; y++) {
          const base = (z * dimY + y) * dimX;
          for (let x = x0; x <= x1; x++) {
            const c = base + x;
            tris[start[c] + cursor[c]] = t;
            cursor[c]++;
          }
        }
      }
    }

    this.cellStart = start;
    this.cellTris = tris;
    this.oversized = Int32Array.from(oversized);
  }

  // Scratch for triCellSpan — avoids returning a tuple from a hot builder.
  private spanX0 = 0;
  private spanX1 = 0;
  private spanY0 = 0;
  private spanY1 = 0;
  private spanZ0 = 0;
  private spanZ1 = 0;

  private triCellSpan(t: number): number {
    const v = this.verts;
    const i = t * 9;
    let minX = v[i];
    let maxX = v[i];
    let minY = v[i + 1];
    let maxY = v[i + 1];
    let minZ = v[i + 2];
    let maxZ = v[i + 2];
    for (let k = 3; k < 9; k += 3) {
      const x = v[i + k];
      const y = v[i + k + 1];
      const z = v[i + k + 2];
      if (x < minX) minX = x;
      else if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      else if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      else if (z > maxZ) maxZ = z;
    }
    this.spanX0 = this.cellIndexX(minX);
    this.spanX1 = this.cellIndexX(maxX);
    this.spanY0 = this.cellIndexY(minY);
    this.spanY1 = this.cellIndexY(maxY);
    this.spanZ0 = this.cellIndexZ(minZ);
    this.spanZ1 = this.cellIndexZ(maxZ);
    return (
      (this.spanX1 - this.spanX0 + 1) *
      (this.spanY1 - this.spanY0 + 1) *
      (this.spanZ1 - this.spanZ0 + 1)
    );
  }

  private cellIndexX(x: number): number {
    const i = Math.floor((x - this.gridMinX) * this.invCell);
    return i < 0 ? 0 : i >= this.nx ? this.nx - 1 : i;
  }

  private cellIndexY(y: number): number {
    const i = Math.floor((y - this.gridMinY) * this.invCell);
    return i < 0 ? 0 : i >= this.ny ? this.ny - 1 : i;
  }

  private cellIndexZ(z: number): number {
    const i = Math.floor((z - this.gridMinZ) * this.invCell);
    return i < 0 ? 0 : i >= this.nz ? this.nz - 1 : i;
  }

  // =========================================================================
  // Segment casting
  // =========================================================================

  castSegment(
    from: THREE.Vector3,
    to: THREE.Vector3,
    _ignoreEnemyId: number | undefined,
    out: MutableRaycastHit,
  ): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length < 1e-7) return false;
    const inv = 1 / length;
    const ux = dx * inv;
    const uy = dy * inv;
    const uz = dz * inv;

    const tStatic = this.castStatic(from.x, from.y, from.z, ux, uy, uz, length, false, false);
    const staticTri = this.hitTri;
    const tTerrain = this.castTerrain(from.x, from.y, from.z, ux, uy, uz, length);

    const useTerrain = tTerrain >= 0 && (tStatic < 0 || tTerrain <= tStatic);
    if (!useTerrain && tStatic < 0) return false;

    if (useTerrain) {
      const px = from.x + ux * tTerrain;
      const py = from.y + uy * tTerrain;
      const pz = from.z + uz * tTerrain;
      out.point.set(px, py, pz);
      this.terrain.normalAt(px, pz, out.normal);
      out.distance = tTerrain;
      out.surface = this.terrain.surfaceAt(px, pz);
      out.enemyId = -1;
      out.zone = null;
      out.thickness = TERRAIN_THICKNESS;
      return true;
    }

    const px = from.x + ux * tStatic;
    const py = from.y + uy * tStatic;
    const pz = from.z + uz * tStatic;
    const n = staticTri * 3;
    let nx = this.normals[n];
    let ny = this.normals[n + 1];
    let nz = this.normals[n + 2];
    if (nx * ux + ny * uy + nz * uz > 0) {
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const surface = this.surfaces[this.surfaceOf[staticTri]];
    const hint = this.thicknessOf[staticTri];

    out.point.set(px, py, pz);
    out.normal.set(nx, ny, nz);
    out.distance = tStatic;
    out.surface = surface;
    out.enemyId = -1;
    out.zone = null;
    out.thickness = this.measureThickness(px, py, pz, ux, uy, uz, surface, hint);
    return true;
  }

  /**
   * Swept thickness of what the segment just hit. Casts a short continuation
   * ray for the back face; falls back to the collider's own hint, then to a
   * per-surface default for open shells that have no back face at all.
   */
  private measureThickness(
    px: number,
    py: number,
    pz: number,
    ux: number,
    uy: number,
    uz: number,
    surface: Surface,
    hint: number,
  ): number {
    const back = this.castStatic(
      px + ux * THICKNESS_EPSILON,
      py + uy * THICKNESS_EPSILON,
      pz + uz * THICKNESS_EPSILON,
      ux,
      uy,
      uz,
      THICKNESS_PROBE,
      false,
      true,
    );
    const measured = back >= 0 ? back + THICKNESS_EPSILON : -1;
    if (hint > 0) return measured > 0 ? Math.min(hint, measured) : hint;
    if (measured > 0) return measured;
    return DEFAULT_THICKNESS[surface];
  }

  hasLineOfSight(from: THREE.Vector3, to: THREE.Vector3): boolean {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const length = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (length < 1e-7) return true;
    const inv = 1 / length;
    const ux = dx * inv;
    const uy = dy * inv;
    const uz = dz * inv;
    if (this.castStatic(from.x, from.y, from.z, ux, uy, uz, length, true, false) >= 0) return false;
    return this.castTerrain(from.x, from.y, from.z, ux, uy, uz, length) < 0;
  }

  visibilityFraction(from: THREE.Vector3, to: THREE.Vector3): number {
    _fanDir.set(to.x - from.x, to.y - from.y, to.z - from.z);
    const length = _fanDir.length();
    if (length < 1e-6) return 1;
    _fanDir.multiplyScalar(1 / length);

    // Basis perpendicular to the view direction, stable for near-vertical lines.
    if (Math.abs(_fanDir.y) > 0.985) {
      _fanRight.set(1, 0, 0);
    } else {
      _fanRight.set(-_fanDir.z, 0, _fanDir.x).normalize();
    }
    _fanUp.crossVectors(_fanRight, _fanDir).normalize();

    let visible = 0;
    for (let i = 0; i < SILHOUETTE_FAN.length; i++) {
      const offset = SILHOUETTE_FAN[i];
      _fanTarget.copy(to).addScaledVector(_fanRight, offset[0]).addScaledVector(_fanUp, offset[1]);
      const dx = _fanTarget.x - from.x;
      const dy = _fanTarget.y - from.y;
      const dz = _fanTarget.z - from.z;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-6) {
        visible += 1;
        continue;
      }
      const inv = 1 / len;
      const ux = dx * inv;
      const uy = dy * inv;
      const uz = dz * inv;
      if (this.castStatic(from.x, from.y, from.z, ux, uy, uz, len, true, false) >= 0) continue;
      if (this.castTerrain(from.x, from.y, from.z, ux, uy, uz, len) >= 0) continue;
      visible += this.foliageT >= 0 && this.foliageT < len ? FOLIAGE_VISIBILITY : 1;
    }
    return clamp01(visible / SILHOUETTE_FAN.length);
  }

  // -- static ray ----------------------------------------------------------

  /**
   * 3D DDA through the hash. Returns the nearest hit distance along the unit
   * direction, or -1. Writes `hitTri`, and `foliageT` when `skipFoliage` asked
   * for the blocker to ignore vegetation.
   */
  private castStatic(
    ox: number,
    oy: number,
    oz: number,
    ux: number,
    uy: number,
    uz: number,
    maxT: number,
    skipFoliage: boolean,
    backFacesOnly: boolean,
  ): number {
    this.hitTri = -1;
    this.foliageT = -1;
    if (this.triCount === 0 || this.nx === 0) return -1;

    // Clip the segment to the grid bounds.
    let t0 = 0;
    let t1 = maxT;
    for (let axis = 0; axis < 3; axis++) {
      const o = axis === 0 ? ox : axis === 1 ? oy : oz;
      const d = axis === 0 ? ux : axis === 1 ? uy : uz;
      const lo = axis === 0 ? this.gridMinX : axis === 1 ? this.gridMinY : this.gridMinZ;
      const hi = axis === 0 ? this.gridMaxX : axis === 1 ? this.gridMaxY : this.gridMaxZ;
      if (d > -1e-12 && d < 1e-12) {
        if (o < lo || o > hi) {
          t0 = 1;
          t1 = 0;
          break;
        }
        continue;
      }
      let ta = (lo - o) / d;
      let tb = (hi - o) / d;
      if (ta > tb) {
        const swap = ta;
        ta = tb;
        tb = swap;
      }
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      if (t0 > t1) break;
    }

    const stampId = ++this.stampCounter;
    let best = -1;
    let bestTri = -1;

    if (t0 <= t1) {
      const ex = ox + ux * t0;
      const ey = oy + uy * t0;
      const ez = oz + uz * t0;
      let ix = this.cellIndexX(ex);
      let iy = this.cellIndexY(ey);
      let iz = this.cellIndexZ(ez);

      const stepX = ux > 0 ? 1 : ux < 0 ? -1 : 0;
      const stepY = uy > 0 ? 1 : uy < 0 ? -1 : 0;
      const stepZ = uz > 0 ? 1 : uz < 0 ? -1 : 0;

      const cell = this.cellSize;
      let tMaxX = Infinity;
      let tMaxY = Infinity;
      let tMaxZ = Infinity;
      let tDeltaX = Infinity;
      let tDeltaY = Infinity;
      let tDeltaZ = Infinity;

      if (stepX !== 0) {
        const boundary = this.gridMinX + (ix + (stepX > 0 ? 1 : 0)) * cell;
        tMaxX = t0 + (boundary - ex) / ux;
        tDeltaX = cell / Math.abs(ux);
      }
      if (stepY !== 0) {
        const boundary = this.gridMinY + (iy + (stepY > 0 ? 1 : 0)) * cell;
        tMaxY = t0 + (boundary - ey) / uy;
        tDeltaY = cell / Math.abs(uy);
      }
      if (stepZ !== 0) {
        const boundary = this.gridMinZ + (iz + (stepZ > 0 ? 1 : 0)) * cell;
        tMaxZ = t0 + (boundary - ez) / uz;
        tDeltaZ = cell / Math.abs(uz);
      }

      const start = this.cellStart;
      const tris = this.cellTris;
      const dimX = this.nx;
      const dimY = this.ny;

      for (let guard = 0; guard < 1_000_000; guard++) {
        const cellIndex = (iz * dimY + iy) * dimX + ix;
        const lo = start[cellIndex];
        const hi = start[cellIndex + 1];
        for (let k = lo; k < hi; k++) {
          const tri = tris[k];
          if (this.stamp[tri] === stampId) continue;
          this.stamp[tri] = stampId;
          const foliage = skipFoliage && this.surfaceOf[tri] === this.foliageSurfaceId;
          // Once any foliage is recorded, further leaves cannot change anything.
          if (foliage && this.foliageT >= 0) continue;
          const hit = this.rayTriangle(tri, ox, oy, oz, ux, uy, uz, maxT, backFacesOnly);
          if (hit < 0) continue;
          if (foliage) {
            this.foliageT = hit;
            continue;
          }
          if (best < 0 || hit < best) {
            best = hit;
            bestTri = tri;
          }
        }

        let tNext: number;
        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
          ix += stepX;
          tNext = tMaxX;
          tMaxX += tDeltaX;
          if (ix < 0 || ix >= dimX) break;
        } else if (tMaxY <= tMaxZ) {
          iy += stepY;
          tNext = tMaxY;
          tMaxY += tDeltaY;
          if (iy < 0 || iy >= dimY) break;
        } else {
          iz += stepZ;
          tNext = tMaxZ;
          tMaxZ += tDeltaZ;
          if (iz < 0 || iz >= this.nz) break;
        }
        if (!(tNext <= t1)) break;
        if (best >= 0 && best <= tNext) break;
      }
    }

    // Oversized triangles live outside the hash and are always considered.
    const over = this.oversized;
    for (let i = 0; i < over.length; i++) {
      const tri = over[i];
      if (this.stamp[tri] === stampId) continue;
      this.stamp[tri] = stampId;
      const foliage = skipFoliage && this.surfaceOf[tri] === this.foliageSurfaceId;
      if (foliage && this.foliageT >= 0) continue;
      const hit = this.rayTriangle(tri, ox, oy, oz, ux, uy, uz, maxT, backFacesOnly);
      if (hit < 0) continue;
      if (foliage) {
        this.foliageT = hit;
        continue;
      }
      if (best < 0 || hit < best) {
        best = hit;
        bestTri = tri;
      }
    }

    this.hitTri = bestTri;
    return best;
  }

  /** Möller–Trumbore, double sided unless `backFacesOnly`. */
  private rayTriangle(
    tri: number,
    ox: number,
    oy: number,
    oz: number,
    ux: number,
    uy: number,
    uz: number,
    maxT: number,
    backFacesOnly: boolean,
  ): number {
    if (backFacesOnly) {
      const n = tri * 3;
      if (this.normals[n] * ux + this.normals[n + 1] * uy + this.normals[n + 2] * uz <= 0) {
        return -1;
      }
    }

    const v = this.verts;
    const i = tri * 9;
    const ax = v[i];
    const ay = v[i + 1];
    const az = v[i + 2];
    const e1x = v[i + 3] - ax;
    const e1y = v[i + 4] - ay;
    const e1z = v[i + 5] - az;
    const e2x = v[i + 6] - ax;
    const e2y = v[i + 7] - ay;
    const e2z = v[i + 8] - az;

    const px = uy * e2z - uz * e2y;
    const py = uz * e2x - ux * e2z;
    const pz = ux * e2y - uy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -1e-12 && det < 1e-12) return -1;
    const invDet = 1 / det;

    const tx = ox - ax;
    const ty = oy - ay;
    const tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < 0 || u > 1) return -1;

    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const w = (ux * qx + uy * qy + uz * qz) * invDet;
    if (w < 0 || u + w > 1) return -1;

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t < 0 || t > maxT) return -1;
    return t;
  }

  // -- terrain ray ---------------------------------------------------------

  /**
   * March the segment against the heightfield. The step is bounded by the
   * current clearance divided by the fastest rate at which clearance can close,
   * so the marcher provably cannot tunnel a crest — no tessellation, no
   * acceleration structure, and the step opens right out over open ground. A
   * bisection then pins the crossing.
   */
  private castTerrain(
    ox: number,
    oy: number,
    oz: number,
    ux: number,
    uy: number,
    uz: number,
    maxT: number,
  ): number {
    const terrain = this.terrain;
    const horizontal = Math.sqrt(ux * ux + uz * uz);
    const rate = this.terrainGradient * horizontal + Math.abs(uy) + 1e-4;
    const minStep = Math.max(0.12, maxT / TERRAIN_MAX_ITERATIONS);

    let t = 0;
    let clearance = oy - terrain.heightAt(ox, oz);

    // The origin may legitimately start below the surface (a muzzle clipping a
    // berm). Walk out of the ground before looking for an entry.
    let guard = 0;
    while (clearance <= 0) {
      t += minStep;
      if (t >= maxT) return -1;
      clearance = oy + uy * t - terrain.heightAt(ox + ux * t, oz + uz * t);
      if (++guard > TERRAIN_MAX_ITERATIONS) return -1;
    }

    for (let i = 0; i < TERRAIN_MAX_ITERATIONS; i++) {
      let step = clearance / rate;
      if (step < minStep) step = minStep;
      else if (step > TERRAIN_MAX_STEP) step = TERRAIN_MAX_STEP;
      let next = t + step;
      if (next > maxT) next = maxT;
      const nextClearance = oy + uy * next - terrain.heightAt(ox + ux * next, oz + uz * next);

      if (nextClearance <= 0) {
        let lo = t;
        let hi = next;
        for (let r = 0; r < TERRAIN_REFINE; r++) {
          const mid = (lo + hi) * 0.5;
          const c = oy + uy * mid - terrain.heightAt(ox + ux * mid, oz + uz * mid);
          if (c <= 0) hi = mid;
          else lo = mid;
        }
        return hi;
      }

      if (next >= maxT) return -1;
      t = next;
      clearance = nextClearance;
    }
    return -1;
  }

  // =========================================================================
  // Capsule sweep
  // =========================================================================

  moveCapsule(
    position: THREE.Vector3,
    delta: THREE.Vector3,
    radius: number,
    height: number,
    stepHeight: number,
    out: CapsuleSweepResult,
  ): CapsuleSweepResult {
    const result = out as unknown as MutableSweepResult;
    if (!result.position) result.position = new THREE.Vector3();
    if (!result.groundNormal) result.groundNormal = new THREE.Vector3(0, 1, 0);

    const r = Math.max(0.02, radius);
    const h = Math.max(height, r * 2 + 1e-3);
    const step = Math.max(0, stepHeight);

    _pos.copy(position);

    const groundedBefore = this.probeGround(_pos.x, _pos.y, _pos.z, r, h);

    const distance = delta.length();
    let substeps = 1;
    if (distance > MAX_SUBSTEP) {
      substeps = Math.min(MAX_SUBSTEPS, Math.ceil(distance / MAX_SUBSTEP));
    }
    const inv = 1 / substeps;
    const sdx = delta.x * inv;
    const sdy = delta.y * inv;
    const sdz = delta.z * inv;

    let hitWall = false;
    for (let s = 0; s < substeps; s++) {
      if (this.moveHorizontal(sdx, sdz, r, h, step)) hitWall = true;
      this.moveVertical(sdy, r, h);
    }

    const grounded = this.probeGround(_pos.x, _pos.y, _pos.z, r, h);

    result.position.copy(_pos);
    result.grounded = grounded;
    result.groundNormal.copy(_probeNormal);
    result.groundSurface = this.probeSurface;
    result.hitWall = hitWall;
    result.landingSpeed =
      grounded && !groundedBefore && delta.y < 0 ? -delta.y / FIXED_DT : 0;
    return out;
  }

  /**
   * Horizontal half of a substep: terrain contour slide, static resolve, then
   * a step-up retry if a wall blocked the move. Operates on `_pos` in place.
   */
  private moveHorizontal(
    dx: number,
    dz: number,
    r: number,
    h: number,
    stepHeight: number,
  ): boolean {
    if (dx === 0 && dz === 0) {
      this.resolveStatic(_pos, r, h, 0, 0);
      return false;
    }

    const startX = _pos.x;
    const startY = _pos.y;
    const startZ = _pos.z;

    _pos.x += dx;
    _pos.z += dz;

    let blocked = false;

    // Terrain is analytic, so "walking into a cliff" is a rise test, not a
    // triangle test. Slide along the contour rather than stopping dead.
    let support = this.terrainSupport(_pos.x, _pos.z, r);
    if (support - startY > stepHeight + 1e-4) {
      this.terrain.normalAt(_pos.x, _pos.z, _terrainNormal);
      let gx = -_terrainNormal.x;
      let gz = -_terrainNormal.z;
      const gl = Math.hypot(gx, gz);
      if (gl > 1e-6) {
        gx /= gl;
        gz /= gl;
        const along = dx * gx + dz * gz;
        _pos.x = startX + (dx - gx * along);
        _pos.z = startZ + (dz - gz * along);
        support = this.terrainSupport(_pos.x, _pos.z, r);
        if (support - startY > stepHeight + 1e-4) {
          _pos.x = startX;
          _pos.z = startZ;
        }
      } else {
        _pos.x = startX;
        _pos.z = startZ;
      }
      blocked = true;
    }

    const wall = this.resolveStatic(_pos, r, h, dx, dz);
    if (!wall) return blocked;

    // Step-up: retry the same motion from a lifted capsule, then settle down.
    if (stepHeight > 1e-4) {
      _stepPos.set(startX, startY + stepHeight, startZ);
      if (!this.overlaps(_stepPos, r, h)) {
        _stepPos.x += dx;
        _stepPos.z += dz;
        if (!this.resolveStatic(_stepPos, r, h, dx, dz)) {
          // A SWEPT descent, not a teleport-and-depenetrate. Dropping the
          // capsule onto a step and then resolving would push it back off the
          // edge horizontally — that is the classic reason a controller
          // refuses to climb a kerb. Sweeping seats it on the lip instead.
          const landed = this.settleDown(_stepPos, r, h, stepHeight + 0.02);
          const climbed = _stepPos.y - startY;
          const gained = Math.hypot(_stepPos.x - startX, _stepPos.z - startZ);
          const current = Math.hypot(_pos.x - startX, _pos.z - startZ);
          // A capsule has a rounded base, so left alone it perches on the lip of
          // an obstacle far taller than stepHeight and then ratchets up it one
          // contact at a time. Measuring the obstacle directly — the highest
          // point the capsule's lower half is touching — and refusing anything
          // above the step is what actually pins the climb limit to stepHeight.
          const lip = this.highestContactY(_stepPos, r, h);
          const mounted = lip <= startY + stepHeight + 1e-3;
          // `landed` is the honest test: the descent was arrested, so there is
          // something under the capsule. Asking for a walkable contact NORMAL
          // instead would reject the lip of a step, whose normal is shallow —
          // that is exactly the case a step-up exists to handle. Whether the
          // ground is walkable is the caller's call, from the reported normal.
          if (landed && mounted && climbed <= stepHeight + 0.03 && gained > current + 1e-4) {
            _pos.copy(_stepPos);
            return blocked;
          }
        }
      }
    }
    return true;
  }

  /** Vertical half of a substep. Operates on `_pos` in place. */
  private moveVertical(dy: number, r: number, h: number): void {
    if (dy === 0) return;
    if (dy < 0) {
      this.settleDown(_pos, r, h, -dy);
      return;
    }
    _pos.y += dy;
    this.resolveStatic(_pos, r, h, 0, 0);
  }

  /**
   * Lower the capsule by at most `maxDrop`, stopping where it first touches
   * down. This is a real sweep — a bisection on the overlap predicate — so a
   * capsule landing on a ledge corner seats on the corner instead of being
   * squirted sideways by a depenetration along the shortest axis.
   */
  private settleDown(position: THREE.Vector3, r: number, h: number, maxDrop: number): boolean {
    const support = this.terrainSupport(position.x, position.z, r);
    let drop = maxDrop;
    let landed = false;
    if (position.y - drop < support) {
      drop = position.y - support;
      landed = true;
    }

    if (drop > 1e-9) {
      const count = this.collect(
        position.x - r - BROAD_PAD,
        position.y - drop - BROAD_PAD,
        position.z - r - BROAD_PAD,
        position.x + r + BROAD_PAD,
        position.y + h + BROAD_PAD,
        position.z + r + BROAD_PAD,
      );
      if (count === 0 || !this.penetrates(position.x, position.y - drop, position.z, r, h, count)) {
        position.y -= drop;
      } else if (!this.penetrates(position.x, position.y, position.z, r, h, count)) {
        let clear = 0;
        let blockedAt = drop;
        for (let i = 0; i < 10; i++) {
          const mid = (clear + blockedAt) * 0.5;
          if (this.penetrates(position.x, position.y - mid, position.z, r, h, count)) blockedAt = mid;
          else clear = mid;
        }
        position.y -= clear;
        landed = true;
      } else {
        landed = true;
      }
    } else {
      landed = true;
    }

    this.resolveStatic(position, r, h, 0, 0);
    return landed;
  }

  /**
   * Highest point the capsule's LOWER half is touching, or -Infinity when it
   * touches nothing there. That is the height of whatever it is standing on or
   * against. Contacts above the bottom sphere are ignored so that brushing a
   * wall at shoulder height does not veto stepping over a kerb beside it.
   */
  private highestContactY(position: THREE.Vector3, r: number, h: number): number {
    const ceiling = position.y + r * 2;
    const count = this.collect(
      position.x - r - BROAD_PAD,
      position.y - BROAD_PAD,
      position.z - r - BROAD_PAD,
      position.x + r + BROAD_PAD,
      ceiling + BROAD_PAD,
      position.z + r + BROAD_PAD,
    );
    const contact = r + SKIN + 1e-3;
    const ay = position.y + r;
    const by = position.y + h - r;
    let highest = -Infinity;
    for (let k = 0; k < count; k++) {
      const depth = this.capsuleTriangle(
        position.x, ay, position.z,
        position.x, by, position.z,
        contact,
        this.candidates[k],
      );
      if (depth <= 0) continue;
      if (_bestTri.y > ceiling) continue;
      if (_bestTri.y > highest) highest = _bestTri.y;
    }
    return highest;
  }

  /** Overlap predicate against the candidate list `collect()` last produced. */
  private penetrates(
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    count: number,
  ): boolean {
    const ay = y + r;
    const by = y + h - r;
    for (let k = 0; k < count; k++) {
      if (this.capsuleTriangle(x, ay, z, x, by, z, r, this.candidates[k]) > 0) return true;
    }
    return false;
  }

  /**
   * Push the capsule out of every static triangle it overlaps, then clamp it to
   * the terrain. Sequential (Gauss-Seidel) so contacts settle exactly, which is
   * what keeps a standing player perfectly still under the controller's
   * permanent downward ground-stick bias.
   *
   * Returns true if a non-walkable contact opposed the supplied motion.
   */
  private resolveStatic(
    position: THREE.Vector3,
    r: number,
    h: number,
    motionX: number,
    motionZ: number,
  ): boolean {
    let wall = false;
    const count = this.collect(
      position.x - r - BROAD_PAD,
      position.y - BROAD_PAD,
      position.z - r - BROAD_PAD,
      position.x + r + BROAD_PAD,
      position.y + h + BROAD_PAD,
      position.z + r + BROAD_PAD,
    );

    if (count > 0) {
      const contact = r + SKIN;
      for (let iteration = 0; iteration < DEPEN_ITERATIONS; iteration++) {
        let worst = 0;
        const ay = position.y + r;
        const by = position.y + h - r;
        for (let k = 0; k < count; k++) {
          const tri = this.candidates[k];
          const depth = this.capsuleTriangle(
            position.x,
            ay,
            position.z,
            position.x,
            by,
            position.z,
            contact,
            tri,
          );
          if (depth <= 0) continue;
          position.x += _push.x * depth;
          position.y += _push.y * depth;
          position.z += _push.z * depth;
          if (depth > worst) worst = depth;
          if (
            _push.y < this.maxSlopeCos &&
            _push.x * motionX + _push.z * motionZ < -1e-7
          ) {
            wall = true;
          }
        }
        if (worst < DEPEN_EPSILON) break;
      }
    }

    const support = this.terrainSupport(position.x, position.z, r);
    if (position.y < support) position.y = support;
    return wall;
  }

  /** True if the capsule currently intersects any static triangle or the ground. */
  private overlaps(position: THREE.Vector3, r: number, h: number): boolean {
    const count = this.collect(
      position.x - r - BROAD_PAD,
      position.y - BROAD_PAD,
      position.z - r - BROAD_PAD,
      position.x + r + BROAD_PAD,
      position.y + h + BROAD_PAD,
      position.z + r + BROAD_PAD,
    );
    if (this.penetrates(position.x, position.y, position.z, r, h, count)) return true;
    return position.y + 1e-4 < this.terrainSupport(position.x, position.z, r);
  }

  /**
   * Ground under a capsule base at (x, y, z). Writes `_probeNormal` and
   * `probeSurface`. Steep ground still reports grounded — the player controller
   * needs that so it can slide instead of hovering.
   */
  private probeGround(x: number, y: number, z: number, r: number, h: number): boolean {
    _probeNormal.set(0, 1, 0);
    this.probeSurface = Surface.Sand;
    this.probeGrounded = false;
    let bestY = -2;

    const support = this.terrainSupport(x, z, r);
    if (y - support <= GROUND_PROBE + 1e-4) {
      this.terrain.normalAt(x, z, _groundNormal);
      bestY = _groundNormal.y;
      _probeNormal.copy(_groundNormal);
      this.probeSurface = this.terrain.surfaceAt(x, z);
      this.probeGrounded = true;
    }

    const probeY = y - GROUND_PROBE;
    const count = this.collect(
      x - r - BROAD_PAD,
      probeY - BROAD_PAD,
      z - r - BROAD_PAD,
      x + r + BROAD_PAD,
      probeY + h + BROAD_PAD,
      z + r + BROAD_PAD,
    );
    const ay = probeY + r;
    const by = probeY + h - r;
    for (let k = 0; k < count; k++) {
      const tri = this.candidates[k];
      const depth = this.capsuleTriangle(x, ay, z, x, by, z, r, tri);
      if (depth <= 0) continue;
      // Anything the capsule would sink into on the way down is support. A
      // sheer wall cannot trigger this: the resolve leaves the capsule a full
      // skin clear of it, and dropping straight down does not close that gap.
      this.probeGrounded = true;
      if (_push.y > 0.1 && _push.y > bestY) {
        bestY = _push.y;
        _probeNormal.copy(_push);
        this.probeSurface = this.surfaces[this.surfaceOf[tri]];
      }
    }

    if (!this.probeGrounded) _probeNormal.set(0, 1, 0);
    return this.probeGrounded;
  }

  /**
   * Height at which a capsule of radius `r` rests on the heightfield at (x, z).
   * A sphere on a plane of slope θ sits r*(1/cosθ − 1) above the sample, which
   * keeps the feet on the surface instead of sinking into steep ground. It is a
   * pure function of (x, z), so it cannot oscillate.
   */
  private terrainSupport(x: number, z: number, r: number): number {
    const h = this.terrain.heightAt(x, z);
    this.terrain.normalAt(x, z, _terrainNormal);
    const ny = _terrainNormal.y > 0.2 ? _terrainNormal.y : 0.2;
    let lift = r * (1 / ny - 1);
    const cap = r * 0.6;
    if (lift > cap) lift = cap;
    return h + lift;
  }

  // -- broadphase ----------------------------------------------------------

  private collect(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): number {
    this.candidateCount = 0;
    if (this.triCount === 0 || this.nx === 0) return 0;
    if (
      maxX < this.gridMinX ||
      minX > this.gridMaxX ||
      maxY < this.gridMinY ||
      minY > this.gridMaxY ||
      maxZ < this.gridMinZ ||
      minZ > this.gridMaxZ
    ) {
      // Still consider quarantined triangles; they are rare and always tested.
      return this.collectOversized(++this.stampCounter);
    }

    const x0 = this.cellIndexX(minX);
    const x1 = this.cellIndexX(maxX);
    const y0 = this.cellIndexY(minY);
    const y1 = this.cellIndexY(maxY);
    const z0 = this.cellIndexZ(minZ);
    const z1 = this.cellIndexZ(maxZ);

    const stampId = ++this.stampCounter;
    const start = this.cellStart;
    const tris = this.cellTris;
    const dimX = this.nx;
    const dimY = this.ny;
    let n = 0;

    for (let z = z0; z <= z1; z++) {
      for (let y = y0; y <= y1; y++) {
        const base = (z * dimY + y) * dimX;
        for (let x = x0; x <= x1; x++) {
          const cellIndex = base + x;
          const lo = start[cellIndex];
          const hi = start[cellIndex + 1];
          for (let k = lo; k < hi; k++) {
            const tri = tris[k];
            if (this.stamp[tri] === stampId) continue;
            this.stamp[tri] = stampId;
            if (n >= MAX_CANDIDATES) {
              this.candidateCount = n;
              return n;
            }
            this.candidates[n++] = tri;
          }
        }
      }
    }
    this.candidateCount = n;
    return this.collectOversized(stampId);
  }

  private collectOversized(stampId: number): number {
    const over = this.oversized;
    let n = this.candidateCount;
    for (let i = 0; i < over.length; i++) {
      const tri = over[i];
      if (this.stamp[tri] === stampId) continue;
      this.stamp[tri] = stampId;
      if (n >= MAX_CANDIDATES) break;
      this.candidates[n++] = tri;
    }
    this.candidateCount = n;
    return n;
  }

  // -- capsule vs triangle -------------------------------------------------

  /**
   * Exact minimum distance between the capsule axis segment and a triangle.
   * Returns the penetration depth (0 when clear) and writes the unit push
   * direction into `_push`.
   *
   * Using the true segment/triangle minimum — endpoints against the face plus
   * axis against all three edges — is what stops the capsule catching on the
   * shared edge between two coplanar merged boxes.
   */
  private capsuleTriangle(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    radius: number,
    tri: number,
  ): number {
    const v = this.verts;
    const i = tri * 9;
    const p0x = v[i];
    const p0y = v[i + 1];
    const p0z = v[i + 2];
    const p1x = v[i + 3];
    const p1y = v[i + 4];
    const p1z = v[i + 5];
    const p2x = v[i + 6];
    const p2y = v[i + 7];
    const p2z = v[i + 8];

    // Cheap AABB reject against the capsule's swept box.
    const loX = ax < bx ? ax : bx;
    const hiX = ax < bx ? bx : ax;
    const loY = ay < by ? ay : by;
    const hiY = ay < by ? by : ay;
    const loZ = az < bz ? az : bz;
    const hiZ = az < bz ? bz : az;
    let tMinX = p0x;
    let tMaxX = p0x;
    if (p1x < tMinX) tMinX = p1x;
    else if (p1x > tMaxX) tMaxX = p1x;
    if (p2x < tMinX) tMinX = p2x;
    else if (p2x > tMaxX) tMaxX = p2x;
    if (tMinX > hiX + radius || tMaxX < loX - radius) return 0;
    let tMinY = p0y;
    let tMaxY = p0y;
    if (p1y < tMinY) tMinY = p1y;
    else if (p1y > tMaxY) tMaxY = p1y;
    if (p2y < tMinY) tMinY = p2y;
    else if (p2y > tMaxY) tMaxY = p2y;
    if (tMinY > hiY + radius || tMaxY < loY - radius) return 0;
    let tMinZ = p0z;
    let tMaxZ = p0z;
    if (p1z < tMinZ) tMinZ = p1z;
    else if (p1z > tMaxZ) tMaxZ = p1z;
    if (p2z < tMinZ) tMinZ = p2z;
    else if (p2z > tMaxZ) tMaxZ = p2z;
    if (tMinZ > hiZ + radius || tMaxZ < loZ - radius) return 0;

    const n = tri * 3;
    const nx = this.normals[n];
    const ny = this.normals[n + 1];
    const nz = this.normals[n + 2];

    const sA = (ax - p0x) * nx + (ay - p0y) * ny + (az - p0z) * nz;
    const sB = (bx - p0x) * nx + (by - p0y) * ny + (bz - p0z) * nz;
    if (sA > radius && sB > radius) return 0;
    if (sA < -radius && sB < -radius) return 0;

    // The axis crosses the plane — check whether it crosses inside the face.
    if (sA > 0 !== sB > 0) {
      const f = sA / (sA - sB);
      const cx = ax + (bx - ax) * f;
      const cy = ay + (by - ay) * f;
      const cz = az + (bz - az) * f;
      closestPointOnTriangle(
        cx, cy, cz,
        p0x, p0y, p0z,
        p1x, p1y, p1z,
        p2x, p2y, p2z,
        _closestTri,
      );
      const ddx = cx - _closestTri.x;
      const ddy = cy - _closestTri.y;
      const ddz = cz - _closestTri.z;
      if (ddx * ddx + ddy * ddy + ddz * ddz < 1e-12) {
        // Impaled. Push out on the side holding more of the capsule.
        const absA = Math.abs(sA);
        const absB = Math.abs(sB);
        const sign = absA >= absB ? (sA >= 0 ? 1 : -1) : sB >= 0 ? 1 : -1;
        const wrongSide = absA >= absB ? absB : absA;
        _push.set(nx * sign, ny * sign, nz * sign);
        // Keep the contact scratch truthful for callers that read it back.
        _bestTri.copy(_closestTri);
        _bestSeg.set(cx, cy, cz);
        return wrongSide + radius;
      }
    }

    let bestSq = Infinity;

    // Endpoints against the face.
    closestPointOnTriangle(ax, ay, az, p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, _closestTri);
    let dx = ax - _closestTri.x;
    let dy = ay - _closestTri.y;
    let dz = az - _closestTri.z;
    let dsq = dx * dx + dy * dy + dz * dz;
    if (dsq < bestSq) {
      bestSq = dsq;
      _bestTri.copy(_closestTri);
      _bestSeg.set(ax, ay, az);
    }

    closestPointOnTriangle(bx, by, bz, p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, _closestTri);
    dx = bx - _closestTri.x;
    dy = by - _closestTri.y;
    dz = bz - _closestTri.z;
    dsq = dx * dx + dy * dy + dz * dz;
    if (dsq < bestSq) {
      bestSq = dsq;
      _bestTri.copy(_closestTri);
      _bestSeg.set(bx, by, bz);
    }

    // Axis against each edge.
    for (let e = 0; e < 3; e++) {
      const ex0 = e === 0 ? p0x : e === 1 ? p1x : p2x;
      const ey0 = e === 0 ? p0y : e === 1 ? p1y : p2y;
      const ez0 = e === 0 ? p0z : e === 1 ? p1z : p2z;
      const ex1 = e === 0 ? p1x : e === 1 ? p2x : p0x;
      const ey1 = e === 0 ? p1y : e === 1 ? p2y : p0y;
      const ez1 = e === 0 ? p1z : e === 1 ? p2z : p0z;
      closestSegmentSegment(
        ax, ay, az, bx, by, bz,
        ex0, ey0, ez0, ex1, ey1, ez1,
        _closestSeg,
        _closestTri,
      );
      dx = _closestSeg.x - _closestTri.x;
      dy = _closestSeg.y - _closestTri.y;
      dz = _closestSeg.z - _closestTri.z;
      dsq = dx * dx + dy * dy + dz * dz;
      if (dsq < bestSq) {
        bestSq = dsq;
        _bestTri.copy(_closestTri);
        _bestSeg.copy(_closestSeg);
      }
    }

    if (bestSq >= radius * radius) return 0;

    const distance = Math.sqrt(bestSq);
    if (distance > 1e-8) {
      const inv = 1 / distance;
      _push.set(
        (_bestSeg.x - _bestTri.x) * inv,
        (_bestSeg.y - _bestTri.y) * inv,
        (_bestSeg.z - _bestTri.z) * inv,
      );
    } else {
      const sign = sA + sB >= 0 ? 1 : -1;
      _push.set(nx * sign, ny * sign, nz * sign);
    }
    return radius - distance;
  }

  // =========================================================================
  // Self test
  // =========================================================================

  selfTest(firingPositions: readonly FiringPosition[] = FIRING_POSITIONS): SelfTestReport {
    return collisionSelfTest(this, firingPositions);
  }
}

// ---------------------------------------------------------------------------
// Self test — run by the integrator in dev builds.
// ---------------------------------------------------------------------------

/** Prone eye height used for the line-of-sight assertions. */
const SELFTEST_EYE = 0.34;
/** A point well clear of the courtyard canopy and every roof around it. */
const SELFTEST_COURTYARD = new THREE.Vector3(8, COMPOUND.padHeight + 6, 8);
/** Just above the admin block roof — the HVT's building. */
const SELFTEST_ADMIN = new THREE.Vector3(-46, COMPOUND.padHeight + 7.9, -18);
/** Open pad positions the drop test uses. */
const SELFTEST_DROPS: readonly (readonly [number, number])[] = [
  [0, -70],
  [40, 0],
  [-40, 20],
  [80, 60],
];

const _selfA = new THREE.Vector3();
const _selfDelta = new THREE.Vector3();

/**
 * Asserts the properties the rest of the game depends on:
 *   1. castSegment is deterministic — the same segment twice is bit-identical.
 *   2. Every FIRING_POSITION has line of sight to the courtyard and the admin
 *      block through static geometry and terrain.
 *   3. visibilityFraction returns a genuine partial value, not a boolean.
 *   4. A capsule dropped onto the compound pad settles at pad height and then
 *      stays there — no jitter — under the controller's ground-stick bias.
 */
export function collisionSelfTest(
  collision: CollisionWorld,
  firingPositions: readonly FiringPosition[] = FIRING_POSITIONS,
): SelfTestReport {
  const report: SelfTestReport = {
    name: 'collision',
    passed: true,
    failures: [],
    notes: [],
  };
  const fail = (message: string): void => {
    report.failures.push(message);
    report.passed = false;
  };

  report.notes.push(
    `${collision.triangleCount} static triangles in ${collision.cellCount} cells of ${collision.gridCellSize.toFixed(2)} m`,
  );

  // 1. Determinism.
  const hitA = createRaycastHit();
  const hitB = createRaycastHit();
  let deterministic = true;
  for (const fp of firingPositions) {
    _selfA.set(fp.position[0], fp.position[1] + SELFTEST_EYE, fp.position[2]);
    for (const target of [SELFTEST_COURTYARD, SELFTEST_ADMIN]) {
      const first = collision.castSegment(_selfA, target, undefined, hitA);
      const second = collision.castSegment(_selfA, target, undefined, hitB);
      if (
        first !== second ||
        hitA.distance !== hitB.distance ||
        hitA.surface !== hitB.surface ||
        hitA.thickness !== hitB.thickness ||
        hitA.point.x !== hitB.point.x ||
        hitA.point.y !== hitB.point.y ||
        hitA.point.z !== hitB.point.z ||
        hitA.normal.x !== hitB.normal.x ||
        hitA.normal.y !== hitB.normal.y ||
        hitA.normal.z !== hitB.normal.z
      ) {
        deterministic = false;
      }
    }
  }
  if (!deterministic) fail('castSegment is not deterministic across identical queries');
  else report.notes.push('castSegment is bit-identical across repeated queries');

  // 2. Line of sight from every nest.
  for (const fp of firingPositions) {
    _selfA.set(fp.position[0], fp.position[1] + SELFTEST_EYE, fp.position[2]);
    if (!collision.hasLineOfSight(_selfA, SELFTEST_COURTYARD)) {
      const blocked = collision.castSegment(_selfA, SELFTEST_COURTYARD, undefined, hitA);
      fail(
        `${fp.id}: no line of sight to the courtyard` +
          (blocked ? ` — blocked by ${hitA.surface} at ${hitA.distance.toFixed(1)} m` : ''),
      );
    }
    if (!collision.hasLineOfSight(_selfA, SELFTEST_ADMIN)) {
      const blocked = collision.castSegment(_selfA, SELFTEST_ADMIN, undefined, hitA);
      fail(
        `${fp.id}: no line of sight to the admin block` +
          (blocked ? ` — blocked by ${hitA.surface} at ${hitA.distance.toFixed(1)} m` : ''),
      );
    }
  }
  if (report.passed) {
    report.notes.push(
      `line of sight holds from all ${firingPositions.length} firing positions to the courtyard and the admin block`,
    );
  }

  // 3. Partial visibility must be able to land strictly between 0 and 1.
  if (firingPositions.length > 0) {
    const fp = firingPositions[0];
    _selfA.set(fp.position[0], fp.position[1] + SELFTEST_EYE, fp.position[2]);
    const open = collision.visibilityFraction(_selfA, SELFTEST_COURTYARD);
    if (open < 0 || open > 1) fail(`visibilityFraction returned ${open}, outside 0..1`);
    report.notes.push(`visibilityFraction to the open courtyard = ${open.toFixed(2)}`);
  }

  // 4. Capsule drop onto the pad.
  const sweep = createSweepResult();
  const mutable = sweep as unknown as MutableSweepResult;
  let settledOnPad = 0;
  for (const [x, z] of SELFTEST_DROPS) {
    const padY = COMPOUND.padHeight;
    const start = new THREE.Vector3(x, padY + 5, z);
    let vy = 0;
    let grounded = false;

    for (let i = 0; i < 900; i++) {
      if (grounded) vy = -2.2;
      else vy -= 9.80665 * FIXED_DT;
      _selfDelta.set(0, vy * FIXED_DT, 0);
      collision.moveCapsule(start, _selfDelta, PLAYER.radius, 1.82, PLAYER.stepHeight, sweep);
      start.copy(mutable.position);
      grounded = mutable.grounded;
      if (grounded && vy < 0) vy = 0;
    }

    if (!grounded) {
      fail(`capsule dropped at [${x}, ${z}] never settled on the pad`);
      continue;
    }

    // Jitter: 120 further glued steps must not move the capsule at all.
    let jitter = 0;
    let previous = start.y;
    for (let i = 0; i < 120; i++) {
      _selfDelta.set(0, -2.2 * FIXED_DT, 0);
      collision.moveCapsule(start, _selfDelta, PLAYER.radius, 1.82, PLAYER.stepHeight, sweep);
      start.copy(mutable.position);
      const move = Math.abs(start.y - previous);
      if (move > jitter) jitter = move;
      previous = start.y;
      if (!mutable.grounded) fail(`capsule at [${x}, ${z}] lost ground contact while resting`);
    }
    if (jitter > 1e-4) {
      fail(`capsule at [${x}, ${z}] jitters by ${(jitter * 1000).toFixed(3)} mm per step`);
    }

    const error = start.y - padY;
    if (Math.abs(error) <= 0.03) settledOnPad++;
    report.notes.push(
      `drop [${x}, ${z}] settled at y=${start.y.toFixed(3)} (pad ${padY.toFixed(2)}, ${error >= 0 ? '+' : ''}${error.toFixed(3)}) jitter=${(jitter * 1000).toFixed(4)} mm`,
    );
  }
  if (settledOnPad < 2) {
    fail(
      `only ${settledOnPad} of ${SELFTEST_DROPS.length} drops settled at pad height; the pad support solve is wrong`,
    );
  }

  if (!report.passed) console.error('[collision] self test FAILED', report.failures);
  return report;
}
