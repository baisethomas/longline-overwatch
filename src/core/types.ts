/**
 * Shared type vocabulary. Every subsystem imports from here; nothing here
 * imports from a subsystem. Keep this file dependency-free apart from three.
 */
import type * as THREE from 'three';

// ---------------------------------------------------------------------------
// Surfaces — drives impact VFX, impact SFX, footstep SFX, penetration, decals.
// ---------------------------------------------------------------------------

export enum Surface {
  Sand = 'sand',
  Gravel = 'gravel',
  Rock = 'rock',
  Concrete = 'concrete',
  Metal = 'metal',
  /** Thin sheet — corrugated roofing, oil drums, vehicle panels. Penetrable. */
  MetalThin = 'metal_thin',
  Wood = 'wood',
  Fabric = 'fabric',
  Glass = 'glass',
  Foliage = 'foliage',
  Flesh = 'flesh',
}

export interface SurfaceProfile {
  /** 0 = bullet passes straight through, 1 = stops everything. */
  readonly density: number;
  /** Metres of this material a full-power round will defeat. */
  readonly penetration: number;
  /** Velocity retained per metre of material traversed. */
  readonly velocityRetention: number;
  /** Base colour of the debris puff. */
  readonly debrisColour: number;
  /** 0 = no dust, 1 = huge dust plume. */
  readonly dustiness: number;
  /** 0 = dead thud, 1 = bright ringing crack. */
  readonly brightness: number;
  /** Whether an impact decal should be spawned. */
  readonly decal: boolean;
  /** Sparks on impact (metal/rock). */
  readonly sparks: boolean;
}

// ---------------------------------------------------------------------------
// Hit zones
// ---------------------------------------------------------------------------

export enum HitZone {
  Head = 'head',
  Neck = 'neck',
  Chest = 'chest',
  Abdomen = 'abdomen',
  ArmLeft = 'arm_l',
  ArmRight = 'arm_r',
  LegLeft = 'leg_l',
  LegRight = 'leg_r',
}

export interface HitZoneProfile {
  readonly damageScale: number;
  /** True if a clean hit here is reliably fatal to an unarmoured combatant. */
  readonly lethal: boolean;
  /** Movement/aim penalty inflicted when wounded here but not killed. */
  readonly disable: number;
}

// ---------------------------------------------------------------------------
// Player stance
// ---------------------------------------------------------------------------

export enum Stance {
  Stand = 'stand',
  Crouch = 'crouch',
  Prone = 'prone',
}

export interface StanceProfile {
  readonly eyeHeight: number;
  readonly colliderHeight: number;
  /** Metres/second on flat ground. */
  readonly walkSpeed: number;
  readonly sprintSpeed: number;
  /** Multiplier on scope sway amplitude. Lower is steadier. */
  readonly swayScale: number;
  /** Multiplier on recoil kick. */
  readonly recoilScale: number;
  /** Seconds of breath hold available. */
  readonly breathSeconds: number;
  /** How loud footsteps are, 0..1 — feeds the AI hearing model. */
  readonly noiseScale: number;
  /** Silhouette exposure 0..1 — feeds the AI vision model. */
  readonly exposure: number;
  /** Seconds to transition into this stance. */
  readonly transitionTime: number;
}

// ---------------------------------------------------------------------------
// Ballistics contract
// ---------------------------------------------------------------------------

export interface CartridgeSpec {
  readonly name: string;
  /** Muzzle velocity, m/s, unsuppressed. */
  readonly muzzleVelocity: number;
  /** Suppressor changes velocity slightly; multiplier applied when fitted. */
  readonly suppressedVelocityScale: number;
  /** Projectile mass, kg. */
  readonly mass: number;
  /**
   * Effective drag term. Retardation is  a = -k * |v| * v  with
   * k = dragK (1/m). Derived from BC at authoring time and validated by
   * the drop table in weapon/ballistics.ts.
   */
  readonly dragK: number;
  /** Speed of sound at scene altitude/temperature, m/s. Drives crack timing. */
  readonly speedOfSound: number;
  /** Base damage at the muzzle, before zone and falloff scaling. */
  readonly baseDamage: number;
  /** Damage retained at this range fraction — see ballistics falloff curve. */
  readonly damageFalloffStart: number;
  readonly damageFalloffEnd: number;
  readonly damageFalloffFloor: number;
}

export interface Projectile {
  readonly id: number;
  /** Current position, metres. */
  readonly position: THREE.Vector3;
  /** Previous fixed-step position — segment casting uses [prev, position]. */
  readonly previous: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  /** Seconds since spawn. */
  timeAlive: number;
  /** Metres travelled. */
  distanceTravelled: number;
  readonly spawnPosition: THREE.Vector3;
  readonly cartridge: CartridgeSpec;
  readonly suppressed: boolean;
  readonly fromPlayer: boolean;
  /** Remaining penetration budget in "metres of concrete equivalent". */
  penetrationBudget: number;
  alive: boolean;
  /** True once the tracer/crack has been handed to the audio system. */
  crackPlayed: boolean;
}

export interface BallisticHit {
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
  readonly surface: Surface;
  readonly distance: number;
  /** Impact velocity, m/s. */
  readonly speed: number;
  /** Kinetic energy at impact, joules. */
  readonly energy: number;
  /** Time of flight, seconds. */
  readonly flightTime: number;
  readonly fromPlayer: boolean;
  readonly suppressed: boolean;
  /** Set when the hit resolved against a combatant. */
  readonly enemyId?: number;
  readonly zone?: HitZone;
  /** Incoming direction, normalised. */
  readonly direction: THREE.Vector3;
}

/**
 * Anything the ballistics solver can collide with registers as a collider.
 * Static world geometry uses the BVH-backed static set; combatants register
 * dynamic capsule sets that are re-tested every step.
 */
export interface BallisticQuery {
  /**
   * Cast a segment through the world. Returns the nearest hit or null.
   * MUST be deterministic and independent of frame rate.
   */
  castSegment(
    from: THREE.Vector3,
    to: THREE.Vector3,
    ignoreEnemyId: number | undefined,
    out: MutableRaycastHit,
  ): boolean;
}

export interface MutableRaycastHit {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
  surface: Surface;
  enemyId: number;
  zone: HitZone | null;
  /** Thickness the segment would traverse if it penetrated, metres. */
  thickness: number;
}

// ---------------------------------------------------------------------------
// Weapon
// ---------------------------------------------------------------------------

export enum WeaponState {
  Idle = 'idle',
  Firing = 'firing',
  CyclingBolt = 'bolt',
  ReloadTactical = 'reload_tactical',
  ReloadEmpty = 'reload_empty',
  Inspecting = 'inspect',
}

export enum SightState {
  Hip = 'hip',
  Transitioning = 'transitioning',
  Scoped = 'scoped',
}

export interface WeaponSnapshot {
  readonly state: WeaponState;
  readonly sight: SightState;
  /** 0 = hip, 1 = fully scoped. */
  readonly adsProgress: number;
  readonly roundsInMagazine: number;
  readonly magazineCapacity: number;
  readonly roundsInReserve: number;
  /** True while a live round is chambered. */
  readonly chambered: boolean;
  readonly suppressed: boolean;
  readonly magnification: number;
  /** Zero distance in metres. */
  readonly zeroDistance: number;
  /** 0..1 remaining breath. */
  readonly breath: number;
  readonly holdingBreath: boolean;
  /** Set while the breath meter is depleted and recovering. */
  readonly breathExhausted: boolean;
  /** Current sway magnitude, 0..1 relative to the standing baseline. */
  readonly swayIntensity: number;
}

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

/** Compound-wide alert posture. Monotonic escalation, timed decay. */
export enum AlertState {
  /** Nothing is wrong. Normal patrol and idle behaviour. */
  Calm = 0,
  /** Something was heard or half-seen. Guards look, but do not break routine. */
  Uneasy = 1,
  /** Confirmed something is wrong. Routines break, guards converge and search. */
  Alerted = 2,
  /** Actively hunting a known threat direction. Cover, bounding, suppression. */
  Searching = 3,
  /** In contact. Full combat behaviour, HVT extraction underway. */
  Engaged = 4,
}

/** Per-combatant behaviour state. */
export enum EnemyState {
  Idle = 'idle',
  Patrol = 'patrol',
  Observe = 'observe',
  Suspicious = 'suspicious',
  Investigate = 'investigate',
  SeekCover = 'seek_cover',
  InCover = 'in_cover',
  Combat = 'combat',
  Suppressing = 'suppressing',
  Search = 'search',
  Reposition = 'reposition',
  Flee = 'flee',
  Escort = 'escort',
  Dead = 'dead',
}

export enum StimulusKind {
  /** Direct line of sight on the player. */
  Sight = 'sight',
  /** A noise event with a position and intensity. */
  Sound = 'sound',
  /** A round struck nearby. */
  ImpactNear = 'impact_near',
  /** A supersonic crack passed close by. */
  Crack = 'crack',
  /** A corpse was found. */
  Body = 'body',
  /** Another combatant radioed information. */
  Radio = 'radio',
  /** This combatant was hit. */
  Wounded = 'wounded',
  /** Muzzle flash observed at a bearing. */
  MuzzleFlash = 'muzzle_flash',
}

export interface Stimulus {
  readonly kind: StimulusKind;
  /** Where the stimulus appears to originate. Not necessarily the truth. */
  readonly position: THREE.Vector3;
  /** 0..1 — how strongly it registers. Scales confidence gain. */
  readonly intensity: number;
  /** Positional uncertainty radius, metres. Drives search area size. */
  readonly uncertainty: number;
  /** Seconds since the event. */
  readonly age: number;
  /** Bearing the threat is believed to lie along, if known. */
  readonly threatDirection?: THREE.Vector3;
}

/**
 * What a combatant believes. Enemy decisions read ONLY from this — never from
 * the player's true transform. This is the rule that keeps the AI honest.
 */
export interface ThreatBelief {
  /** 0..1 certainty that a hostile is present at all. */
  confidence: number;
  /** Best guess at the threat position. */
  readonly lastKnownPosition: THREE.Vector3;
  /** Radius of uncertainty about that guess, metres. */
  uncertainty: number;
  /** Seconds since the belief was last reinforced. */
  staleness: number;
  /** Believed bearing to the shooter, if a shot has been taken. */
  readonly threatBearing: THREE.Vector3;
  hasBearing: boolean;
  /** How many rounds have arrived from roughly this bearing. */
  shotsFromBearing: number;
}

export interface EnemySnapshot {
  readonly id: number;
  readonly isHVT: boolean;
  readonly alive: boolean;
  readonly state: EnemyState;
  readonly position: THREE.Vector3;
  readonly health: number;
  readonly maxHealth: number;
  /** Populated once the player has marked this contact. */
  marked: boolean;
  /** True once the player has positively identified this as the HVT. */
  identified: boolean;
  /** True once another combatant has found this body. */
  bodyFound: boolean;
}

// ---------------------------------------------------------------------------
// Mission
// ---------------------------------------------------------------------------

export enum MissionState {
  Loading = 'loading',
  Briefing = 'briefing',
  Active = 'active',
  Success = 'success',
  Failure = 'failure',
  Paused = 'paused',
}

export enum ObjectiveStatus {
  Locked = 'locked',
  Active = 'active',
  Complete = 'complete',
  Failed = 'failed',
}

export interface Objective {
  readonly id: string;
  readonly label: string;
  /** Longer text shown in the briefing and the pause menu. */
  readonly detail: string;
  status: ObjectiveStatus;
  /** Optional world marker. */
  readonly marker?: THREE.Vector3;
  /** Optional progress, 0..1, shown as a thin bar. */
  progress?: number;
}

export enum FailureCause {
  PlayerKilled = 'player_killed',
  TargetEscaped = 'target_escaped',
  Aborted = 'aborted',
}

// ---------------------------------------------------------------------------
// Quality / settings
// ---------------------------------------------------------------------------

export enum QualityPreset {
  Low = 'low',
  Medium = 'medium',
  High = 'high',
  Ultra = 'ultra',
}

export interface QualitySettings {
  readonly preset: QualityPreset;
  /** Device-pixel-ratio cap. */
  readonly pixelRatio: number;
  readonly shadowMapSize: number;
  /** Number of cascaded shadow splits. */
  readonly shadowCascades: number;
  readonly shadowDistance: number;
  readonly softShadows: boolean;
  readonly ssao: boolean;
  readonly ssaoSamples: number;
  readonly bloom: boolean;
  readonly heatHaze: boolean;
  readonly dustParticles: number;
  /** Anisotropic filtering level. */
  readonly anisotropy: number;
  /** Distance at which prop LOD1 swaps in, metres. */
  readonly lodDistance: number;
  /** Draw distance for small detail props, metres. */
  readonly detailDistance: number;
  readonly terrainSegments: number;
  readonly maxDecals: number;
  readonly motionBlur: boolean;
  readonly antialias: boolean;
}

export interface UserSettings {
  /** Radians of yaw per unit of raw mouse movement at 1x magnification. */
  mouseSensitivity: number;
  /** Multiplier applied while scoped, relative to magnification. */
  scopeSensitivityScale: number;
  invertY: boolean;
  /** Vertical FOV in degrees, hip-fire. */
  fieldOfView: number;
  masterVolume: number;
  sfxVolume: number;
  musicVolume: number;
  /** Hold vs toggle for ADS, crouch, breath hold. */
  holdToAds: boolean;
  holdToCrouch: boolean;
  showFps: boolean;
  /** Reduce screen shake and flash for comfort. */
  reducedMotion: boolean;
  /** High-contrast HUD colours. */
  highContrastHud: boolean;
  hudScale: number;
  quality: QualityPreset;
}

// ---------------------------------------------------------------------------
// Systems
// ---------------------------------------------------------------------------

/**
 * Every simulation system implements this. `fixedUpdate` receives a constant
 * dt and is the only place gameplay state may change. `frameUpdate` receives
 * the real frame delta plus `alpha`, the 0..1 interpolation factor between the
 * previous and current fixed states, and may only touch presentation.
 */
export interface System {
  readonly name: string;
  fixedUpdate?(dt: number, elapsed: number): void;
  frameUpdate?(dt: number, alpha: number, elapsed: number): void;
  dispose?(): void;
}

export interface LoadTask {
  readonly label: string;
  /** Relative cost, used to weight the progress bar. */
  readonly weight: number;
  run(): Promise<void> | void;
}
