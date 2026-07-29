/**
 * Cross-system port interfaces.
 *
 * A gameplay system NEVER imports another gameplay system's concrete class.
 * It depends on the port declared here and receives the implementation through
 * the GameContext at boot. This is what lets the workstreams be built and
 * reviewed independently without one rewriting another.
 */
import type * as THREE from 'three';
import type {
  AlertState,
  BallisticQuery,
  EnemySnapshot,
  HitZone,
  MissionState,
  Objective,
  QualitySettings,
  Stance,
  Surface,
  WeaponSnapshot,
} from './types';

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

export interface ITerrain {
  /** Ground height at (x, z), metres. Includes the compound pad. */
  heightAt(x: number, z: number): number;
  /** Surface normal at (x, z), written into `out`. */
  normalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3;
  /** Material at (x, z) — sand, gravel or rock. Drives footsteps and impacts. */
  surfaceAt(x: number, z: number): Surface;
  /** Steepest slope at (x, z), radians. */
  slopeAt(x: number, z: number): number;
}

export interface CapsuleSweepResult {
  /** Resolved position after collision response. */
  readonly position: THREE.Vector3;
  readonly grounded: boolean;
  readonly groundNormal: THREE.Vector3;
  readonly groundSurface: Surface;
  /** True if the sweep hit a wall this step. */
  readonly hitWall: boolean;
  /** Impact speed against the ground this step, m/s. 0 unless landing. */
  readonly landingSpeed: number;
}

export interface ICollisionWorld extends BallisticQuery {
  /**
   * Move a capsule from `position` by `delta`, resolving against the world.
   * Deterministic; safe to call from the fixed step only.
   */
  moveCapsule(
    position: THREE.Vector3,
    delta: THREE.Vector3,
    radius: number,
    height: number,
    stepHeight: number,
    out: CapsuleSweepResult,
  ): CapsuleSweepResult;

  /**
   * Unobstructed-line test against STATIC geometry only. Used for AI
   * line of sight, which must not be blocked by other combatants.
   */
  hasLineOfSight(from: THREE.Vector3, to: THREE.Vector3): boolean;

  /**
   * Fraction of the segment that is unobstructed, 0..1. Used for partial
   * visibility: a guard behind a low wall is 0.4 visible, not 0 or 1.
   */
  visibilityFraction(from: THREE.Vector3, to: THREE.Vector3): number;

  /** Register/unregister static meshes for casting. */
  addStatic(object: THREE.Object3D, surface: Surface): void;
  rebuild(): void;
}

export interface IWorld {
  readonly root: THREE.Object3D;
  readonly terrain: ITerrain;
  readonly collision: ICollisionWorld;
  /** Sun light, so post-processing and the sky can stay in sync. */
  readonly sun: THREE.DirectionalLight;
  /** Resolves a ground-level position for a [x, z] layout coordinate. */
  groundAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3;
  /** True while the point is inside a building or under a roof. */
  isSheltered(point: THREE.Vector3): boolean;
  /** 0..1 how deeply shadowed a point is — drives AI visibility and exposure. */
  shadeAt(point: THREE.Vector3): number;
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

export interface IPlayer {
  readonly position: THREE.Vector3;
  /** Eye position — the audio listener and the ballistics origin. */
  readonly eye: THREE.Vector3;
  /** Normalised look direction. */
  readonly forward: THREE.Vector3;
  readonly yaw: number;
  readonly pitch: number;
  readonly stance: Stance;
  readonly velocity: THREE.Vector3;
  readonly speed: number;
  readonly health: number;
  readonly alive: boolean;
  readonly sprinting: boolean;
  readonly grounded: boolean;
  /** 0..1 lean, negative left. */
  readonly lean: number;
  /** 0..1 how visible the player currently is to observers. */
  readonly exposure: number;
  /** 0..1 stamina remaining. */
  readonly stamina: number;
  /** The camera the world is rendered from. */
  readonly camera: THREE.PerspectiveCamera;

  applyDamage(amount: number, fromDirection: THREE.Vector3, range: number): void;
  teleport(position: THREE.Vector3, yaw: number, pitch: number): void;
  reset(): void;
}

export interface IWeapon {
  readonly snapshot: WeaponSnapshot;
  /** Muzzle world position — where projectiles and flashes spawn. */
  readonly muzzle: THREE.Vector3;
  /** Bore direction including sway, recoil and lean. */
  readonly boreDirection: THREE.Vector3;
  /**
   * Angular offset of the bore from the player's RAW look axis, radians —
   * sway plus recoil kick plus the residual that does not spring back.
   *
   * The camera must add this. The optic is bolted to the barrel, so anything
   * that disturbs the rifle moves the sight picture and the bore together;
   * applying it to only one of them means the reticle points somewhere the
   * round will not go, and the player has no way to see or correct the error.
   */
  readonly aimOffsetPitch: number;
  readonly aimOffsetYaw: number;
  /**
   * The same two angles as of the PREVIOUS fixed step, so the camera can
   * interpolate them with `alpha` exactly as it interpolates position, yaw and
   * pitch. Reading the live value straight from a 120 Hz simulation into a
   * render that may run 0, 1 or 2 steps behind makes the sight picture advance
   * in quanta — the jitter is the quantisation, and it is worst at high
   * magnification because these are true bore angles and are not divided down
   * by the zoom.
   */
  readonly prevAimOffsetPitch: number;
  readonly prevAimOffsetYaw: number;
  /** Effective FOV the main camera should use this frame. */
  readonly cameraFov: number;
  /** Mouse sensitivity multiplier for the current sight state. */
  readonly sensitivityScale: number;
  reset(): void;
}

export interface IRecon {
  readonly binocularsActive: boolean;
  /** Metres to whatever the player is currently looking at, or null. */
  readonly rangeToCrosshair: number | null;
  readonly markedIds: readonly number[];
  reset(): void;
}

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

export interface IEnemies {
  readonly all: readonly EnemySnapshot[];
  readonly alertState: AlertState;
  /** 0..1 progress toward the next alert level — drives the HUD meter. */
  readonly alertPressure: number;
  readonly aliveCount: number;
  byId(id: number): EnemySnapshot | undefined;
  /** The HVT's snapshot, alive or not. */
  readonly hvt: EnemySnapshot | undefined;
  /** Seconds remaining before the HVT escapes, or null if not fleeing. */
  readonly hvtEscapeRemaining: number | null;

  /**
   * Resolve a ballistic hit against a combatant. Called by the ballistics
   * solver, which owns the segment cast.
   */
  applyHit(
    enemyId: number,
    zone: HitZone,
    damage: number,
    point: THREE.Vector3,
    direction: THREE.Vector3,
    range: number,
  ): void;

  reset(): void;
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

export interface IFx {
  /** Impact burst appropriate to the surface. */
  spawnImpact(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    surface: Surface,
    energy: number,
  ): void;
  spawnBloodHit(point: THREE.Vector3, direction: THREE.Vector3, lethal: boolean): void;
  spawnMuzzleFlash(point: THREE.Vector3, direction: THREE.Vector3, suppressed: boolean): void;
  spawnTracer(from: THREE.Vector3, to: THREE.Vector3, intensity: number): void;
  /** Persistent decal on a static surface. */
  spawnDecal(point: THREE.Vector3, normal: THREE.Vector3, surface: Surface): void;
  /** Screen-space damage indicator direction, in world space. */
  flashDamage(fromDirection: THREE.Vector3, severity: number): void;
  /** Camera shake impulse. `severity` 0..1. */
  shake(severity: number, durationSeconds: number): void;
  reset(): void;
}

export interface IAudio {
  /** Non-positional 2D cue. */
  play(cue: string, volume?: number, pitch?: number): void;
  /** Positional cue with distance attenuation and delay-by-distance. */
  playAt(cue: string, position: THREE.Vector3, volume?: number, pitch?: number): void;
  /**
   * Schedules a cue to arrive after the physical travel time from `position`
   * to the listener. Used for distant impacts and reports.
   */
  playDelayedAt(cue: string, position: THREE.Vector3, volume?: number, pitch?: number): void;
  setListener(position: THREE.Vector3, forward: THREE.Vector3, up: THREE.Vector3): void;
  /** 0..1 — how muffled the mix is. Rises while scoped and during tinnitus. */
  setOcclusion(amount: number): void;
  setAlertLevel(level: AlertState): void;
  setMusicIntensity(intensity: number): void;
  /** Resume the AudioContext — must be called from a user gesture. */
  unlock(): Promise<void>;
  readonly ready: boolean;
  reset(): void;
}

export interface IRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly quality: QualitySettings;
  /** Overlay scene for the first-person view model. */
  readonly viewModelScene: THREE.Scene;
  readonly viewModelCamera: THREE.PerspectiveCamera;
  setQuality(quality: QualitySettings): void;
  resize(width: number, height: number): void;
  /** 0..1 how much of the screen the scope occupies. Drives the optics pass. */
  setScopeState(progress: number, magnification: number): void;
  render(camera: THREE.PerspectiveCamera, dt: number): void;
  /** Target exposure, driven by what the player is looking at. */
  setExposureTarget(value: number): void;
  dispose(): void;
}

export interface IHud {
  setVisible(visible: boolean): void;
  frameUpdate(dt: number): void;
  reset(): void;
}

export interface IMission {
  readonly state: MissionState;
  readonly objectives: readonly Objective[];
  readonly elapsedSeconds: number;
  start(): void;
  restart(): void;
  setPaused(paused: boolean): void;
}
