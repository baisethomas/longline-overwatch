/**
 * World assembly.
 *
 * Owned by the integrator. This is the only place the individual world builders
 * are composed — they each return a WorldChunk and know nothing about each
 * other, about collision, or about how shading is queried.
 *
 * Build order matters: terrain first (everything else samples its height), then
 * the compound, then props and detail that sit against the compound.
 */
import * as THREE from 'three';

import type { GameContext } from '../core/context';
import type { IWorld } from '../core/ports';
import type { System } from '../core/types';
import { clamp01 } from '../core/units';
import type { MaterialLibrary } from '../materials/library';
import { yieldToEventLoop } from '../materials/bakery';

import { Terrain } from './terrain';
import { CollisionWorld } from './collision';
import { buildCompound } from './compound';
import { buildProps } from './props';
import { buildVegetation } from './vegetation';
import { buildGroundDetail } from './groundDetail';
import { aabbContains, type Aabb, type WorldChunk } from './chunk';
import { mergeStatics } from './staticMerge';

/** How far along the sun direction a shade probe looks, metres. */
const SHADE_PROBE_DISTANCE = 320;
/** Lift the probe origin off the surface so it does not self-hit. */
const SHADE_PROBE_EPSILON = 0.12;
/** Shade value returned when the sun is fully occluded. Never a hard 1 — even */
/** a shadowed target is lit by a bright sky, and the AI should reflect that.  */
const SHADE_OCCLUDED = 0.88;
/** Shade value when the point is inside a roofed volume. */
const SHADE_INDOORS = 0.97;

const scratchProbeFrom = new THREE.Vector3();
const scratchProbeTo = new THREE.Vector3();

/**
 * Small memo for shadeAt. The player queries it every fixed step and the
 * perception system queries it for one enemy per step, so a handful of entries
 * removes nearly all of the ray casts without ever going stale enough to
 * matter at walking speed.
 */
interface ShadeMemo {
  x: number;
  y: number;
  z: number;
  value: number;
  time: number;
}

const MEMO_SLOTS = 12;
const MEMO_RADIUS_SQ = 0.45 * 0.45;
const MEMO_TTL = 0.2;

export interface WorldBuildOptions {
  /** Reports 0..1 progress and a human label to the loading screen. */
  onProgress?: (fraction: number, label: string) => void;
}

export class World implements IWorld, System {
  readonly name = 'world';

  readonly root = new THREE.Group();
  readonly terrain: Terrain;
  readonly collision: CollisionWorld;
  readonly sun: THREE.DirectionalLight;

  private readonly chunks: WorldChunk[] = [];
  private readonly shelters: Aabb[] = [];
  /** Buffers produced by the static render merge — owned here, not by a chunk. */
  private readonly mergedGeometry: THREE.BufferGeometry[] = [];
  /** Human-readable result of the merge, surfaced by `verify()`. */
  private mergeSummary = 'compound render merge: not run';
  private readonly animated: ((dt: number, elapsed: number) => void)[] = [];

  /** Direction FROM the world TOWARD the sun. Set by the renderer's sky. */
  private readonly sunDirection = new THREE.Vector3(0, 1, 0);

  private readonly memo: ShadeMemo[] = [];
  private memoCursor = 0;
  private elapsed = 0;

  private constructor(terrain: Terrain, sun: THREE.DirectionalLight) {
    this.terrain = terrain;
    this.sun = sun;
    this.root.name = 'world';
    this.collision = new CollisionWorld({ terrain });

    for (let i = 0; i < MEMO_SLOTS; i++) {
      this.memo.push({ x: NaN, y: NaN, z: NaN, value: 0, time: -1 });
    }
  }

  /**
   * Build the world, yielding between stages so the loading screen keeps
   * animating. Each stage is a discrete, reportable unit of work.
   */
  static async create(
    ctx: GameContext,
    materials: MaterialLibrary,
    sun: THREE.DirectionalLight,
    options: WorldBuildOptions = {},
  ): Promise<World> {
    const report = options.onProgress ?? (() => {});

    report(0, 'Shaping terrain');
    await frame();
    const terrain = new Terrain({
      quality: ctx.quality,
      material: materials.get('terrain'),
    });
    const world = new World(terrain, sun);
    world.root.add(terrain.group);
    world.adopt(terrain.chunk);

    const stages: { label: string; build: () => WorldChunk }[] = [
      { label: 'Raising the compound', build: () => buildCompound(ctx, materials, terrain) },
      { label: 'Placing equipment', build: () => buildProps(ctx, materials, terrain) },
      { label: 'Scattering vegetation', build: () => buildVegetation(ctx, materials, terrain) },
      { label: 'Weathering the ground', build: () => buildGroundDetail(ctx, materials, terrain) },
    ];

    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      report((i + 1) / (stages.length + 2), stage.label);
      await frame();
      world.adopt(stage.build());
    }

    report((stages.length + 1) / (stages.length + 2), 'Building collision');
    await frame();
    world.collision.rebuild();

    // Collision has now copied every collider's triangles into its own hash and
    // holds no reference to the meshes, so the scene graph can be reorganised
    // for the renderer alone. The compound buckets its geometry per (material,
    // surface, thickness) because penetration needs that; drawing does not.
    //
    // Only the compound. Props run a live distance-LOD pass that toggles
    // individual props, vegetation and ground detail are already instanced, and
    // terrain has its own LOD — merging any of those would break them.
    await frame();
    world.mergeCompoundStatics();

    report(1, 'World ready');
    return world;
  }

  /**
   * Collapse the compound's per-thickness render buckets into one mesh per
   * material. Safe only after `collision.rebuild()`; see staticMerge.ts.
   */
  private mergeCompoundStatics(): void {
    const compound = this.root.getObjectByName('compound');
    if (!compound) return;
    const result = mergeStatics(compound);
    // The chunk disposes what its builder made; these buffers are ours.
    for (const geometry of result.created) this.mergedGeometry.push(geometry);
    this.mergeSummary = `compound render merge ${result.before} -> ${result.after} meshes`;
  }

  /** Add a built chunk: scene graph, colliders, shelters, animation hook. */
  private adopt(chunk: WorldChunk): void {
    this.root.add(chunk.group);
    for (const entry of chunk.colliders) {
      this.collision.addStatic(entry.object, entry.surface);
    }
    for (const shelter of chunk.shelters) this.shelters.push(shelter);
    if (chunk.frameUpdate) this.animated.push(chunk.frameUpdate);
    this.chunks.push(chunk);
  }

  /** Called by the renderer once the sky has resolved the sun bearing. */
  setSunDirection(direction: THREE.Vector3): void {
    this.sunDirection.copy(direction).normalize();
    this.invalidateShade();
  }

  groundAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, this.terrain.heightAt(x, z), z);
  }

  isSheltered(point: THREE.Vector3): boolean {
    for (let i = 0; i < this.shelters.length; i++) {
      if (aabbContains(this.shelters[i], point.x, point.y, point.z)) return true;
    }
    return false;
  }

  /**
   * 0 = in full sun, 1 = fully shadowed.
   *
   * A single occlusion probe toward the sun, plus an indoor test. At an 11.5
   * degree sun elevation the probe travels a long way for very little height,
   * which is exactly why the ridge overhang and the lee of the compound wall
   * are genuinely dark — the geometry does the work, not a fudge factor.
   */
  shadeAt(point: THREE.Vector3): number {
    const cached = this.readMemo(point);
    if (cached >= 0) return cached;

    let value: number;
    if (this.isSheltered(point)) {
      value = SHADE_INDOORS;
    } else {
      scratchProbeFrom.copy(point);
      scratchProbeFrom.y += SHADE_PROBE_EPSILON;
      scratchProbeTo.copy(this.sunDirection).multiplyScalar(SHADE_PROBE_DISTANCE).add(scratchProbeFrom);
      value = this.collision.hasLineOfSight(scratchProbeFrom, scratchProbeTo) ? 0 : SHADE_OCCLUDED;
    }

    this.writeMemo(point, value);
    return value;
  }

  private readMemo(point: THREE.Vector3): number {
    for (let i = 0; i < this.memo.length; i++) {
      const m = this.memo[i];
      if (m.time < 0 || this.elapsed - m.time > MEMO_TTL) continue;
      const dx = m.x - point.x;
      const dy = m.y - point.y;
      const dz = m.z - point.z;
      if (dx * dx + dy * dy + dz * dz <= MEMO_RADIUS_SQ) return m.value;
    }
    return -1;
  }

  private writeMemo(point: THREE.Vector3, value: number): void {
    const m = this.memo[this.memoCursor];
    this.memoCursor = (this.memoCursor + 1) % this.memo.length;
    m.x = point.x;
    m.y = point.y;
    m.z = point.z;
    m.value = clamp01(value);
    m.time = this.elapsed;
  }

  private invalidateShade(): void {
    for (let i = 0; i < this.memo.length; i++) this.memo[i].time = -1;
  }

  fixedUpdate(dt: number): void {
    this.elapsed += dt;
  }

  frameUpdate(dt: number, alpha: number, elapsed: number): void {
    // Terrain LOD is measured from the viewer set via terrain.setViewer().
    this.terrain.frameUpdate(dt, alpha);
    for (let i = 0; i < this.animated.length; i++) this.animated[i](dt, elapsed);
  }

  /** Point terrain LOD at the player camera. Call once, after the player exists. */
  setViewer(viewer: THREE.Object3D | null): void {
    this.terrain.setViewer(viewer);
  }

  /** Dev assertion pass. Returns human-readable lines; empty means all good. */
  verify(): string[] {
    const problems: string[] = [];
    if (this.shelters.length === 0) {
      problems.push('no shelter volumes registered — exposure adaptation and AI shade will be inert');
    }
    if (!this.root.getObjectByName('escapeVehicle')) {
      problems.push("compound did not expose an object named 'escapeVehicle' — the HVT cannot flee");
    }
    return problems;
  }

  /** What the static render merge actually did. Reported at boot. */
  get staticMergeSummary(): string {
    return this.mergeSummary;
  }

  dispose(): void {
    for (const chunk of this.chunks) chunk.dispose?.();
    for (const geometry of this.mergedGeometry) geometry.dispose();
    this.mergedGeometry.length = 0;
    this.chunks.length = 0;
    this.animated.length = 0;
    this.shelters.length = 0;
    this.root.clear();
    this.terrain.dispose?.();
  }
}

/**
 * Yield between build stages. Shares the bakery's implementation so a hidden
 * tab cannot stall the world build the way it stalls a naive rAF loop.
 */
const frame = (): Promise<void> => yieldToEventLoop();

// Compile-time assurance that World still satisfies the port it publishes.
export type WorldPortCheck = World extends IWorld ? true : never;
