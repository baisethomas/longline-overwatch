/**
 * Contract every world builder returns. `world/index.ts` assembles the chunks
 * into the scene graph and hands the colliders to the collision world, so no
 * builder needs to know how collision or shading is implemented.
 */
import type * as THREE from 'three';
import type { Surface } from '../core/types';

export interface ColliderEntry {
  readonly object: THREE.Object3D;
  readonly surface: Surface;
  /**
   * Thin sheet metal, fabric and glass are penetrable. Set the effective
   * thickness in metres so the ballistics solver can spend penetration budget.
   * Omit for solid geometry, which uses its actual swept thickness.
   */
  readonly thickness?: number;
}

/** Axis-aligned volume, world space. */
export interface Aabb {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

export interface WorldChunk {
  /** Everything to add to the scene. */
  readonly group: THREE.Group;
  /** Geometry that stops bullets and bodies. */
  readonly colliders: readonly ColliderEntry[];
  /**
   * Volumes considered "indoors / under cover". Drives exposure adaptation,
   * audio occlusion, and the AI's shade-based visibility term.
   */
  readonly shelters: readonly Aabb[];
  /** Optional per-frame animation hook (fans, flags, flickering lights). */
  readonly frameUpdate?: (dt: number, elapsed: number) => void;
  readonly dispose?: () => void;
}

export const aabb = (
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Aabb => ({ minX, minY, minZ, maxX, maxY, maxZ });

export const aabbFromCentre = (
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): Aabb =>
  aabb(cx - sx / 2, cy - sy / 2, cz - sz / 2, cx + sx / 2, cy + sy / 2, cz + sz / 2);

export const aabbContains = (box: Aabb, x: number, y: number, z: number): boolean =>
  x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY && z >= box.minZ && z <= box.maxZ;
