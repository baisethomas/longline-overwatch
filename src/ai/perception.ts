/**
 * ============================================================================
 * ENEMY PERCEPTION — the only thing in the game allowed to look at the truth
 * ============================================================================
 *
 * THE GOVERNING RULE
 *   A combatant NEVER reads the player's transform to make a decision. It
 *   reads its own `ThreatBelief`. This module is the single sanctioned bridge
 *   between the world as it is and the world as a guard thinks it is: it reads
 *   the truth, degrades it through vision, hearing, ballistic cues and muzzle
 *   flash, and writes the residue into beliefs. Nothing downstream of here
 *   ever sees `ctx.player.position` again.
 *
 * COST
 *   Vision is the expensive channel (`visibilityFraction` fires a fan of
 *   segment casts). It is therefore staggered round-robin: one combatant is
 *   evaluated per fixed step, so with nine combatants every guard gets a fresh
 *   look about every 75 ms and the whole system costs 120 fans per second.
 *   Each agent integrates with the time actually elapsed since ITS last slice,
 *   so the result is identical at any frame rate.
 *
 * WHAT THE PLAYER CAN CHANGE
 *   The detection rate is a PRODUCT, not a sum, so every term the player
 *   controls multiplies through: stance exposure, cover fraction, shadow,
 *   range, how far off the guard's gaze centre they are, whether they are
 *   moving, whether the guard is squinting into the low sun, whether the shot
 *   was suppressed and whether it was fired from a concealed overhang.
 *   Prone, still, in rock shadow, at 400 m, off the gaze axis, the numbers
 *   land two orders of magnitude below the confidence decay rate — the guard
 *   genuinely cannot see the player, and that is arithmetic, not a special
 *   case.
 * ============================================================================
 */
import * as THREE from 'three';

import { AI, ATMOSPHERE, CRACK_STIMULUS_RADIUS } from '../core/constants';
import type { GameContext } from '../core/context';
import { NoiseKind } from '../core/events';
import { FIRING_POSITIONS } from '../core/layout';
import { Rng } from '../core/rng';
import { StimulusKind, type Stimulus, type ThreatBelief } from '../core/types';
import { angleDelta, clamp, clamp01, smoothstep, vectorToPitch, vectorToYaw } from '../core/units';

// ---------------------------------------------------------------------------
// Tuning that belongs to perception alone. Nothing here duplicates a value
// that lives in core/constants.ts.
// ---------------------------------------------------------------------------

/** Combatants evaluated for vision per fixed step. */
export const VISION_SLICE_PER_STEP = 1;

/** Rates below this count as "saw nothing" and let confidence decay. */
export const VISION_EPSILON = 1e-4;

/** How long a positive vision slice suppresses confidence decay, seconds. */
export const SIGHT_HOLD_SECONDS = 0.14;

/** Fraction of sight lost per unit of shade the target stands in. */
const SHADE_PROTECTION = 0.74;

/** Fraction of sight lost when staring straight into the sun. */
const SUN_GLARE_PENALTY = 0.72;

/** Half-angle within which the sun is fully blinding. */
const SUN_CORE_ANGLE = Math.cos(0.11);
/** Half-angle beyond which the sun stops mattering. */
const SUN_EDGE_ANGLE = Math.cos(0.66);

/** Stillness multiplier; a walking target is far easier to pick up. */
const MOTION_FLOOR = 0.55;
const MOTION_REFERENCE_SPEED = 2.4;
const MOTION_GAIN = 0.95;

/** Partial cover is worth more than linear — hugging a wall really works. */
const VISIBILITY_EXPONENT = 1.6;

/** Radius inside which a bullet impact registers as a stimulus, metres. */
export const IMPACT_STIMULUS_RADIUS = 15;

/** Range beyond which an unsuppressed muzzle flash cannot be picked out. */
export const FLASH_MAX_RANGE = 600;
/** Late afternoon daylight washes a flash out badly. */
const FLASH_DAYLIGHT_SCALE = 0.62;
/** Below this the flash is not registered at all. */
const FLASH_MIN_INTENSITY = 0.075;
/** Concealment assumed when the player fires from somewhere unauthored. */
const FLASH_DEFAULT_CONCEALMENT = 0.12;
/** How near a firing position the player must be to inherit its concealment. */
const FLASH_POSITION_RADIUS = 20;

/** Hearing weight per noise class. */
const NOISE_WEIGHT: Record<NoiseKind, number> = {
  [NoiseKind.GunshotLoud]: 1,
  [NoiseKind.GunshotSuppressed]: 0.42,
  [NoiseKind.SonicCrack]: 0.8,
  [NoiseKind.Impact]: 0.72,
  [NoiseKind.BodyFall]: 0.8,
  [NoiseKind.Footstep]: 0.5,
  [NoiseKind.Destruction]: 0.95,
  [NoiseKind.Voice]: 0.7,
};

/** Noise classes that imply a shooter somewhere along a bearing. */
const NOISE_GIVES_BEARING: Record<NoiseKind, boolean> = {
  [NoiseKind.GunshotLoud]: true,
  [NoiseKind.GunshotSuppressed]: true,
  [NoiseKind.SonicCrack]: true,
  [NoiseKind.Impact]: false,
  [NoiseKind.BodyFall]: false,
  [NoiseKind.Footstep]: false,
  [NoiseKind.Destruction]: false,
  [NoiseKind.Voice]: false,
};

/**
 * A noise emitted within this radius of a living combatant is treated as one
 * of theirs — a shout or their own rifle — and produces no threat stimulus.
 */
const FRIENDLY_NOISE_RADIUS_SQ = 2.4 * 2.4;

/** Occlusion halves the effective hearing radius. */
const OCCLUDED_HEARING_SCALE = 0.5;
/** ...and makes the direction much harder to place. */
const OCCLUDED_UNCERTAINTY_SCALE = 1.65;

/** Positional uncertainty grows with range: a distant bang is a rough bearing. */
const HEARING_UNCERTAINTY_PER_METRE = 0.24;
const HEARING_UNCERTAINTY_FLOOR = 3.5;

/**
 * Range at which a heard event stops being "over there" and becomes a bearing
 * with a guessed distance. Guards consistently under-range distant reports.
 */
const BEARING_ONLY_RANGE = 90;
const RANGE_GUESS_MIN = 0.28;
const RANGE_GUESS_MAX = 0.72;

/** A supersonic crack tells you the axis and nothing else. */
const CRACK_UNCERTAINTY = 85;
const CRACK_GUESS_MIN = 70;
const CRACK_GUESS_MAX = 300;

/**
 * Direction FROM the world TOWARD the sun, derived from the authored
 * atmosphere exactly as render/sky.ts derives it. Recomputed here rather than
 * imported so the AI takes no dependency on the render layer.
 */
export const SUN_DIRECTION: THREE.Vector3 = new THREE.Vector3(
  Math.sin(ATMOSPHERE.sunAzimuth) * Math.cos(ATMOSPHERE.sunElevation),
  Math.sin(ATMOSPHERE.sunElevation),
  Math.cos(ATMOSPHERE.sunAzimuth) * Math.cos(ATMOSPHERE.sunElevation),
).normalize();

// ---------------------------------------------------------------------------
// Stimulus record — a reusable, allocation-free Stimulus.
// ---------------------------------------------------------------------------

/**
 * A Stimulus that can be filled in and handed round without allocating. The
 * receiver must consume it synchronously; the sender owns the storage.
 */
export interface StimulusRecord extends Stimulus {
  kind: StimulusKind;
  position: THREE.Vector3;
  intensity: number;
  uncertainty: number;
  age: number;
  threatDirection: THREE.Vector3;
  /** True when `threatDirection` carries a meaningful bearing. */
  hasDirection: boolean;
  /** True when the stimulus positions the threat rather than merely hinting. */
  positional: boolean;
}

export function createStimulusRecord(): StimulusRecord {
  return {
    kind: StimulusKind.Sound,
    position: new THREE.Vector3(),
    intensity: 0,
    uncertainty: 0,
    age: 0,
    threatDirection: new THREE.Vector3(0, 0, -1),
    hasDirection: false,
    positional: false,
  };
}

// ---------------------------------------------------------------------------
// Belief helpers — the only code that writes a ThreatBelief.
// ---------------------------------------------------------------------------

export function createBelief(): ThreatBelief {
  return {
    confidence: 0,
    lastKnownPosition: new THREE.Vector3(),
    uncertainty: 0,
    staleness: 999,
    threatBearing: new THREE.Vector3(0, 0, -1),
    hasBearing: false,
    shotsFromBearing: 0,
  };
}

export function resetBelief(belief: ThreatBelief): void {
  belief.confidence = 0;
  belief.lastKnownPosition.set(0, 0, 0);
  belief.uncertainty = 0;
  belief.staleness = 999;
  belief.threatBearing.set(0, 0, -1);
  belief.hasBearing = false;
  belief.shotsFromBearing = 0;
}

const scratchBlend = new THREE.Vector3();

/**
 * Fold a stimulus into a belief. A stimulus never overwrites a sharper belief
 * with a vaguer one: the position blends by relative certainty, so a precise
 * sighting dominates a vague bang, and two vague bangs from the same quarter
 * reinforce rather than fight.
 */
export function applyStimulusToBelief(
  belief: ThreatBelief,
  stimulus: Readonly<StimulusRecord>,
  confidenceGain: number,
): void {
  if (stimulus.positional || !belief.hasBearing || belief.staleness > AI.memorySeconds) {
    if (belief.confidence <= 0.02 || belief.staleness > AI.memorySeconds) {
      belief.lastKnownPosition.copy(stimulus.position);
      belief.uncertainty = stimulus.uncertainty;
    } else {
      // Inverse-variance-ish blend: the tighter estimate pulls harder.
      const wOld = 1 / Math.max(belief.uncertainty * belief.uncertainty, 1);
      const wNew = 1 / Math.max(stimulus.uncertainty * stimulus.uncertainty, 1);
      const t = wNew / (wOld + wNew);
      scratchBlend.copy(stimulus.position).sub(belief.lastKnownPosition).multiplyScalar(t);
      belief.lastKnownPosition.add(scratchBlend);
      belief.uncertainty = Math.max(1, 1 / Math.sqrt(wOld + wNew));
    }
  }

  if (stimulus.hasDirection) {
    if (belief.hasBearing) {
      belief.threatBearing.lerp(stimulus.threatDirection, 0.55).normalize();
    } else {
      belief.threatBearing.copy(stimulus.threatDirection).normalize();
      belief.hasBearing = true;
    }
  }

  belief.confidence = clamp01(belief.confidence + confidenceGain);
  belief.staleness = 0;
}

// ---------------------------------------------------------------------------
// The agent contract. Enemy implements this; perception knows nothing else
// about it, which keeps the dependency one-directional.
// ---------------------------------------------------------------------------

export interface PerceptionAgent {
  readonly id: number;
  readonly alive: boolean;
  /** World eye position, refreshed by the figure each fixed step. */
  readonly eye: THREE.Vector3;
  /** Feet position. */
  readonly position: THREE.Vector3;
  /** Where the guard is actually looking, which is not where the body faces. */
  readonly lookYaw: number;
  readonly lookPitch: number;
  readonly belief: ThreatBelief;
  /** Alert-driven multiplier on every sensing channel. */
  readonly vigilance: number;
  /** False while the combatant is doing something that stops them observing. */
  readonly sensingEnabled: boolean;
  /** Deliver a stimulus. The record is reused — copy what you keep. */
  receiveStimulus(stimulus: Readonly<StimulusRecord>): void;
  /**
   * Result of this agent's vision slice. `rate` is the 0..1 product of every
   * detection term; `seen` is the perceived position, already carrying the
   * observer's error, or null when nothing was picked up.
   */
  applyVision(
    rate: number,
    dt: number,
    seen: THREE.Vector3 | null,
    uncertainty: number,
    distance: number,
  ): void;
}

// ---------------------------------------------------------------------------
// Vision terms — pure functions so the tuning can be inspected and tested.
// ---------------------------------------------------------------------------

export interface VisionTerms {
  angular: number;
  distance: number;
  visibility: number;
  exposure: number;
  shade: number;
  sun: number;
  motion: number;
  vigilance: number;
  rate: number;
}

export function createVisionTerms(): VisionTerms {
  return {
    angular: 0,
    distance: 0,
    visibility: 0,
    exposure: 0,
    shade: 0,
    sun: 0,
    motion: 0,
    vigilance: 1,
    rate: 0,
  };
}

/** 1 on the gaze axis, falling to AI.peripheralPenalty at the periphery. */
export function angularTerm(offset: number): number {
  const t = clamp01(Math.abs(offset) / AI.peripheralHalfAngle);
  const shaped = smoothstep(0, 1, t);
  return 1 + (AI.peripheralPenalty - 1) * shaped;
}

/**
 * Detection scales with apparent area, so it falls as 1/d². Held at 1 inside
 * `closeSightRange` and driven to zero at `maxSightRange` so the cone has a
 * soft edge rather than a wall.
 */
export function distanceTerm(distance: number): number {
  if (distance <= AI.closeSightRange) return 1;
  if (distance >= AI.maxSightRange) return 0;
  const d = distance / AI.attentiveRange;
  const inverseSquare = 1 / (1 + d * d);
  const edge = smoothstep(AI.maxSightRange, AI.maxSightRange * 0.72, distance);
  return inverseSquare * edge;
}

/** How badly the observer is dazzled looking along `direction`. */
export function sunGlare(direction: THREE.Vector3): number {
  const d = direction.dot(SUN_DIRECTION);
  return smoothstep(SUN_EDGE_ANGLE, SUN_CORE_ANGLE, d);
}

// ---------------------------------------------------------------------------
// Perception system
// ---------------------------------------------------------------------------

const scratchToTarget = new THREE.Vector3();
const scratchGaze = new THREE.Vector3();
const scratchObserved = new THREE.Vector3();
const scratchBearing = new THREE.Vector3();
const scratchPoint = new THREE.Vector3();

export class Perception {
  private readonly ctx: GameContext;
  private readonly rng = new Rng(0x5eed_0a17);
  private readonly stimulus = createStimulusRecord();
  private readonly unsubscribe: (() => void)[] = [];

  private agents: readonly PerceptionAgent[] = [];
  private accumulator: number[] = [];
  private cursor = 0;

  /** Last computed vision breakdown, for the debug overlay. */
  readonly lastTerms: VisionTerms = createVisionTerms();
  /** Agent id the breakdown belongs to. */
  lastTermsAgentId = -1;

  /** Set false by the mission/HVT logic to freeze sensing (debriefs, resets). */
  enabled = true;

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    this.unsubscribe.push(
      ctx.bus.on('noise.emitted', (e) => this.onNoise(e)),
      ctx.bus.on('bullet.crack', (e) => this.onCrack(e)),
      ctx.bus.on('bullet.impact', (e) => this.onImpact(e)),
      ctx.bus.on('shot.fired', (e) => this.onShotFired(e)),
    );
  }

  setAgents(agents: readonly PerceptionAgent[]): void {
    this.agents = agents;
    this.accumulator = new Array<number>(agents.length).fill(0);
    this.cursor = 0;
  }

  reset(): void {
    this.accumulator.fill(0);
    this.cursor = 0;
    this.lastTermsAgentId = -1;
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.agents = [];
    this.accumulator = [];
  }

  /**
   * Round-robin vision. Every agent banks the elapsed time and spends it in
   * one lump when its slice comes up, so the integrated confidence is
   * frame-rate independent to the last bit.
   */
  fixedUpdate(dt: number): void {
    const count = this.agents.length;
    if (count === 0 || !this.enabled) return;

    for (let i = 0; i < count; i++) this.accumulator[i] += dt;

    const slices = Math.min(VISION_SLICE_PER_STEP, count);
    for (let s = 0; s < slices; s++) {
      const index = this.cursor % count;
      this.cursor = (this.cursor + 1) % count;
      const agent = this.agents[index];
      const banked = this.accumulator[index];
      this.accumulator[index] = 0;
      if (!agent.alive || !agent.sensingEnabled || banked <= 0) continue;
      this.evaluateVision(agent, banked);
    }
  }

  // -- vision ---------------------------------------------------------------

  private evaluateVision(agent: PerceptionAgent, dt: number): void {
    const player = this.ctx.player;
    const world = this.ctx.world;
    if (!player || !world) return;

    if (!player.alive) {
      agent.applyVision(0, dt, null, 0, 0);
      return;
    }

    scratchToTarget.copy(player.eye).sub(agent.eye);
    const distance = scratchToTarget.length();
    if (distance < 1e-4 || distance > AI.maxSightRange) {
      agent.applyVision(0, dt, null, 0, distance);
      return;
    }
    scratchToTarget.multiplyScalar(1 / distance);

    // -- cone test (cheap) --------------------------------------------------
    const targetYaw = vectorToYaw(scratchToTarget.x, scratchToTarget.z);
    const yawOffset = angleDelta(agent.lookYaw, targetYaw);
    if (Math.abs(yawOffset) > AI.fovHalfAngle) {
      agent.applyVision(0, dt, null, 0, distance);
      return;
    }
    const targetPitch = vectorToPitch(scratchToTarget.x, scratchToTarget.y, scratchToTarget.z);
    const pitchOffset = targetPitch - agent.lookPitch;
    if (Math.abs(pitchOffset) > AI.fovHalfAngleVertical) {
      agent.applyVision(0, dt, null, 0, distance);
      return;
    }

    // -- occlusion (expensive; only reached after the cone test) ------------
    const visibility = world.collision.visibilityFraction(agent.eye, player.eye);
    if (visibility <= 0.001) {
      agent.applyVision(0, dt, null, 0, distance);
      return;
    }

    // -- the product --------------------------------------------------------
    const angular = angularTerm(Math.hypot(yawOffset, pitchOffset * 0.65));
    const dist = distanceTerm(distance);
    const vis = Math.pow(visibility, VISIBILITY_EXPONENT);
    const exposure = clamp01(player.exposure);
    const shade = 1 - SHADE_PROTECTION * clamp01(world.shadeAt(player.position));

    scratchGaze.set(
      -Math.sin(agent.lookYaw) * Math.cos(agent.lookPitch),
      Math.sin(agent.lookPitch),
      -Math.cos(agent.lookYaw) * Math.cos(agent.lookPitch),
    );
    const glare = Math.max(sunGlare(scratchGaze), sunGlare(scratchToTarget));
    const sun = 1 - SUN_GLARE_PENALTY * glare;

    const motion = Math.min(
      1 + MOTION_GAIN,
      MOTION_FLOOR + MOTION_GAIN * clamp01(player.speed / MOTION_REFERENCE_SPEED) + (player.sprinting ? 0.25 : 0),
    );

    const vigilance = agent.vigilance;
    const rate = clamp01(angular * dist * vis * exposure * shade * sun * motion * vigilance);

    const terms = this.lastTerms;
    terms.angular = angular;
    terms.distance = dist;
    terms.visibility = vis;
    terms.exposure = exposure;
    terms.shade = shade;
    terms.sun = sun;
    terms.motion = motion;
    terms.vigilance = vigilance;
    terms.rate = rate;
    this.lastTermsAgentId = agent.id;

    if (rate <= VISION_EPSILON) {
      agent.applyVision(0, dt, null, 0, distance);
      return;
    }

    // The perceived position carries the observer's error: poor visibility and
    // long range both smear it. This is what the guard will shoot at — not the
    // player's true transform, which never leaves this function.
    const uncertainty = clamp(
      0.5 + (1 - visibility) * 9 + distance * 0.012 + (1 - rate) * 2.5,
      0.5,
      45,
    );
    const jitter = uncertainty * 0.35;
    scratchObserved.set(
      player.position.x + this.rng.gaussian() * jitter,
      player.position.y,
      player.position.z + this.rng.gaussian() * jitter,
    );

    agent.applyVision(rate, dt, scratchObserved, uncertainty, distance);
  }

  // -- hearing --------------------------------------------------------------

  private onNoise(e: {
    position: THREE.Vector3;
    kind: NoiseKind;
    radius: number;
    intensity: number;
    sourceDirection?: THREE.Vector3;
  }): void {
    if (!this.enabled) return;
    const world = this.ctx.world;
    if (!world) return;

    // A noise made BY a combatant — a shout, his own rifle — must never become
    // evidence about the player. The squad voice channel already carries what
    // a shout is supposed to carry.
    if (this.isFriendlyNoise(e.position)) return;

    const weight = NOISE_WEIGHT[e.kind] ?? 0.6;
    const baseRadius = e.radius * (0.4 + 0.6 * clamp01(e.intensity)) * AI.hearingRadiusScale;
    if (baseRadius <= 0.5) return;

    for (const agent of this.agents) {
      if (!agent.alive || !agent.sensingEnabled) continue;
      const distance = agent.eye.distanceTo(e.position);
      if (distance > baseRadius) continue;

      const los = world.collision.hasLineOfSight(agent.eye, e.position);
      const effective = los ? baseRadius : baseRadius * OCCLUDED_HEARING_SCALE;
      if (distance > effective) continue;

      const falloff = 1 - distance / effective;
      const intensity = clamp01(e.intensity * weight * falloff * (los ? 1 : 0.72) * agent.vigilance);
      if (intensity <= 0.02) continue;

      const uncertainty =
        (HEARING_UNCERTAINTY_FLOOR + distance * HEARING_UNCERTAINTY_PER_METRE) *
        (los ? 1 : OCCLUDED_UNCERTAINTY_SCALE);

      const s = this.stimulus;
      s.kind = StimulusKind.Sound;
      s.intensity = intensity;
      s.age = 0;
      s.uncertainty = uncertainty;
      s.hasDirection = false;
      s.positional = true;

      if (distance > BEARING_ONLY_RANGE && NOISE_GIVES_BEARING[e.kind]) {
        // Far away and gun-shaped: a bearing plus a bad range guess. Guards
        // reliably under-range a distant report, so they set off short.
        scratchBearing.copy(e.position).sub(agent.eye);
        scratchBearing.y = 0;
        scratchBearing.normalize();
        const guess = distance * this.rng.range(RANGE_GUESS_MIN, RANGE_GUESS_MAX);
        s.position.copy(agent.position).addScaledVector(scratchBearing, guess);
        s.position.y = agent.position.y;
        s.threatDirection.copy(scratchBearing);
        s.hasDirection = true;
        s.uncertainty = Math.max(uncertainty, distance * 0.4);
        s.positional = false;
      } else {
        const jitter = uncertainty * 0.3;
        s.position.set(
          e.position.x + this.rng.gaussian() * jitter,
          e.position.y,
          e.position.z + this.rng.gaussian() * jitter,
        );
        if (NOISE_GIVES_BEARING[e.kind]) {
          scratchBearing.copy(e.position).sub(agent.eye);
          scratchBearing.y = 0;
          if (scratchBearing.lengthSq() > 1e-6) {
            s.threatDirection.copy(scratchBearing).normalize();
            s.hasDirection = true;
          }
        }
      }

      agent.receiveStimulus(s);
    }
  }

  /** True when the noise came from one of our own men rather than the world. */
  private isFriendlyNoise(position: THREE.Vector3): boolean {
    for (const agent of this.agents) {
      if (!agent.alive) continue;
      if (agent.position.distanceToSquared(position) <= FRIENDLY_NOISE_RADIUS_SQ) return true;
    }
    return false;
  }

  // -- ballistic cues -------------------------------------------------------

  /**
   * A supersonic crack. The guard knows the AXIS the round travelled and
   * nothing whatsoever about the range — so he faces the right way and
   * searches the wrong place, which is exactly what happens.
   */
  private onCrack(e: {
    point: THREE.Vector3;
    distance: number;
    fromPlayer: boolean;
    direction: THREE.Vector3;
  }): void {
    if (!this.enabled || !e.fromPlayer) return;

    for (const agent of this.agents) {
      if (!agent.alive || !agent.sensingEnabled) continue;
      const distance = agent.eye.distanceTo(e.point);
      if (distance > CRACK_STIMULUS_RADIUS) continue;

      scratchBearing.copy(e.direction).multiplyScalar(-1);
      scratchBearing.y = 0;
      if (scratchBearing.lengthSq() < 1e-6) continue;
      scratchBearing.normalize();

      const s = this.stimulus;
      s.kind = StimulusKind.Crack;
      s.intensity = clamp01(0.95 * (1 - distance / (CRACK_STIMULUS_RADIUS * 1.4)));
      s.age = 0;
      s.uncertainty = CRACK_UNCERTAINTY;
      s.positional = false;
      s.hasDirection = true;
      s.threatDirection.copy(scratchBearing);
      const guess = this.rng.range(CRACK_GUESS_MIN, CRACK_GUESS_MAX);
      s.position.copy(agent.position).addScaledVector(scratchBearing, guess);
      s.position.y = agent.position.y;
      agent.receiveStimulus(s);
    }
  }

  /**
   * A round struck near a guard. The impact point is known precisely — he can
   * see the dust — and the incoming direction hands him a bearing.
   */
  private onImpact(hit: {
    point: THREE.Vector3;
    direction: THREE.Vector3;
    fromPlayer: boolean;
    enemyId?: number;
  }): void {
    if (!this.enabled || !hit.fromPlayer) return;

    for (const agent of this.agents) {
      if (!agent.alive || !agent.sensingEnabled) continue;
      if (hit.enemyId !== undefined && hit.enemyId === agent.id) continue;
      const distance = agent.position.distanceTo(hit.point);
      if (distance > IMPACT_STIMULUS_RADIUS) continue;

      const s = this.stimulus;
      s.kind = StimulusKind.ImpactNear;
      s.intensity = clamp01(0.95 * (1 - distance / (IMPACT_STIMULUS_RADIUS * 1.25)));
      s.age = 0;
      s.uncertainty = 2.5 + distance * 0.2;
      s.positional = true;
      s.position.copy(hit.point);

      scratchBearing.copy(hit.direction).multiplyScalar(-1);
      scratchBearing.y = 0;
      if (scratchBearing.lengthSq() > 1e-6) {
        s.threatDirection.copy(scratchBearing).normalize();
        s.hasDirection = true;
      } else {
        s.hasDirection = false;
      }
      agent.receiveStimulus(s);
    }
  }

  // -- muzzle flash ---------------------------------------------------------

  /**
   * An unsuppressed shot from an exposed position is the single strongest
   * positional giveaway in the game. Firing from UNDERCUT (concealment 0.85)
   * cuts the registered intensity to a seventh of firing from SPUR — the
   * difference is arithmetic the player can feel.
   */
  private onShotFired(e: {
    origin: THREE.Vector3;
    suppressed: boolean;
    fromPlayer: boolean;
  }): void {
    if (!this.enabled || !e.fromPlayer || e.suppressed) return;
    const world = this.ctx.world;
    const player = this.ctx.player;
    if (!world || !player) return;

    const concealment = nearestConcealment(e.origin);
    const exposedness = clamp01(1 - concealment) * FLASH_DAYLIGHT_SCALE;
    if (exposedness <= 0.01) return;

    for (const agent of this.agents) {
      if (!agent.alive || !agent.sensingEnabled) continue;

      scratchToTarget.copy(e.origin).sub(agent.eye);
      const distance = scratchToTarget.length();
      if (distance < 1e-3 || distance > FLASH_MAX_RANGE) continue;
      scratchToTarget.multiplyScalar(1 / distance);

      const yawOffset = angleDelta(agent.lookYaw, vectorToYaw(scratchToTarget.x, scratchToTarget.z));
      if (Math.abs(yawOffset) > AI.peripheralHalfAngle) continue;

      scratchPoint.copy(e.origin);
      if (!world.collision.hasLineOfSight(agent.eye, scratchPoint)) continue;

      const falloff = 1 / (1 + (distance / AI.attentiveRange) * (distance / AI.attentiveRange) * 0.55);
      const peripheral = angularTerm(yawOffset);
      const intensity = clamp01(exposedness * falloff * peripheral * agent.vigilance);
      if (intensity < FLASH_MIN_INTENSITY) continue;

      const s = this.stimulus;
      s.kind = StimulusKind.MuzzleFlash;
      s.intensity = intensity;
      s.age = 0;
      s.uncertainty = clamp(5 + distance * 0.035 + concealment * 40, 4, 90);
      s.positional = true;
      const jitter = s.uncertainty * 0.4;
      s.position.set(
        e.origin.x + this.rng.gaussian() * jitter,
        player.position.y,
        e.origin.z + this.rng.gaussian() * jitter,
      );
      scratchBearing.copy(scratchToTarget);
      scratchBearing.y = 0;
      if (scratchBearing.lengthSq() > 1e-6) {
        s.threatDirection.copy(scratchBearing).normalize();
        s.hasDirection = true;
      } else {
        s.hasDirection = false;
      }
      agent.receiveStimulus(s);
    }
  }
}

/**
 * Concealment of the authored firing position nearest `point`, or the open
 * ground default. Exported so the HUD can tell the player how well hidden the
 * position they are lying in actually is.
 */
export function nearestConcealment(point: THREE.Vector3): number {
  let best = FLASH_DEFAULT_CONCEALMENT;
  let bestDistanceSq = FLASH_POSITION_RADIUS * FLASH_POSITION_RADIUS;
  for (const fp of FIRING_POSITIONS) {
    const dx = fp.position[0] - point.x;
    const dz = fp.position[2] - point.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestDistanceSq) {
      bestDistanceSq = d2;
      best = fp.concealment;
    }
  }
  return best;
}
