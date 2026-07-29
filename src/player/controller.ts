/**
 * ============================================================================
 * PLAYER CONTROLLER  —  movement, stance, lean, health, exposure, camera
 * ============================================================================
 *
 * Implements IPlayer and System. Every gameplay decision happens in
 * fixedUpdate(FIXED_DT); frameUpdate only interpolates and adds presentation
 * motion, so ballistics and AI see identical player state at any frame rate.
 *
 * The movement model is deliberately heavy. A marksman under load accelerates
 * slowly, decelerates slowly, cannot jump, cannot hop, and pays for sprinting
 * with a rifle he then cannot hold still. Prone is the reward: quiet, steady,
 * low, and nearly invisible behind a crest.
 */
import * as THREE from 'three';
import type { GameContext } from '../core/context';
import type { CapsuleSweepResult, IPlayer } from '../core/ports';
import { FailureCause, Stance, Surface, type System } from '../core/types';
import { LAYER, PLAYER, PITCH_LIMIT, STANCES } from '../core/constants';
import { PLAYABLE_BOUNDS, PLAYER_START, PLAYER_START_YAW } from '../core/layout';
import { NoiseKind } from '../core/events';
import {
  GRAVITY,
  angleDelta,
  clamp,
  clamp01,
  damp,
  lerp,
  rad,
  smootherstep,
  wrapAngle,
} from '../core/units';
import { Action, type InputManager } from './input';
import type { IReconOptics } from './recon';

// ---------------------------------------------------------------------------
// Local tuning — values that are genuinely private to the controller and do
// not belong in the shared constants table.
// ---------------------------------------------------------------------------

/** Falling any faster than this is not physically interesting here. */
const TERMINAL_VELOCITY = 62;
/** Downward bias kept while grounded so the capsule stays glued to slopes. */
const GROUND_STICK = 2.2;
const CAMERA_NEAR = 0.06;
const CAMERA_FAR = 4200;

/** Speed multipliers for movement that is not straight forward. */
const BACKWARD_SCALE = 0.72;
const STRAFE_SCALE = 0.86;
/** Movement is clumsy while the stance is still changing. */
const TRANSITION_SPEED_FLOOR = 0.4;

/** Stride length multiplier per stance. A prone crawl is a short shuffle. */
const STRIDE_SCALE: Record<Stance, number> = {
  [Stance.Stand]: 1,
  [Stance.Crouch]: 0.72,
  [Stance.Prone]: 0.46,
};

/** Camera bob amplitude scale per stance. */
const BOB_STANCE_SCALE: Record<Stance, number> = {
  [Stance.Stand]: 1,
  [Stance.Crouch]: 0.6,
  [Stance.Prone]: 0.28,
};

/**
 * How far a single footstep carries on each surface, before stance and speed
 * scaling. Gravel and sheet metal are the surfaces that get people killed.
 */
const SURFACE_NOISE: Record<Surface, number> = {
  [Surface.Sand]: 0.62,
  [Surface.Gravel]: 1.35,
  [Surface.Rock]: 1.12,
  [Surface.Concrete]: 1.18,
  [Surface.Metal]: 1.6,
  [Surface.MetalThin]: 1.75,
  [Surface.Wood]: 1.05,
  [Surface.Fabric]: 0.4,
  [Surface.Glass]: 1.5,
  [Surface.Foliage]: 0.7,
  [Surface.Flesh]: 0.5,
};

/** Hearing radius of one standing walk step on neutral ground, metres. */
const FOOTSTEP_BASE_RADIUS = 21;
/** Radius of the rustle made by changing stance. */
const STANCE_NOISE_RADIUS = 7.5;

// Camera motion amplitudes, metres / radians.
const BOB_VERTICAL = 0.034;
const BOB_LATERAL = 0.023;
const BOB_ROLL = rad(0.52);
const BOB_PITCH = rad(0.24);
const FOOTFALL_DIP = 0.013;
const BREATH_VERTICAL = 0.0058;
const BREATH_LATERAL = 0.003;
const BREATH_PITCH = rad(0.1);
const BREATH_PERIOD = 4.6;
/** Landing dip spring. */
const DIP_STIFFNESS = 96;
const DIP_DAMPING = 13.5;
const DIP_SCALE = 0.055;
const REDUCED_MOTION_SCALE = 0.26;

// Module-scope scratch. Nothing in the step loop allocates.
const _wish = new THREE.Vector3();
const _forward = new THREE.Vector3();
const _right = new THREE.Vector3();
const _delta = new THREE.Vector3();
const _before = new THREE.Vector3();
const _probeA = new THREE.Vector3();
const _probeB = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _damageDir = new THREE.Vector3();
const _noisePos = new THREE.Vector3();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');

/** Mutable mirror of CapsuleSweepResult — the collision world writes into it. */
interface SweepScratch {
  position: THREE.Vector3;
  grounded: boolean;
  groundNormal: THREE.Vector3;
  groundSurface: Surface;
  hitWall: boolean;
  landingSpeed: number;
}

export interface PlayerControllerOptions {
  /** Overrides the layout spawn. Mostly for the firing-position debug jumps. */
  readonly spawn?: THREE.Vector3;
  readonly spawnYaw?: number;
  /**
   * Stance the player starts and respawns in. Defaults to Crouch.
   *
   * A mission-design decision, not a cosmetic one. A tower sentry carries a
   * rank vigilance of ~2.07, which puts a STANDING player on the bare ridge at
   * a net confidence gain of +0.155/s — spotted about five seconds after the
   * mission opens, before they have seen anything.
   *
   * Measured net confidence gain from TOWER SOUTH to ANVIL at 301 m:
   *     standing  +0.155/s   spotted in ~5 s
   *     crouched  −0.126/s   never
   *     prone     −0.154/s   never
   *
   * Crouch and prone are both indefinitely safe, so the choice between them is
   * about what the player can SEE. At the prone eye height of 0.34 m the local
   * crest fills most of the unscoped frame, which makes a poor opening image
   * even though line of sight to the courtyard is clear. Crouch clears the
   * crest, and the player still drops prone to actually shoot — prone scales
   * scope sway to 0.24 against crouch's 0.58. Observe crouched, fire prone.
   */
  readonly spawnStance?: Stance;
}

export class PlayerController implements IPlayer, System {
  readonly name = 'player';

  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  readonly camera: THREE.PerspectiveCamera;

  private readonly ctx: GameContext;
  private readonly input: InputManager;

  private readonly _eye = new THREE.Vector3();
  private readonly _forward = new THREE.Vector3(0, 0, -1);

  private _yaw = 0;
  private _pitch = 0;

  // Stance
  private stanceCurrent: Stance = Stance.Stand;
  private stanceT = 1;
  private stanceDuration = 1;
  private blendFromEye = STANCES[Stance.Stand].eyeHeight;
  private blendFromCollider = STANCES[Stance.Stand].colliderHeight;
  private eyeHeightNow = STANCES[Stance.Stand].eyeHeight;
  private colliderHeightNow = STANCES[Stance.Stand].colliderHeight;

  // Lean
  private leanNow = 0;
  private leanTargetValue = 0;

  // Locomotion
  private _grounded = true;
  private groundSurfaceNow: Surface = Surface.Sand;
  private readonly groundNormalNow = new THREE.Vector3(0, 1, 0);
  private strideAccum = 0;
  private bobDistance = 0;
  private horizontalSpeed = 0;

  // Stamina / sprint
  private staminaSeconds: number = PLAYER.staminaMax;
  private _sprinting = false;
  private sprintPenaltyTimer = 0;

  // Health
  private _health: number = PLAYER.maxHealth;
  private _alive = true;
  private timeSinceDamage: number = PLAYER.regenDelay;
  private regenAnnounced = false;
  private deathTilt = 0;

  // Exposure
  private _exposure = 1;

  // Interpolation snapshots
  private readonly prevPosition = new THREE.Vector3();
  private prevEyeHeight = STANCES[Stance.Stand].eyeHeight;
  private prevYaw = 0;
  private prevPitch = 0;
  private prevLean = 0;
  private prevBobDistance = 0;
  private prevDeathTilt = 0;

  // Presentation-only camera motion
  private footKick = 0;
  private dip = 0;
  private dipVelocity = 0;
  private smoothedFov = 74;

  private readonly sweep: SweepScratch = {
    position: new THREE.Vector3(),
    grounded: true,
    groundNormal: new THREE.Vector3(0, 1, 0),
    groundSurface: Surface.Sand,
    hitWall: false,
    landingSpeed: 0,
  };

  constructor(ctx: GameContext, input: InputManager, options: PlayerControllerOptions = {}) {
    this.ctx = ctx;
    this.input = input;

    this.camera = new THREE.PerspectiveCamera(
      ctx.settings.fieldOfView,
      ctx.viewportWidth / Math.max(1, ctx.viewportHeight),
      CAMERA_NEAR,
      CAMERA_FAR,
    );
    this.camera.rotation.order = 'YXZ';
    this.camera.matrixAutoUpdate = true;
    // The main camera renders the world, things that never block a bullet, and
    // the sky dome. The view model and scope optics belong to the overlay.
    this.camera.layers.enable(LAYER.NonColliding);
    this.camera.layers.enable(LAYER.Sky);
    this.smoothedFov = ctx.settings.fieldOfView;

    const spawn = options.spawn;
    if (spawn) {
      this.position.copy(spawn);
    } else {
      this.position.set(PLAYER_START[0], PLAYER_START[1], PLAYER_START[2]);
    }
    this._yaw = options.spawnYaw ?? PLAYER_START_YAW;
    this.spawnStance = options.spawnStance ?? Stance.Crouch;
    this.setStanceImmediate(this.spawnStance);
    this.snapshotForInterpolation();
    this.refreshDerived();
  }

  /** Stance applied on spawn and on every reset(). */
  private readonly spawnStance: Stance;
  /** Set by reset(); consumed on the next fixed step. See updateStance(). */
  private spawnStancePending = true;

  // -------------------------------------------------------------------------
  // IPlayer
  // -------------------------------------------------------------------------

  get eye(): THREE.Vector3 {
    return this._eye;
  }
  get forward(): THREE.Vector3 {
    return this._forward;
  }
  get yaw(): number {
    return this._yaw;
  }
  get pitch(): number {
    return this._pitch;
  }
  get stance(): Stance {
    return this.stanceCurrent;
  }
  get speed(): number {
    return this.horizontalSpeed;
  }
  get health(): number {
    return this._health;
  }
  get alive(): boolean {
    return this._alive;
  }
  get sprinting(): boolean {
    return this._sprinting;
  }
  get grounded(): boolean {
    return this._grounded;
  }
  get lean(): number {
    return this.leanNow;
  }
  get exposure(): number {
    return this._exposure;
  }
  get stamina(): number {
    return clamp01(this.staminaSeconds / PLAYER.staminaMax);
  }

  // -------------------------------------------------------------------------
  // Extra public readables — the weapon, HUD and audio systems read these.
  // -------------------------------------------------------------------------

  /** Current blended eye height above the feet, metres. */
  get eyeHeight(): number {
    return this.eyeHeightNow;
  }

  /** Lateral camera/muzzle displacement from leaning, metres. Positive right. */
  get leanLateral(): number {
    return this.leanNow * PLAYER.leanOffset;
  }

  /** View roll from leaning, radians. */
  get leanRoll(): number {
    return -this.leanNow * PLAYER.leanAngle;
  }

  /** True while a stance transition is in progress. */
  get transitioning(): boolean {
    return this.stanceT < 1;
  }

  /** 0..1 progress through the current stance transition. */
  get stanceBlend(): number {
    return this.stanceT;
  }

  /**
   * Multiplier the weapon applies to sway amplitude. 1 when rested; rises to
   * PLAYER.sprintAimPenalty while sprinting and bleeds off over
   * PLAYER.sprintRecoverySeconds afterwards. Being winded also costs, so a
   * player who sprints to a firing position cannot immediately take the shot.
   */
  get aimPenalty(): number {
    const sprintCurve = smootherstep(0, 1, clamp01(this.sprintPenaltyTimer / PLAYER.sprintRecoverySeconds));
    const winded = 0.45 * (1 - this.stamina);
    const t = Math.max(sprintCurve, winded);
    return 1 + (PLAYER.sprintAimPenalty - 1) * t;
  }

  /** Surface the player is currently standing on. */
  get groundSurface(): Surface {
    return this.groundSurfaceNow;
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  fixedUpdate(dt: number, _elapsed: number): void {
    this.snapshotForInterpolation();

    if (this._alive) {
      this.updateLook(dt);
      this.updateStance(dt);
      this.updateLean(dt);
    } else {
      this.updateDeath(dt);
    }

    this.updateMovement(dt);
    this.updateStamina(dt);
    this.updateFootsteps();
    this.updateHealth(dt);
    this.updateExposure();
    this.refreshDerived();
  }

  frameUpdate(dt: number, alpha: number, elapsed: number): void {
    const aspect = this.ctx.viewportWidth / Math.max(1, this.ctx.viewportHeight);
    if (Math.abs(this.camera.aspect - aspect) > 1e-4) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }

    const yaw = wrapAngle(this.prevYaw + angleDelta(this.prevYaw, this._yaw) * alpha);
    const pitch = lerp(this.prevPitch, this._pitch, alpha);
    const leanValue = lerp(this.prevLean, this.leanNow, alpha);
    const eyeHeight = lerp(this.prevEyeHeight, this.eyeHeightNow, alpha);
    const tilt = lerp(this.prevDeathTilt, this.deathTilt, alpha);

    _right.set(Math.cos(yaw), 0, -Math.sin(yaw));

    // Base eye position, interpolated between the last two fixed states.
    this.camera.position.lerpVectors(this.prevPosition, this.position, alpha);
    this.camera.position.y += eyeHeight - Math.abs(leanValue) * 0.06;
    this.camera.position.addScaledVector(_right, leanValue * PLAYER.leanOffset);

    // ---- procedural motion -------------------------------------------------
    const settings = this.ctx.settings;
    const motionScale = settings.reducedMotion ? REDUCED_MOTION_SCALE : 1;
    const opticT = this.opticProgress();
    const moveT = clamp01(this.horizontalSpeed / STANCES[Stance.Stand].walkSpeed);
    const bobScale = BOB_STANCE_SCALE[this.stanceCurrent];
    const walkAmp = moveT * motionScale * bobScale * (1 - 0.88 * opticT) * (this._alive ? 1 : 0);
    const restAmp = (1 - moveT) * motionScale * (1 - opticT) * (this._alive ? 1 : 0);

    let bobY = 0;
    let bobX = 0;
    let bobRoll = 0;
    let bobPitch = 0;

    if (walkAmp > 1e-3) {
      const stride = PLAYER.strideLength * STRIDE_SCALE[this.stanceCurrent];
      const travelled = lerp(this.prevBobDistance, this.bobDistance, alpha);
      const phase = (travelled / stride) * Math.PI;
      // Asymmetric warp: the body drops faster than it rises. This is what
      // keeps the walk from reading as a sine wave.
      const warped = phase + 0.24 * Math.sin(2 * phase);
      bobY = -BOB_VERTICAL * walkAmp * (0.5 + 0.5 * Math.cos(2 * warped));
      // Half-frequency lateral sway against the double-frequency bounce gives
      // the small figure-of-eight a loaded walk actually traces.
      bobX = BOB_LATERAL * walkAmp * Math.sin(phase);
      bobRoll = -BOB_ROLL * walkAmp * Math.sin(phase - 0.35);
      bobPitch = BOB_PITCH * walkAmp * Math.cos(2 * warped);
    }

    if (restAmp > 1e-3) {
      const bp = (elapsed * Math.PI * 2) / BREATH_PERIOD;
      const swell = Math.sin(bp) * (1 + 0.16 * Math.sin(bp * 2.31));
      bobY += BREATH_VERTICAL * restAmp * swell;
      bobX += BREATH_LATERAL * restAmp * Math.sin(bp * 0.5 + 0.9);
      bobPitch += BREATH_PITCH * restAmp * Math.sin(bp + 0.6);
    }

    // Footfall impulse and landing dip are impulses, not oscillators.
    const stepDt = Math.min(dt, 1 / 30);
    this.footKick = damp(this.footKick, 0, 0.055, stepDt);
    this.dipVelocity += (-this.dip * DIP_STIFFNESS - this.dipVelocity * DIP_DAMPING) * stepDt;
    this.dip += this.dipVelocity * stepDt;
    if (Math.abs(this.dip) < 1e-5 && Math.abs(this.dipVelocity) < 1e-4) {
      this.dip = 0;
      this.dipVelocity = 0;
    }

    const impulse = this.footKick * motionScale * (1 - opticT);
    bobY -= FOOTFALL_DIP * impulse;
    bobPitch -= BOB_PITCH * 0.9 * impulse;
    bobY += this.dip * DIP_SCALE * motionScale;

    this.camera.position.y += bobY;
    this.camera.position.addScaledVector(_right, bobX);

    // ---- orientation -------------------------------------------------------
    // The optic is bolted to the barrel, so ANY angular disturbance of the
    // rifle — sway, recoil kick, the residual that does not spring back — moves
    // the sight picture and the bore together. Adding the weapon's aim offset
    // here is what makes that true: the camera axis and IWeapon.boreDirection
    // become the same ray, so the reticle cannot point anywhere the round will
    // not go.
    //
    // Without it the bore was disturbed while the view held perfectly still.
    // Measured: after one shot the bore settled 1.76 mrad above the reticle and
    // the camera never moved — 0.76 m of unseen, uncorrectable error at 434 m,
    // accumulating with every shot. Rounds two onward walked 100 m long and the
    // player had no way to know why.
    // Interpolated across the fixed step with alpha, exactly like position,
    // yaw and pitch above. Read raw, these were the only term in the camera
    // that advanced in whole 120 Hz quanta while everything around them moved
    // smoothly — 0, 1 or 2 steps of sway per rendered frame depending on where
    // the accumulator happened to land. That is the jitter, and the scope
    // multiplies it because these are true bore angles, not divided by zoom.
    const weapon = this.ctx.weapon;
    const aimPitch = lerp(weapon?.prevAimOffsetPitch ?? 0, weapon?.aimOffsetPitch ?? 0, alpha);
    const aimYaw = lerp(weapon?.prevAimOffsetYaw ?? 0, weapon?.aimOffsetYaw ?? 0, alpha);

    const roll = -leanValue * PLAYER.leanAngle + bobRoll + tilt * 0.9;
    _euler.set(
      clamp(pitch + bobPitch - tilt * 0.55 + aimPitch, -PITCH_LIMIT, PITCH_LIMIT),
      yaw + aimYaw,
      roll,
      'YXZ',
    );
    this.camera.quaternion.setFromEuler(_euler);

    // ---- field of view -----------------------------------------------------
    const optics = this.ctx.recon as Partial<IReconOptics> | undefined;
    const opticFov = optics?.opticFov ?? null;
    const targetFov = opticFov ?? this.ctx.weapon?.cameraFov ?? settings.fieldOfView;
    // The weapon and the binoculars already smooth their own transitions; this
    // is only a guard against a hard cut when a system swaps ownership.
    this.smoothedFov = damp(this.smoothedFov, targetFov, 0.02, stepDt);
    if (Math.abs(this.camera.fov - this.smoothedFov) > 1e-3) {
      this.camera.fov = this.smoothedFov;
      this.camera.updateProjectionMatrix();
    }
  }

  dispose(): void {
    // The camera owns no GPU resources; nothing to release.
  }

  // -------------------------------------------------------------------------
  // Damage / lifecycle
  // -------------------------------------------------------------------------

  applyDamage(amount: number, fromDirection: THREE.Vector3, range: number): void {
    if (!this._alive || amount <= 0) return;
    this._health = Math.max(0, this._health - amount);
    this.timeSinceDamage = 0;
    this.regenAnnounced = false;

    _damageDir.copy(fromDirection);
    if (_damageDir.lengthSq() < 1e-8) _damageDir.copy(this._forward).negate();
    _damageDir.normalize();

    this.ctx.bus.emit('player.damaged', {
      amount,
      remaining: this._health,
      fromDirection: _damageDir.clone(),
      range,
    });

    if (this._health <= 0) this.kill();
  }

  teleport(position: THREE.Vector3, yaw: number, pitch: number): void {
    this.position.copy(position);
    this.velocity.set(0, 0, 0);
    this._yaw = wrapAngle(yaw);
    this._pitch = clamp(pitch, -PITCH_LIMIT, PITCH_LIMIT);
    this.leanNow = 0;
    this.leanTargetValue = 0;
    this.strideAccum = 0;
    this.bobDistance = 0;
    this.horizontalSpeed = 0;
    this.footKick = 0;
    this.dip = 0;
    this.dipVelocity = 0;
    this.snapshotForInterpolation();
    this.refreshDerived();
  }

  reset(): void {
    this.spawnStancePending = true;
    this.setStanceImmediate(this.spawnStance);
    this._health = PLAYER.maxHealth;
    this._alive = true;
    this.timeSinceDamage = PLAYER.regenDelay;
    this.regenAnnounced = false;
    this.staminaSeconds = PLAYER.staminaMax;
    this._sprinting = false;
    this.sprintPenaltyTimer = 0;
    this.deathTilt = 0;
    this.prevDeathTilt = 0;
    this._exposure = 1;
    this._grounded = true;
    this.smoothedFov = this.ctx.settings.fieldOfView;
    // The stance the next fixed step resolves comes from the INPUT latch, not
    // from whatever setStanceImmediate() just wrote — so clearing the latch
    // here would stand the player straight back up on the first step and quietly
    // undo spawnStance. Seed the latch to match instead.
    this.input.setCrouchActive(this.spawnStance === Stance.Crouch);
    this.input.setAdsActive(false);

    const world = this.ctx.world;
    const x = PLAYER_START[0];
    const z = PLAYER_START[2];
    const y = world ? world.terrain.heightAt(x, z) : PLAYER_START[1];
    _tmp.set(x, y, z);
    this.teleport(_tmp, PLAYER_START_YAW, 0);
  }

  // -------------------------------------------------------------------------
  // Fixed-step internals
  // -------------------------------------------------------------------------

  private snapshotForInterpolation(): void {
    this.prevPosition.copy(this.position);
    this.prevEyeHeight = this.eyeHeightNow;
    this.prevYaw = this._yaw;
    this.prevPitch = this._pitch;
    this.prevLean = this.leanNow;
    this.prevBobDistance = this.bobDistance;
    this.prevDeathTilt = this.deathTilt;
  }

  private updateLook(_dt: number): void {
    const weaponScale = this.ctx.weapon?.sensitivityScale ?? 1;
    const optics = this.ctx.recon as Partial<IReconOptics> | undefined;
    const opticScale = optics?.opticSensitivityScale ?? 1;
    const scale = weaponScale * opticScale;
    if (this.input.lookYaw !== 0) this._yaw = wrapAngle(this._yaw + this.input.lookYaw * scale);
    if (this.input.lookPitch !== 0) {
      this._pitch = clamp(this._pitch + this.input.lookPitch * scale, -PITCH_LIMIT, PITCH_LIMIT);
    }
  }

  private updateStance(dt: number): void {
    const input = this.input;
    let desired = this.stanceCurrent;

    // Re-assert the spawn stance on the first step after a reset. reset() sets
    // both the stance and the input latch, but the mission director resets the
    // input AFTER the player, which clears the latch — and an unlatched crouch
    // auto-stands on the next step, silently undoing spawnStance. Doing it here
    // makes the spawn stance independent of teardown ordering.
    if (this.spawnStancePending) {
      this.spawnStancePending = false;
      input.setCrouchActive(this.spawnStance === Stance.Crouch);
      this.setStanceImmediate(this.spawnStance);
      desired = this.spawnStance;
    } else if (input.pressed(Action.Prone)) {
      desired = Stance.Prone;
    } else if (input.pressed(Action.Stand)) {
      desired = Stance.Stand;
    } else if (input.crouchActive) {
      // Holding crouch must not veto going prone; only a fresh crouch press
      // pulls the player back up off the ground.
      if (this.stanceCurrent !== Stance.Prone || input.pressed(Action.Crouch)) {
        desired = Stance.Crouch;
      }
    } else if (this.stanceCurrent === Stance.Crouch && input.gameplayEnabled) {
      // Only stand back up if the player actually let go of crouch. While
      // gameplay input is disabled — pointer lock not yet taken, paused, or the
      // briefing still up — `crouchActive` reads false for every stance, and
      // without this guard the player silently stands up on the first step and
      // walks into a sentry's field of view before ever touching the mouse.
      desired = Stance.Stand;
    }

    if (desired !== this.stanceCurrent && this.canEnter(desired)) {
      this.beginTransition(desired);
      if (desired !== Stance.Crouch) input.setCrouchActive(false);
      else input.setCrouchActive(true);
    }

    if (this.stanceT < 1) {
      this.stanceT = Math.min(1, this.stanceT + dt / Math.max(this.stanceDuration, 1e-4));
      const s = smootherstep(0, 1, this.stanceT);
      const target = STANCES[this.stanceCurrent];
      this.eyeHeightNow = lerp(this.blendFromEye, target.eyeHeight, s);
      this.colliderHeightNow = lerp(this.blendFromCollider, target.colliderHeight, s);
    }
  }

  private beginTransition(next: Stance): void {
    const from = this.stanceCurrent;
    this.blendFromEye = this.eyeHeightNow;
    this.blendFromCollider = this.colliderHeightNow;
    this.stanceCurrent = next;
    this.stanceT = 0;
    this.stanceDuration = STANCES[next].transitionTime;
    this.ctx.bus.emit('player.stanceChanged', { from, to: next });

    // Kit and webbing rustle. Quiet, but a guard at eight metres will hear it.
    _noisePos.copy(this.position);
    this.ctx.bus.emit('noise.emitted', {
      position: _noisePos.clone(),
      kind: NoiseKind.Footstep,
      radius: STANCE_NOISE_RADIUS * STANCES[next].noiseScale,
      intensity: 0.22,
    });
  }

  private setStanceImmediate(stance: Stance): void {
    this.stanceCurrent = stance;
    this.stanceT = 1;
    this.stanceDuration = STANCES[stance].transitionTime;
    this.eyeHeightNow = STANCES[stance].eyeHeight;
    this.colliderHeightNow = STANCES[stance].colliderHeight;
    this.blendFromEye = this.eyeHeightNow;
    this.blendFromCollider = this.colliderHeightNow;
    this.prevEyeHeight = this.eyeHeightNow;
  }

  /** Blocks a stance change that physically will not fit. */
  private canEnter(stance: Stance): boolean {
    if (stance === Stance.Prone) {
      return this._grounded && this.hasProneRoom();
    }
    const targetHeight = STANCES[stance].colliderHeight;
    if (targetHeight <= this.colliderHeightNow + 1e-3) return true;
    return this.hasHeadroom(targetHeight);
  }

  private hasHeadroom(targetHeight: number): boolean {
    const world = this.ctx.world;
    if (!world) return true;
    const collision = world.collision;
    const r = PLAYER.radius * 0.72;
    const baseY = this.position.y + Math.min(0.3, this.colliderHeightNow * 0.5);
    const topY = this.position.y + targetHeight + 0.05;
    for (let i = 0; i < 5; i++) {
      const ox = i === 1 ? r : i === 2 ? -r : 0;
      const oz = i === 3 ? r : i === 4 ? -r : 0;
      _probeA.set(this.position.x + ox, baseY, this.position.z + oz);
      _probeB.set(this.position.x + ox, topY, this.position.z + oz);
      if (!collision.hasLineOfSight(_probeA, _probeB)) return false;
    }
    return true;
  }

  private hasProneRoom(): boolean {
    const world = this.ctx.world;
    if (!world) return true;
    const collision = world.collision;
    const y = this.position.y + STANCES[Stance.Prone].colliderHeight * 0.6;
    const fx = -Math.sin(this._yaw);
    const fz = -Math.cos(this._yaw);
    _probeA.set(this.position.x, y, this.position.z);
    _probeB.set(this.position.x + fx * 1.05, y, this.position.z + fz * 1.05);
    if (!collision.hasLineOfSight(_probeA, _probeB)) return false;
    _probeB.set(this.position.x - fx * 0.6, y, this.position.z - fz * 0.6);
    return collision.hasLineOfSight(_probeA, _probeB);
  }

  private updateLean(dt: number): void {
    const input = this.input;
    let target = input.axis(Action.LeanLeft, Action.LeanRight);
    if (this._sprinting || this.stanceCurrent === Stance.Prone) target = 0;

    if (target !== 0) {
      // A short capsule cast stops the player leaning their head through a wall.
      target *= this.leanClearance(Math.sign(target));
    }
    this.leanTargetValue = target;

    // leanTime is the time to reach full deflection; convert to a half-life so
    // the approach stays frame-rate independent.
    const halfLife = Math.max(PLAYER.leanTime, 1e-3) * 0.34;
    this.leanNow = damp(this.leanNow, this.leanTargetValue, halfLife, dt);
    if (Math.abs(this.leanNow - this.leanTargetValue) < 1e-4) this.leanNow = this.leanTargetValue;
  }

  private leanClearance(sign: number): number {
    const world = this.ctx.world;
    if (!world) return 1;
    const collision = world.collision;
    const rx = Math.cos(this._yaw) * sign;
    const rz = -Math.sin(this._yaw) * sign;
    const y = this.position.y + this.eyeHeightNow;
    _probeA.set(this.position.x, y, this.position.z);
    const full = PLAYER.leanOffset + PLAYER.radius * 0.55;
    _probeB.set(this.position.x + rx * full, y, this.position.z + rz * full);
    if (collision.hasLineOfSight(_probeA, _probeB)) return 1;
    _probeB.set(this.position.x + rx * full * 0.5, y, this.position.z + rz * full * 0.5);
    if (collision.hasLineOfSight(_probeA, _probeB)) return 0.45;
    return 0;
  }

  private updateMovement(dt: number): void {
    const world = this.ctx.world;
    const input = this.input;
    const alive = this._alive;

    // ---- wish direction ----------------------------------------------------
    let localX = 0;
    let localZ = 0;
    if (alive) {
      localX = input.axis(Action.MoveLeft, Action.MoveRight);
      localZ = input.axis(Action.MoveBack, Action.MoveForward);
    }
    const wishLenSq = localX * localX + localZ * localZ;
    if (wishLenSq > 1) {
      const inv = 1 / Math.sqrt(wishLenSq);
      localX *= inv;
      localZ *= inv;
    }
    const wishLen = Math.sqrt(localX * localX + localZ * localZ);

    // ---- sprint decision ---------------------------------------------------
    const scoped = (this.ctx.weapon?.snapshot.adsProgress ?? 0) > 0.05;
    const wantsSprint =
      alive &&
      input.held(Action.Sprint) &&
      !scoped &&
      this.stanceCurrent === Stance.Stand &&
      this.stanceT >= 1 &&
      this._grounded &&
      localZ > 0.5 &&
      this.staminaSeconds > 0.05;
    if (this._sprinting && !wantsSprint) {
      this.sprintPenaltyTimer = PLAYER.sprintRecoverySeconds;
    }
    this._sprinting = wantsSprint;

    // ---- target speed ------------------------------------------------------
    const profile = STANCES[this.stanceCurrent];
    let maxSpeed = this._sprinting ? profile.sprintSpeed : profile.walkSpeed;
    if (localZ < -0.05) maxSpeed *= BACKWARD_SCALE;
    else if (Math.abs(localX) > Math.abs(localZ)) maxSpeed *= STRAFE_SCALE;
    if (this.stanceT < 1) {
      maxSpeed *= lerp(TRANSITION_SPEED_FLOOR, 1, smootherstep(0, 1, this.stanceT));
    }
    // A wounded operator moves worse.
    maxSpeed *= lerp(0.66, 1, clamp01(this._health / PLAYER.maxHealth));

    _forward.set(-Math.sin(this._yaw), 0, -Math.cos(this._yaw));
    _right.set(Math.cos(this._yaw), 0, -Math.sin(this._yaw));
    _wish.set(0, 0, 0);
    _wish.addScaledVector(_forward, localZ);
    _wish.addScaledVector(_right, localX);
    if (wishLen > 1e-4) _wish.multiplyScalar(1 / wishLen);

    // ---- slope -------------------------------------------------------------
    const slopeAngle = Math.acos(clamp(this.groundNormalNow.y, -1, 1));
    const tooSteep = slopeAngle > PLAYER.maxSlope;

    // ---- horizontal integration -------------------------------------------
    const targetVx = wishLen > 1e-4 ? _wish.x * maxSpeed * wishLen : 0;
    const targetVz = wishLen > 1e-4 ? _wish.z * maxSpeed * wishLen : 0;
    let rate: number;
    if (!this._grounded) {
      rate = wishLen > 1e-4 ? PLAYER.acceleration * PLAYER.airControl : 0;
    } else if (tooSteep) {
      rate = PLAYER.friction * 0.3;
    } else {
      rate = wishLen > 1e-4 ? PLAYER.acceleration : PLAYER.friction;
    }

    if (rate > 0) {
      const dx = (this._grounded && tooSteep ? 0 : targetVx) - this.velocity.x;
      const dz = (this._grounded && tooSteep ? 0 : targetVz) - this.velocity.z;
      const len = Math.hypot(dx, dz);
      const step = rate * dt;
      if (len <= step || len < 1e-6) {
        this.velocity.x += dx;
        this.velocity.z += dz;
      } else {
        const k = step / len;
        this.velocity.x += dx * k;
        this.velocity.z += dz * k;
      }
    }

    // ---- vertical ----------------------------------------------------------
    if (this._grounded && !tooSteep) {
      this.velocity.y = -GROUND_STICK;
    } else {
      this.velocity.y -= GRAVITY * dt;
      if (tooSteep && this._grounded) {
        // Slide down the face rather than standing on it.
        const n = this.groundNormalNow;
        const slideScale = GRAVITY * dt * (1 - n.y);
        this.velocity.x += n.x * slideScale;
        this.velocity.z += n.z * slideScale;
      }
      if (this.velocity.y < -TERMINAL_VELOCITY) this.velocity.y = -TERMINAL_VELOCITY;
    }

    if (!world) {
      // No collision world yet (boot ordering) — hold position rather than fall.
      this.horizontalSpeed = 0;
      return;
    }

    // ---- resolve -----------------------------------------------------------
    _before.copy(this.position);
    _delta.copy(this.velocity).multiplyScalar(dt);
    const wasGrounded = this._grounded;
    const result: CapsuleSweepResult = world.collision.moveCapsule(
      this.position,
      _delta,
      PLAYER.radius,
      this.colliderHeightNow,
      this.stanceCurrent === Stance.Prone ? PLAYER.stepHeight * 0.4 : PLAYER.stepHeight,
      this.sweep,
    );

    this.position.copy(result.position);
    this._grounded = result.grounded;
    this.groundNormalNow.copy(result.groundNormal);
    if (this.groundNormalNow.lengthSq() < 1e-6) this.groundNormalNow.set(0, 1, 0);
    this.groundSurfaceNow = result.groundSurface;

    // Keep the player inside the mission area.
    this.position.x = clamp(this.position.x, PLAYABLE_BOUNDS.minX, PLAYABLE_BOUNDS.maxX);
    this.position.z = clamp(this.position.z, PLAYABLE_BOUNDS.minZ, PLAYABLE_BOUNDS.maxZ);

    // Reconcile velocity with what actually happened, so running into a wall
    // does not leave stored momentum that fires the player sideways later.
    const actualDx = this.position.x - _before.x;
    const actualDz = this.position.z - _before.z;
    if (result.hitWall) {
      this.velocity.x = actualDx / dt;
      this.velocity.z = actualDz / dt;
    }

    const travelled = Math.hypot(actualDx, actualDz);
    this.horizontalSpeed = travelled / dt;
    if (this._grounded && travelled > 1e-5) {
      this.strideAccum += travelled;
      this.bobDistance += travelled;
    }

    if (this._grounded) {
      if (!wasGrounded) this.onLanded(result.landingSpeed);
      if (this.velocity.y < 0) this.velocity.y = 0;
    }
  }

  private onLanded(landingSpeed: number): void {
    const impact = Math.max(0, landingSpeed);
    _noisePos.copy(this.position);
    this.ctx.bus.emit('player.landed', {
      position: _noisePos.clone(),
      surface: this.groundSurfaceNow,
      impact,
    });

    if (impact > 1.5) {
      const loudness = clamp01(impact / 10);
      this.ctx.bus.emit('noise.emitted', {
        position: _noisePos.clone(),
        kind: NoiseKind.Footstep,
        radius: FOOTSTEP_BASE_RADIUS * (0.6 + loudness) * STANCES[this.stanceCurrent].noiseScale,
        intensity: 0.3 + 0.5 * loudness,
      });
      // Presentation impulse; consumed in frameUpdate.
      this.dipVelocity -= clamp01(impact / 11) * 4.2;
    }

    if (impact > PLAYER.fallDamageSpeed) {
      const damage = (impact - PLAYER.fallDamageSpeed) * PLAYER.fallDamageScale;
      _tmp.set(0, -1, 0);
      this.applyDamage(damage, _tmp, 0);
    }
  }

  private updateStamina(dt: number): void {
    if (this._sprinting) {
      this.staminaSeconds = Math.max(0, this.staminaSeconds - PLAYER.staminaDrain * dt);
      this.sprintPenaltyTimer = PLAYER.sprintRecoverySeconds;
    } else {
      this.staminaSeconds = Math.min(PLAYER.staminaMax, this.staminaSeconds + PLAYER.staminaRecover * dt);
      this.sprintPenaltyTimer = Math.max(0, this.sprintPenaltyTimer - dt);
    }
  }

  private updateFootsteps(): void {
    if (!this._alive || !this._grounded) return;
    const stride = PLAYER.strideLength * STRIDE_SCALE[this.stanceCurrent] * (this._sprinting ? 1.4 : 1);
    if (this.strideAccum < stride) return;
    this.strideAccum -= stride;
    if (this.horizontalSpeed < 0.25) {
      this.strideAccum = 0;
      return;
    }

    const world = this.ctx.world;
    const surface = world
      ? world.terrain.surfaceAt(this.position.x, this.position.z)
      : this.groundSurfaceNow;

    _noisePos.copy(this.position);
    const speed = this.horizontalSpeed;
    this.ctx.bus.emit('player.footstep', {
      position: _noisePos.clone(),
      surface,
      speed,
    });

    // Hearing radius: stance is the dominant term, then how hard you are
    // moving, then what you are moving on. Sprinting across gravel is loud
    // enough to bring a patrol straight to you, and that is the point.
    const stanceNoise = STANCES[this.stanceCurrent].noiseScale;
    const effort = clamp(speed / STANCES[Stance.Stand].walkSpeed, 0.35, 2.1);
    const surfaceNoise = SURFACE_NOISE[surface] ?? 1;
    const radius = FOOTSTEP_BASE_RADIUS * stanceNoise * effort * surfaceNoise;
    this.ctx.bus.emit('noise.emitted', {
      position: _noisePos.clone(),
      kind: NoiseKind.Footstep,
      radius,
      intensity: clamp01(stanceNoise * effort * surfaceNoise * 0.55),
    });

    this.footKick = 1;
  }

  private updateHealth(dt: number): void {
    if (!this._alive) return;
    this.timeSinceDamage += dt;
    if (this.timeSinceDamage < PLAYER.regenDelay) return;
    const ceiling = PLAYER.maxHealth * PLAYER.regenCeiling;
    if (this._health >= ceiling) return;
    if (!this.regenAnnounced) {
      this.regenAnnounced = true;
      this.ctx.bus.emit('player.healthRegenerating', { remaining: this._health });
    }
    this._health = Math.min(ceiling, this._health + PLAYER.regenRate * dt);
  }

  private updateDeath(dt: number): void {
    this.deathTilt = damp(this.deathTilt, rad(26), 0.42, dt);
    this.eyeHeightNow = damp(this.eyeHeightNow, 0.26, 0.5, dt);
    this._pitch = damp(this._pitch, rad(-9), 0.55, dt);
    this.leanNow = damp(this.leanNow, 0, 0.3, dt);
  }

  private kill(): void {
    if (!this._alive) return;
    this._alive = false;
    this._sprinting = false;
    this.leanTargetValue = 0;
    this.input.clearHeld();
    this.ctx.bus.emit('player.killed', { cause: FailureCause.PlayerKilled });
  }

  private updateExposure(): void {
    const world = this.ctx.world;
    const profile = STANCES[this.stanceCurrent];

    // Blend the stance term through the transition so dropping prone pays off
    // progressively rather than the instant the key is pressed.
    let stanceExposure = profile.exposure;
    if (this.stanceT < 1) {
      const s = smootherstep(0, 1, this.stanceT);
      const fromExposure = clamp01(this.blendFromEye / STANCES[Stance.Stand].eyeHeight);
      stanceExposure = lerp(fromExposure, profile.exposure, s);
    }

    const moveT = clamp01(this.horizontalSpeed / STANCES[Stance.Stand].walkSpeed);
    let e = stanceExposure * (0.74 + 0.26 * moveT) + moveT * 0.16;
    if (this._sprinting) e += 0.2;
    e += Math.abs(this.leanNow) * 0.11;

    if (world) {
      const shade = clamp01(world.shadeAt(this._eye));
      e *= 1 - 0.55 * shade;

      // Prone behind a crest: if the ground a couple of metres downrange is at
      // or above the eye, only the top of the head is showing.
      if (this.stanceCurrent === Stance.Prone && this.stanceT > 0.5) {
        const fx = -Math.sin(this._yaw);
        const fz = -Math.cos(this._yaw);
        const crest = world.terrain.heightAt(
          this.position.x + fx * 2.4,
          this.position.z + fz * 2.4,
        );
        if (crest > this._eye.y - 0.08) e *= 0.34;
        else if (crest > this._eye.y - 0.4) e *= 0.62;
      }
    }

    this._exposure = clamp01(e);
  }

  private refreshDerived(): void {
    const cp = Math.cos(this._pitch);
    this._forward.set(-Math.sin(this._yaw) * cp, Math.sin(this._pitch), -Math.cos(this._yaw) * cp);
    this._eye.copy(this.position);
    this._eye.y += this.eyeHeightNow;
    if (this.leanNow !== 0) {
      this._eye.x += Math.cos(this._yaw) * this.leanNow * PLAYER.leanOffset;
      this._eye.z += -Math.sin(this._yaw) * this.leanNow * PLAYER.leanOffset;
    }
  }

  /** 0..1 how much of the screen an optic currently occupies. */
  private opticProgress(): number {
    const ads = this.ctx.weapon?.snapshot.adsProgress ?? 0;
    const optics = this.ctx.recon as Partial<IReconOptics> | undefined;
    const binos = optics?.opticProgress ?? 0;
    return clamp01(Math.max(ads, binos));
  }
}
