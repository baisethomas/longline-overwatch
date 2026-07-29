/**
 * ============================================================================
 * THE RIFLE — "LONGLINE" MODEL 7 PRECISION BOLT ACTION
 * ============================================================================
 *
 * An original design: a magnum-class match rifle built on an angular extruded
 * aluminium chassis. Folding skeleton stock, adjustable cheek riser, thick
 * fluted barrel, quick-detach suppressor, oversized round-knob bolt handle,
 * five-round detachable box magazine, bipod folded under the fore-end, exposed
 * top rail and a large-objective first-focal-plane optic with capped elevation
 * and windage turrets. It resembles nothing in particular and everything in
 * general, which is the point.
 *
 * This file is the SIMULATION. It owns:
 *   - the weapon state machine and its timings,
 *   - the magazine and the chambered round,
 *   - ADS, magnification and zero,
 *   - breath, sway and recoil, which together decide where the bore points,
 *   - the shot itself: the event, the noise, the flash request.
 *
 * The MODEL and its animation live in weapon/viewmodel.ts; the reticle and the
 * optical overlay live in weapon/scope.ts. This file owns instances of both and
 * drives them, so the integrator wires up exactly one system.
 *
 * ---------------------------------------------------------------------------
 * WHERE THE BORE POINTS
 * ---------------------------------------------------------------------------
 * Sway and recoil are ANGULAR OFFSETS ON THE BORE, not a decoration drawn over
 * a fixed crosshair. The reticle in scope.ts is drawn at the bore's projected
 * screen position, so what the player sees and what the rifle is actually
 * pointing at are the same number by construction. A round fired while the
 * reticle sits two mils left of centre goes two mils left, every time.
 *
 * The recoil impulse is applied AFTER the shot is resolved: the projectile
 * leaves on the sight picture the player had when the trigger broke, and the
 * kick is the consequence, not the cause.
 * ---------------------------------------------------------------------------
 */
import * as THREE from 'three';

import type { GameContext } from '../core/context';
import { NoiseKind } from '../core/events';
import {
  CARTRIDGE,
  DEFAULT_MAGNIFICATION_INDEX,
  DEFAULT_ZERO_INDEX,
  MAGNIFICATIONS,
  RIFLE,
  STANCES,
  ZERO_DISTANCES,
} from '../core/constants';
import { Rng } from '../core/rng';
import {
  SightState,
  Stance,
  WeaponState,
  type System,
  type WeaponSnapshot,
} from '../core/types';
import { clamp, clamp01, damp, deg, lerp, rad, smootherstep } from '../core/units';
import type { IWeapon } from '../core/ports';
import type { MaterialLibrary } from '../materials/library';
import { Action, type InputManager } from '../player/input';
import { computeDropTable, solveZeroAngle, type DropTableEntry } from './ballistics';
import { RifleViewModel } from './viewmodel';
import { ScopeOverlay } from './scope';

// ---------------------------------------------------------------------------
// Timing tables — the animation beats. viewmodel.ts reads these so every
// sub-movement of the bolt lands on the frame its sound plays.
// ---------------------------------------------------------------------------

/** Normalised beats within RIFLE.boltCycleSeconds. */
export const BOLT_BEATS = {
  /** Hand leaves the grip, handle rotates up out of the locking lug. */
  handleUp: 0.07,
  /** Handle is up; the rearward stroke starts. */
  drawBack: 0.2,
  /** Extractor clears the chamber and the case flies. */
  eject: 0.37,
  /** Bolt is fully rearward; the forward stroke starts. */
  forward: 0.58,
  /** The next round strips off the magazine and enters the chamber. */
  chamber: 0.75,
  /** Handle rotates down and locks; hand returns to the grip. */
  handleDown: 0.88,
} as const;

/** Normalised beats within RIFLE.tacticalReloadSeconds. */
export const RELOAD_TACTICAL_BEATS = {
  release: 0.13,
  magClear: 0.3,
  magPresent: 0.58,
  magSeat: 0.8,
} as const;

/** Normalised beats within RIFLE.emptyReloadSeconds. */
export const RELOAD_EMPTY_BEATS = {
  release: 0.1,
  magClear: 0.23,
  magPresent: 0.46,
  magSeat: 0.64,
  boltBack: 0.78,
  boltForward: 0.9,
} as const;

/** Seconds the trigger break occupies before the bolt cycle takes over. */
const FIRING_SECONDS = 0.05;

/**
 * Half-life of the residual recoil displacement — the fraction of the kick
 * RIFLE.recoilAutoRecover does NOT return.
 *
 * A truly permanent offset would be correct only if the weapon could rotate the
 * player's look angles, which it cannot: PlayerController owns yaw and pitch and
 * exposes no hook to add to them (see the integrator notes). Left uncorrected,
 * a per-shot permanent offset would accumulate without bound over a magazine.
 * So it persists across the whole bolt cycle — the player genuinely has to
 * re-lay the rifle before the next shot — and then bleeds away rather than
 * stacking. `aimOffsetPitch`/`aimOffsetYaw` are public so that a controller
 * which ever grows a look-injection hook can consume them directly.
 */
const RESIDUAL_HALF_LIFE = 1.85;
/** Ceiling on accumulated residual, as a multiple of one shot's residual. */
const RESIDUAL_STACK_LIMIT = 2.6;

/** Extra sway multiplier at the hip — an unshouldered magnum is not a weapon. */
const HIP_SWAY_SCALE = 2.4;
/** Sway multiplier at the peak of the bolt-cycle disturbance. */
const BOLT_SWAY_SCALE = 3.6;
/** Lateral muzzle offset from the sight line at the hip, metres. */
const HIP_MUZZLE_LATERAL = 0.11;
/** Lateral muzzle offset when shouldered — the optic sits over the bore. */
const ADS_MUZZLE_LATERAL = 0.012;

/** Speed above which movement fully spoils the hold, m/s. */
const SWAY_MOVE_REFERENCE = 2.35;
/** Sway multiplier at that speed. */
const SWAY_MOVE_SCALE = 3.1;

// Module-scope scratch. Nothing below allocates per step or per frame.
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _quat = new THREE.Quaternion();
const _bore = new THREE.Vector3(0, 0, -1);
const _right = new THREE.Vector3(1, 0, 0);
const _up = new THREE.Vector3(0, 1, 0);
const _tmp = new THREE.Vector3();
const _noisePos = new THREE.Vector3();
const _eventOrigin = new THREE.Vector3();
const _eventDir = new THREE.Vector3();

/**
 * Readables PlayerController publishes beyond IPlayer. Read structurally so
 * neither file imports the other's implementation.
 */
interface PlayerAimReadables {
  readonly aimPenalty: number;
  readonly leanLateral: number;
  readonly leanRoll: number;
  readonly eyeHeight: number;
}

/** Mutable mirror of WeaponSnapshot, updated in place — never reallocated. */
interface MutableSnapshot {
  state: WeaponState;
  sight: SightState;
  adsProgress: number;
  roundsInMagazine: number;
  magazineCapacity: number;
  roundsInReserve: number;
  chambered: boolean;
  suppressed: boolean;
  magnification: number;
  zeroDistance: number;
  breath: number;
  holdingBreath: boolean;
  breathExhausted: boolean;
  swayIntensity: number;
}

export interface RifleOptions {
  /**
   * Build and drive the first-person model and the scope overlay. Set false for
   * headless tests or a spectator build. Defaults to true.
   */
  readonly presentation?: boolean;
  /**
   * Apply the zero elevation to the emitted shot direction here, in the weapon.
   *
   * DEFAULT FALSE, and that default is the safe one: Ballistics ships with
   * `applyZeroToPlayerShots = true` and elevates player shots itself from
   * `ctx.weapon.snapshot.zeroDistance`, which this system publishes. Setting
   * this true without ALSO setting `ballistics.applyZeroToPlayerShots = false`
   * applies the zero twice and every round flies high.
   */
  readonly applyZeroElevation?: boolean;
  /**
   * Let the view model draw the muzzle flash, its light and the smoke. Defaults
   * true, because nothing else draws them today. Set FALSE once an IFx
   * implementation renders its own from 'shot.fired', or every shot flashes
   * twice.
   */
  readonly muzzleFlash?: boolean;
  /** Element the scope overlay attaches to. Defaults to the canvas's parent. */
  readonly overlayHost?: HTMLElement;
}

export class RifleSystem implements IWeapon, System {
  readonly name = 'weapon';

  readonly viewModel: RifleViewModel | null;
  readonly scope: ScopeOverlay | null;

  private readonly ctx: GameContext;
  private readonly input: InputManager;
  private readonly rng = new Rng(0x51f3a2c7);
  private readonly applyZero: boolean;

  // -- world-space outputs ---------------------------------------------------
  private readonly _muzzle = new THREE.Vector3();
  private readonly _boreDirection = new THREE.Vector3(0, 0, -1);
  private readonly _boreWithZero = new THREE.Vector3(0, 0, -1);
  private readonly _boreRight = new THREE.Vector3(1, 0, 0);
  private readonly _boreUp = new THREE.Vector3(0, 1, 0);

  // -- state machine ---------------------------------------------------------
  private _state: WeaponState = WeaponState.Idle;
  private stateTimer = 0;
  private stateDuration = 0;
  private phase = 0;
  private previousPhase = 0;

  // -- ammunition ------------------------------------------------------------
  private rounds: number = RIFLE.magazineCapacity;
  private reserve: number = RIFLE.startingReserve;
  private _chambered = true;
  private pendingEmptyReload = false;

  // -- optics ----------------------------------------------------------------
  private adsRaw = 0;
  private _adsProgress = 0;
  private magIndex: number = DEFAULT_MAGNIFICATION_INDEX;
  private zeroIndex: number = DEFAULT_ZERO_INDEX;
  private _suppressed = false;
  private scopedAnnounced = false;

  // -- breath ----------------------------------------------------------------
  private breath = 1;
  private _holdingBreath = false;
  private exhaustTimer = 0;
  private _breathExhausted = false;

  // -- sway ------------------------------------------------------------------
  private swayYaw = 0;
  private swayPitch = 0;
  private swayAmplitudeNow = 0;

  // -- recoil ----------------------------------------------------------------
  private kickPitch = 0;
  private kickYaw = 0;
  private pendingKickPitch = 0;
  private pendingKickYaw = 0;
  private residualPitch = 0;
  private residualYaw = 0;
  /** Bore offset as of the previous fixed step, for render interpolation. */
  private _prevAimOffsetYaw = 0;
  private _prevAimOffsetPitch = 0;
  private riseTimer = 0;
  private _recoilPunch = 0;

  // -- presentation counters -------------------------------------------------
  private _shotCount = 0;
  private _dryCount = 0;
  private _boltDisturb = 0;

  private readonly snap: MutableSnapshot = {
    state: WeaponState.Idle,
    sight: SightState.Hip,
    adsProgress: 0,
    roundsInMagazine: RIFLE.magazineCapacity,
    magazineCapacity: RIFLE.magazineCapacity,
    roundsInReserve: RIFLE.startingReserve,
    chambered: true,
    suppressed: false,
    magnification: MAGNIFICATIONS[DEFAULT_MAGNIFICATION_INDEX],
    zeroDistance: ZERO_DISTANCES[DEFAULT_ZERO_INDEX],
    breath: 1,
    holdingBreath: false,
    breathExhausted: false,
    swayIntensity: 1,
  };

  constructor(
    ctx: GameContext,
    input: InputManager,
    materials: MaterialLibrary,
    options: RifleOptions = {},
  ) {
    this.ctx = ctx;
    this.input = input;
    this.applyZero = options.applyZeroElevation === true;

    const wantsPresentation = options.presentation !== false;
    this.viewModel = wantsPresentation
      ? new RifleViewModel(ctx, materials, this, { muzzleFlash: options.muzzleFlash !== false })
      : null;
    this.scope = wantsPresentation ? new ScopeOverlay(ctx, this, options.overlayHost) : null;

    this.refreshBore();
  }

  // -------------------------------------------------------------------------
  // IWeapon
  // -------------------------------------------------------------------------

  get snapshot(): WeaponSnapshot {
    return this.snap;
  }

  /** Muzzle world position — where the projectile and the flash originate. */
  get muzzle(): THREE.Vector3 {
    return this._muzzle;
  }

  /**
   * Line of sight through the optic, including sway, recoil and lean. This is
   * what the reticle is drawn on and, unless `applyZeroElevation` is set, what
   * is emitted on 'shot.fired' — Ballistics adds the zero elevation from the
   * published `snapshot.zeroDistance`.
   */
  get boreDirection(): THREE.Vector3 {
    return this._boreDirection;
  }

  /** The physical barrel axis: the sight line pitched up by the zero angle. */
  get boreDirectionWithZero(): THREE.Vector3 {
    return this._boreWithZero;
  }

  get cameraFov(): number {
    const base = this.ctx.settings.fieldOfView;
    // Interpolating the TANGENT rather than the angle keeps the apparent zoom
    // rate constant; lerping degrees from 74 to 5 crawls and then lunges.
    const tanBase = Math.tan(rad(base) * 0.5);
    const tanScoped = tanBase / this.magnification;
    const tanNow = lerp(tanBase, tanScoped, this._adsProgress);
    return deg(2 * Math.atan(tanNow));
  }

  get sensitivityScale(): number {
    const base = this.ctx.settings.fieldOfView;
    const tanBase = Math.tan(rad(base) * 0.5);
    const tanNow = Math.tan(rad(this.cameraFov) * 0.5);
    const ratio = tanNow / Math.max(1e-6, tanBase);
    const scoped = ratio * this.ctx.settings.scopeSensitivityScale;
    return lerp(1, scoped, this._adsProgress);
  }

  reset(): void {
    this._state = WeaponState.Idle;
    this.stateTimer = 0;
    this.stateDuration = 0;
    this.phase = 0;
    this.previousPhase = 0;
    this.rounds = RIFLE.magazineCapacity;
    this.reserve = RIFLE.startingReserve;
    this._chambered = true;
    this.pendingEmptyReload = false;
    this.adsRaw = 0;
    this._adsProgress = 0;
    this.magIndex = DEFAULT_MAGNIFICATION_INDEX;
    this.zeroIndex = DEFAULT_ZERO_INDEX;
    this._suppressed = false;
    this.scopedAnnounced = false;
    this.breath = 1;
    this._holdingBreath = false;
    this.exhaustTimer = 0;
    this._breathExhausted = false;
    this.swayYaw = 0;
    this.swayPitch = 0;
    this.kickPitch = 0;
    this.kickYaw = 0;
    this.pendingKickPitch = 0;
    this.pendingKickYaw = 0;
    this.residualPitch = 0;
    this.residualYaw = 0;
    this.riseTimer = 0;
    this._recoilPunch = 0;
    this._boltDisturb = 0;
    this.input.setAdsActive(false);
    this.refreshBore();
    this.publishSnapshot();
    this.viewModel?.reset();
    this.scope?.invalidate();
  }

  // -------------------------------------------------------------------------
  // Extra public readables — viewmodel, scope and HUD read these.
  // -------------------------------------------------------------------------

  get state(): WeaponState {
    return this._state;
  }
  get sight(): SightState {
    return this.snap.sight;
  }
  get adsProgress(): number {
    return this._adsProgress;
  }
  get magnification(): number {
    return MAGNIFICATIONS[this.magIndex];
  }
  get zeroDistance(): number {
    return ZERO_DISTANCES[this.zeroIndex];
  }
  get suppressed(): boolean {
    return this._suppressed;
  }
  get roundsInMagazine(): number {
    return this.rounds;
  }
  get roundsInReserve(): number {
    return this.reserve;
  }
  get chambered(): boolean {
    return this._chambered;
  }
  get breathRemaining(): number {
    return this.breath;
  }
  get holdingBreath(): boolean {
    return this._holdingBreath;
  }
  get breathExhausted(): boolean {
    return this._breathExhausted;
  }

  /** Vertical FOV in degrees the optic would give at full magnification. */
  get scopedFov(): number {
    const tanBase = Math.tan(rad(this.ctx.settings.fieldOfView) * 0.5);
    return deg(2 * Math.atan(tanBase / this.magnification));
  }

  /** Launch elevation above the sight line for the current zero, radians. */
  get zeroAngle(): number {
    return solveZeroAngle(this.zeroDistance, CARTRIDGE.muzzleVelocity, this._suppressed);
  }

  /** Holdover chart for the current zero. The reticle ladder is built from it. */
  get dropTable(): readonly DropTableEntry[] {
    return computeDropTable(this.zeroDistance, CARTRIDGE.muzzleVelocity, this._suppressed);
  }

  /** Total angular offset of the bore from the player's look axis, radians. */
  get aimOffsetYaw(): number {
    return this.swayYaw + this.kickYaw + this.residualYaw;
  }
  get aimOffsetPitch(): number {
    return this.swayPitch + this.kickPitch + this.residualPitch;
  }
  /** The same, as of the previous fixed step. See IWeapon for why. */
  get prevAimOffsetYaw(): number {
    return this._prevAimOffsetYaw;
  }
  get prevAimOffsetPitch(): number {
    return this._prevAimOffsetPitch;
  }
  /** Recoil alone, without sway. Presentation uses it for the view kick. */
  get recoilPitchNow(): number {
    return this.kickPitch + this.residualPitch;
  }
  get recoilYawNow(): number {
    return this.kickYaw + this.residualYaw;
  }
  /** 0..1 rearward punch along the barrel axis, for the view model. */
  get recoilPunch(): number {
    return this._recoilPunch;
  }

  /** 0..1 through the current bolt cycle, 0 when not cycling. */
  get boltPhase(): number {
    return this._state === WeaponState.CyclingBolt ? this.phase : 0;
  }
  /** 0..1 through the current reload, 0 when not reloading. */
  get reloadPhase(): number {
    return this._state === WeaponState.ReloadTactical || this._state === WeaponState.ReloadEmpty
      ? this.phase
      : 0;
  }
  /** 0..1 residual disturbance from working the bolt. Drives the wobble. */
  get boltDisturbance(): number {
    return this._boltDisturb;
  }
  /** Monotonic shot counter — presentation detects a new shot by change. */
  get shotCount(): number {
    return this._shotCount;
  }
  /** Monotonic dry-fire counter. */
  get dryFireCount(): number {
    return this._dryCount;
  }
  /** Current sway amplitude in radians, after every scaling. */
  get swayAmplitude(): number {
    return this.swayAmplitudeNow;
  }
  /** Bore basis vectors, world space. Valid after the current fixed step. */
  get boreRight(): THREE.Vector3 {
    return this._boreRight;
  }
  get boreUp(): THREE.Vector3 {
    return this._boreUp;
  }

  /** True when pulling the trigger would put a round downrange right now. */
  get canFire(): boolean {
    return (
      this._state === WeaponState.Idle &&
      this._chambered &&
      !this.sprinting &&
      (this.ctx.player?.alive ?? true)
    );
  }

  /** Triangles in the first-person model. For the perf overlay. */
  get triangleCount(): number {
    return this.viewModel?.triangleCount ?? 0;
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  fixedUpdate(dt: number, elapsed: number): void {
    const alive = this.ctx.player?.alive ?? true;

    // Snapshot the bore offset BEFORE this step disturbs it, so the camera can
    // interpolate across the step instead of snapping to its end.
    this._prevAimOffsetYaw = this.aimOffsetYaw;
    this._prevAimOffsetPitch = this.aimOffsetPitch;

    this.updateStateMachine(dt);
    this.updateOptics(dt, alive);
    this.updateBreath(dt);
    this.updateSway(elapsed);
    this.updateRecoil(dt);
    this.refreshBore();

    if (alive) {
      this.handleSuppressor();
      this.handleReloadRequest();
      this.handleTrigger();
    }

    this.publishSnapshot();
    this.viewModel?.fixedUpdate(dt);
  }

  frameUpdate(dt: number, alpha: number, elapsed: number): void {
    this.ctx.renderer?.setScopeState(this._adsProgress, this.magnification);
    this.viewModel?.frameUpdate(dt, alpha, elapsed);
    this.scope?.frameUpdate(dt, elapsed);
  }

  dispose(): void {
    this.viewModel?.dispose();
    this.scope?.dispose();
  }

  // -------------------------------------------------------------------------
  // State machine
  // -------------------------------------------------------------------------

  private get sprinting(): boolean {
    return this.ctx.player?.sprinting ?? false;
  }

  private setState(state: WeaponState, duration: number): void {
    this._state = state;
    this.stateDuration = Math.max(1e-4, duration);
    this.stateTimer = 0;
    this.phase = 0;
    this.previousPhase = 0;
  }

  private updateStateMachine(dt: number): void {
    if (this._state === WeaponState.Idle) return;

    this.previousPhase = this.phase;
    this.stateTimer += dt;
    this.phase = clamp01(this.stateTimer / this.stateDuration);

    switch (this._state) {
      case WeaponState.Firing:
        if (this.phase >= 1) this.beginBoltCycle();
        break;
      case WeaponState.CyclingBolt:
        this.runBoltBeats();
        if (this.phase >= 1) this.finishBoltCycle();
        break;
      case WeaponState.ReloadTactical:
        this.runReloadBeats(false);
        if (this.phase >= 1) this.finishReload(false);
        break;
      case WeaponState.ReloadEmpty:
        this.runReloadBeats(true);
        if (this.phase >= 1) this.finishReload(true);
        break;
      default:
        break;
    }
  }

  /** True when `beat` was crossed during this step. */
  private crossed(beat: number): boolean {
    return this.previousPhase < beat && this.phase >= beat;
  }

  private beginBoltCycle(): void {
    this.setState(WeaponState.CyclingBolt, RIFLE.boltCycleSeconds);
    this._boltDisturb = 1;
  }

  private runBoltBeats(): void {
    const audio = this.ctx.audio;
    if (this.crossed(BOLT_BEATS.handleUp)) audio?.play('rifle.boltUp', 0.85);
    if (this.crossed(BOLT_BEATS.drawBack)) audio?.play('rifle.boltBack', 0.9);
    if (this.crossed(BOLT_BEATS.eject)) {
      audio?.play('rifle.caseEject', 0.7);
      this.viewModel?.ejectCase();
    }
    if (this.crossed(BOLT_BEATS.forward)) audio?.play('rifle.boltForward', 0.9);
    if (this.crossed(BOLT_BEATS.chamber) && this.rounds > 0) {
      this.rounds--;
      this._chambered = true;
    }
    if (this.crossed(BOLT_BEATS.handleDown)) audio?.play('rifle.boltDown', 0.95);
  }

  private finishBoltCycle(): void {
    this._state = WeaponState.Idle;
    this.phase = 0;
    this.previousPhase = 0;
    this.ctx.bus.emit('weapon.boltCycled', { roundsRemaining: this.rounds });
    if (this.pendingEmptyReload && this.reserve > 0) {
      this.pendingEmptyReload = false;
      this.beginReload();
    }
  }

  // -------------------------------------------------------------------------
  // Trigger
  // -------------------------------------------------------------------------

  private handleTrigger(): void {
    if (!this.input.pressed(Action.Fire)) return;

    if (this._state !== WeaponState.Idle || this.sprinting) return;

    if (!this._chambered) {
      this._dryCount++;
      this.ctx.bus.emit('shot.dryFire', {});
      this.ctx.audio?.play('rifle.dryFire', 0.8);
      // An empty rifle asks to be fed. The player still has to press R, but the
      // intent is unmistakable once the bolt is closed on nothing.
      return;
    }

    this.fire();
  }

  private fire(): void {
    const suppressed = this._suppressed;
    const velocity = CARTRIDGE.muzzleVelocity;

    // Resolve the shot on the CURRENT sight picture, before the kick lands.
    _eventOrigin.copy(this._muzzle);
    _eventDir.copy(this.applyZero ? this._boreWithZero : this._boreDirection);

    this._chambered = false;
    this._shotCount++;

    this.ctx.bus.emit('shot.fired', {
      origin: _eventOrigin.clone(),
      direction: _eventDir.clone(),
      muzzleVelocity: velocity,
      suppressed,
      fromPlayer: true,
    });

    const radius = suppressed
      ? RIFLE.reportNoiseRadius * RIFLE.suppressedLoudness
      : RIFLE.reportNoiseRadius;
    _noisePos.copy(this._muzzle);
    this.ctx.bus.emit('noise.emitted', {
      position: _noisePos.clone(),
      kind: suppressed ? NoiseKind.GunshotSuppressed : NoiseKind.GunshotLoud,
      radius,
      intensity: suppressed ? RIFLE.suppressedLoudness : 1,
      sourceDirection: _eventDir.clone(),
    });

    const audio = this.ctx.audio;
    if (audio) {
      if (suppressed) {
        audio.playAt('rifle.fireSuppressed', this._muzzle, 1);
      } else {
        audio.playAt('rifle.fire', this._muzzle, 1);
        audio.playAt('rifle.tailNear', this._muzzle, 0.7);
        audio.playAt('rifle.tailFar', this._muzzle, 0.5);
      }
    }

    // The flash, its light and the smoke belong to the view model, which can
    // place them on the real muzzle and light the real world. IFx.spawnMuzzleFlash
    // is deliberately NOT called here: whoever implements IFx would draw a second
    // flash on top of ours. See RifleViewModel's `muzzleFlash` option.

    // Firing breaks the hold. There is no such thing as a free second shot.
    if (this._holdingBreath) this.endBreathHold(false);

    this.applyRecoilImpulse();
    this.setState(WeaponState.Firing, FIRING_SECONDS);
    this.viewModel?.onShot(suppressed);
  }

  private applyRecoilImpulse(): void {
    const stance = this.ctx.player?.stance ?? Stance.Stand;
    const scale = STANCES[stance].recoilScale;
    const pitch = RIFLE.recoilPitch * scale;
    const yaw = RIFLE.recoilYaw * scale * this.rng.spread(1);

    this.pendingKickPitch = pitch * RIFLE.recoilAutoRecover;
    this.pendingKickYaw = yaw * RIFLE.recoilAutoRecover;
    this.riseTimer = RIFLE.recoilRiseSeconds;

    const residualStep = 1 - RIFLE.recoilAutoRecover;
    const limitPitch = RIFLE.recoilPitch * residualStep * RESIDUAL_STACK_LIMIT;
    const limitYaw = RIFLE.recoilYaw * residualStep * RESIDUAL_STACK_LIMIT;
    this.residualPitch = clamp(this.residualPitch + pitch * residualStep, -limitPitch, limitPitch);
    this.residualYaw = clamp(this.residualYaw + yaw * residualStep, -limitYaw, limitYaw);

    this._recoilPunch = 1;
  }

  private updateRecoil(dt: number): void {
    if (this.riseTimer > 0) {
      this.riseTimer = Math.max(0, this.riseTimer - dt);
      const t = 1 - this.riseTimer / RIFLE.recoilRiseSeconds;
      const s = smootherstep(0, 1, t);
      this.kickPitch = this.pendingKickPitch * s;
      this.kickYaw = this.pendingKickYaw * s;
    } else {
      this.kickPitch = damp(this.kickPitch, 0, RIFLE.recoilRecoverHalfLife, dt);
      this.kickYaw = damp(this.kickYaw, 0, RIFLE.recoilRecoverHalfLife, dt);
    }

    this.residualPitch = damp(this.residualPitch, 0, RESIDUAL_HALF_LIFE, dt);
    this.residualYaw = damp(this.residualYaw, 0, RESIDUAL_HALF_LIFE, dt);
    this._recoilPunch = damp(this._recoilPunch, 0, 0.075, dt);
    this._boltDisturb = damp(this._boltDisturb, 0, RIFLE.boltCycleSeconds * 0.34, dt);
  }

  // -------------------------------------------------------------------------
  // Reload
  // -------------------------------------------------------------------------

  private handleReloadRequest(): void {
    if (!this.input.pressed(Action.Reload)) return;
    if (this._state === WeaponState.ReloadTactical || this._state === WeaponState.ReloadEmpty) {
      return;
    }
    if (this.reserve <= 0) return;
    if (this._state === WeaponState.CyclingBolt || this._state === WeaponState.Firing) {
      // Queue it: the bolt has to finish before the magazine can come out.
      this.pendingEmptyReload = true;
      return;
    }
    if (this.rounds >= RIFLE.magazineCapacity && this._chambered) return;
    this.beginReload();
  }

  private beginReload(): void {
    const empty = !this._chambered;
    const duration = empty ? RIFLE.emptyReloadSeconds : RIFLE.tacticalReloadSeconds;
    this.setState(empty ? WeaponState.ReloadEmpty : WeaponState.ReloadTactical, duration);
    this.ctx.bus.emit('weapon.reloadStarted', { empty, durationSeconds: duration });
    if (this._holdingBreath) this.endBreathHold(false);
  }

  private runReloadBeats(empty: boolean): void {
    const audio = this.ctx.audio;
    const beats = empty ? RELOAD_EMPTY_BEATS : RELOAD_TACTICAL_BEATS;
    if (this.crossed(beats.release)) audio?.play('rifle.magOut', 0.9);
    if (this.crossed(beats.magClear)) {
      // The partial magazine hits the dirt. Whatever was in it is gone.
      this.rounds = 0;
      this.viewModel?.dropMagazine();
    }
    if (this.crossed(beats.magPresent)) audio?.play('rifle.magIn', 0.85);
    if (this.crossed(beats.magSeat)) audio?.play('rifle.magSeat', 1);
    if (empty) {
      const e = RELOAD_EMPTY_BEATS;
      if (this.crossed(e.boltBack)) audio?.play('rifle.boltBack', 0.8);
      if (this.crossed(e.boltForward)) audio?.play('rifle.boltForward', 0.85);
    }
  }

  private finishReload(empty: boolean): void {
    this._state = WeaponState.Idle;
    this.phase = 0;
    this.previousPhase = 0;

    const taken = Math.min(RIFLE.magazineCapacity, this.reserve);
    this.reserve -= taken;
    this.rounds = taken;

    if (empty && this.rounds > 0) {
      // The bolt was run to chamber a round; that round comes off the magazine.
      this.rounds--;
      this._chambered = true;
    }

    this.ctx.bus.emit('weapon.reloadFinished', {
      roundsInMagazine: this.rounds,
      roundsInReserve: this.reserve,
    });
  }

  // -------------------------------------------------------------------------
  // Optics: ADS, magnification, zero, suppressor
  // -------------------------------------------------------------------------

  private updateOptics(dt: number, alive: boolean): void {
    // -- ADS -----------------------------------------------------------------
    const blocked = this.sprinting || !alive;
    if (blocked && this.input.adsActive) this.input.setAdsActive(false);
    const wanted = !blocked && this.input.adsActive;

    const rate = dt / Math.max(1e-4, RIFLE.adsSeconds);
    // Coming out of the scope is quicker than going in — the rifle falls away
    // faster than it can be laid.
    this.adsRaw = clamp01(this.adsRaw + (wanted ? rate : -rate * 1.35));
    this._adsProgress = adsCurve(this.adsRaw);

    const nowScoped = this._adsProgress > 0.985;
    if (nowScoped !== this.scopedAnnounced) {
      this.scopedAnnounced = nowScoped;
      this.ctx.bus.emit('weapon.adsChanged', { scoped: nowScoped });
      this.ctx.audio?.play(nowScoped ? 'rifle.adsIn' : 'rifle.adsOut', 0.55);
    }

    this.snap.sight =
      this._adsProgress >= 0.985
        ? SightState.Scoped
        : this._adsProgress <= 1e-4
          ? SightState.Hip
          : SightState.Transitioning;

    if (!alive) return;

    // -- magnification -------------------------------------------------------
    const binocularsUp = this.ctx.recon?.binocularsActive ?? false;
    if (!binocularsUp) {
      let step = 0;
      if (this.input.pressed(Action.ZoomIn)) step += 1;
      if (this.input.pressed(Action.ZoomOut)) step -= 1;
      step += this.input.wheel;
      if (step !== 0) {
        const next = clamp(this.magIndex + Math.sign(step), 0, MAGNIFICATIONS.length - 1);
        if (next !== this.magIndex) {
          this.magIndex = next;
          this.ctx.bus.emit('weapon.magnificationChanged', { magnification: this.magnification });
          this.ctx.audio?.play('rifle.zoomClick', 0.7);
          this.scope?.invalidate();
        }
      }
    }

    // -- zero ----------------------------------------------------------------
    let zeroStep = 0;
    if (this.input.pressed(Action.ZeroUp)) zeroStep += 1;
    if (this.input.pressed(Action.ZeroDown)) zeroStep -= 1;
    if (zeroStep !== 0) {
      const next = clamp(this.zeroIndex + zeroStep, 0, ZERO_DISTANCES.length - 1);
      if (next !== this.zeroIndex) {
        this.zeroIndex = next;
        this.ctx.bus.emit('weapon.zeroChanged', { zeroDistance: this.zeroDistance });
        this.ctx.audio?.play('rifle.zeroClick', 0.8);
        this.scope?.invalidate();
      }
    }
  }

  private handleSuppressor(): void {
    if (!this.input.pressed(Action.Suppressor)) return;
    if (this._state !== WeaponState.Idle) return;
    this._suppressed = !this._suppressed;
    this.ctx.bus.emit('weapon.suppressorChanged', { suppressed: this._suppressed });
    this.ctx.audio?.play('rifle.safety', 0.8);
    this.viewModel?.setSuppressorFitted(this._suppressed);
    // The can changes the muzzle velocity, so the whole holdover chart moves.
    this.scope?.invalidate();
  }

  // -------------------------------------------------------------------------
  // Breath
  // -------------------------------------------------------------------------

  private updateBreath(dt: number): void {
    const stance = this.ctx.player?.stance ?? Stance.Stand;
    const capacity = Math.max(0.1, STANCES[stance].breathSeconds);

    if (this.exhaustTimer > 0) {
      this.exhaustTimer = Math.max(0, this.exhaustTimer - dt);
      if (this.exhaustTimer === 0) this._breathExhausted = false;
    }

    const scoped = this._adsProgress > 0.5;
    const alive = this.ctx.player?.alive ?? true;
    const wants =
      scoped &&
      alive &&
      !this.sprinting &&
      !this._breathExhausted &&
      this.input.held(Action.HoldBreath);

    if (wants && !this._holdingBreath && this.breath > 0.02) {
      this._holdingBreath = true;
      this.ctx.bus.emit('weapon.breathStarted', {});
      this.ctx.audio?.play('breath.in', 0.7);
    } else if (this._holdingBreath && !wants) {
      this.endBreathHold(false);
    }

    if (this._holdingBreath) {
      this.breath = clamp01(this.breath - dt / capacity);
      if (this.breath <= 0) this.endBreathHold(true);
    } else {
      const recover = dt / Math.max(0.1, RIFLE.breathRecoverSeconds);
      this.breath = clamp01(this.breath + recover);
    }
  }

  private endBreathHold(exhausted: boolean): void {
    if (!this._holdingBreath) return;
    this._holdingBreath = false;
    if (exhausted) {
      this._breathExhausted = true;
      this.exhaustTimer = RIFLE.breathPenaltySeconds;
      this.ctx.audio?.play('breath.gasp', 0.95);
    } else {
      this.ctx.audio?.play('breath.out', 0.55);
    }
    this.ctx.bus.emit('weapon.breathEnded', { exhausted });
  }

  // -------------------------------------------------------------------------
  // Sway
  // -------------------------------------------------------------------------

  private updateSway(elapsed: number): void {
    const player = this.ctx.player;
    const stance = player?.stance ?? Stance.Stand;
    const aim = player as unknown as Partial<PlayerAimReadables> | undefined;

    let amp = RIFLE.swayAmplitude * STANCES[stance].swayScale;

    // Movement. A walking shooter cannot hold a mil.
    const speed = player?.speed ?? 0;
    amp *= 1 + (SWAY_MOVE_SCALE - 1) * clamp01(speed / SWAY_MOVE_REFERENCE);

    // Sprint hangover and being winded, straight from the controller.
    amp *= Math.max(1, aim?.aimPenalty ?? 1);

    // Unshouldered, the rifle is nowhere near steady.
    amp *= lerp(HIP_SWAY_SCALE, 1, this._adsProgress);

    // Working the bolt drags the whole sight picture around. This is the tax
    // the weapon charges for every shot and it must be felt, not implied.
    amp *= 1 + (BOLT_SWAY_SCALE - 1) * this._boltDisturb;

    // Breath.
    if (this._holdingBreath) {
      // Steady at first, degrading as the meter empties — the last second of a
      // hold is worth much less than the first.
      const fade = 1 - this.breath;
      amp *= lerp(RIFLE.breathHoldSwayScale, 1, fade * fade);
    } else if (this._breathExhausted) {
      const t = clamp01(this.exhaustTimer / Math.max(0.1, RIFLE.breathPenaltySeconds));
      amp *= lerp(1, RIFLE.breathExhaustedSwayScale, t);
    }

    this.swayAmplitudeNow = amp;

    // -- the pattern ---------------------------------------------------------
    // A 1:2 Lissajous is a figure of eight. Two slow drift terms at unrelated
    // periods stop it from ever visibly repeating, and a faster tremor gives
    // the hold its texture.
    const w = 2 * Math.PI * RIFLE.swayFrequency;
    const tw = 2 * Math.PI * RIFLE.swayTremorFrequency;

    let yaw = Math.sin(w * elapsed);
    let pitch = 0.55 * Math.sin(2 * w * elapsed + 0.42);

    yaw += 0.44 * Math.sin(w * 0.371 * elapsed + 1.73);
    pitch += 0.36 * Math.sin(w * 0.287 * elapsed + 0.61);

    yaw += RIFLE.swayTremorScale * Math.sin(tw * elapsed + 2.11);
    pitch += RIFLE.swayTremorScale * 0.82 * Math.sin(tw * 1.31 * elapsed + 0.87);

    // Peak of the summed terms, so `amp` really is the amplitude in radians.
    const norm = 1 / (1 + 0.44 + RIFLE.swayTremorScale);
    this.swayYaw = yaw * norm * amp;
    this.swayPitch = pitch * norm * amp;
  }

  // -------------------------------------------------------------------------
  // Bore
  // -------------------------------------------------------------------------

  private refreshBore(): void {
    const player = this.ctx.player;
    const aim = player as unknown as Partial<PlayerAimReadables> | undefined;

    const yaw = (player?.yaw ?? 0) + this.aimOffsetYaw;
    const pitch = (player?.pitch ?? 0) + this.aimOffsetPitch;
    const roll = aim?.leanRoll ?? 0;

    _euler.set(pitch, yaw, roll, 'YXZ');
    _quat.setFromEuler(_euler);
    _bore.set(0, 0, -1).applyQuaternion(_quat);
    _right.set(1, 0, 0).applyQuaternion(_quat);
    _up.set(0, 1, 0).applyQuaternion(_quat);

    this._boreDirection.copy(_bore);
    this._boreRight.copy(_right);
    this._boreUp.copy(_up);

    this._boreWithZero.copy(_bore);
    elevateAbout(this._boreWithZero, _right, this.zeroAngle);

    // The muzzle sits one sight-height below the line of sight and one barrel
    // length in front of it. Ballistics assumes exactly that geometry.
    const lateral = lerp(HIP_MUZZLE_LATERAL, ADS_MUZZLE_LATERAL, this._adsProgress);
    if (player) this._muzzle.copy(player.eye);
    else this._muzzle.set(0, 0, 0);
    this._muzzle.addScaledVector(_bore, RIFLE.barrelOffset);
    this._muzzle.addScaledVector(_up, -RIFLE.sightHeight);
    this._muzzle.addScaledVector(_right, lateral);
  }

  private publishSnapshot(): void {
    const s = this.snap;
    s.state = this._state;
    s.adsProgress = this._adsProgress;
    s.roundsInMagazine = this.rounds;
    s.roundsInReserve = this.reserve;
    s.chambered = this._chambered;
    s.suppressed = this._suppressed;
    s.magnification = this.magnification;
    s.zeroDistance = this.zeroDistance;
    s.breath = this.breath;
    s.holdingBreath = this._holdingBreath;
    s.breathExhausted = this._breathExhausted;
    s.swayIntensity = clamp01(this.swayAmplitudeNow / RIFLE.swayAmplitude);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The ADS curve. Weighted, not linear: the rifle comes up fast off the chest
 * and then settles into the shoulder, which is both how it happens and what
 * stops the zoom from feeling like a slider being dragged.
 */
export function adsCurve(t: number): number {
  const x = clamp01(t);
  const fast = 1 - Math.pow(1 - x, 2.6);
  return 0.66 * fast + 0.34 * smootherstep(0, 1, x);
}

/** Rotate `dir` about `axis` by `angle` radians, in place. */
function elevateAbout(dir: THREE.Vector3, axis: THREE.Vector3, angle: number): THREE.Vector3 {
  if (Math.abs(angle) < 1e-9) return dir;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  // Rodrigues, specialised: axis is unit and perpendicular to dir, so the
  // k(k·v)(1−cos) term vanishes. With axis = bore-right and dir = bore,
  // axis × dir is bore-up, so a positive angle pitches the barrel UP.
  _tmp.copy(axis).cross(dir);
  dir.multiplyScalar(c).addScaledVector(_tmp, s).normalize();
  return dir;
}
