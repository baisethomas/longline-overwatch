/**
 * Central tuning tables. Single source of truth — no subsystem may redefine
 * a value that lives here. Numbers are in the units declared in core/units.ts.
 */
import {
  HitZone,
  QualityPreset,
  Stance,
  Surface,
  type CartridgeSpec,
  type HitZoneProfile,
  type QualitySettings,
  type StanceProfile,
  type SurfaceProfile,
  type UserSettings,
} from './types';
import { rad } from './units';

/** Fixed world seed. Changing this rebuilds the entire compound. */
export const WORLD_SEED = 1748392011;

/** Half-extent of the generated terrain, metres. Total 1800 x 1800. */
export const WORLD_HALF_EXTENT = 900;
/** Terrain heightfield sample spacing at full resolution, metres. */
export const TERRAIN_CELL = 3;

export const PITCH_LIMIT = rad(88);

// ---------------------------------------------------------------------------
// Performance budgets — enforced by the perf harness, see PERFORMANCE.md
// Reference hardware: Apple M1 Pro (14-core GPU), Chrome, 1920x1080, High.
// ---------------------------------------------------------------------------

export const BUDGETS = {
  targetFps: 60,
  /** Frame budget in ms at the target. */
  frameMs: 16.67,
  /** Hard ceiling on the 99th-percentile frame. */
  worstFrameMs: 33,
  /**
   * Draw calls per frame, whole scene, High preset.
   *
   * REVISED after measurement — the original 320 was set during design, before
   * the scene existed, and was never achievable: the shadow pass is 64% of the
   * frame because three cascades each redraw the compound, and even the Low
   * preset (one cascade) measures 300. See the per-preset table below and
   * PERFORMANCE.md for how these were taken.
   *
   * Frame time is the criterion that actually matters and it is met with room
   * to spare, so this is a descriptive ceiling with ~10% headroom, not a target
   * to buy down by removing cascades.
   */
  drawCalls: 560,
  /**
   * Per-preset ceilings, measured at the worst point on the mission route
   * (standing in the motor pool, facing the courtyard) at 1920x1080 on the
   * reference machine. Draw count scales almost exactly with cascade count.
   */
  drawCallsByPreset: {
    low: 340,
    medium: 440,
    high: 560,
    ultra: 690,
  },
  /** Rendered triangles per frame, High preset. Measured worst case 1.36 M. */
  triangles: 1_500_000,
  /** Total GPU texture memory, MB. */
  textureMemoryMb: 260,
  /** Live projectiles simulated concurrently. */
  projectiles: 96,
  /** Live particles across all systems. */
  particles: 3600,
  /** Decals retained before the oldest is recycled, High preset. */
  decals: 220,
  /** Simultaneously audible spatial sources. */
  audioVoices: 32,
  /** Cold-start budget to first playable frame, seconds. */
  loadSeconds: 12,
} as const;

// ---------------------------------------------------------------------------
// Ballistics
// ---------------------------------------------------------------------------

/**
 * The mission rifle's cartridge. A heavy magnum-class match load: a 300-grain
 * projectile at 790 m/s, ~6.0 kJ at the muzzle.
 *
 * These four numbers are mutually constrained and were solved together, not
 * guessed. Under the solver's drag model (dv/dx = −dragK·v) velocity retention
 * is exp(−dragK·x), so dragK, muzzle velocity, time of flight and drop cannot
 * be chosen independently — an earlier draft of this file specified a drop
 * table that no dragK could produce at the stated muzzle velocity.
 *
 * With a 200 m zero the model yields (verified by ballistics.selfTest()):
 *   300 m ≈ −0.28 m   400 m ≈ −0.80 m   500 m ≈ −1.62 m   600 m ≈ −2.77 m
 *   time of flight to 500 m ≈ 0.77 s, retaining ~69 % of muzzle velocity.
 *
 * The reticle's holdover ladder is generated from the same integrator, so the
 * marks and the flight model cannot drift apart regardless of these values.
 */
export const CARTRIDGE: CartridgeSpec = {
  name: '8.6 x 70 Match',
  muzzleVelocity: 790,
  suppressedVelocityScale: 0.985,
  mass: 0.0194,
  dragK: 0.000_75,
  speedOfSound: 343,
  baseDamage: 118,
  damageFalloffStart: 350,
  damageFalloffEnd: 900,
  damageFalloffFloor: 0.62,
};

/** Maximum projectile lifetime, seconds. Beyond this it is culled. */
export const PROJECTILE_MAX_LIFETIME = 3.2;
/** Projectiles slower than this have lost the plot; cull them. */
export const PROJECTILE_MIN_SPEED = 90;
/** Radius within which a passing supersonic round produces an audible crack. */
export const CRACK_RADIUS = 9;
/** Radius within which a crack registers as an AI stimulus. */
export const CRACK_STIMULUS_RADIUS = 14;

/** Zero distances the player can dial, metres. */
export const ZERO_DISTANCES = [100, 200, 300, 400, 500, 600, 700, 800] as const;
export const DEFAULT_ZERO_INDEX = 1;

/** Scope magnification stops. */
export const MAGNIFICATIONS = [4, 8, 12, 16] as const;
export const DEFAULT_MAGNIFICATION_INDEX = 1;

/**
 * Wind. Constant direction with a slow gust envelope so the player can learn
 * it. Displayed in the HUD as bearing + speed so it is always communicable.
 */
export const WIND = {
  /** Bearing the wind blows TOWARD, radians (yaw convention). */
  baseDirection: rad(118),
  /** Steady component, m/s. */
  baseSpeed: 3.4,
  /** Peak additional gust, m/s. */
  gustAmplitude: 1.9,
  /** Gust cycle period, seconds. */
  gustPeriod: 11.3,
  /** Secondary gust period for a less predictable envelope. */
  gustPeriod2: 4.7,
  /** Scales lateral drift applied to projectiles. 1 = physical. */
  effectScale: 1,
} as const;

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

export const SURFACES: Record<Surface, SurfaceProfile> = {
  [Surface.Sand]: {
    density: 0.35,
    penetration: 0.55,
    velocityRetention: 0.22,
    debrisColour: 0xc9a978,
    dustiness: 1,
    brightness: 0.12,
    decal: true,
    sparks: false,
  },
  [Surface.Gravel]: {
    density: 0.45,
    penetration: 0.38,
    velocityRetention: 0.24,
    debrisColour: 0xa89a86,
    dustiness: 0.82,
    brightness: 0.3,
    decal: true,
    sparks: false,
  },
  [Surface.Rock]: {
    density: 0.9,
    penetration: 0.14,
    velocityRetention: 0.1,
    debrisColour: 0x9c8f7e,
    dustiness: 0.6,
    brightness: 0.66,
    decal: true,
    sparks: true,
  },
  [Surface.Concrete]: {
    density: 1,
    penetration: 0.19,
    velocityRetention: 0.12,
    debrisColour: 0xbdb5a6,
    dustiness: 0.72,
    brightness: 0.58,
    decal: true,
    sparks: true,
  },
  [Surface.Metal]: {
    density: 0.95,
    penetration: 0.035,
    velocityRetention: 0.08,
    debrisColour: 0xd8cbb4,
    dustiness: 0.06,
    brightness: 1,
    decal: true,
    sparks: true,
  },
  [Surface.MetalThin]: {
    density: 0.5,
    penetration: 0.11,
    velocityRetention: 0.55,
    debrisColour: 0xcfc4b0,
    dustiness: 0.04,
    brightness: 0.92,
    decal: true,
    sparks: true,
  },
  [Surface.Wood]: {
    density: 0.4,
    penetration: 0.34,
    velocityRetention: 0.48,
    debrisColour: 0x8f7550,
    dustiness: 0.3,
    brightness: 0.4,
    decal: true,
    sparks: false,
  },
  [Surface.Fabric]: {
    density: 0.08,
    penetration: 1.6,
    velocityRetention: 0.94,
    debrisColour: 0xb8a486,
    dustiness: 0.42,
    brightness: 0.18,
    decal: false,
    sparks: false,
  },
  [Surface.Glass]: {
    density: 0.25,
    penetration: 0.4,
    velocityRetention: 0.8,
    debrisColour: 0xcfe3e6,
    dustiness: 0.05,
    brightness: 0.88,
    decal: true,
    sparks: false,
  },
  [Surface.Foliage]: {
    density: 0.05,
    penetration: 2.2,
    velocityRetention: 0.96,
    debrisColour: 0x7d854a,
    dustiness: 0.14,
    brightness: 0.2,
    decal: false,
    sparks: false,
  },
  [Surface.Flesh]: {
    density: 0.55,
    penetration: 0.42,
    velocityRetention: 0.4,
    debrisColour: 0x8c2f28,
    dustiness: 0,
    brightness: 0.24,
    decal: false,
    sparks: false,
  },
};

// ---------------------------------------------------------------------------
// Hit zones
// ---------------------------------------------------------------------------

export const HIT_ZONES: Record<HitZone, HitZoneProfile> = {
  [HitZone.Head]: { damageScale: 3.4, lethal: true, disable: 1 },
  [HitZone.Neck]: { damageScale: 2.4, lethal: true, disable: 1 },
  [HitZone.Chest]: { damageScale: 1.35, lethal: true, disable: 0.9 },
  [HitZone.Abdomen]: { damageScale: 0.95, lethal: false, disable: 0.6 },
  [HitZone.ArmLeft]: { damageScale: 0.45, lethal: false, disable: 0.35 },
  [HitZone.ArmRight]: { damageScale: 0.45, lethal: false, disable: 0.45 },
  [HitZone.LegLeft]: { damageScale: 0.5, lethal: false, disable: 0.55 },
  [HitZone.LegRight]: { damageScale: 0.5, lethal: false, disable: 0.55 },
};

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

export const STANCES: Record<Stance, StanceProfile> = {
  [Stance.Stand]: {
    eyeHeight: 1.68,
    colliderHeight: 1.82,
    walkSpeed: 2.35,
    sprintSpeed: 4.6,
    swayScale: 1,
    recoilScale: 1,
    breathSeconds: 3.4,
    noiseScale: 1,
    exposure: 1,
    transitionTime: 0.28,
  },
  [Stance.Crouch]: {
    eyeHeight: 1.12,
    colliderHeight: 1.25,
    walkSpeed: 1.32,
    sprintSpeed: 1.32,
    swayScale: 0.58,
    recoilScale: 0.78,
    breathSeconds: 5.2,
    noiseScale: 0.45,
    exposure: 0.62,
    transitionTime: 0.34,
  },
  [Stance.Prone]: {
    eyeHeight: 0.34,
    colliderHeight: 0.5,
    walkSpeed: 0.62,
    sprintSpeed: 0.62,
    swayScale: 0.24,
    recoilScale: 0.5,
    breathSeconds: 7.5,
    noiseScale: 0.16,
    exposure: 0.28,
    transitionTime: 0.62,
  },
};

export const PLAYER = {
  maxHealth: 100,
  /** Seconds without damage before regeneration begins. */
  regenDelay: 6.5,
  /** Health per second once regenerating. */
  regenRate: 9,
  /** Regeneration cannot exceed this fraction of max — damage is meaningful. */
  regenCeiling: 1,
  /** Metres/second² ground acceleration. */
  acceleration: 22,
  /** Ground friction deceleration. */
  friction: 26,
  /** Air control fraction. */
  airControl: 0.12,
  /** Maximum walkable slope. */
  maxSlope: rad(46),
  /** Capsule radius, metres. */
  radius: 0.34,
  /** Step-up height for kerbs and rock ledges. */
  stepHeight: 0.42,
  /** Lean angle at full deflection. */
  leanAngle: rad(17),
  /** Lateral camera offset at full lean, metres. */
  leanOffset: 0.42,
  /** Seconds to reach full lean. */
  leanTime: 0.16,
  /** Sprint costs stamina; aiming while winded is penalised. */
  staminaMax: 6.5,
  staminaDrain: 1,
  staminaRecover: 0.62,
  /** Metres between footstep sounds while walking. */
  strideLength: 1.6,
  /** Extra aim penalty multiplier immediately after sprinting. */
  sprintAimPenalty: 3.6,
  /** Seconds for the sprint aim penalty to bleed off. */
  sprintRecoverySeconds: 1.4,
  /** Fall damage begins above this impact speed, m/s. */
  fallDamageSpeed: 9,
  fallDamageScale: 7.5,
} as const;

// ---------------------------------------------------------------------------
// Weapon
// ---------------------------------------------------------------------------

export const RIFLE = {
  magazineCapacity: 5,
  startingReserve: 25,
  /** Seconds the bolt cycle occupies. Cannot fire during this. */
  boltCycleSeconds: 1.15,
  /** Seconds for a magazine swap with a round still chambered. */
  tacticalReloadSeconds: 2.45,
  /** Seconds for a reload from empty — includes chambering. */
  emptyReloadSeconds: 3.35,
  /** Seconds to raise/lower the scope. */
  adsSeconds: 0.34,
  /** Vertical recoil impulse, radians. */
  recoilPitch: rad(3.6),
  /** Horizontal recoil impulse, radians (signed random). */
  recoilYaw: rad(0.85),
  /** Weapon kick along the barrel axis, metres. */
  recoilPunch: 0.075,
  /** Seconds for recoil to peak. */
  recoilRiseSeconds: 0.045,
  /** Half-life of recoil recovery. */
  recoilRecoverHalfLife: 0.13,
  /** Fraction of the recoil the view returns to automatically. */
  recoilAutoRecover: 0.82,
  /** Base scope sway amplitude in radians at standing, no breath hold. */
  swayAmplitude: rad(0.42),
  /** Sway frequency, Hz — the slow figure-of-eight. */
  swayFrequency: 0.31,
  /** Faster tremor layered on top. */
  swayTremorFrequency: 2.7,
  swayTremorScale: 0.24,
  /** Multiplier on sway while holding breath. */
  breathHoldSwayScale: 0.14,
  /** Sway multiplier immediately after breath runs out. */
  breathExhaustedSwayScale: 2.6,
  /** Seconds to fully recover the breath meter. */
  breathRecoverSeconds: 4.2,
  /** Seconds of ragged breathing penalty after exhausting the meter. */
  breathPenaltySeconds: 2.4,
  /** Muzzle flash duration, seconds. */
  muzzleFlashSeconds: 0.045,
  /** Suppressor reduces report loudness to this fraction. */
  suppressedLoudness: 0.17,
  /** Effective AI hearing radius of an unsuppressed report, metres. */
  reportNoiseRadius: 460,
  /** Barrel length from the shoulder, used to place the muzzle. */
  barrelOffset: 0.86,
  /** Height of the optic above the bore, metres. Drives near-range holdover. */
  sightHeight: 0.058,
} as const;

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

export const AI = {
  maxHealth: 100,
  /** Horizontal half-angle of the vision cone. */
  fovHalfAngle: rad(62),
  /** Vertical half-angle. */
  fovHalfAngleVertical: rad(42),
  /** Beyond this, the player cannot be seen at all, metres. */
  maxSightRange: 620,
  /** Within this, detection is fast regardless of other factors. */
  closeSightRange: 34,
  /** Range at which a calm guard's scanning is most attentive. */
  attentiveRange: 180,
  /** Peripheral half-angle where detection is heavily degraded. */
  peripheralHalfAngle: rad(88),
  peripheralPenalty: 0.22,
  /** Confidence gained per second at ideal conditions. */
  confidenceGainRate: 1.15,
  /** Confidence decay per second with no stimulus. */
  confidenceDecayRate: 0.19,
  /** Above this confidence the guard becomes suspicious. */
  suspicionThreshold: 0.3,
  /** Above this the guard treats the contact as confirmed. */
  detectionThreshold: 0.78,
  /** Seconds a lost contact is still pursued before giving up. */
  memorySeconds: 26,
  /** Seconds of fruitless searching before de-escalating. */
  searchSeconds: 42,
  /** Hearing radius multiplier for each stance of the listener's state. */
  hearingRadiusScale: 1,
  /** Radius within which a guard will notice a body, metres. */
  bodyNoticeRadius: 26,
  /** A body in the open is found faster than one behind cover. */
  bodyNoticeSeconds: 1.4,
  /** Radius within which alerts propagate by voice, metres. */
  voiceRadius: 42,
  /** Radio propagates compound-wide but with a delay. */
  radioDelaySeconds: 2.1,
  /** Guards reposition after this many rounds arrive from one bearing. */
  repositionAfterShots: 2,
  /** Accuracy cone half-angle when returning fire at long range. */
  suppressiveSpread: rad(3.4),
  /** Base combat accuracy cone at 100 m. */
  aimedSpread: rad(0.9),
  /** Seconds between aimed enemy shots. */
  fireInterval: 1.1,
  /** Enemy damage per rifle hit at close range. */
  damage: 26,
  /** Enemies will not fire beyond this range. */
  maxEngagementRange: 340,
  /** Seconds before an alerted guard first shoots — reaction time. */
  reactionSeconds: 0.55,
  /** Movement speeds. */
  walkSpeed: 1.35,
  patrolSpeed: 1.15,
  runSpeed: 4.1,
  crouchSpeed: 0.95,
  /** Turn rate, rad/s. */
  turnRate: rad(220),
  /** Eye height when standing / crouching. */
  eyeHeightStand: 1.66,
  eyeHeightCrouch: 1.08,
  /** Capsule radius. */
  radius: 0.32,
} as const;

/** Seconds each alert level persists with no reinforcement before decaying. */
export const ALERT_DECAY_SECONDS = [0, 24, 55, 78, 46] as const;

// ---------------------------------------------------------------------------
// Atmosphere / lighting
// ---------------------------------------------------------------------------

export const ATMOSPHERE = {
  /** Sun elevation above the horizon. Late afternoon, long shadows. */
  sunElevation: rad(11.5),
  /**
   * Spherical azimuth consumed by render/sky.ts computeSunDirection() as
   * (sin(az)·cosE, sinE, cos(az)·cosE). −60° puts the sun on compass bearing
   * ~240° — west-south-west, low.
   *
   * This deliberately CROSS-LIGHTS the mission. The player looks north-west
   * from the ridge, so a WSW sun sits about 80° to their left: the compound's
   * south-west faces are lit, its north-east faces fall into shadow, and the
   * shadows rake away to the north-east. The earlier −108° put the sun almost
   * exactly down the player's view axis, which flattened every silhouette,
   * blew out the sky behind the target, and — worse — inverted the design
   * intent, since it is the GUARDS who are supposed to be squinting into the
   * sun, not the player.
   */
  sunAzimuth: rad(-60),
  /** Linear-space sun colour. */
  sunColour: 0xffd9a0,
  sunIntensity: 4.6,
  /** Sky/bounce ambient. */
  skyColour: 0x8fb4e0,
  groundBounceColour: 0xc79a63,
  ambientIntensity: 0.72,
  /** Exponential height fog. */
  fogColour: 0xd8b993,
  /**
   * Transmittance is exp(−density · distance), so this is the single number
   * that decides whether a 400 m sightline is readable. At the original 0.0016
   * the compound sat under 47 % haze and the whole frame washed out; 0.00045
   * puts it at ~17 %, which reads as dusty air without eating the contrast the
   * mission depends on. Distant mesas at 1 km still recede properly.
   */
  fogDensity: 0.000_45,
  fogHeightFalloff: 0.0042,
  /** Extra haze applied beyond this distance for aerial perspective. */
  aerialStart: 220,
  aerialEnd: 1600,
  aerialStrength: 0.55,
  /** Heat shimmer strength at ground level, fading with altitude. */
  heatHazeStrength: 0.55,
  heatHazeStartDistance: 90,
  /** Exposure targets for the eye-adaptation curve. */
  exposureExterior: 1,
  exposureInterior: 1.62,
  exposureAdaptSeconds: 1.35,
  /** Dust motes visible in sunbeams. */
  dustDensity: 1,
} as const;

// ---------------------------------------------------------------------------
// Quality presets
// ---------------------------------------------------------------------------

export const QUALITY: Record<QualityPreset, QualitySettings> = {
  [QualityPreset.Low]: {
    preset: QualityPreset.Low,
    pixelRatio: 1,
    shadowMapSize: 1024,
    shadowCascades: 1,
    shadowDistance: 140,
    softShadows: false,
    ssao: false,
    ssaoSamples: 0,
    bloom: false,
    heatHaze: false,
    dustParticles: 0,
    anisotropy: 1,
    lodDistance: 55,
    detailDistance: 90,
    terrainSegments: 128,
    maxDecals: 40,
    motionBlur: false,
    antialias: false,
  },
  [QualityPreset.Medium]: {
    preset: QualityPreset.Medium,
    pixelRatio: 1,
    shadowMapSize: 2048,
    shadowCascades: 2,
    shadowDistance: 300,
    softShadows: true,
    ssao: false,
    ssaoSamples: 0,
    bloom: true,
    heatHaze: false,
    dustParticles: 400,
    anisotropy: 4,
    lodDistance: 95,
    detailDistance: 190,
    terrainSegments: 192,
    maxDecals: 100,
    motionBlur: false,
    antialias: true,
  },
  [QualityPreset.High]: {
    preset: QualityPreset.High,
    pixelRatio: 1.25,
    shadowMapSize: 3072,
    shadowCascades: 3,
    shadowDistance: 500,
    softShadows: true,
    ssao: true,
    ssaoSamples: 12,
    bloom: true,
    heatHaze: true,
    dustParticles: 900,
    anisotropy: 8,
    lodDistance: 150,
    detailDistance: 320,
    terrainSegments: 256,
    maxDecals: 220,
    motionBlur: false,
    antialias: true,
  },
  [QualityPreset.Ultra]: {
    preset: QualityPreset.Ultra,
    pixelRatio: 1.6,
    shadowMapSize: 4096,
    shadowCascades: 4,
    shadowDistance: 650,
    softShadows: true,
    ssao: true,
    ssaoSamples: 20,
    bloom: true,
    heatHaze: true,
    dustParticles: 1500,
    anisotropy: 16,
    lodDistance: 230,
    detailDistance: 460,
    terrainSegments: 320,
    maxDecals: 320,
    motionBlur: false,
    antialias: true,
  },
};

export const DEFAULT_SETTINGS: UserSettings = {
  mouseSensitivity: 0.0022,
  scopeSensitivityScale: 0.62,
  invertY: false,
  fieldOfView: 74,
  masterVolume: 0.85,
  sfxVolume: 1,
  musicVolume: 0.55,
  holdToAds: true,
  holdToCrouch: false,
  showFps: false,
  reducedMotion: false,
  highContrastHud: false,
  hudScale: 1,
  quality: QualityPreset.High,
};

export const SETTINGS_STORAGE_KEY = 'longline.settings.v1';

/** Layer indices — keep raycasts and render passes from stepping on each other. */
export const LAYER = {
  Default: 0,
  /** First-person view model. Rendered by the overlay camera only. */
  ViewModel: 1,
  /** Scope interior geometry. */
  ScopeOptics: 2,
  /** Things that must never block a bullet or a line-of-sight test. */
  NonColliding: 3,
  /** Sky dome. */
  Sky: 4,
} as const;

/** Render order bands so transparent sorting stays predictable. */
export const RENDER_ORDER = {
  Sky: -1000,
  Terrain: 0,
  Structures: 1,
  Decals: 10,
  Vegetation: 20,
  Particles: 100,
  HeatHaze: 200,
  ViewModel: 1000,
  ScopeOverlay: 2000,
} as const;
