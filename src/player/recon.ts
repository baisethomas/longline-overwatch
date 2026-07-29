/**
 * ============================================================================
 * RECONNAISSANCE  —  binoculars, laser rangefinder, contact marking, HVT ID
 * ============================================================================
 *
 * The observation half of the mission. Everything here runs in the fixed step
 * so that what the player identified, ranged and marked is deterministic.
 *
 * The binocular optic is deliberately NOT the rifle scope: a wider twin-circle
 * field with a bridged notch, an open mil graticule instead of a fine crosshair,
 * and a cooler tint. Looking through it should feel like a different instrument
 * in a different set of hands. The mask geometry is published as
 * BINOCULAR_OPTIC so the HUD draws it without recon owning any DOM or geometry.
 */
import * as THREE from 'three';
import type { GameContext } from '../core/context';
import type { IRecon } from '../core/ports';
import { Surface, type EnemySnapshot, type MutableRaycastHit, type System } from '../core/types';
import { MISSION } from '../core/layout';
import { clamp01, lerp, rad, smootherstep } from '../core/units';
import { Action, type InputManager } from './input';

// ---------------------------------------------------------------------------
// Optic definition
// ---------------------------------------------------------------------------

export interface BinocularOpticSpec {
  readonly magnification: number;
  /** Vertical field of view through the optic, degrees. */
  readonly fovDegrees: number;
  /** Radius of each eyepiece circle, as a fraction of viewport height. */
  readonly circleRadius: number;
  /** Distance from screen centre to each circle centre, fraction of height. */
  readonly circleOffset: number;
  /** Depth of the bridge notch joining the two circles, fraction of height. */
  readonly bridgeDepth: number;
  /** Softness of the mask edge, fraction of height. */
  readonly edgeSoftness: number;
  /** Milliradians between minor graticule ticks. */
  readonly graticuleStepMils: number;
  /** Half-width of the horizontal graticule, milliradians. */
  readonly graticuleSpanMils: number;
  /** Vertical stadia span used for mil-relation ranging, milliradians. */
  readonly stadiaSpanMils: number;
  /** Reference figure height the stadia are calibrated against, metres. */
  readonly stadiaReferenceHeight: number;
  readonly reticleColour: number;
  readonly maskColour: number;
  /** Cool blue-grey cast in the glass, distinguishing it from the rifle scope. */
  readonly glassTint: number;
  /** Strength of the chromatic fringe at the mask boundary, 0..1. */
  readonly fringe: number;
}

/**
 * Ten-power observation binoculars. Wider and flatter than the rifle scope,
 * with an honest amount of field curvature at the edges.
 */
export const BINOCULAR_OPTIC: BinocularOpticSpec = {
  magnification: 10,
  fovDegrees: 6.4,
  circleRadius: 0.395,
  circleOffset: 0.185,
  bridgeDepth: 0.055,
  edgeSoftness: 0.012,
  graticuleStepMils: 5,
  graticuleSpanMils: 40,
  stadiaSpanMils: 10,
  stadiaReferenceHeight: 1.75,
  reticleColour: 0xd7e2d2,
  maskColour: 0x05060a,
  glassTint: 0xa8bcc6,
  fringe: 0.35,
};

/** Seconds to raise or lower the binoculars. */
const RAISE_SECONDS = 0.4;
/** Furthest the rangefinder will report, metres. */
const RANGEFINDER_MAX = 2400;
/** Marks are dropped after this long without being refreshed by the player. */
const MARK_LIFETIME = 150;
/** Hard cap on simultaneous marks — the HUD stays readable. */
const MAX_MARKS = 6;
/** Angular tolerance for picking a contact at 1x. Divided by magnification. */
const PICK_TOLERANCE_1X = rad(1.7);
/** Never tighter than this, or marking becomes a test of mouse hardware. */
const PICK_TOLERANCE_MIN = rad(0.055);
/** Identification demands a steadier hold than marking does. */
const IDENTIFY_TOLERANCE_SCALE = 0.7;
/** Aim point above a combatant's feet used for picking, metres. */
const TORSO_HEIGHT = 1.12;
/** How fast identification progress bleeds away once the crosshair drifts off. */
const IDENTIFY_DECAY_SCALE = 1.8;

export interface ReconMark {
  readonly enemyId: number;
  readonly isHVT: boolean;
  /** Live distance from the player's eye, metres. */
  distance: number;
  /** Seconds since the mark was placed. */
  age: number;
  /** Live world position of the marked contact. */
  readonly position: THREE.Vector3;
}

/**
 * The optical state the camera owner needs. PlayerController reads this off
 * ctx.recon structurally so neither file imports the other's implementation.
 */
export interface IReconOptics {
  /** 0..1 how far the binoculars are raised. */
  readonly opticProgress: number;
  /** Vertical FOV in degrees to render at, or null to leave the camera alone. */
  readonly opticFov: number | null;
  /** Mouse sensitivity multiplier for the current optic state. */
  readonly opticSensitivityScale: number;
}

const _eye = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _to = new THREE.Vector3();
const _target = new THREE.Vector3();
const _offset = new THREE.Vector3();

const makeHitScratch = (): MutableRaycastHit => ({
  point: new THREE.Vector3(),
  normal: new THREE.Vector3(0, 1, 0),
  distance: 0,
  surface: Surface.Rock,
  enemyId: -1,
  zone: null,
  thickness: 0,
});

export class ReconSystem implements IRecon, IReconOptics, System {
  readonly name = 'recon';

  private readonly ctx: GameContext;
  private readonly input: InputManager;

  private raised = false;
  private raiseProgress = 0;
  private _rangeToCrosshair: number | null = null;
  private readonly _rangePoint = new THREE.Vector3();

  private readonly markList: ReconMark[] = [];
  private readonly markIds: number[] = [];

  private _identifyProgress = 0;
  private _identified = false;

  private readonly hit = makeHitScratch();

  constructor(ctx: GameContext, input: InputManager) {
    this.ctx = ctx;
    this.input = input;
  }

  // -------------------------------------------------------------------------
  // IRecon
  // -------------------------------------------------------------------------

  get binocularsActive(): boolean {
    return this.raised;
  }

  get rangeToCrosshair(): number | null {
    return this._rangeToCrosshair;
  }

  get markedIds(): readonly number[] {
    return this.markIds;
  }

  // -------------------------------------------------------------------------
  // IReconOptics
  // -------------------------------------------------------------------------

  get opticProgress(): number {
    return smootherstep(0, 1, this.raiseProgress);
  }

  get opticFov(): number | null {
    if (this.raiseProgress <= 0) return null;
    const base = this.ctx.settings.fieldOfView;
    return lerp(base, BINOCULAR_OPTIC.fovDegrees, this.opticProgress);
  }

  get opticSensitivityScale(): number {
    if (this.raiseProgress <= 0) return 1;
    const base = this.ctx.settings.fieldOfView;
    const fov = this.opticFov ?? base;
    // Match angular travel to apparent size: a 10x optic must be ~10x slower.
    const ratio =
      Math.tan(rad(fov) * 0.5) / Math.max(1e-5, Math.tan(rad(base) * 0.5));
    const scoped = ratio * this.ctx.settings.scopeSensitivityScale;
    return lerp(1, scoped, this.opticProgress);
  }

  // -------------------------------------------------------------------------
  // Extra public readables
  // -------------------------------------------------------------------------

  /** Live marks, newest last. The HUD renders distance readouts from these. */
  get marks(): readonly ReconMark[] {
    return this.markList;
  }

  /** 0..1 progress toward a positive identification of the HVT. */
  get identifyProgress(): number {
    return this._identifyProgress;
  }

  get hvtIdentified(): boolean {
    return this._identified;
  }

  /** True while any optic (binoculars or rifle scope) is substantially up. */
  get opticsUp(): boolean {
    return this.opticProgress > 0.55 || this.scopeProgress() > 0.55;
  }

  /** Magnification of whichever optic is in use. 1 when both are down. */
  get effectiveMagnification(): number {
    if (this.opticProgress > 0.55) return BINOCULAR_OPTIC.magnification;
    const snapshot = this.ctx.weapon?.snapshot;
    if (snapshot && snapshot.adsProgress > 0.55) return snapshot.magnification;
    return 1;
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  fixedUpdate(dt: number, _elapsed: number): void {
    this.updateBinoculars(dt);
    this.updateRangefinder();
    this.updateMarks(dt);
    this.handleMarkAction();
    this.updateIdentification(dt);
  }

  dispose(): void {
    this.clearMarks();
  }

  reset(): void {
    if (this.raised) {
      this.raised = false;
      this.ctx.bus.emit('recon.binocularsToggled', { active: false });
    }
    this.raiseProgress = 0;
    this._rangeToCrosshair = null;
    this._identifyProgress = 0;
    this._identified = false;
    this.clearMarks();
  }

  // -------------------------------------------------------------------------
  // Binoculars
  // -------------------------------------------------------------------------

  private scopeProgress(): number {
    return clamp01(this.ctx.weapon?.snapshot.adsProgress ?? 0);
  }

  private updateBinoculars(dt: number): void {
    const player = this.ctx.player;
    const scoped = this.scopeProgress() > 0.02;

    // The rifle wins. Shouldering the weapon puts the binoculars away.
    if (this.raised && (scoped || (player && !player.alive))) {
      this.raised = false;
      this.ctx.bus.emit('recon.binocularsToggled', { active: false });
    } else if (this.input.pressed(Action.Binoculars) && !scoped) {
      this.raised = !this.raised;
      this.ctx.bus.emit('recon.binocularsToggled', { active: this.raised });
    }

    const target = this.raised ? 1 : 0;
    const rate = dt / RAISE_SECONDS;
    if (this.raiseProgress < target) {
      this.raiseProgress = Math.min(target, this.raiseProgress + rate);
    } else if (this.raiseProgress > target) {
      this.raiseProgress = Math.max(target, this.raiseProgress - rate);
    }
  }

  // -------------------------------------------------------------------------
  // Rangefinder
  // -------------------------------------------------------------------------

  private updateRangefinder(): void {
    const world = this.ctx.world;
    const player = this.ctx.player;
    if (!world || !player || !this.opticsUp) {
      this._rangeToCrosshair = null;
      return;
    }

    _eye.copy(player.eye);
    _dir.copy(player.forward);
    _to.copy(_eye).addScaledVector(_dir, RANGEFINDER_MAX);
    if (world.collision.castSegment(_eye, _to, undefined, this.hit)) {
      this._rangeToCrosshair = this.hit.distance;
      this._rangePoint.copy(this.hit.point);
    } else {
      this._rangeToCrosshair = null;
    }
  }

  // -------------------------------------------------------------------------
  // Marking
  // -------------------------------------------------------------------------

  private handleMarkAction(): void {
    if (!this.input.pressed(Action.Mark)) return;
    if (!this.opticsUp) return;
    const player = this.ctx.player;
    if (!player || !player.alive) return;

    // Every press is a discrete rangefinder reading, whether or not a contact
    // happens to be under the crosshair.
    if (this._rangeToCrosshair !== null) {
      this.ctx.bus.emit('recon.rangeTaken', {
        distance: this._rangeToCrosshair,
        point: this._rangePoint.clone(),
      });
    }

    const candidate = this.pickContact(1);
    if (!candidate) return;

    const existing = this.markList.findIndex((m) => m.enemyId === candidate.id);
    if (existing >= 0) {
      this.removeMarkAt(existing);
      return;
    }
    this.addMark(candidate);
  }

  private addMark(snapshot: EnemySnapshot): void {
    while (this.markList.length >= MAX_MARKS) this.removeMarkAt(0);

    const player = this.ctx.player;
    _target.copy(snapshot.position);
    _target.y += TORSO_HEIGHT;
    const distance = player ? player.eye.distanceTo(_target) : 0;

    snapshot.marked = true;
    this.markList.push({
      enemyId: snapshot.id,
      isHVT: snapshot.isHVT,
      distance,
      age: 0,
      position: _target.clone(),
    });
    this.rebuildIds();
    this.ctx.bus.emit('recon.markAdded', {
      enemyId: snapshot.id,
      distance,
      isHVT: snapshot.isHVT,
    });
  }

  private removeMarkAt(index: number): void {
    const mark = this.markList[index];
    if (!mark) return;
    this.markList.splice(index, 1);
    const snapshot = this.ctx.enemies?.byId(mark.enemyId);
    if (snapshot) snapshot.marked = false;
    this.rebuildIds();
    this.ctx.bus.emit('recon.markRemoved', { enemyId: mark.enemyId });
  }

  private clearMarks(): void {
    for (let i = this.markList.length - 1; i >= 0; i--) this.removeMarkAt(i);
  }

  private rebuildIds(): void {
    this.markIds.length = 0;
    for (const mark of this.markList) this.markIds.push(mark.enemyId);
  }

  private updateMarks(dt: number): void {
    const player = this.ctx.player;
    const enemies = this.ctx.enemies;
    for (let i = this.markList.length - 1; i >= 0; i--) {
      const mark = this.markList[i];
      mark.age += dt;
      const snapshot = enemies?.byId(mark.enemyId);
      if (!snapshot || !snapshot.alive || mark.age > MARK_LIFETIME) {
        this.removeMarkAt(i);
        continue;
      }
      mark.position.copy(snapshot.position);
      mark.position.y += TORSO_HEIGHT;
      if (player) mark.distance = player.eye.distanceTo(mark.position);
      snapshot.marked = true;
    }
  }

  /**
   * Nearest-to-crosshair living combatant with line of sight, or null.
   * `toleranceScale` tightens the cone for the identification test.
   */
  private pickContact(toleranceScale: number): EnemySnapshot | null {
    const world = this.ctx.world;
    const enemies = this.ctx.enemies;
    const player = this.ctx.player;
    if (!world || !enemies || !player) return null;

    _eye.copy(player.eye);
    _dir.copy(player.forward);

    const magnification = Math.max(1, this.effectiveMagnification);
    const tolerance =
      Math.max(PICK_TOLERANCE_MIN, PICK_TOLERANCE_1X / magnification) * toleranceScale;
    const cosTolerance = Math.cos(tolerance);

    let best: EnemySnapshot | null = null;
    let bestDot = cosTolerance;

    for (const snapshot of enemies.all) {
      if (!snapshot.alive) continue;
      _target.copy(snapshot.position);
      _target.y += TORSO_HEIGHT;
      _offset.copy(_target).sub(_eye);
      const distance = _offset.length();
      if (distance < 1e-3) continue;
      _offset.multiplyScalar(1 / distance);
      const dot = _offset.dot(_dir);
      if (dot <= bestDot) continue;
      if (!world.collision.hasLineOfSight(_eye, _target)) continue;
      bestDot = dot;
      best = snapshot;
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // HVT identification
  // -------------------------------------------------------------------------

  private updateIdentification(dt: number): void {
    if (this._identified) {
      this._identifyProgress = 1;
      return;
    }
    const enemies = this.ctx.enemies;
    const player = this.ctx.player;
    const hvt = enemies?.hvt;

    let onTarget = false;
    if (hvt && hvt.alive && player && this.opticsUp) {
      _target.copy(hvt.position);
      _target.y += TORSO_HEIGHT;
      const range = player.eye.distanceTo(_target);
      if (range <= MISSION.identifyMaxRange) {
        const candidate = this.pickContact(IDENTIFY_TOLERANCE_SCALE);
        onTarget = candidate !== null && candidate.id === hvt.id;
      }
    }

    if (onTarget) {
      this._identifyProgress = clamp01(
        this._identifyProgress + dt / Math.max(MISSION.identifySeconds, 1e-3),
      );
      if (this._identifyProgress >= 1 && hvt) {
        this._identified = true;
        hvt.identified = true;
        this.ctx.bus.emit('hvt.identified', {});
      }
    } else if (this._identifyProgress > 0) {
      this._identifyProgress = clamp01(
        this._identifyProgress -
          (dt * IDENTIFY_DECAY_SCALE) / Math.max(MISSION.identifySeconds, 1e-3),
      );
    }
  }
}
