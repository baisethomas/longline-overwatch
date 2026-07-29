/**
 * ============================================================================
 * COMBATANT — the per-man state machine
 * ============================================================================
 *
 * Everything below reads `this.belief` and nothing else. There is no call to
 * `ctx.player` anywhere in this file, deliberately and permanently: the only
 * code allowed to look at the truth is ai/perception.ts, and it hands over a
 * degraded version through `applyVision` and `receiveStimulus`. If a guard
 * shoots at where you are, it is because he worked it out.
 *
 * BEHAVIOURAL COMMITMENTS
 *   · A scanning guard PAUSES at the ends of his arc. Constant angular rate
 *     reads as a turret and destroys the illusion instantly.
 *   · A guard under fire from a known bearing MOVES after
 *     `AI.repositionAfterShots` rounds. Standing still while being shot is the
 *     clearest possible tell that the AI is fake.
 *   · A guard in cover STAYS behind the geometry and peeks on a broken rhythm,
 *     rather than standing next to it looking brave.
 *   · A wounded guard reacts differently from a near miss and differently
 *     again from a confirmed sighting: he staggers, he shouts, he goes to
 *     ground, and his belief snaps to a confident bearing.
 * ============================================================================
 */
import * as THREE from 'three';

import { AI, RIFLE } from '../core/constants';
import type { GameContext } from '../core/context';
import { NoiseKind } from '../core/events';
import { COVER_POINTS, HVT, type PatrolDef, type Vec2 } from '../core/layout';
import type { CapsuleSweepResult } from '../core/ports';
import { Rng } from '../core/rng';
import {
  AlertState,
  EnemyState,
  HitZone,
  StimulusKind,
  Surface,
  type EnemySnapshot,
  type ThreatBelief,
} from '../core/types';
import {
  angleDelta,
  bearingToCardinal,
  clamp,
  clamp01,
  damp,
  smootherstep,
  vectorToYaw,
  wrapAngle,
  yawToBearing,
} from '../core/units';
import { FigureGait, type Figure, type FigurePose } from './figureTypes';
import {
  applyStimulusToBelief,
  createBelief,
  createStimulusRecord,
  resetBelief,
  SIGHT_HOLD_SECONDS,
  type PerceptionAgent,
  type StimulusRecord,
} from './perception';
import type { Squad, SquadMember, SquadReport } from './squad';

// ---------------------------------------------------------------------------
// Local tuning. Nothing here shadows a value from core/constants.ts.
// ---------------------------------------------------------------------------

/** Fixed steps between capsule collision resolves. 9 agents, so this is cheap. */
const MOVE_RESOLVE_STEPS = 4;
/** Fixed steps between line-of-sight probes for nearby corpses. */
const BODY_PROBE_STEPS = 12;

/** Seconds a guard holds a suspicion before going to look. */
const SUSPICIOUS_HOLD_SECONDS = 3.2;
/** Seconds spent poking around a believed position before giving up on it. */
const INVESTIGATE_SECONDS = 19;
/** Seconds spent standing at a search point sweeping. */
const SEARCH_DWELL_MIN = 4;
const SEARCH_DWELL_MAX = 7.5;

/** Cover peek rhythm. Deliberately irregular. */
const HIDE_SECONDS_MIN = 1.3;
const HIDE_SECONDS_MAX = 2.9;
const PEEK_SECONDS_MIN = 0.9;
const PEEK_SECONDS_MAX = 1.9;

/** Seconds a wounded man is off balance. */
const STAGGER_SECONDS = 1.1;
/** Minimum gap between two shouts from the same man. */
const CALLOUT_COOLDOWN = 3.4;
/** Minimum gap between two contact declarations from the same man. */
const CONTACT_DECLARE_COOLDOWN = 7;

/** Half-life of gaze smoothing, seconds. */
const LOOK_HALF_LIFE = 0.09;
/** Half-life of the body catching up with the gaze. */
const BODY_HALF_LIFE = 0.16;
/** Half-life of acceleration toward the desired velocity. */
const VELOCITY_HALF_LIFE = 0.14;

/** How close counts as "arrived" for a waypoint. */
const WAYPOINT_TOLERANCE = 1.15;
/** How close counts as arrived at a cover slot. */
const COVER_TOLERANCE = 0.8;

/** Personal space; guards push each other apart rather than interpenetrating. */
const SEPARATION_RADIUS = 1.5;
const SEPARATION_STRENGTH = 2.4;

/** Full scan cycle length, seconds. */
const SCAN_PERIOD = 5.6;
/** Fraction of the cycle spent dwelling at each extreme. */
const SCAN_DWELL = 0.19;

/** Chest height above the feet, used as the aim point on a believed target. */
const AIM_HEIGHT = 1.15;

/**
 * Muzzle velocity of the compound's service rifles, m/s. A shorter, older
 * weapon than the player's — core/constants.ts only specifies the mission
 * cartridge, so this lives with the men who carry it.
 */
const ENEMY_MUZZLE_VELOCITY = 715;

/** Rounds fired into a believed area before the burst pauses. */
const SUPPRESS_BURST = 3;
const SUPPRESS_PAUSE = 2.1;
/** Seconds of unproductive suppression before switching to a proper search. */
const SUPPRESS_PATIENCE = 9;

/** How far in front of the protected man an escort plants himself. */
const ESCORT_STANDOFF = 1.7;
/** Guards inside this radius of the HVT are pulled onto the escort. */
export const ESCORT_ASSIGN_RADIUS = 40;

/** Erratic lateral weave amplitude while fleeing, metres. */
const FLEE_WEAVE = 2.6;
const FLEE_WEAVE_PERIOD = 1.7;

/** Vigilance multiplier per alert level. */
const VIGILANCE: Record<AlertState, number> = {
  [AlertState.Calm]: 1,
  [AlertState.Uneasy]: 1.22,
  [AlertState.Alerted]: 1.45,
  [AlertState.Searching]: 1.62,
  [AlertState.Engaged]: 1.8,
};

/** Rank modifies attentiveness and rate of fire a little. */
const RANK_VIGILANCE: Record<string, number> = {
  guard: 1,
  sentry: 1.15,
  nco: 1.1,
  hvt: 0.78,
};

// ---------------------------------------------------------------------------
// Original callout lines. Short, spoken, and nothing lifted from anywhere.
// ---------------------------------------------------------------------------

export type CalloutKind =
  | 'query'
  | 'contact'
  | 'suppress'
  | 'moving'
  | 'wounded'
  | 'body'
  | 'searching'
  | 'clear';

const LINES: Record<CalloutKind, readonly string[]> = {
  query: ['Something moved.', 'Wait — did you catch that?', 'Hold. Eyes up.', 'That was not the wind.'],
  contact: ['Contact! Contact!', 'Shooter on the high ground!', 'We are being shot at!', 'Down! Everybody down!'],
  suppress: ['Put rounds on that ridge!', 'Same line — keep him honest!', 'Wall of it, now!'],
  moving: ['Moving! He has this spot!', 'I am shifting left!', 'Not staying here — go!'],
  wounded: ['I am hit! I am hit!', 'He got me — cover!', 'Aaah — down, I am down!'],
  body: ['Body! We have a body!', 'Man down here — he is cold!', 'One of ours, in the open!'],
  searching: ['Check your arcs.', 'Nothing this side.', 'He is close. Keep looking.', 'Work it corner to corner.'],
  clear: ['Nothing. Stand easy.', 'Clear this side.', 'Ghosts. Back to it.'],
};

const CUE_FOR_CALLOUT: Record<CalloutKind, string> = {
  query: 'voice.query',
  contact: 'voice.contact',
  suppress: 'voice.alert',
  moving: 'voice.alert',
  wounded: 'voice.pain',
  body: 'voice.bodyFound',
  searching: 'voice.searching',
  clear: 'voice.clear',
};

const COMPASS_WORD: Record<string, string> = {
  N: 'north',
  NE: 'north-east',
  E: 'east',
  SE: 'south-east',
  S: 'south',
  SW: 'south-west',
  W: 'west',
  NW: 'north-west',
};

// ---------------------------------------------------------------------------

export interface MutableEnemySnapshot {
  id: number;
  isHVT: boolean;
  alive: boolean;
  state: EnemyState;
  position: THREE.Vector3;
  health: number;
  maxHealth: number;
  marked: boolean;
  identified: boolean;
  bodyFound: boolean;
}

/** A route step — patrol waypoint or HVT itinerary entry. */
export interface RouteStep {
  readonly at: Vec2;
  readonly pause?: number;
  readonly look?: number;
  readonly scan?: number;
  readonly y?: number;
}

/** What the registry must provide back to an individual. */
export interface EnemyOwner {
  /** Live combatants, for separation, escort and body discovery. */
  readonly combatants: readonly Enemy[];
  onEnemyDied(enemy: Enemy, direction: THREE.Vector3, zone: HitZone, range: number): void;
  onHvtPhaseChanged(enemy: Enemy, phase: HvtPhase, reason: string): void;
}

export type HvtPhase = 'interior' | 'route' | 'fleeing' | 'boarding' | 'gone';

export interface EnemyOptions {
  ctx: GameContext;
  squad: Squad;
  owner: EnemyOwner;
  figure: Figure;
  id: number;
  key: string;
  callsign: string;
  rank: string;
  isHVT: boolean;
  variant: number;
  patrol: PatrolDef | null;
  phase: number;
  seed: number;
  spawn: THREE.Vector3;
}

// -- module scratch ---------------------------------------------------------

const scratchVecA = new THREE.Vector3();
const scratchVecB = new THREE.Vector3();
const scratchVecC = new THREE.Vector3();
const scratchDelta = new THREE.Vector3();
const scratchSweep: CapsuleSweepResult = {
  position: new THREE.Vector3(),
  grounded: true,
  groundNormal: new THREE.Vector3(0, 1, 0),
  groundSurface: Surface.Sand,
  hitWall: false,
  landingSpeed: 0,
};
/** Writable mirror of FigurePose. One per combatant, never shared. */
interface MutablePose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  lookYaw: number;
  lookPitch: number;
  gait: FigureGait;
  speed: number;
  crouch: number;
  fireImpulse: number;
  injury: number;
}

const createPose = (): MutablePose => ({
  x: 0,
  y: 0,
  z: 0,
  yaw: 0,
  lookYaw: 0,
  lookPitch: 0,
  gait: FigureGait.Idle,
  speed: 0,
  crouch: 0,
  fireImpulse: 0,
  injury: 0,
});

/**
 * Sweep curve with genuine dwell at both extremes: eased travel, then a hold.
 * `t` wraps at 1. Returns −1..1.
 */
export function sweepCurve(t: number): number {
  const p = t - Math.floor(t);
  const travel = 0.5 - SCAN_DWELL;
  if (p < travel) return smootherstep(0, 1, p / travel) * 2 - 1;
  if (p < 0.5) return 1;
  const q = p - 0.5;
  if (q < travel) return 1 - smootherstep(0, 1, q / travel) * 2;
  return -1;
}

// ---------------------------------------------------------------------------

export class Enemy implements PerceptionAgent, SquadMember {
  readonly id: number;
  readonly key: string;
  readonly callsign: string;
  readonly isHVT: boolean;
  readonly variant: number;
  readonly rank: string;
  readonly figure: Figure;
  readonly belief: ThreatBelief = createBelief();
  readonly snapshot: MutableEnemySnapshot;

  readonly position = new THREE.Vector3();
  readonly eye = new THREE.Vector3();

  private readonly ctx: GameContext;
  private readonly squad: Squad;
  private readonly owner: EnemyOwner;
  private readonly rng: Rng;
  private readonly spawn = new THREE.Vector3();
  private readonly patrol: PatrolDef | null;
  private readonly route: readonly RouteStep[];
  private readonly fixedPost: boolean;

  private readonly resolved = new THREE.Vector3();
  private readonly pending = new THREE.Vector3();
  private readonly velocity = new THREE.Vector3();
  private readonly moveTarget = new THREE.Vector3();
  private readonly coverPosition = new THREE.Vector3();
  private readonly stimulusOut: StimulusRecord = createStimulusRecord();
  private readonly pose: MutablePose = createPose();

  private moveTick = 0;
  private bodyTick = 0;

  health: number = AI.maxHealth;
  alive = true;
  state: EnemyState = EnemyState.Patrol;
  private stateTime = 0;
  /** Cleared by transition(); latches one-shot work on entering a state. */
  private stateAnnounced = false;
  private injury = 0;
  private crouch = 0;
  private yaw = 0;
  lookYaw = 0;
  lookPitch = 0;
  private speedNow = 0;
  private fireImpulse = 0;
  private staggerTimer = 0;
  private calloutTimer = 0;
  private contactCooldown = 0;
  private sightHold = 0;
  private elapsed = 0;

  /** True while a vision slice is currently resolving the player. */
  visualContact = false;

  // route following
  private routeIndex = 0;
  private routeDirection = 1;
  private pauseTimer = 0;
  private scanPhase = 0;
  private scanCentre = 0;
  private scanArc = 0.5;
  private yOffset = 0;

  // investigation / search
  private investigateTimer = 0;
  private searchTotal = 0;
  private searchDwell = 0;
  private searchIndex = -1;
  private localProbe = 0;

  // cover / combat
  private coverIndex = -1;
  private previousCover = -1;
  private peekTimer = 0;
  private peeking = false;
  private reactionTimer = 0;
  private fireTimer = 0;
  private burstCount = 0;
  private burstPause = 0;
  private suppressTime = 0;

  // body discovery
  private bodyTargetId = -1;
  private bodyWatch = 0;

  // escort / HVT
  private escortTarget: Enemy | null = null;
  hvtPhase: HvtPhase = 'interior';
  private boardTimer = 0;
  private hvtClock = 0;

  constructor(options: EnemyOptions) {
    this.ctx = options.ctx;
    this.squad = options.squad;
    this.owner = options.owner;
    this.figure = options.figure;
    this.id = options.id;
    this.key = options.key;
    this.callsign = options.callsign;
    this.isHVT = options.isHVT;
    this.variant = options.variant;
    this.rank = options.rank;
    this.patrol = options.patrol;
    this.rng = new Rng(options.seed);
    this.spawn.copy(options.spawn);

    this.route = options.isHVT ? (HVT.route as readonly RouteStep[]) : (options.patrol?.waypoints ?? []);
    this.fixedPost = !options.isHVT && options.patrol?.mode === 'static';

    this.snapshot = {
      id: options.id,
      isHVT: options.isHVT,
      alive: true,
      state: EnemyState.Patrol,
      position: this.position,
      health: AI.maxHealth,
      maxHealth: AI.maxHealth,
      marked: false,
      identified: false,
      bodyFound: false,
    };

    if (this.route.length > 0 && !options.isHVT) {
      this.routeIndex = Math.min(
        this.route.length - 1,
        Math.floor(options.phase * this.route.length),
      );
    }

    this.resetToSpawn();
  }

  // -- lifecycle ------------------------------------------------------------

  resetToSpawn(): void {
    this.resolved.copy(this.spawn);
    this.pending.set(0, 0, 0);
    this.velocity.set(0, 0, 0);
    this.position.copy(this.spawn);
    this.health = AI.maxHealth;
    this.alive = true;
    this.injury = 0;
    this.crouch = 0;
    this.speedNow = 0;
    this.staggerTimer = 0;
    this.calloutTimer = 0;
    this.contactCooldown = 0;
    this.previousCover = -1;
    this.sightHold = 0;
    this.elapsed = 0;
    this.visualContact = false;
    this.moveTick = 0;
    this.bodyTick = 0;
    this.pauseTimer = 0;
    this.scanPhase = this.rng.next();
    this.investigateTimer = 0;
    this.searchTotal = 0;
    this.searchDwell = 0;
    this.localProbe = 0;
    this.coverIndex = -1;
    this.peekTimer = 0;
    this.peeking = false;
    this.reactionTimer = 0;
    this.fireTimer = 0;
    this.burstCount = 0;
    this.burstPause = 0;
    this.suppressTime = 0;
    this.bodyTargetId = -1;
    this.bodyWatch = 0;
    this.escortTarget = null;
    this.boardTimer = 0;
    this.hvtClock = 0;
    this.hvtPhase = 'interior';
    this.routeDirection = 1;
    this.searchIndex = -1;
    resetBelief(this.belief);

    this.state = this.isHVT ? EnemyState.Idle : EnemyState.Patrol;
    this.snapshot.alive = true;
    this.snapshot.state = this.state;
    this.snapshot.health = AI.maxHealth;
    this.snapshot.marked = false;
    this.snapshot.identified = false;
    this.snapshot.bodyFound = false;

    const step = this.route[this.routeIndex];
    this.yOffset = step?.y ?? 0;
    this.scanCentre = step?.look ?? 0;
    this.scanArc = step?.scan ?? 0.5;
    this.yaw = this.scanCentre;
    this.lookYaw = this.scanCentre;
    this.lookPitch = 0;
    this.syncPosition();
    this.figure.setVisible(true);
  }

  dispose(): void {
    this.figure.dispose();
  }

  // -- PerceptionAgent ------------------------------------------------------

  get vigilance(): number {
    const alert = VIGILANCE[this.squad.alertState] ?? 1;
    const rank = RANK_VIGILANCE[this.rank] ?? 1;
    const wounded = 1 - 0.3 * this.injury;
    return alert * rank * wounded;
  }

  get sensingEnabled(): boolean {
    return this.alive && this.hvtPhase !== 'gone' && this.hvtPhase !== 'boarding';
  }

  applyVision(
    rate: number,
    dt: number,
    seen: THREE.Vector3 | null,
    uncertainty: number,
    _distance: number,
  ): void {
    if (!this.alive) return;
    if (rate <= 0 || !seen) {
      this.visualContact = false;
      return;
    }

    // Confidence must be NET of the decay, or there is no detection floor at
    // all: any non-zero rate accumulates without opposition and every visible
    // player is eventually seen, however faint the signal. That is what made a
    // motionless crouched shooter at 408 m get spotted after ~20 s despite a
    // rate of 0.045 — well under the 0.165 needed to beat AI.confidenceDecayRate.
    //
    // Below the floor the guard is looking at something he cannot resolve: hold
    // no visual contact and let the normal decay path run.
    const net = AI.confidenceGainRate * rate - AI.confidenceDecayRate;
    if (net <= 0) {
      this.visualContact = false;
      return;
    }

    this.visualContact = true;
    this.sightHold = SIGHT_HOLD_SECONDS + dt;

    const s = this.stimulusOut;
    s.kind = StimulusKind.Sight;
    s.intensity = rate;
    s.uncertainty = uncertainty;
    s.age = 0;
    s.positional = true;
    s.position.copy(seen);
    scratchVecA.copy(seen).sub(this.position);
    scratchVecA.y = 0;
    if (scratchVecA.lengthSq() > 1e-6) {
      s.threatDirection.copy(scratchVecA).normalize();
      s.hasDirection = true;
    } else {
      s.hasDirection = false;
    }

    applyStimulusToBelief(this.belief, s, net * dt);
  }

  receiveStimulus(stimulus: Readonly<StimulusRecord>): void {
    if (!this.alive) return;

    // A stimulus is an event, not a stream: it delivers a lump of confidence
    // proportional to how strongly it registered.
    // `shotsFromBearing` is a weighted count, not an integer: a crack alone is
    // a near miss, a crack plus an impact in the dirt beside you is one round
    // that very nearly worked. Two proper rounds cross AI.repositionAfterShots.
    let gain = stimulus.intensity * 0.55;
    switch (stimulus.kind) {
      case StimulusKind.Crack:
        gain = stimulus.intensity * 0.72;
        this.belief.shotsFromBearing += 0.6;
        break;
      case StimulusKind.ImpactNear:
        gain = stimulus.intensity * 0.72;
        this.belief.shotsFromBearing += 1;
        break;
      case StimulusKind.MuzzleFlash:
        gain = stimulus.intensity * 0.85;
        break;
      case StimulusKind.Wounded:
        gain = 0.95;
        break;
      case StimulusKind.Body:
        gain = 0.42;
        break;
      default:
        break;
    }

    applyStimulusToBelief(this.belief, stimulus, gain);

    if (this.isHVT && (stimulus.kind === StimulusKind.Crack || stimulus.kind === StimulusKind.ImpactNear)) {
      this.panic('rounds landing near him');
    }

    // Soft evidence pushes the compound meter without forcing a level.
    if (stimulus.kind === StimulusKind.Sound && this.belief.confidence > AI.suspicionThreshold * 0.5) {
      this.squad.addPressure(0.05 * stimulus.intensity, `${this.callsign} heard something`);
    }
  }

  // -- SquadMember ----------------------------------------------------------

  receiveReport(report: Readonly<SquadReport>): void {
    if (!this.alive || report.sourceId === this.id) return;
    const s = this.stimulusOut;
    s.kind = StimulusKind.Radio;
    s.intensity = clamp01(report.confidence);
    s.uncertainty = report.uncertainty;
    s.age = 0;
    s.positional = true;
    s.position.copy(report.position);
    s.hasDirection = report.hasBearing;
    if (report.hasBearing) s.threatDirection.copy(report.bearing);
    applyStimulusToBelief(this.belief, s, report.confidence * (report.viaRadio ? 0.4 : 0.6));

    if (this.isHVT && report.confidence > 0.6) this.panic('warned by his own people');
  }

  onAlertChanged(state: AlertState, _reason: string): void {
    if (!this.alive) return;
    if (this.isHVT && state >= AlertState.Alerted) {
      this.panic('the compound went to alert');
      return;
    }
    if (state >= AlertState.Alerted && this.isRoutineState()) {
      // Break the routine: go and look, or join the sweep.
      if (this.belief.confidence > AI.suspicionThreshold) this.transition(EnemyState.Investigate);
      else if (!this.fixedPost) this.transition(EnemyState.Search);
      else this.transition(EnemyState.Observe);
    }
    if (state === AlertState.Calm && !this.isHVT && !this.isRoutineState() && this.state !== EnemyState.Dead) {
      this.squad.releaseSearchPoint(this.id);
      this.transition(this.fixedPost ? EnemyState.Observe : EnemyState.Patrol);
    }
  }

  // -- the step -------------------------------------------------------------

  fixedUpdate(dt: number): void {
    this.elapsed += dt;

    if (!this.alive) {
      this.updateFigure(dt);
      return;
    }

    this.stateTime += dt;
    this.hvtClock += dt;
    this.calloutTimer = Math.max(0, this.calloutTimer - dt);
    this.staggerTimer = Math.max(0, this.staggerTimer - dt);
    this.contactCooldown = Math.max(0, this.contactCooldown - dt);
    this.belief.staleness += dt;

    if (this.sightHold > 0) {
      this.sightHold -= dt;
    } else if (this.belief.confidence > 0) {
      this.belief.confidence = Math.max(0, this.belief.confidence - AI.confidenceDecayRate * dt);
    }
    if (this.belief.confidence <= 0.02 && this.belief.staleness > AI.memorySeconds) {
      this.belief.hasBearing = false;
      this.belief.shotsFromBearing = 0;
    }

    if (!this.isHVT) this.updateBodyWatch(dt);
    this.evaluateEscalation();

    switch (this.state) {
      case EnemyState.Idle:
        this.updateIdle(dt);
        break;
      case EnemyState.Patrol:
        this.updatePatrol(dt);
        break;
      case EnemyState.Observe:
        this.updateObserve(dt);
        break;
      case EnemyState.Suspicious:
        this.updateSuspicious(dt);
        break;
      case EnemyState.Investigate:
        this.updateInvestigate(dt);
        break;
      case EnemyState.SeekCover:
        this.updateSeekCover(dt);
        break;
      case EnemyState.InCover:
        this.updateInCover(dt);
        break;
      case EnemyState.Combat:
        this.updateCombat(dt);
        break;
      case EnemyState.Suppressing:
        this.updateSuppressing(dt);
        break;
      case EnemyState.Reposition:
        this.updateReposition(dt);
        break;
      case EnemyState.Search:
        this.updateSearch(dt);
        break;
      case EnemyState.Flee:
        this.updateFlee(dt);
        break;
      case EnemyState.Escort:
        this.updateEscort(dt);
        break;
      case EnemyState.Dead:
        break;
      default:
        break;
    }

    if (this.isHVT) this.updateHvtClock();

    this.syncPosition();
    this.updateFigure(dt);
    this.snapshot.state = this.state;
    this.snapshot.health = this.health;
  }

  // -- escalation logic -----------------------------------------------------

  private isRoutineState(): boolean {
    return (
      this.state === EnemyState.Patrol ||
      this.state === EnemyState.Observe ||
      this.state === EnemyState.Idle
    );
  }

  private isFightingState(): boolean {
    return (
      this.state === EnemyState.Combat ||
      this.state === EnemyState.Suppressing ||
      this.state === EnemyState.SeekCover ||
      this.state === EnemyState.InCover ||
      this.state === EnemyState.Reposition
    );
  }

  private evaluateEscalation(): void {
    if (this.isHVT || this.state === EnemyState.Dead || this.state === EnemyState.Escort) return;

    if (this.belief.confidence >= AI.detectionThreshold && !this.isFightingState()) {
      // One declaration per contact. Without this a man whose believed threat
      // sits beyond his engagement range would re-declare every single step.
      if (this.contactCooldown <= 0) this.enterContact();
      return;
    }
    if (this.belief.confidence >= AI.suspicionThreshold && this.isRoutineState()) {
      this.transition(EnemyState.Suspicious);
    }
  }

  private enterContact(): void {
    this.contactCooldown = CONTACT_DECLARE_COOLDOWN;
    this.callout('contact');
    this.ctx.bus.emit('enemy.spottedPlayer', { enemyId: this.id, position: this.position.clone() });
    this.squad.escalate(AlertState.Engaged, `${this.callsign} is in contact`);
    this.shareBelief();
    this.reactionTimer = AI.reactionSeconds * this.rng.range(0.8, 1.35);

    const range = this.rangeToBelief();
    if (range > AI.maxEngagementRange) {
      // He can see it and he cannot reach it. Shouting is all a tower can do;
      // everyone else starts walking toward the problem.
      if (this.fixedPost) {
        this.scanCentre = this.bearingToBeliefYaw();
        this.scanArc = 0.4;
        this.transition(EnemyState.Observe);
      } else {
        this.investigateTimer = 0;
        this.transition(EnemyState.Investigate);
      }
      return;
    }

    this.transition(this.fixedPost ? EnemyState.Combat : EnemyState.SeekCover);
  }

  private shareBelief(): void {
    this.squad.report(
      this.id,
      this.belief.lastKnownPosition,
      this.belief.uncertainty,
      this.belief.confidence,
      this.belief.hasBearing ? this.belief.threatBearing : null,
    );
  }

  // -- routine --------------------------------------------------------------

  private updateIdle(dt: number): void {
    this.hold(dt);
    this.scanPhase += dt / (SCAN_PERIOD * 1.6);
    this.aimGaze(this.scanCentre + sweepCurve(this.scanPhase) * this.scanArc * 0.6, 0, dt);
    if (!this.isHVT && this.route.length > 0) this.transition(EnemyState.Patrol);
  }

  private updatePatrol(dt: number): void {
    const step = this.route[this.routeIndex];
    if (!step) {
      this.hold(dt);
      return;
    }

    this.yOffset = step.y ?? 0;
    const arrived = this.moveTo(step.at[0], step.at[1], AI.patrolSpeed, dt);
    this.faceMovement(dt);

    if (arrived) {
      this.pauseTimer = step.pause ?? 0;
      this.scanCentre = step.look ?? this.lookYaw;
      this.scanArc = step.scan ?? 0.45;
      this.scanPhase = this.rng.next();
      if (this.pauseTimer > 0) this.transition(EnemyState.Observe);
      else this.advanceRoute();
    }
  }

  private updateObserve(dt: number): void {
    this.hold(dt);
    this.pauseTimer -= dt;
    this.scanPhase += dt / SCAN_PERIOD;

    // A man who believes something is out there watches THAT, not his arc.
    if (this.belief.confidence >= AI.suspicionThreshold) {
      this.faceBelief(dt, 0.45);
    } else {
      this.aimGaze(this.scanCentre + sweepCurve(this.scanPhase) * this.scanArc, 0, dt);
    }

    if (this.pauseTimer <= 0 && !this.fixedPost) {
      this.advanceRoute();
      this.transition(EnemyState.Patrol);
    }
  }

  private advanceRoute(): void {
    const n = this.route.length;
    if (n === 0) return;
    const mode = this.isHVT ? 'loop' : (this.patrol?.mode ?? 'loop');
    if (mode === 'static') return;
    if (mode === 'pingpong') {
      if (this.routeIndex + this.routeDirection >= n || this.routeIndex + this.routeDirection < 0) {
        this.routeDirection *= -1;
      }
      this.routeIndex = clamp(this.routeIndex + this.routeDirection, 0, n - 1);
    } else {
      this.routeIndex = (this.routeIndex + 1) % n;
    }
  }

  // -- suspicion ------------------------------------------------------------

  private updateSuspicious(dt: number): void {
    this.hold(dt);
    this.crouch = damp(this.crouch, 0.12, 0.3, dt);

    // ONCE, on entering the state. This was `stateTime < 0.1`, which is not an
    // edge — at the 120 Hz fixed step it is twelve consecutive frames, so a
    // single guard turning suspicious added 12 x 0.26 = 3.1 pressure and drove
    // the compound from Calm to Engaged in a tenth of a second, shouting twelve
    // times on the way. Any "just after entering" test in a fixed-step system
    // has to be a latch, not a time window.
    if (!this.stateAnnounced) {
      this.stateAnnounced = true;
      this.callout('query');
      this.ctx.bus.emit('enemy.suspicious', { enemyId: this.id, position: this.position.clone() });
      this.squad.addPressure(0.26, `${this.callsign} is uneasy`);
      this.shareBelief();
    }

    this.faceBelief(dt, 0.35);

    if (this.belief.confidence < AI.suspicionThreshold * 0.55) {
      this.callout('clear');
      this.transition(this.fixedPost ? EnemyState.Observe : EnemyState.Patrol);
      return;
    }
    if (this.stateTime > SUSPICIOUS_HOLD_SECONDS && this.belief.confidence >= AI.suspicionThreshold * 0.8) {
      if (this.fixedPost) {
        // A tower sentry does not climb down to have a look; he keeps the arc.
        this.scanCentre = this.bearingToBeliefYaw();
        this.scanArc = 0.55;
        this.transition(EnemyState.Observe);
      } else {
        this.investigateTimer = 0;
        this.localProbe = 0;
        this.transition(EnemyState.Investigate);
      }
    }
  }

  private updateInvestigate(dt: number): void {
    this.investigateTimer += dt;
    const target = this.belief.lastKnownPosition;
    const runIt = this.squad.alertState >= AlertState.Alerted;
    const arrived = this.moveTo(
      target.x,
      target.z,
      runIt ? AI.runSpeed * 0.72 : AI.walkSpeed,
      dt,
      Math.max(WAYPOINT_TOLERANCE, this.belief.uncertainty * 0.45),
    );

    if (arrived) {
      // Sweep the uncertainty circle rather than standing on the spot.
      this.localProbe += dt;
      this.scanPhase += dt / (SCAN_PERIOD * 0.7);
      this.aimGaze(this.scanCentre + sweepCurve(this.scanPhase) * 1.15, -0.06, dt);
      if (this.localProbe > 3.4) {
        this.localProbe = 0;
        const radius = clamp(this.belief.uncertainty, 4, 26);
        const angle = this.rng.range(0, Math.PI * 2);
        this.belief.lastKnownPosition.x += Math.cos(angle) * radius * this.rng.range(0.4, 1);
        this.belief.lastKnownPosition.z += Math.sin(angle) * radius * this.rng.range(0.4, 1);
        this.scanCentre = this.bearingToBeliefYaw();
        if (this.rng.chance(0.4)) this.callout('searching');
      }
    } else {
      this.faceMovement(dt);
    }

    if (this.investigateTimer > INVESTIGATE_SECONDS) {
      this.belief.confidence *= 0.35;
      this.callout('clear');
      if (this.squad.alertState >= AlertState.Alerted) this.transition(EnemyState.Search);
      else this.transition(EnemyState.Patrol);
    }
  }

  // -- cover and combat -----------------------------------------------------

  private updateSeekCover(dt: number): void {
    if (this.coverIndex < 0) {
      this.coverIndex = this.chooseCover(-1);
      if (this.coverIndex < 0) {
        this.transition(this.belief.hasBearing ? EnemyState.Suppressing : EnemyState.Combat);
        return;
      }
      this.setCoverPosition(this.coverIndex);
    }

    this.crouch = damp(this.crouch, 0.35, 0.3, dt);
    const arrived = this.moveTo(
      this.coverPosition.x,
      this.coverPosition.z,
      AI.runSpeed,
      dt,
      COVER_TOLERANCE,
    );
    this.faceBelief(dt, 0.5);

    if (arrived) {
      this.peeking = false;
      this.peekTimer = this.rng.range(HIDE_SECONDS_MIN, HIDE_SECONDS_MAX);
      this.transition(EnemyState.InCover);
    } else if (this.stateTime > 12) {
      // Cannot get there; fight from where we stand.
      this.transition(this.belief.hasBearing ? EnemyState.Suppressing : EnemyState.Combat);
    }
  }

  private updateInCover(dt: number): void {
    this.holdAt(this.coverPosition, dt);
    this.crouch = damp(this.crouch, this.peeking ? 0.3 : 0.85, 0.25, dt);
    this.faceBelief(dt, this.peeking ? 0.6 : 0.9);

    this.peekTimer -= dt;
    if (this.peekTimer <= 0) {
      this.peeking = !this.peeking;
      this.peekTimer = this.peeking
        ? this.rng.range(PEEK_SECONDS_MIN, PEEK_SECONDS_MAX)
        : this.rng.range(HIDE_SECONDS_MIN, HIDE_SECONDS_MAX);
    }

    if (this.needsReposition()) {
      this.transition(EnemyState.Reposition);
      return;
    }

    if (this.peeking) {
      if (this.belief.confidence >= 0.55 && this.rangeToBelief() <= AI.maxEngagementRange) {
        this.transition(EnemyState.Combat);
        return;
      }
      if (this.belief.hasBearing && this.belief.confidence >= 0.25) {
        this.transition(EnemyState.Suppressing);
        return;
      }
    }

    if (this.belief.staleness > AI.memorySeconds && this.squad.alertState >= AlertState.Alerted) {
      this.coverIndex = -1;
      this.transition(EnemyState.Search);
    }
  }

  private updateCombat(dt: number): void {
    const range = this.rangeToBelief();

    if (this.coverIndex >= 0) this.holdAt(this.coverPosition, dt);
    else this.hold(dt);

    this.crouch = damp(this.crouch, this.coverIndex >= 0 ? 0.4 : 0.2, 0.25, dt);
    this.faceBelief(dt, 0.75);

    if (this.needsReposition()) {
      this.transition(EnemyState.Reposition);
      return;
    }

    if (range > AI.maxEngagementRange) {
      // Too far to shoot honestly. Close the distance under the alert plan,
      // unless this man's job is to stand on a tower.
      if (this.fixedPost) {
        this.transition(EnemyState.Observe);
      } else {
        this.investigateTimer = 0;
        this.transition(EnemyState.Investigate);
      }
      return;
    }

    if (this.reactionTimer > 0) {
      this.reactionTimer -= dt;
      return;
    }

    this.fireTimer -= dt;
    if (this.fireTimer <= 0) {
      const spread =
        AI.aimedSpread * (0.65 + 0.35 * (range / 100)) +
        Math.atan2(this.belief.uncertainty * 0.5, Math.max(range, 1));
      this.shoot(spread);
      this.fireTimer = AI.fireInterval * this.rng.range(0.85, 1.3);
    }

    if (this.belief.confidence < 0.32) {
      if (this.belief.hasBearing) this.transition(EnemyState.Suppressing);
      else if (this.coverIndex >= 0) this.transition(EnemyState.InCover);
      else this.transition(EnemyState.Search);
    }
  }

  private updateSuppressing(dt: number): void {
    this.suppressTime += dt;
    if (this.coverIndex >= 0) this.holdAt(this.coverPosition, dt);
    else this.hold(dt);
    this.crouch = damp(this.crouch, 0.45, 0.25, dt);
    this.faceBelief(dt, 0.8);

    if (this.needsReposition()) {
      this.transition(EnemyState.Reposition);
      return;
    }
    if (this.belief.confidence >= 0.6) {
      this.transition(EnemyState.Combat);
      return;
    }
    if (!this.belief.hasBearing || this.suppressTime > SUPPRESS_PATIENCE) {
      this.suppressTime = 0;
      this.coverIndex = -1;
      this.transition(this.fixedPost ? EnemyState.Observe : EnemyState.Search);
      return;
    }

    // AI.maxEngagementRange is a hard ceiling: nobody hoses a ridge they
    // cannot reach. They close the distance instead, which is far worse news.
    if (this.rangeToBelief() > AI.maxEngagementRange) {
      if (!this.fixedPost) {
        this.suppressTime = 0;
        this.investigateTimer = 0;
        this.transition(EnemyState.Investigate);
      }
      return;
    }

    if (this.burstPause > 0) {
      this.burstPause -= dt;
      return;
    }
    if (this.reactionTimer > 0) {
      this.reactionTimer -= dt;
      return;
    }

    this.fireTimer -= dt;
    if (this.fireTimer <= 0) {
      this.shoot(AI.suppressiveSpread, true);
      this.fireTimer = AI.fireInterval * this.rng.range(1.1, 1.6);
      this.burstCount += 1;
      if (this.burstCount >= SUPPRESS_BURST) {
        this.burstCount = 0;
        this.burstPause = SUPPRESS_PAUSE * this.rng.range(0.8, 1.4);
        if (this.rng.chance(0.5)) this.callout('suppress');
      }
    }
  }

  /**
   * REQUIRED behaviour. Rounds keep arriving from one bearing, so get out of
   * the beaten zone: break laterally to different cover and re-engage from
   * somewhere the shooter has not already ranged.
   */
  private updateReposition(dt: number): void {
    if (this.coverIndex < 0) {
      const next = this.chooseCover(this.previousCover, true);
      if (next < 0) {
        this.belief.shotsFromBearing = 0;
        this.transition(EnemyState.Combat);
        return;
      }
      this.coverIndex = next;
      this.setCoverPosition(next);
      this.callout('moving');
    }

    this.crouch = damp(this.crouch, 0.5, 0.3, dt);
    const arrived = this.moveTo(
      this.coverPosition.x,
      this.coverPosition.z,
      AI.runSpeed,
      dt,
      COVER_TOLERANCE,
    );
    this.faceMovement(dt);

    if (arrived || this.stateTime > 10) {
      this.belief.shotsFromBearing = 0;
      this.peeking = false;
      this.peekTimer = this.rng.range(HIDE_SECONDS_MIN, HIDE_SECONDS_MAX);
      this.transition(EnemyState.InCover);
    }
  }

  private needsReposition(): boolean {
    return (
      !this.fixedPost &&
      this.belief.shotsFromBearing >= AI.repositionAfterShots &&
      this.state !== EnemyState.Reposition
    );
  }

  // -- search ---------------------------------------------------------------

  private updateSearch(dt: number): void {
    this.searchTotal += dt;

    if (this.searchIndex < 0) {
      this.searchIndex = this.squad.claimSearchPoint(this.id, this.position, this.moveTarget);
      if (this.searchIndex < 0) {
        this.hold(dt);
        this.scanPhase += dt / SCAN_PERIOD;
        this.aimGaze(this.scanCentre + sweepCurve(this.scanPhase) * 0.9, 0, dt);
        return;
      }
      this.searchDwell = 0;
    }

    if (this.searchDwell > 0) {
      this.hold(dt);
      this.searchDwell -= dt;
      this.scanPhase += dt / (SCAN_PERIOD * 0.8);
      this.aimGaze(this.scanCentre + sweepCurve(this.scanPhase) * 1.05, -0.04, dt);
      if (this.searchDwell <= 0) {
        this.squad.releaseSearchPoint(this.id);
        this.searchIndex = -1;
      }
    } else {
      const arrived = this.moveTo(
        this.moveTarget.x,
        this.moveTarget.z,
        this.squad.alertState >= AlertState.Searching ? AI.runSpeed * 0.7 : AI.walkSpeed,
        dt,
      );
      this.faceMovement(dt);
      if (arrived) {
        this.searchDwell = this.rng.range(SEARCH_DWELL_MIN, SEARCH_DWELL_MAX);
        this.scanCentre = this.belief.hasBearing ? this.bearingToBeliefYaw() : this.lookYaw;
        this.scanPhase = this.rng.next();
        if (this.rng.chance(0.45)) this.callout('searching');
      }
    }

    if (this.searchTotal > AI.searchSeconds) {
      this.squad.releaseSearchPoint(this.id);
      this.searchIndex = -1;
      this.searchTotal = 0;
      this.belief.confidence *= 0.2;
      this.callout('clear');
      this.transition(this.fixedPost ? EnemyState.Observe : EnemyState.Patrol);
    }
  }

  // -- HVT ------------------------------------------------------------------

  private updateHvtClock(): void {
    if (this.hvtPhase !== 'interior') return;
    if (this.hvtClock < HVT.emergeDelay) return;
    this.hvtPhase = 'route';
    this.routeIndex = 0;
    this.transition(EnemyState.Patrol);
    this.ctx.bus.emit('hvt.appeared', { position: this.position.clone() });
    this.owner.onHvtPhaseChanged(this, 'route', 'stepped outside');
  }

  /** Panic is one-way. Everything after this is a race against the clock. */
  panic(reason: string): void {
    if (!this.isHVT || !this.alive) return;
    if (this.hvtPhase === 'fleeing' || this.hvtPhase === 'boarding' || this.hvtPhase === 'gone') return;
    this.hvtPhase = 'fleeing';
    this.routeIndex = 0;
    this.transition(EnemyState.Flee);
    this.ctx.bus.emit('hvt.fleeing', { reason });
    this.squad.escalate(AlertState.Alerted, `the coordinator is running — ${reason}`);
    this.owner.onHvtPhaseChanged(this, 'fleeing', reason);
  }

  private updateFlee(dt: number): void {
    if (this.hvtPhase === 'gone') {
      this.hold(dt);
      return;
    }
    if (this.hvtPhase === 'boarding') {
      this.hold(dt);
      this.boardTimer -= dt;
      if (this.boardTimer <= 0) {
        this.hvtPhase = 'gone';
        this.figure.setVisible(false);
        this.ctx.bus.emit('hvt.boarded', {});
        this.owner.onHvtPhaseChanged(this, 'gone', 'boarded');
      }
      return;
    }

    const route = HVT.fleeRoute as readonly RouteStep[];
    const step = route[Math.min(this.routeIndex, route.length - 1)];
    if (!step) {
      this.hold(dt);
      return;
    }

    // Erratic: he weaves rather than running a clean line.
    const weave = Math.sin(this.elapsed * ((Math.PI * 2) / FLEE_WEAVE_PERIOD)) * FLEE_WEAVE;
    scratchVecA.set(step.at[0] - this.position.x, 0, step.at[1] - this.position.z);
    const distance = scratchVecA.length();
    let tx = step.at[0];
    let tz = step.at[1];
    if (distance > 6) {
      scratchVecA.multiplyScalar(1 / distance);
      tx += -scratchVecA.z * weave;
      tz += scratchVecA.x * weave;
    }

    this.crouch = damp(this.crouch, 0.25, 0.4, dt);
    const arrived = this.moveTo(tx, tz, AI.runSpeed, dt, 1.6);
    this.faceMovement(dt);

    if (arrived) {
      if (this.routeIndex >= route.length - 1) {
        this.hvtPhase = 'boarding';
        this.boardTimer = HVT.boardSeconds;
        this.owner.onHvtPhaseChanged(this, 'boarding', 'reached the vehicle');
      } else {
        this.routeIndex += 1;
      }
    }
  }

  // -- escort ---------------------------------------------------------------

  assignEscort(target: Enemy): void {
    if (!this.alive || this.isHVT) return;
    this.escortTarget = target;
    this.squad.releaseSearchPoint(this.id);
    this.searchIndex = -1;
    this.transition(EnemyState.Escort);
  }

  private updateEscort(dt: number): void {
    const target = this.escortTarget;
    if (!target || !target.alive || target.hvtPhase === 'gone') {
      this.escortTarget = null;
      this.transition(this.belief.hasBearing ? EnemyState.SeekCover : EnemyState.Search);
      return;
    }

    // Interpose: stand between the man and where the threat is believed to be.
    scratchVecB.set(0, 0, 0);
    if (this.belief.hasBearing) {
      scratchVecB.copy(this.belief.threatBearing);
    } else if (this.squad.hasThreat) {
      scratchVecB.copy(this.squad.threatPosition).sub(target.position);
      scratchVecB.y = 0;
    }
    if (scratchVecB.lengthSq() < 1e-6) {
      scratchVecB.copy(target.velocityRef).setY(0);
    }
    if (scratchVecB.lengthSq() < 1e-6) scratchVecB.set(0, 0, -1);
    scratchVecB.normalize();

    const tx = target.position.x + scratchVecB.x * ESCORT_STANDOFF;
    const tz = target.position.z + scratchVecB.z * ESCORT_STANDOFF;

    this.crouch = damp(this.crouch, 0.15, 0.3, dt);
    this.moveTo(tx, tz, AI.runSpeed, dt, 0.55);
    this.faceBelief(dt, 0.7);

    if (this.belief.confidence >= 0.5 && this.rangeToBelief() <= AI.maxEngagementRange) {
      this.fireTimer -= dt;
      if (this.fireTimer <= 0) {
        this.shoot(AI.aimedSpread * 1.6 + Math.atan2(this.belief.uncertainty * 0.6, Math.max(this.rangeToBelief(), 1)));
        this.fireTimer = AI.fireInterval * this.rng.range(1, 1.4);
      }
    }
  }

  /** Read-only access to this man's velocity, for escorts anticipating him. */
  get velocityRef(): THREE.Vector3 {
    return this.velocity;
  }

  // -- body discovery -------------------------------------------------------

  private updateBodyWatch(dt: number): void {
    if (this.isFightingState() || this.state === EnemyState.Escort) return;

    this.bodyTick += 1;
    if (this.bodyTick >= BODY_PROBE_STEPS) {
      this.bodyTick = 0;
      this.bodyTargetId = this.findVisibleBody();
    }

    if (this.bodyTargetId < 0) {
      this.bodyWatch = Math.max(0, this.bodyWatch - dt * 0.5);
      return;
    }

    this.bodyWatch += dt;
    if (this.bodyWatch < AI.bodyNoticeSeconds) return;

    const corpse = this.owner.combatants.find((c) => c.id === this.bodyTargetId);
    this.bodyWatch = 0;
    this.bodyTargetId = -1;
    if (!corpse || corpse.snapshot.bodyFound || corpse.alive) return;

    corpse.snapshot.bodyFound = true;
    this.ctx.bus.emit('enemy.bodyDiscovered', {
      enemyId: corpse.id,
      discovererId: this.id,
      position: corpse.position.clone(),
    });
    this.callout('body');
    this.squad.escalate(AlertState.Alerted, `${this.callsign} found ${corpse.callsign} dead`);

    const s = this.stimulusOut;
    s.kind = StimulusKind.Body;
    s.intensity = 0.8;
    s.uncertainty = 30;
    s.age = 0;
    s.positional = true;
    s.position.copy(corpse.position);
    s.hasDirection = false;
    applyStimulusToBelief(this.belief, s, 0.45);
    this.shareBelief();

    if (!this.fixedPost) {
      this.searchTotal = 0;
      this.transition(EnemyState.Search);
    }
  }

  private findVisibleBody(): number {
    const collision = this.ctx.world?.collision;
    if (!collision) return -1;
    const radiusSq = AI.bodyNoticeRadius * AI.bodyNoticeRadius;
    let best = -1;
    let bestDistance = Infinity;
    for (const other of this.owner.combatants) {
      if (other.alive || other.id === this.id || other.snapshot.bodyFound) continue;
      const d2 = other.position.distanceToSquared(this.position);
      if (d2 > radiusSq || d2 >= bestDistance) continue;
      scratchVecA.copy(other.position);
      scratchVecA.y += 0.35;
      if (!collision.hasLineOfSight(this.eye, scratchVecA)) continue;
      bestDistance = d2;
      best = other.id;
    }
    return best;
  }

  // -- damage ---------------------------------------------------------------

  applyHit(
    zone: HitZone,
    damage: number,
    point: THREE.Vector3,
    direction: THREE.Vector3,
    range: number,
  ): void {
    if (!this.alive) return;

    this.health -= damage;
    this.snapshot.health = this.health;
    const lethal = this.health <= 0;

    this.ctx.bus.emit('enemy.hit', {
      enemyId: this.id,
      zone,
      damage,
      point: point.clone(),
      direction: direction.clone(),
      lethal,
      isHVT: this.isHVT,
      range,
    });

    if (lethal) {
      this.die(direction, zone, range);
      return;
    }

    // Wounded but alive — and it must read as such.
    this.injury = clamp01(1 - this.health / AI.maxHealth);
    this.staggerTimer = STAGGER_SECONDS;
    this.calloutTimer = 0;
    this.callout('wounded');
    this.ctx.audio?.playAt('voice.pain', this.position, 0.9);

    // His belief snaps to a confident bearing: he does not know where the shot
    // came from, but he is certain about the line it came down.
    scratchVecA.copy(direction).multiplyScalar(-1);
    scratchVecA.y = 0;
    if (scratchVecA.lengthSq() > 1e-6) {
      scratchVecA.normalize();
      const s = this.stimulusOut;
      s.kind = StimulusKind.Wounded;
      s.intensity = 1;
      s.uncertainty = Math.max(60, range * 0.5);
      s.age = 0;
      s.positional = false;
      s.hasDirection = true;
      s.threatDirection.copy(scratchVecA);
      s.position.copy(this.position).addScaledVector(scratchVecA, this.rng.range(60, 200));
      s.position.y = this.position.y;
      applyStimulusToBelief(this.belief, s, 0.95);
      this.belief.shotsFromBearing += 1;
    }

    if (this.isHVT) {
      this.panic('he was hit');
      return;
    }

    this.squad.escalate(AlertState.Engaged, `${this.callsign} is hit`);
    this.shareBelief();

    if (this.fixedPost) {
      this.transition(EnemyState.Suppressing);
    } else if (this.state === EnemyState.InCover || this.state === EnemyState.Combat) {
      this.transition(EnemyState.Reposition);
    } else {
      this.coverIndex = -1;
      this.transition(EnemyState.SeekCover);
    }
  }

  /**
   * This man watched a comrade drop. He did not hear about it, he saw it — so
   * he gets the body for free, a hard escalation, and the bearing the round
   * came down. The HVT simply runs.
   */
  witnessDeath(victim: Enemy, direction: THREE.Vector3): void {
    if (!this.alive) return;
    victim.snapshot.bodyFound = true;

    if (this.isHVT) {
      this.panic(`he watched ${victim.callsign} go down in front of him`);
      return;
    }

    scratchVecA.copy(direction).multiplyScalar(-1);
    scratchVecA.y = 0;
    const hasBearing = scratchVecA.lengthSq() > 1e-6;
    if (hasBearing) scratchVecA.normalize();

    const s = this.stimulusOut;
    s.kind = StimulusKind.Body;
    s.intensity = 1;
    s.uncertainty = hasBearing ? 90 : 40;
    s.age = 0;
    s.positional = !hasBearing;
    s.hasDirection = hasBearing;
    if (hasBearing) {
      s.threatDirection.copy(scratchVecA);
      s.position.copy(victim.position).addScaledVector(scratchVecA, this.rng.range(70, 240));
      s.position.y = this.position.y;
    } else {
      s.position.copy(victim.position);
    }
    applyStimulusToBelief(this.belief, s, 0.75);

    this.calloutTimer = 0;
    this.callout('body');
    this.ctx.bus.emit('enemy.bodyDiscovered', {
      enemyId: victim.id,
      discovererId: this.id,
      position: victim.position.clone(),
    });
    this.squad.escalate(AlertState.Engaged, `${this.callsign} saw ${victim.callsign} shot`);
    this.shareBelief();

    if (this.fixedPost) {
      this.transition(EnemyState.Suppressing);
    } else {
      this.coverIndex = -1;
      this.transition(EnemyState.SeekCover);
    }
  }

  private die(direction: THREE.Vector3, zone: HitZone, range: number): void {
    this.alive = false;
    this.health = 0;
    this.snapshot.alive = false;
    this.snapshot.health = 0;
    this.injury = 1;
    this.velocity.set(0, 0, 0);
    this.pending.set(0, 0, 0);
    this.squad.releaseSearchPoint(this.id);
    this.transition(EnemyState.Dead);

    this.figure.kill(direction, zone);
    this.ctx.bus.emit('enemy.killed', {
      enemyId: this.id,
      isHVT: this.isHVT,
      position: this.position.clone(),
      zone,
      range,
      byPlayer: true,
    });
    if (this.isHVT) this.ctx.bus.emit('hvt.neutralized', { range, zone });

    this.ctx.bus.emit('noise.emitted', {
      position: this.position.clone(),
      kind: NoiseKind.BodyFall,
      radius: 26,
      intensity: 0.5,
    });
    this.ctx.audio?.playAt('enemy.death', this.position, 1);

    this.owner.onEnemyDied(this, direction, zone, range);
  }

  // -- firing ---------------------------------------------------------------

  /**
   * Shoot at the BELIEF. The aim point is the believed position plus the
   * observer's own error, then a cone. Ballistics owns everything after this
   * event — there is no hitscan side-channel into the player's health.
   */
  private shoot(spread: number, suppressive = false): void {
    const muzzle = this.muzzlePosition(scratchVecC);

    scratchVecA.copy(this.belief.lastKnownPosition);
    scratchVecA.y += AIM_HEIGHT;
    if (suppressive) {
      const drift = clamp(this.belief.uncertainty, 3, 40);
      scratchVecA.x += this.rng.gaussian() * drift * 0.5;
      scratchVecA.z += this.rng.gaussian() * drift * 0.5;
      scratchVecA.y += this.rng.range(-0.6, 1.6);
    }

    scratchVecB.copy(scratchVecA).sub(muzzle);
    const range = scratchVecB.length();
    if (range < 1e-3) return;
    scratchVecB.multiplyScalar(1 / range);

    // Cone the direction. Basis from the aim vector, cheap and stable.
    const angle = Math.abs(this.rng.gaussian()) * spread * 0.6;
    const roll = this.rng.range(0, Math.PI * 2);
    scratchVecA.set(-scratchVecB.z, 0, scratchVecB.x);
    if (scratchVecA.lengthSq() < 1e-6) scratchVecA.set(1, 0, 0);
    scratchVecA.normalize();
    scratchDelta.crossVectors(scratchVecB, scratchVecA).normalize();
    scratchVecB
      .addScaledVector(scratchVecA, Math.cos(roll) * Math.tan(angle))
      .addScaledVector(scratchDelta, Math.sin(roll) * Math.tan(angle))
      .normalize();

    this.ctx.bus.emit('shot.fired', {
      origin: muzzle.clone(),
      direction: scratchVecB.clone(),
      muzzleVelocity: ENEMY_MUZZLE_VELOCITY,
      suppressed: false,
      fromPlayer: false,
      enemyId: this.id,
    });
    this.ctx.bus.emit('noise.emitted', {
      position: muzzle.clone(),
      kind: NoiseKind.GunshotLoud,
      radius: RIFLE.reportNoiseRadius * 0.5,
      intensity: 0.85,
    });
    this.ctx.audio?.playAt('enemy.fire', muzzle, 1);
    this.fireImpulse = 1;
  }

  private muzzlePosition(out: THREE.Vector3): THREE.Vector3 {
    const m = this.figure.muzzle;
    if (m && m.distanceToSquared(this.position) < 9 && m.lengthSq() > 1e-6) return out.copy(m);
    out.copy(this.eye);
    out.x += -Math.sin(this.lookYaw) * 0.45;
    out.z += -Math.cos(this.lookYaw) * 0.45;
    out.y -= 0.12;
    return out;
  }

  // -- movement -------------------------------------------------------------

  /** Stand still, bleeding off any residual velocity. */
  private hold(dt: number): void {
    this.velocity.x = damp(this.velocity.x, 0, VELOCITY_HALF_LIFE, dt);
    this.velocity.z = damp(this.velocity.z, 0, VELOCITY_HALF_LIFE, dt);
    this.pending.addScaledVector(this.velocity, dt);
    this.speedNow = Math.hypot(this.velocity.x, this.velocity.z);
    this.tickCollision();
  }

  /** Hold a specific spot — used so a man in cover does not drift off it. */
  private holdAt(target: THREE.Vector3, dt: number): void {
    const dx = target.x - this.position.x;
    const dz = target.z - this.position.z;
    if (dx * dx + dz * dz > COVER_TOLERANCE * COVER_TOLERANCE) {
      this.moveTo(target.x, target.z, AI.crouchSpeed, dt, COVER_TOLERANCE * 0.6);
    } else {
      this.hold(dt);
    }
  }

  /**
   * Steer toward a point on the terrain with local avoidance. Returns true
   * once inside `tolerance`.
   */
  private moveTo(
    x: number,
    z: number,
    speed: number,
    dt: number,
    tolerance = WAYPOINT_TOLERANCE,
  ): boolean {
    const dx = x - this.position.x;
    const dz = z - this.position.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= tolerance) {
      this.hold(dt);
      return true;
    }

    const limp = 1 - 0.45 * this.injury - (this.staggerTimer > 0 ? 0.55 : 0);
    const effective = Math.max(0.2, speed * clamp(limp, 0.25, 1));
    const inv = 1 / distance;
    let vx = dx * inv * effective;
    let vz = dz * inv * effective;

    // Local avoidance so nine men do not funnel through one point.
    for (const other of this.owner.combatants) {
      if (other === this || !other.alive) continue;
      const ox = this.position.x - other.position.x;
      const oz = this.position.z - other.position.z;
      const d2 = ox * ox + oz * oz;
      if (d2 > SEPARATION_RADIUS * SEPARATION_RADIUS || d2 < 1e-5) continue;
      const d = Math.sqrt(d2);
      const push = (1 - d / SEPARATION_RADIUS) * SEPARATION_STRENGTH;
      vx += (ox / d) * push;
      vz += (oz / d) * push;
    }

    const magnitude = Math.hypot(vx, vz);
    if (magnitude > effective) {
      const s = effective / magnitude;
      vx *= s;
      vz *= s;
    }

    this.velocity.x = damp(this.velocity.x, vx, VELOCITY_HALF_LIFE, dt);
    this.velocity.z = damp(this.velocity.z, vz, VELOCITY_HALF_LIFE, dt);
    this.pending.addScaledVector(this.velocity, dt);
    this.speedNow = Math.hypot(this.velocity.x, this.velocity.z);
    this.tickCollision();
    return false;
  }

  /**
   * Collision is resolved every fourth fixed step — 30 Hz for nine agents,
   * which is plenty to stop anyone walking through a wall while costing a
   * quarter of the sweeps.
   */
  private tickCollision(): void {
    this.moveTick += 1;
    if (this.moveTick < MOVE_RESOLVE_STEPS) return;
    this.moveTick = 0;

    if (this.pending.lengthSq() < 1e-10) return;
    const collision = this.ctx.world?.collision;
    if (!collision) {
      this.resolved.add(this.pending);
      this.pending.set(0, 0, 0);
      return;
    }

    scratchDelta.set(this.pending.x, 0, this.pending.z);
    const height = 1.82 - 0.55 * this.crouch;
    const result = collision.moveCapsule(
      this.resolved,
      scratchDelta,
      AI.radius,
      height,
      0.42,
      scratchSweep,
    );
    this.resolved.x = result.position.x;
    this.resolved.z = result.position.z;
    this.pending.set(0, 0, 0);
  }

  /** Recompute the exposed position and eye from the resolved capsule. */
  private syncPosition(): void {
    const terrain = this.ctx.world?.terrain;
    const x = this.resolved.x + this.pending.x;
    const z = this.resolved.z + this.pending.z;
    const ground = terrain ? terrain.heightAt(x, z) : this.resolved.y;
    this.position.set(x, ground + this.yOffset, z);
    this.resolved.y = ground + this.yOffset;
    const eyeHeight = AI.eyeHeightStand + (AI.eyeHeightCrouch - AI.eyeHeightStand) * this.crouch;
    this.eye.set(x, this.position.y + eyeHeight, z);
  }

  // -- gaze -----------------------------------------------------------------

  private aimGaze(targetYaw: number, targetPitch: number, dt: number): void {
    const maxStep = AI.turnRate * dt;
    const dYaw = clamp(angleDelta(this.lookYaw, targetYaw), -maxStep, maxStep);
    this.lookYaw = wrapAngle(this.lookYaw + dYaw);
    this.lookPitch = damp(this.lookPitch, clamp(targetPitch, -0.7, 0.7), LOOK_HALF_LIFE, dt);
    this.yaw = wrapAngle(this.yaw + angleDelta(this.yaw, this.lookYaw) * (1 - Math.pow(2, -dt / BODY_HALF_LIFE)));
  }

  private faceMovement(dt: number): void {
    if (this.speedNow < 0.05) return;
    this.aimGaze(vectorToYaw(this.velocity.x, this.velocity.z), 0, dt);
  }

  private faceBelief(dt: number, sweep: number): void {
    const centre = this.bearingToBeliefYaw();
    this.scanPhase += dt / (SCAN_PERIOD * 0.6);
    const offset = sweep > 0 ? sweepCurve(this.scanPhase) * sweep * 0.35 : 0;
    scratchVecA.copy(this.belief.lastKnownPosition).sub(this.eye);
    const horizontal = Math.hypot(scratchVecA.x, scratchVecA.z);
    const pitch = horizontal > 0.5 ? clamp(Math.atan2(scratchVecA.y + AIM_HEIGHT, horizontal), -0.6, 0.6) : 0;
    this.aimGaze(centre + offset, pitch, dt);
  }

  private bearingToBeliefYaw(): number {
    if (this.belief.hasBearing) {
      return vectorToYaw(this.belief.threatBearing.x, this.belief.threatBearing.z);
    }
    scratchVecA.copy(this.belief.lastKnownPosition).sub(this.position);
    if (scratchVecA.lengthSq() < 1e-6) return this.lookYaw;
    return vectorToYaw(scratchVecA.x, scratchVecA.z);
  }

  private rangeToBelief(): number {
    return this.position.distanceTo(this.belief.lastKnownPosition);
  }

  // -- presentation ---------------------------------------------------------

  private updateFigure(dt: number): void {
    const pose = this.pose;
    pose.x = this.position.x;
    pose.y = this.position.y;
    pose.z = this.position.z;
    pose.yaw = this.yaw;
    pose.lookYaw = this.lookYaw;
    pose.lookPitch = this.lookPitch;
    pose.speed = this.speedNow;
    pose.crouch = this.crouch;
    pose.injury = this.injury;
    pose.fireImpulse = this.fireImpulse;
    pose.gait = this.selectGait();
    this.fireImpulse = 0;
    this.figure.update(dt, pose as FigurePose);
  }

  private selectGait(): FigureGait {
    if (!this.alive) return FigureGait.Dead;
    if (this.isHVT) {
      if (this.hvtPhase === 'fleeing' || this.hvtPhase === 'boarding') {
        return this.speedNow > 0.4 ? FigureGait.Run : FigureGait.Cower;
      }
      return this.speedNow > 0.4 ? FigureGait.Walk : FigureGait.Idle;
    }

    const firing =
      this.state === EnemyState.Combat ||
      this.state === EnemyState.Suppressing ||
      (this.state === EnemyState.Escort && this.fireTimer < AI.fireInterval * 0.5);
    if (firing && this.speedNow < 0.5) return FigureGait.Aim;

    if (this.speedNow > 2.6) return FigureGait.Run;
    if (this.speedNow > 0.2) return this.crouch > 0.5 ? FigureGait.CrouchWalk : FigureGait.Walk;
    if (this.crouch > 0.5) return FigureGait.CrouchIdle;

    const alertPosture =
      this.state === EnemyState.Suspicious ||
      this.state === EnemyState.Investigate ||
      this.state === EnemyState.Search ||
      this.state === EnemyState.InCover ||
      this.state === EnemyState.SeekCover ||
      this.state === EnemyState.Escort;
    return alertPosture ? FigureGait.Alert : FigureGait.Idle;
  }

  // -- cover selection ------------------------------------------------------

  private setCoverPosition(index: number): void {
    const cover = COVER_POINTS[index];
    // Stand on the PROTECTED side: `facing` is the yaw the cover faces away
    // from, so step that way from the geometry rather than beside it.
    const ox = -Math.sin(cover.facing);
    const oz = -Math.cos(cover.facing);
    const standoff = cover.height > 2 ? 1.15 : 0.75;
    const terrain = this.ctx.world?.terrain;
    const x = cover.at[0] + ox * standoff;
    const z = cover.at[1] + oz * standoff;
    this.coverPosition.set(x, terrain ? terrain.heightAt(x, z) : this.position.y, z);
  }

  /**
   * Score cover by: does it break line of sight to the believed threat, how
   * far away is it, is it hard cover, and is somebody already using it.
   */
  private chooseCover(exclude: number, lateral = false): number {
    const collision = this.ctx.world?.collision;
    const terrain = this.ctx.world?.terrain;

    scratchVecA.copy(this.belief.lastKnownPosition);
    scratchVecA.y += AIM_HEIGHT;
    if (this.belief.hasBearing && this.belief.confidence < 0.5) {
      scratchVecA
        .copy(this.position)
        .addScaledVector(this.belief.threatBearing, 140)
        .setY(this.position.y + 6);
    }

    let bestIndex = -1;
    let bestScore = -Infinity;

    for (let i = 0; i < COVER_POINTS.length; i++) {
      if (i === exclude) continue;
      const cover = COVER_POINTS[i];
      const ox = -Math.sin(cover.facing);
      const oz = -Math.cos(cover.facing);
      const standoff = cover.height > 2 ? 1.15 : 0.75;
      const cx = cover.at[0] + ox * standoff;
      const cz = cover.at[1] + oz * standoff;

      const dx = cx - this.position.x;
      const dz = cz - this.position.z;
      const distance = Math.hypot(dx, dz);
      if (distance > 70) continue;

      let occupied = false;
      for (const other of this.owner.combatants) {
        if (other === this || !other.alive || other.coverIndex !== i) continue;
        occupied = true;
        break;
      }
      if (occupied) continue;

      let score = 0;

      // (a) does it actually break line of sight from the believed threat?
      if (collision && terrain) {
        scratchVecB.set(cx, terrain.heightAt(cx, cz) + 0.9, cz);
        const exposed = collision.hasLineOfSight(scratchVecA, scratchVecB);
        score += exposed ? -2.6 : 4.2;
      } else {
        score += 1;
      }

      // (b) distance — near enough to reach before being shot.
      score += 3.2 * (1 - clamp01(distance / 60));
      if (distance < 2.5) score -= 1.4;

      // (c) hard cover stops rounds, not merely eyes.
      score += cover.hard ? 1.6 : 0;
      score += clamp01(cover.height / 3.2) * 0.9;

      // (d) when repositioning, prefer somewhere LATERAL to the incoming line.
      if (lateral && this.belief.hasBearing) {
        const nx = distance > 1e-3 ? dx / distance : 0;
        const nz = distance > 1e-3 ? dz / distance : 0;
        const along = Math.abs(nx * this.belief.threatBearing.x + nz * this.belief.threatBearing.z);
        score += (1 - along) * 3.4;
        if (distance < 7) score -= 2.2;
      }

      score += this.rng.range(0, 0.6);

      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    return bestIndex;
  }

  // -- helpers --------------------------------------------------------------

  private transition(next: EnemyState): void {
    if (next === this.state) return;
    const from = this.state;
    this.state = next;
    this.stateTime = 0;
    this.stateAnnounced = false;
    this.snapshot.state = next;

    if (next === EnemyState.SeekCover || next === EnemyState.Reposition) {
      // Remember where he was so he does not "reposition" back into the slot
      // the shooter has already ranged.
      if (this.coverIndex >= 0) this.previousCover = this.coverIndex;
      this.coverIndex = -1;
    }
    if (next === EnemyState.Search) this.searchTotal = 0;
    if (from === EnemyState.Search) {
      this.squad.releaseSearchPoint(this.id);
      this.searchIndex = -1;
    }
    if (next === EnemyState.Combat && this.reactionTimer <= 0 && from !== EnemyState.Suppressing) {
      this.reactionTimer = AI.reactionSeconds * this.rng.range(0.7, 1.2);
    }

    this.ctx.bus.emit('enemy.stateChanged', { enemyId: this.id, from, to: next });
  }

  /** Shout. Carries as a Voice noise so the men nearby physically hear it. */
  private callout(kind: CalloutKind): void {
    if (this.calloutTimer > 0 || !this.alive) return;
    this.calloutTimer = CALLOUT_COOLDOWN * this.rng.range(0.75, 1.3);

    let line = this.rng.pick(LINES[kind]);
    if ((kind === 'contact' || kind === 'query') && this.belief.hasBearing) {
      const bearing = yawToBearing(
        vectorToYaw(this.belief.threatBearing.x, this.belief.threatBearing.z),
      );
      const word = COMPASS_WORD[bearingToCardinal(bearing)] ?? 'out there';
      line = `${line} ${word.charAt(0).toUpperCase()}${word.slice(1)}!`;
    }

    this.ctx.bus.emit('enemy.calledOut', {
      enemyId: this.id,
      line,
      position: this.position.clone(),
    });
    this.ctx.audio?.playAt(CUE_FOR_CALLOUT[kind], this.position, 1);
    this.ctx.bus.emit('noise.emitted', {
      position: this.position.clone(),
      kind: NoiseKind.Voice,
      radius: AI.voiceRadius,
      intensity: kind === 'contact' || kind === 'body' ? 1 : 0.65,
    });
  }

  /** Exposed so the registry can present cover occupancy in the debug view. */
  get currentCoverIndex(): number {
    return this.coverIndex;
  }

  /** Exposed for the HUD/debug overlay. */
  get snapshotRef(): EnemySnapshot {
    return this.snapshot;
  }
}
