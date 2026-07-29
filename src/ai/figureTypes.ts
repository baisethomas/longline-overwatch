/**
 * Procedural combatant figure contract.
 *
 * The figure workstream builds the geometry and the animation; the AI
 * workstream drives it through `FigurePose` and reads `zones` for hit
 * resolution. Neither needs to know the other's internals.
 */
import type * as THREE from 'three';
import type { HitZone } from '../core/types';

/** What the AI asks the body to be doing. Animation blends between these. */
export enum FigureGait {
  Idle = 'idle',
  Walk = 'walk',
  Run = 'run',
  CrouchIdle = 'crouch_idle',
  CrouchWalk = 'crouch_walk',
  /** Rifle up, scanning. */
  Alert = 'alert',
  /** Firing stance. */
  Aim = 'aim',
  /** Hands up / cowering — used by the HVT under fire. */
  Cower = 'cower',
  Dead = 'dead',
}

export interface FigurePose {
  /** World position of the feet. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Body facing. */
  readonly yaw: number;
  /** Where the head and weapon point — may differ from body yaw. */
  readonly lookYaw: number;
  readonly lookPitch: number;
  readonly gait: FigureGait;
  /** Ground speed, m/s. Drives stride frequency. */
  readonly speed: number;
  /** 0 = standing, 1 = fully crouched. */
  readonly crouch: number;
  /** Set for one frame when the figure fires, to trigger the recoil kick. */
  readonly fireImpulse: number;
  /** 0..1 how wounded — drives limp and slump. */
  readonly injury: number;
}

export interface FigureZone {
  readonly zone: HitZone;
  /** Capsule endpoints in WORLD space, refreshed each fixed step. */
  readonly a: THREE.Vector3;
  readonly b: THREE.Vector3;
  readonly radius: number;
}

export interface Figure {
  readonly root: THREE.Object3D;
  /** Muzzle position in world space, for enemy fire and muzzle flash. */
  readonly muzzle: THREE.Vector3;
  /** Eye position in world space, for the perception system. */
  readonly eye: THREE.Vector3;
  /** Hit capsules, world space. Valid after `update`. */
  readonly zones: readonly FigureZone[];
  /**
   * Advance the animation and refresh `zones`, `muzzle` and `eye`.
   * Called from the FIXED step so hit detection stays deterministic.
   */
  update(dt: number, pose: FigurePose): void;
  /**
   * Begin the death animation. `direction` is the incoming shot direction so
   * the body falls away from the round; `zone` shapes the collapse.
   */
  kill(direction: THREE.Vector3, zone: HitZone): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

export interface FigureOptions {
  /** Cosmetic variant index — drives uniform colour, kit, height, build. */
  readonly variant: number;
  /** True for the high-value target: distinct silhouette and colour. */
  readonly isHVT: boolean;
  /** Deterministic seed for this individual. */
  readonly seed: number;
  /** Level of detail: 0 = full, 1 = reduced, 2 = billboard-ish minimum. */
  readonly lod: number;
}
