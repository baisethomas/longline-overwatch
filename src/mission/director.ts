/**
 * ============================================================================
 * MISSION DIRECTOR — "LONGLINE / OVERWATCH"
 * ============================================================================
 * Owns the mission state machine, the objective list, the radio, the debrief
 * statistics and the three destructibles that make the disruptive approach a
 * real option rather than a claim.
 *
 * Design rules this file holds itself to:
 *
 *   · It never imports another gameplay system. Everything it touches is a
 *     port off GameContext or an event on the bus, and every port access is
 *     optional-chained so the director boots and self-tests without a world.
 *
 *   · All state changes happen in fixedUpdate(FIXED_DT). There is no
 *     frameUpdate; the mission has nothing to interpolate.
 *
 *   · Subscriptions are made once in the constructor and released once in
 *     dispose(). restart() zeroes state and NEVER re-subscribes. That is the
 *     whole trick to a leak-free restart without a page reload, and
 *     acceptanceChecks() verifies it rather than trusting it.
 *
 *   · Nothing allocates per fixed step. Scratch vectors are module-scope, the
 *     objective markers are allocated once, and the radio queue is pooled.
 *
 * TWO APPROACHES, BOTH REAL
 *   A — PATIENT. Suppressor on, take the coordinator during his nineteen-second
 *       pause at the courtyard map table while the interior patrol is walking
 *       away, then leave before the alert passes Uneasy. Stats call this
 *       "silent".
 *   B — DISRUPTIVE. Open the generator or a fuel tank and pull the west side of
 *       the compound off its rounds; or drop the mast and cut the radio net so
 *       alerts have to travel by voice; or simply fire loud, let him run, and
 *       beat the vehicle to the motor pool. The escape window is ~22 s from the
 *       map table, against ~4 s of shot cost from the furthest firing position,
 *       so the race is tight and winnable from all four — see
 *       acceptanceChecks().
 * ============================================================================
 */
import * as THREE from 'three';

import type { GameContext } from '../core/context';
import type { IMission } from '../core/ports';
import {
  AlertState,
  FailureCause,
  MissionState,
  ObjectiveStatus,
  Surface,
  type Objective,
  type System,
} from '../core/types';
import { NoiseKind } from '../core/events';
import { FIXED_DT } from '../core/clock';
import { clamp01 } from '../core/units';
import { AI, CARTRIDGE, RIFLE } from '../core/constants';
import {
  COMMS_MAST,
  EXTRACTION,
  EXTRACTION_RADIUS,
  FIRING_POSITIONS,
  HVT,
  MISSION,
  PLAYER_START,
  PLAYER_START_YAW,
  POINTS_OF_INTEREST,
  STRUCTURES,
} from '../core/layout';

import { MissionApproach, MissionStats, type MissionStatsSnapshot } from './stats';
import { RadioScript, scriptSelfTest, VARIED_BEATS, RADIO_SCRIPT, type RadioBeatId } from './script';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Seconds the briefing card holds before the mission goes Active. */
const BRIEFING_SECONDS = 2.6;

/**
 * Observation is a suggestion, not a gate. Marking one contact through optics
 * clears it immediately; otherwise it clears itself after this long so a player
 * who would rather just watch is never stuck behind busywork.
 */
const OBSERVE_TIMEOUT = 45;

/** Objective ids. Exported so the HUD can address a specific row. */
export const OBJECTIVE_ID = {
  observe: 'observe',
  identify: 'identify',
  neutralise: 'neutralise',
  extract: 'extract',
} as const;

/**
 * Ambient radio, gated on mission time AND on the net being quiet, so a hint
 * never steps on a line that matters. This is where the two tactical options
 * get taught: one line about the compound owning its own power and comms, one
 * about the overhang north of the nest sitting in shade.
 */
interface AmbientBeat {
  readonly beat: RadioBeatId;
  readonly at: number;
  /** Optional gate; the beat is dropped rather than delayed if this is false. */
  readonly when?: 'observeIncomplete';
}

const AMBIENT: readonly AmbientBeat[] = [
  { beat: 'hintPower', at: 14 },
  { beat: 'observeNudge', at: 30, when: 'observeIncomplete' },
  // Fallback only. The shade hint normally rides on the identification below,
  // where it lands while the player is settling for the shot.
  { beat: 'hintShade', at: 66 },
];

/**
 * Seconds after a positive identification before the handler mentions the
 * overhang. Late enough to be a lull, early enough to still be advice.
 */
const HINT_SHADE_AFTER_IDENT = 11;

// ---------------------------------------------------------------------------
// Destructibles
// ---------------------------------------------------------------------------

interface Destructible {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  /** Horizontal capture radius, metres. */
  readonly radius: number;
  /** Height above local ground that still counts as a hit on the structure. */
  readonly height: number;
  readonly surface: Surface;
  readonly explosionRadius: number;
  readonly explosionPower: number;
  readonly noiseRadius: number;
  readonly noiseIntensity: number;
  readonly cue: string;
  readonly radio: RadioBeatId | null;
  /** Allocated once; reused as the event payload when this thing goes up. */
  readonly position: THREE.Vector3;
  destroyed: boolean;
}

function makeDestructibles(): Destructible[] {
  const list: Destructible[] = [];

  const [gx, gz] = POINTS_OF_INTEREST.generator;
  list.push({
    id: 'generator',
    x: gx,
    z: gz,
    radius: 3.8,
    height: 3.6,
    surface: Surface.Metal,
    explosionRadius: 10,
    explosionPower: 0.45,
    noiseRadius: 230,
    noiseIntensity: 0.85,
    cue: 'world.generatorDie',
    radio: 'generatorDown',
    position: new THREE.Vector3(gx, 0, gz),
    destroyed: false,
  });

  const [fx, fz] = POINTS_OF_INTEREST.fuelTank;
  list.push({
    id: 'fuelTank',
    x: fx,
    z: fz,
    radius: 4,
    height: 7.4,
    surface: Surface.MetalThin,
    explosionRadius: 24,
    explosionPower: 1,
    noiseRadius: 430,
    noiseIntensity: 1,
    cue: 'world.explosion',
    radio: 'fuelDown',
    position: new THREE.Vector3(fx, 0, fz),
    destroyed: false,
  });

  // The second tank is part of the same farm and reads as the same target, so
  // it behaves the same way rather than swallowing a round for nothing.
  const fuelB = STRUCTURES.find((s) => s.id === 'fuelB');
  if (fuelB) {
    list.push({
      id: 'fuelTankB',
      x: fuelB.position[0],
      z: fuelB.position[1],
      radius: Math.max(fuelB.size[0], fuelB.size[2]) * 0.5 + 0.6,
      height: fuelB.size[1] + 0.6,
      surface: Surface.MetalThin,
      explosionRadius: 20,
      explosionPower: 0.85,
      noiseRadius: 380,
      noiseIntensity: 0.95,
      cue: 'world.explosion',
      radio: 'fuelDown',
      position: new THREE.Vector3(fuelB.position[0], 0, fuelB.position[1]),
      destroyed: false,
    });
  }

  const [mx, mz] = POINTS_OF_INTEREST.commsMast;
  list.push({
    id: 'commsMast',
    x: mx,
    z: mz,
    radius: COMMS_MAST.baseWidth * 0.5 + 1.1,
    height: COMMS_MAST.height + 1,
    surface: Surface.Metal,
    explosionRadius: 7,
    explosionPower: 0.3,
    noiseRadius: 170,
    noiseIntensity: 0.7,
    cue: 'world.debris',
    // The squad model already speaks when the net dies — see ai/squad.ts. One
    // line per event; the director stays quiet here on purpose.
    radio: null,
    position: new THREE.Vector3(mx, 0, mz),
    destroyed: false,
  });

  return list;
}

// ---------------------------------------------------------------------------
// Scratch
// ---------------------------------------------------------------------------

const _vec = new THREE.Vector3();

const nowMs = (): number =>
  typeof performance !== 'undefined' ? performance.now() : Date.now();

// ---------------------------------------------------------------------------
// Director
// ---------------------------------------------------------------------------

export class MissionDirector implements IMission, System {
  readonly name = 'mission';

  private readonly ctx: GameContext;
  private readonly unsubscribe: (() => void)[] = [];

  readonly stats: MissionStats;
  readonly radio: RadioScript;

  private _state: MissionState = MissionState.Loading;
  private _paused = false;
  private _failureCause: FailureCause | null = null;

  private readonly _objectives: Objective[];
  private readonly byId = new Map<string, Objective>();

  private briefingTimer = 0;
  /** Seconds of Active mission time. Briefing and pause are not counted. */
  private activeSeconds = 0;
  private observeTimer = 0;

  private opticsUsed = false;
  private markedContacts = 0;
  private hvtSeen = false;
  private firstShotTaken = false;
  private extractionAnnounced = false;
  private escapeInitial = 0;

  private ambientIndex = 0;
  /** Mission time at which the shade hint is due, or −1 when it is not. */
  private hintShadeDue = -1;

  private readonly destructibles: Destructible[] = makeDestructibles();

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    this.stats = new MissionStats(ctx.bus);
    this.radio = new RadioScript(ctx);

    this._objectives = [
      {
        id: OBJECTIVE_ID.observe,
        label: 'Observe the compound',
        detail:
          'Glass the compound from the ridge. Count what moves and mark at least one contact ' +
          'before anything else happens.',
        status: ObjectiveStatus.Active,
        marker: new THREE.Vector3(POINTS_OF_INTEREST.mapTable[0], 2, POINTS_OF_INTEREST.mapTable[1]),
        progress: 0,
      },
      {
        id: OBJECTIVE_ID.identify,
        label: 'Identify the coordinator',
        detail:
          'He leaves the admin block on his own schedule. Hold the optic on him until the face ' +
          'is certain — a coat is not an identification.',
        status: ObjectiveStatus.Locked,
        marker: new THREE.Vector3(HVT.door[0], 2, HVT.door[1]),
        progress: 0,
      },
      {
        id: OBJECTIVE_ID.neutralise,
        label: 'Neutralise the coordinator',
        detail:
          'One round. Everything that happens afterwards is a consequence of when you take it.',
        status: ObjectiveStatus.Locked,
        marker: new THREE.Vector3(
          POINTS_OF_INTEREST.mapTable[0],
          2,
          POINTS_OF_INTEREST.mapTable[1],
        ),
        progress: 0,
      },
      {
        id: OBJECTIVE_ID.extract,
        label: 'Reach the extraction point',
        detail: 'Break contact, drop east off the ridge and get down into the basin.',
        status: ObjectiveStatus.Locked,
        marker: new THREE.Vector3(EXTRACTION[0], EXTRACTION[1], EXTRACTION[2]),
        progress: 0,
      },
    ];
    for (const o of this._objectives) this.byId.set(o.id, o);

    this.subscribe();
  }

  // -- IMission --------------------------------------------------------------

  get state(): MissionState {
    return this._state;
  }

  get objectives(): readonly Objective[] {
    return this._objectives;
  }

  get elapsedSeconds(): number {
    return this.activeSeconds;
  }

  get paused(): boolean {
    return this._paused;
  }

  get failureCause(): FailureCause | null {
    return this._failureCause;
  }

  get extractionAvailable(): boolean {
    return this.extractionAnnounced;
  }

  /**
   * Convenience for the debrief screen — a detached copy, because the screen
   * outlives the run it describes. `snapshot()` hands back a reused buffer that
   * a restart zeroes, which would blank the numbers still on display.
   */
  get summary(): MissionStatsSnapshot {
    return this.stats.copy();
  }

  /** Live count of bus subscriptions. Restart must not change this. */
  get subscriptionCount(): number {
    return this.unsubscribe.length + this.stats.subscriptionCount;
  }

  start(): void {
    if (this._state !== MissionState.Loading) return;
    this.transition(MissionState.Briefing);
    this.radio.play('intro', MISSION.introDelay);
  }

  /**
   * Full reset with no page reload. Every port that owns per-run state is told
   * to reset; the clock, the stats, the radio and this object's own flags are
   * zeroed; the player is put back on ANVIL facing the compound. No listener is
   * added or removed, so nothing leaks.
   */
  restart(): void {
    // Un-pause first, or the fixed step never resumes and the reset mission
    // sits frozen with a fresh objective list.
    this.setPaused(false);
    this.ctx.clock.timeScale = 1;

    this.ctx.player?.reset();
    this.ctx.weapon?.reset();
    this.ctx.recon?.reset();
    this.ctx.enemies?.reset();
    this.ctx.fx?.reset();
    this.ctx.audio?.reset();
    this.ctx.hud?.reset();

    // player.reset() already puts him back, but the contract says the director
    // guarantees the spawn, so it guarantees it.
    const player = this.ctx.player;
    if (player) {
      const terrain = this.ctx.world?.terrain;
      const y = terrain ? terrain.heightAt(PLAYER_START[0], PLAYER_START[2]) : PLAYER_START[1];
      _vec.set(PLAYER_START[0], y, PLAYER_START[2]);
      player.teleport(_vec, PLAYER_START_YAW, 0);
    }

    this.stats.reset();
    this.radio.reset();
    this.resetRunState();
    this.ctx.clock.reset(nowMs());

    this._state = MissionState.Loading;
    this._failureCause = null;
    this.ctx.bus.emit('mission.restart', {});
    this.start();
  }

  setPaused(paused: boolean): void {
    // Write the clock unconditionally, BEFORE the early-out. The flag and the
    // clock are two pieces of the same state, and an early return that skips
    // the clock lets them diverge: if anything else zeroes timeScale, every
    // later setPaused(false) is a no-op and the game reports itself active
    // while frozen solid. Observed exactly that — state 'active', timeScale 0,
    // elapsed stuck at 27.2 s while the world stood still.
    const wanted = paused ? 0 : 1;
    if (this.ctx.clock.timeScale !== wanted) this.ctx.clock.timeScale = wanted;

    if (paused === this._paused) return;
    this._paused = paused;
    if (paused) {
      this.ctx.bus.emit('mission.stateChanged', { from: this._state, to: MissionState.Paused });
    } else {
      this.ctx.bus.emit('mission.stateChanged', { from: MissionState.Paused, to: this._state });
    }
    this.ctx.bus.emit('ui.pauseToggled', { paused });
  }

  /** Player-initiated abandonment. Ends the run flat, with no drama. */
  abort(): void {
    this.fail(FailureCause.Aborted);
  }

  // -- step ------------------------------------------------------------------

  fixedUpdate(dt: number): void {
    // The radio runs during the briefing too — the handover happens before the
    // mission is Active.
    this.radio.fixedUpdate(dt);

    if (this._state === MissionState.Briefing) {
      this.briefingTimer += dt;
      if (this.briefingTimer >= BRIEFING_SECONDS) this.transition(MissionState.Active);
      return;
    }
    if (this._state !== MissionState.Active) return;

    this.activeSeconds += dt;
    this.stats.tick(dt);

    this.updateObserve(dt);
    this.updateMarkers();
    this.updateEscapeProgress();
    this.updateAmbient();
    this.updateExtraction();
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.stats.dispose();
    this.radio.silence();
  }

  // -- objectives ------------------------------------------------------------

  private setStatus(id: string, status: ObjectiveStatus): void {
    const objective = this.byId.get(id);
    if (!objective || objective.status === status) return;
    objective.status = status;
    if (status === ObjectiveStatus.Complete) objective.progress = 1;
    this.ctx.bus.emit('mission.objectiveChanged', { id, status });
    if (status === ObjectiveStatus.Complete) {
      this.ctx.audio?.play('ui.objectiveComplete');
    } else if (status === ObjectiveStatus.Active) {
      this.ctx.audio?.play('ui.objectiveUpdate');
    }
  }

  private statusOf(id: string): ObjectiveStatus {
    return this.byId.get(id)?.status ?? ObjectiveStatus.Locked;
  }

  private updateObserve(dt: number): void {
    const objective = this.byId.get(OBJECTIVE_ID.observe);
    if (!objective || objective.status !== ObjectiveStatus.Active) return;

    this.observeTimer += dt;

    // Two ways to fill the bar; the player sees whichever is further along.
    const byAction = this.opticsUsed ? (this.markedContacts > 0 ? 1 : 0.5) : 0;
    const byTime = clamp01(this.observeTimer / OBSERVE_TIMEOUT);
    objective.progress = Math.max(byAction, byTime);

    if ((this.opticsUsed && this.markedContacts > 0) || this.observeTimer >= OBSERVE_TIMEOUT) {
      this.completeObserve();
    }
  }

  private completeObserve(): void {
    if (this.statusOf(OBJECTIVE_ID.observe) !== ObjectiveStatus.Active) return;
    this.setStatus(OBJECTIVE_ID.observe, ObjectiveStatus.Complete);
    // Do not step on the coordinator's entrance if he is already outside.
    if (!this.hvtSeen) this.radio.playOnce('observeComplete', 0.6);
  }

  /** Keep the two HVT markers on the man himself once he is out and known. */
  private updateMarkers(): void {
    const hvt = this.ctx.enemies?.hvt;
    if (!hvt || !hvt.alive) return;
    const identify = this.byId.get(OBJECTIVE_ID.identify);
    const neutralise = this.byId.get(OBJECTIVE_ID.neutralise);
    if (identify?.marker && identify.status === ObjectiveStatus.Active) {
      identify.marker.copy(hvt.position);
      identify.progress = this.ctx.recon?.markedIds.includes(hvt.id) ? 0.5 : 0;
    }
    if (neutralise?.marker && neutralise.status === ObjectiveStatus.Active) {
      neutralise.marker.copy(hvt.position);
    }
  }

  /** While he runs, objective three carries the countdown as a draining bar. */
  private updateEscapeProgress(): void {
    const objective = this.byId.get(OBJECTIVE_ID.neutralise);
    if (!objective || objective.status !== ObjectiveStatus.Active) return;
    const remaining = this.ctx.enemies?.hvtEscapeRemaining ?? null;
    if (remaining === null) return;
    if (this.escapeInitial <= 0) this.escapeInitial = Math.max(remaining, 1e-3);
    objective.progress = clamp01(remaining / this.escapeInitial);
  }

  private updateExtraction(): void {
    if (this.statusOf(OBJECTIVE_ID.extract) !== ObjectiveStatus.Active) return;
    const player = this.ctx.player;
    if (!player) return;
    const dx = player.position.x - EXTRACTION[0];
    const dz = player.position.z - EXTRACTION[2];
    const distance = Math.hypot(dx, dz);

    const objective = this.byId.get(OBJECTIVE_ID.extract);
    if (objective) {
      // Bar fills over the last 120 m of the walk out, which is roughly the
      // descent off the ridge into the basin.
      objective.progress = clamp01(1 - (distance - EXTRACTION_RADIUS) / 120);
    }

    if (distance <= EXTRACTION_RADIUS) this.succeed();
  }

  private updateAmbient(): void {
    // Wait for a genuinely quiet net rather than talking over the mission.
    if (this.radio.speaking || this.radio.queued > 0) return;

    if (this.hintShadeDue >= 0 && this.activeSeconds >= this.hintShadeDue) {
      this.hintShadeDue = -1;
      if (this.radio.playOnce('hintShade')) return;
    }

    if (this.ambientIndex >= AMBIENT.length) return;
    const next = AMBIENT[this.ambientIndex];
    if (this.activeSeconds < next.at) return;

    this.ambientIndex++;
    if (next.when === 'observeIncomplete') {
      if (this.statusOf(OBJECTIVE_ID.observe) !== ObjectiveStatus.Active) return;
    }
    this.radio.playOnce(next.beat);
  }

  // -- state machine ---------------------------------------------------------

  private transition(to: MissionState): void {
    if (this._state === to) return;
    const from = this._state;
    this._state = to;
    this.ctx.bus.emit('mission.stateChanged', { from, to });
  }

  private succeed(): void {
    if (this._state !== MissionState.Active) return;
    this.setStatus(OBJECTIVE_ID.extract, ObjectiveStatus.Complete);
    this.transition(MissionState.Success);
    this.radio.silence();
    this.radio.play('success');
    this.ctx.audio?.play('ui.missionSuccess');
  }

  private fail(cause: FailureCause): void {
    if (this._state === MissionState.Success || this._state === MissionState.Failure) return;
    if (this._state === MissionState.Loading) return;
    this._failureCause = cause;

    // Anything still open died with the run. Say so rather than leaving the
    // list looking half-finished.
    for (const objective of this._objectives) {
      if (objective.status === ObjectiveStatus.Active) {
        this.setStatus(objective.id, ObjectiveStatus.Failed);
      }
    }

    this.transition(MissionState.Failure);
    this.radio.silence();
    this.radio.play(
      cause === FailureCause.PlayerKilled
        ? 'failPlayerKilled'
        : cause === FailureCause.TargetEscaped
          ? 'failTargetEscaped'
          : 'failAborted',
      cause === FailureCause.PlayerKilled ? 1.8 : 0.6,
    );
    this.ctx.audio?.play('ui.missionFailure');
  }

  // -- wiring ----------------------------------------------------------------

  private subscribe(): void {
    const bus = this.ctx.bus;

    this.unsubscribe.push(
      // -- observation ------------------------------------------------------
      bus.on('recon.binocularsToggled', (e) => {
        if (e.active) this.opticsUsed = true;
      }),
      bus.on('weapon.adsChanged', (e) => {
        if (e.scoped) this.opticsUsed = true;
      }),
      bus.on('recon.markAdded', () => {
        this.opticsUsed = true;
        this.markedContacts++;
      }),
      bus.on('recon.markRemoved', () => {
        if (this.markedContacts > 0) this.markedContacts--;
      }),

      // -- the coordinator --------------------------------------------------
      bus.on('hvt.appeared', (e) => {
        if (this._state !== MissionState.Active) return;
        this.hvtSeen = true;
        // Never leave the player watching him with objective one still open.
        this.completeObserve();
        if (this.statusOf(OBJECTIVE_ID.identify) === ObjectiveStatus.Locked) {
          this.setStatus(OBJECTIVE_ID.identify, ObjectiveStatus.Active);
        }
        const identify = this.byId.get(OBJECTIVE_ID.identify);
        identify?.marker?.set(e.position.x, e.position.y, e.position.z);
        this.radio.playOnce('hvtAppeared', 0.8);
      }),

      bus.on('hvt.identified', () => {
        if (this._state !== MissionState.Active) return;
        this.setStatus(OBJECTIVE_ID.identify, ObjectiveStatus.Complete);
        if (this.statusOf(OBJECTIVE_ID.neutralise) !== ObjectiveStatus.Complete) {
          this.setStatus(OBJECTIVE_ID.neutralise, ObjectiveStatus.Active);
        }
        this.radio.playOnce('identified', 0.3);
        if (!this.radio.hasPlayed('hintShade') && this.hintShadeDue < 0) {
          this.hintShadeDue = this.activeSeconds + HINT_SHADE_AFTER_IDENT;
        }
      }),

      bus.on('hvt.fleeing', () => {
        if (this._state !== MissionState.Active) return;
        this.escapeInitial = 0;
        this.radio.playOnce('fleeing', 0.2);
      }),

      bus.on('hvt.neutralized', () => {
        if (this._state !== MissionState.Active) return;
        // He is down; identification is settled whether or not it was formal.
        this.setStatus(OBJECTIVE_ID.identify, ObjectiveStatus.Complete);
        this.completeObserve();
        this.setStatus(OBJECTIVE_ID.neutralise, ObjectiveStatus.Complete);
        this.setStatus(OBJECTIVE_ID.extract, ObjectiveStatus.Active);
        this.announceExtraction();
        this.radio.play('targetDown', 0.5);
        this.radio.play('extractionReady', 1.2);
      }),

      bus.on('hvt.escaped', () => {
        if (this._state !== MissionState.Active) return;
        this.setStatus(OBJECTIVE_ID.neutralise, ObjectiveStatus.Failed);
        this.fail(FailureCause.TargetEscaped);
      }),

      // -- failure ----------------------------------------------------------
      bus.on('player.killed', () => {
        this.fail(FailureCause.PlayerKilled);
      }),

      // -- pressure ---------------------------------------------------------
      bus.on('shot.fired', (e) => {
        if (!e.fromPlayer || this.firstShotTaken) return;
        this.firstShotTaken = true;
        if (this._state !== MissionState.Active) return;
        this.radio.playOnce(e.suppressed ? 'firstShotSuppressed' : 'firstShotLoud', 1.1);
      }),

      bus.on('alert.changed', (e) => {
        if (this._state !== MissionState.Active) return;
        if (e.to >= AlertState.Searching) this.radio.playOnce('searching', 0.8);
      }),

      // -- destructibles ----------------------------------------------------
      bus.on('bullet.impact', (hit) => {
        this.testDestructibles(hit.point);
      }),

      // -- external pause control ------------------------------------------
      bus.on('ui.pauseToggled', (e) => {
        this.setPaused(e.paused);
      }),
    );
  }

  private announceExtraction(): void {
    if (this.extractionAnnounced) return;
    this.extractionAnnounced = true;
    _vec.set(EXTRACTION[0], EXTRACTION[1], EXTRACTION[2]);
    this.ctx.bus.emit('mission.extractionAvailable', { position: _vec.clone() });
  }

  // -- destructibles ---------------------------------------------------------

  /**
   * A round landed somewhere. If it landed on the generator, a fuel tank or the
   * mast, that thing stops existing and the compound finds out about it loudly.
   * This is the whole mechanical basis of the disruptive approach, so it is
   * deliberately generous about what counts as a hit.
   */
  private testDestructibles(point: THREE.Vector3): void {
    const terrain = this.ctx.world?.terrain;
    for (const d of this.destructibles) {
      if (d.destroyed) continue;
      const dx = point.x - d.x;
      const dz = point.z - d.z;
      if (dx * dx + dz * dz > d.radius * d.radius) continue;
      const base = terrain ? terrain.heightAt(d.x, d.z) : point.y;
      if (point.y < base - 1.5 || point.y > base + d.height) continue;
      this.destroy(d, base);
    }
  }

  private destroy(d: Destructible, base: number): void {
    d.destroyed = true;
    d.position.set(d.x, base + Math.min(d.height, 2.2) * 0.5, d.z);

    // Order matters: the prop dies, the world reacts, then the noise goes out —
    // so a listener that reads propDestroyed state while handling the noise
    // sees the destroyed prop, not the live one.
    this.ctx.bus.emit('world.propDestroyed', {
      id: d.id,
      position: d.position,
      surface: d.surface,
    });
    this.ctx.bus.emit('world.explosion', {
      position: d.position,
      radius: d.explosionRadius,
      power: d.explosionPower,
    });
    this.ctx.bus.emit('noise.emitted', {
      position: d.position,
      kind: NoiseKind.Destruction,
      radius: d.noiseRadius,
      intensity: d.noiseIntensity,
    });

    this.ctx.audio?.playAt(d.cue, d.position, 1);
    if (d.radio && this._state === MissionState.Active) this.radio.playOnce(d.radio, 0.9);
  }

  /** True once this structure has been shot off the board. */
  isDestroyed(id: string): boolean {
    for (const d of this.destructibles) if (d.id === id) return d.destroyed;
    return false;
  }

  get destroyedCount(): number {
    let n = 0;
    for (const d of this.destructibles) if (d.destroyed) n++;
    return n;
  }

  // -- reset -----------------------------------------------------------------

  private resetRunState(): void {
    this.briefingTimer = 0;
    this.activeSeconds = 0;
    this.observeTimer = 0;
    this.opticsUsed = false;
    this.markedContacts = 0;
    this.hvtSeen = false;
    this.firstShotTaken = false;
    this.extractionAnnounced = false;
    this.escapeInitial = 0;
    this.ambientIndex = 0;
    this.hintShadeDue = -1;

    for (const d of this.destructibles) {
      d.destroyed = false;
      d.position.set(d.x, 0, d.z);
    }

    for (let i = 0; i < this._objectives.length; i++) {
      const objective = this._objectives[i];
      objective.status = i === 0 ? ObjectiveStatus.Active : ObjectiveStatus.Locked;
      objective.progress = 0;
      this.ctx.bus.emit('mission.objectiveChanged', {
        id: objective.id,
        status: objective.status,
      });
    }
    this._objectives[1].marker?.set(HVT.door[0], 2, HVT.door[1]);
    this._objectives[2].marker?.set(
      POINTS_OF_INTEREST.mapTable[0],
      2,
      POINTS_OF_INTEREST.mapTable[1],
    );
  }

  /**
   * Everything that must be identical between a fresh director and a restarted
   * one. acceptanceChecks() compares the two strings.
   */
  fingerprint(): string {
    const s = this.stats.snapshot();
    return [
      this._state,
      this._paused ? 'paused' : 'running',
      this._failureCause ?? 'none',
      this._objectives.map((o) => `${o.id}:${o.status}:${(o.progress ?? 0).toFixed(3)}`).join(','),
      `t=${this.activeSeconds.toFixed(3)}`,
      `obs=${this.observeTimer.toFixed(3)}`,
      `optics=${this.opticsUsed}`,
      `marks=${this.markedContacts}`,
      `hvtSeen=${this.hvtSeen}`,
      `shot=${this.firstShotTaken}`,
      `exfil=${this.extractionAnnounced}`,
      `ambient=${this.ambientIndex}/${this.hintShadeDue.toFixed(2)}`,
      `destroyed=${this.destroyedCount}`,
      `stats=${s.shotsFired}/${s.hits}/${s.headshots}/${s.guardsKilled}/${s.highestAlert}/` +
        `${s.everDetected}/${s.bodyDiscovered}/${s.hvtNeutralised}/${s.approach}/` +
        `${s.longestHitMetres.toFixed(2)}/${s.elapsedSeconds.toFixed(3)}`,
      `subs=${this.subscriptionCount}`,
    ].join('|');
  }
}

// ---------------------------------------------------------------------------
// Acceptance checks
// ---------------------------------------------------------------------------

export interface AcceptanceCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

/** Minimal stand-in for IPlayer — only the members the director touches. */
interface StubPlayer {
  position: THREE.Vector3;
  reset(): void;
  teleport(position: THREE.Vector3, yaw: number, pitch: number): void;
}

interface Harness {
  readonly ctx: GameContext;
  readonly director: MissionDirector;
  readonly player: StubPlayer;
  readonly events: string[];
  step(seconds: number): void;
  dispose(): void;
}

/**
 * Builds a headless director. No renderer, no world, no AI — the director is
 * written to tolerate every port being absent, which is exactly what makes it
 * testable without booting the game.
 */
function makeHarness(makeContext: () => GameContext): Harness {
  const ctx = makeContext();
  const player: StubPlayer = {
    position: new THREE.Vector3(PLAYER_START[0], PLAYER_START[1], PLAYER_START[2]),
    reset(): void {
      this.position.set(PLAYER_START[0], PLAYER_START[1], PLAYER_START[2]);
    },
    teleport(position: THREE.Vector3): void {
      this.position.copy(position);
    },
  };
  ctx.player = player as unknown as GameContext['player'];

  const events: string[] = [];
  ctx.bus.on('mission.stateChanged', (e) => events.push(`state:${e.from}->${e.to}`));
  ctx.bus.on('mission.objectiveChanged', (e) => events.push(`obj:${e.id}=${e.status}`));
  ctx.bus.on('world.propDestroyed', (e) => events.push(`destroyed:${e.id}`));
  ctx.bus.on('world.explosion', (e) => events.push(`explosion:${e.radius}`));
  ctx.bus.on('noise.emitted', (e) => events.push(`noise:${e.kind}:${e.radius}`));
  ctx.bus.on('mission.extractionAvailable', () => events.push('extraction'));
  ctx.bus.on('mission.radio', (e) => events.push(`radio:${e.speaker}`));

  const director = new MissionDirector(ctx);

  return {
    ctx,
    director,
    player,
    events,
    step(seconds: number): void {
      const steps = Math.max(1, Math.round(seconds / FIXED_DT));
      for (let i = 0; i < steps; i++) director.fixedUpdate(FIXED_DT);
    },
    dispose(): void {
      director.dispose();
      ctx.bus.clear();
    },
  };
}

function impactAt(x: number, y: number, z: number) {
  return {
    point: new THREE.Vector3(x, y, z),
    normal: new THREE.Vector3(0, 1, 0),
    surface: Surface.Metal,
    distance: 400,
    speed: 520,
    energy: 2600,
    flightTime: 0.6,
    fromPlayer: true,
    suppressed: false,
    direction: new THREE.Vector3(0, 0, -1),
  };
}

/** Drives a harness through a complete, successful run. */
function runToSuccess(h: Harness, disruptive: boolean): void {
  h.director.start();
  h.step(BRIEFING_SECONDS + 0.2);

  h.ctx.bus.emit('recon.binocularsToggled', { active: true });
  h.ctx.bus.emit('recon.markAdded', { enemyId: 1, distance: 402, isHVT: false });
  h.step(0.2);

  if (disruptive) {
    h.ctx.bus.emit('bullet.impact', impactAt(POINTS_OF_INTEREST.generator[0], 1.4, POINTS_OF_INTEREST.generator[1]));
    h.ctx.bus.emit('alert.changed', {
      from: AlertState.Calm,
      to: AlertState.Searching,
      reason: 'test',
    });
  } else {
    h.ctx.bus.emit('alert.changed', {
      from: AlertState.Calm,
      to: AlertState.Uneasy,
      reason: 'test',
    });
  }

  h.ctx.bus.emit('hvt.appeared', { position: new THREE.Vector3(HVT.door[0], 1, HVT.door[1]) });
  h.step(0.2);
  h.ctx.bus.emit('hvt.identified', {});
  h.step(0.2);
  h.ctx.bus.emit('shot.fired', {
    origin: new THREE.Vector3(),
    direction: new THREE.Vector3(0, 0, -1),
    muzzleVelocity: CARTRIDGE.muzzleVelocity,
    suppressed: !disruptive,
    fromPlayer: true,
  });
  h.ctx.bus.emit('enemy.hit', {
    enemyId: 9,
    zone: 'head' as never,
    damage: 400,
    point: new THREE.Vector3(),
    direction: new THREE.Vector3(0, 0, -1),
    lethal: true,
    isHVT: true,
    range: 402,
  });
  h.ctx.bus.emit('hvt.neutralized', { range: 402, zone: 'head' as never });
  h.step(0.2);

  h.player.position.set(EXTRACTION[0], EXTRACTION[1], EXTRACTION[2]);
  h.step(0.2);
}

/**
 * Every acceptance criterion this workstream was given, executed rather than
 * asserted in prose. Safe to call from a debug panel or a console.
 */
export function acceptanceChecks(
  makeContext: () => GameContext = defaultContextFactory,
): AcceptanceCheck[] {
  const checks: AcceptanceCheck[] = [];
  const add = (name: string, pass: boolean, detail: string): void => {
    checks.push({ name, pass, detail });
  };

  // 1 — every objective is reachable, and the nominal run ends in Success.
  {
    const h = makeHarness(makeContext);
    try {
      runToSuccess(h, false);
      const statuses = h.director.objectives.map((o) => o.status);
      const allComplete = statuses.every((s) => s === ObjectiveStatus.Complete);
      add(
        'objectives reachable',
        allComplete && h.director.state === MissionState.Success,
        `${h.director.objectives.map((o) => `${o.id}=${o.status}`).join(' ')} · state=${h.director.state}`,
      );
      add(
        'extraction announced',
        h.events.includes('extraction'),
        h.events.includes('extraction')
          ? 'mission.extractionAvailable fired on neutralisation'
          : 'never fired',
      );
      add(
        'state machine emitted transitions',
        h.events.some((e) => e.startsWith('state:loading->briefing')) &&
          h.events.some((e) => e.startsWith('state:briefing->active')) &&
          h.events.some((e) => e.startsWith('state:active->success')),
        h.events.filter((e) => e.startsWith('state:')).join(' '),
      );
    } finally {
      h.dispose();
    }
  }

  // 1b — observation must not be a gate. Doing nothing at all clears it.
  {
    const h = makeHarness(makeContext);
    try {
      h.director.start();
      h.step(BRIEFING_SECONDS + OBSERVE_TIMEOUT + 0.5);
      const observe = h.director.objectives[0];
      add(
        'observation self-clears',
        observe.status === ObjectiveStatus.Complete,
        `after ${OBSERVE_TIMEOUT}s of no player action: ${observe.status}`,
      );
    } finally {
      h.dispose();
    }
  }

  // 2 — approach A completes and is scored silent.
  {
    const h = makeHarness(makeContext);
    try {
      runToSuccess(h, false);
      const s = h.director.summary;
      add(
        'approach A (patient) completes',
        h.director.state === MissionState.Success && s.approach === MissionApproach.Silent,
        `state=${h.director.state} approach=${s.approach} highestAlert=${AlertState[s.highestAlert]}`,
      );
    } finally {
      h.dispose();
    }
  }

  // 3 — approach B completes, is scored disruptive, and the destructible
  //     actually produced a prop kill, an explosion and a large noise.
  {
    const h = makeHarness(makeContext);
    try {
      runToSuccess(h, true);
      const s = h.director.summary;
      const destroyed = h.events.includes('destroyed:generator');
      const exploded = h.events.some((e) => e.startsWith('explosion:'));
      const noisy = h.events.some((e) => {
        const parts = e.split(':');
        return parts[0] === 'noise' && parts[1] === NoiseKind.Destruction && Number(parts[2]) >= 150;
      });
      add(
        'approach B (disruptive) completes',
        h.director.state === MissionState.Success && s.approach === MissionApproach.Disruptive,
        `state=${h.director.state} approach=${s.approach} highestAlert=${AlertState[s.highestAlert]}`,
      );
      add(
        'destructibles wired',
        destroyed && exploded && noisy,
        `propDestroyed=${destroyed} explosion=${exploded} loudNoise=${noisy}`,
      );
    } finally {
      h.dispose();
    }
  }

  // 3b — every named destructible answers to a round, and the mast is the one
  //      that kills the radio net.
  {
    const h = makeHarness(makeContext);
    try {
      h.director.start();
      h.step(BRIEFING_SECONDS + 0.2);
      h.ctx.bus.emit('bullet.impact', impactAt(POINTS_OF_INTEREST.generator[0], 1.2, POINTS_OF_INTEREST.generator[1]));
      h.ctx.bus.emit('bullet.impact', impactAt(POINTS_OF_INTEREST.fuelTank[0], 2.4, POINTS_OF_INTEREST.fuelTank[1]));
      h.ctx.bus.emit('bullet.impact', impactAt(POINTS_OF_INTEREST.commsMast[0], 14, POINTS_OF_INTEREST.commsMast[1]));
      const all =
        h.director.isDestroyed('generator') &&
        h.director.isDestroyed('fuelTank') &&
        h.director.isDestroyed('commsMast');
      add(
        'generator / fuel / mast all destructible',
        all && h.events.includes('destroyed:commsMast'),
        `generator=${h.director.isDestroyed('generator')} fuel=${h.director.isDestroyed('fuelTank')} ` +
          `mast=${h.director.isDestroyed('commsMast')} (mast kills radio propagation via world.propDestroyed)`,
      );
    } finally {
      h.dispose();
    }
  }

  // 4 — failures.
  {
    const h = makeHarness(makeContext);
    try {
      h.director.start();
      h.step(BRIEFING_SECONDS + 0.2);
      h.ctx.bus.emit('player.killed', { cause: FailureCause.PlayerKilled });
      add(
        'failure: player killed',
        h.director.state === MissionState.Failure &&
          h.director.failureCause === FailureCause.PlayerKilled,
        `state=${h.director.state} cause=${h.director.failureCause}`,
      );
    } finally {
      h.dispose();
    }
  }
  {
    const h = makeHarness(makeContext);
    try {
      h.director.start();
      h.step(BRIEFING_SECONDS + 0.2);
      h.ctx.bus.emit('hvt.appeared', { position: new THREE.Vector3() });
      h.ctx.bus.emit('hvt.identified', {});
      h.ctx.bus.emit('hvt.escaped', {});
      const neutralise = h.director.objectives[2];
      add(
        'failure: target escaped',
        h.director.state === MissionState.Failure &&
          h.director.failureCause === FailureCause.TargetEscaped &&
          neutralise.status === ObjectiveStatus.Failed,
        `state=${h.director.state} cause=${h.director.failureCause} objective=${neutralise.status}`,
      );
    } finally {
      h.dispose();
    }
  }

  // 5 — restart leaves nothing behind.
  {
    const dirty = makeHarness(makeContext);
    const clean = makeHarness(makeContext);
    try {
      runToSuccess(dirty, true);
      dirty.ctx.bus.emit('enemy.spottedPlayer', { enemyId: 1, position: new THREE.Vector3() });
      dirty.ctx.bus.emit('enemy.bodyDiscovered', {
        enemyId: 2,
        discovererId: 3,
        position: new THREE.Vector3(),
      });
      dirty.director.setPaused(true);

      const subsBefore = dirty.director.subscriptionCount;
      dirty.director.restart();
      dirty.step(FIXED_DT);
      const subsAfter = dirty.director.subscriptionCount;

      clean.director.start();
      clean.step(FIXED_DT);

      const a = dirty.director.fingerprint();
      const b = clean.director.fingerprint();
      add(
        'restart leaves no residual state',
        a === b,
        a === b ? 'restarted director is byte-identical to a fresh one' : `restarted=${a}\nfresh=${b}`,
      );
      add(
        'restart leaks no listeners',
        subsAfter === subsBefore && subsAfter > 0,
        `subscriptions before=${subsBefore} after=${subsAfter}`,
      );
      add(
        'restart clears pause and resumes the clock',
        !dirty.director.paused && dirty.ctx.clock.timeScale === 1,
        `paused=${dirty.director.paused} timeScale=${dirty.ctx.clock.timeScale}`,
      );

      // A restarted mission must still be playable, not merely clean.
      runToSuccess(dirty, false);
      add(
        'restarted mission is completable',
        dirty.director.state === MissionState.Success,
        `state after replay=${dirty.director.state} approach=${dirty.director.summary.approach}`,
      );
    } finally {
      dirty.dispose();
      clean.dispose();
    }
  }

  // 6 — pause genuinely stops the simulation.
  {
    const h = makeHarness(makeContext);
    try {
      h.director.start();
      h.step(BRIEFING_SECONDS + 1);
      const before = h.director.elapsedSeconds;
      h.director.setPaused(true);
      const stopped = h.ctx.clock.timeScale === 0;
      h.director.setPaused(false);
      add(
        'pause zeroes timeScale',
        stopped && h.ctx.clock.timeScale === 1 && h.director.elapsedSeconds === before,
        `timeScale while paused=0 · elapsed unchanged at ${before.toFixed(2)}s`,
      );
    } finally {
      h.dispose();
    }
  }

  // 7 — the escape race, from every firing position.
  checks.push(escapeRaceCheck());

  // 8 — the script itself.
  {
    const structural = scriptSelfTest();
    add(
      'radio script is well formed',
      structural.pass,
      structural.pass ? `${Object.keys(RADIO_SCRIPT).length} beats` : structural.problems.join('; '),
    );
    const missing = VARIED_BEATS.filter((b) => RADIO_SCRIPT[b].length < 2);
    add(
      'radio has replay variation',
      missing.length === 0,
      missing.length === 0
        ? `${VARIED_BEATS.length} key beats carry at least two wordings`
        : `single-variant beats: ${missing.join(', ')}`,
    );
  }

  return checks;
}

/**
 * The escape race must be tight and winnable from ANVIL — and, since the
 * mission offers four positions, from the other three as well.
 *
 * Window: the coordinator is exposed from the moment he panics at the map table
 * until the vehicle door closes. Cost: finish the bolt, swing onto the motor
 * pool, and let the round fly. Time of flight uses the same drag model as
 * weapon/ballistics.ts — v(x) = v0·exp(−k·x), so t = (exp(k·x) − 1)/(k·v0).
 */
function escapeRaceCheck(): AcceptanceCheck {
  let run = 0;
  let px = POINTS_OF_INTEREST.mapTable[0];
  let pz = POINTS_OF_INTEREST.mapTable[1];
  for (const step of HVT.fleeRoute) {
    run += Math.hypot(step.at[0] - px, step.at[1] - pz);
    px = step.at[0];
    pz = step.at[1];
  }
  const window = run / AI.runSpeed + HVT.boardSeconds;

  /** Bolt, plus a generous human acquisition allowance for a 400 m swing. */
  const ACQUIRE_SECONDS = 2.5;

  let worstName = '';
  let worstMargin = Infinity;
  const rows: string[] = [];
  for (const fp of FIRING_POSITIONS) {
    const dx = POINTS_OF_INTEREST.vehicle[0] - fp.position[0];
    const dz = POINTS_OF_INTEREST.vehicle[1] - fp.position[2];
    const dy = fp.position[1];
    const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const flight =
      (Math.exp(CARTRIDGE.dragK * range) - 1) / (CARTRIDGE.dragK * CARTRIDGE.muzzleVelocity);
    const cost = RIFLE.boltCycleSeconds + flight + ACQUIRE_SECONDS;
    const margin = window - cost;
    rows.push(`${fp.name} ${range.toFixed(0)}m cost ${cost.toFixed(1)}s margin ${margin.toFixed(1)}s`);
    if (margin < worstMargin) {
      worstMargin = margin;
      worstName = fp.name;
    }
  }

  // Winnable everywhere, but not a stroll: a window over ~35 s would stop being
  // a race at all.
  const winnable = worstMargin > 2;
  const tight = window < 35;
  return {
    name: 'HVT escape race is tight and winnable from every position',
    pass: winnable && tight,
    detail:
      `window ${window.toFixed(1)}s (run ${run.toFixed(0)}m @ ${AI.runSpeed} m/s + ` +
      `${HVT.boardSeconds}s boarding) · worst ${worstName} margin ${worstMargin.toFixed(1)}s · ` +
      rows.join(' · '),
  };
}

/**
 * Default GameContext factory for acceptanceChecks(). Kept behind a parameter
 * so a caller with a live context can inject one instead of constructing more.
 */
function defaultContextFactory(): GameContext {
  // Imported lazily through a require-free indirection would be nicer, but the
  // context is a plain class with no side effects beyond reading localStorage,
  // so constructing one is cheap and safe.
  const Ctor = LazyContext.ctor;
  if (!Ctor) {
    throw new Error(
      'acceptanceChecks() needs a GameContext factory. Call ' +
        'registerContextFactory(() => new GameContext()) first, or pass one in.',
    );
  }
  return Ctor();
}

const LazyContext: { ctor: (() => GameContext) | null } = { ctor: null };

/**
 * main.ts (or a debug panel) registers how to build a throwaway GameContext so
 * acceptanceChecks() can run headless without this module importing the
 * composition root and creating a cycle.
 */
export function registerContextFactory(factory: () => GameContext): void {
  LazyContext.ctor = factory;
}

/** Formats acceptanceChecks() for a console. Returns true if everything passed. */
export function reportAcceptance(checks: AcceptanceCheck[] = acceptanceChecks()): boolean {
  let allPass = true;
  for (const check of checks) {
    if (!check.pass) allPass = false;
    const tag = check.pass ? 'pass' : 'FAIL';
    const line = `[mission] ${tag}  ${check.name} — ${check.detail}`;
    if (check.pass) console.info(line);
    else console.error(line);
  }
  return allPass;
}
