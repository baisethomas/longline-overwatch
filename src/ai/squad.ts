/**
 * ============================================================================
 * SQUAD COORDINATION — compound alert posture, information flow, search plan
 * ============================================================================
 *
 * The compound has exactly two ways of moving information: a SHOUT, which is
 * instant but only carries `AI.voiceRadius`, and the RADIO, which reaches
 * everybody but takes `AI.radioDelaySeconds` and arrives DEGRADED — a relayed
 * position is always vaguer than the one the observer held. Knock the comms
 * mast down and the second channel stops existing, which turns a 31 m lattice
 * tower into a legitimate tactical target rather than set dressing.
 *
 * Escalation is monotonic: nothing a guard does can lower the alert state.
 * Only time does that, on the per-level budget in ALERT_DECAY_SECONDS, one
 * level at a time, and every transition carries a human-readable reason
 * because the HUD prints it.
 * ============================================================================
 */
import * as THREE from 'three';

import { AI, ALERT_DECAY_SECONDS } from '../core/constants';
import type { GameContext } from '../core/context';
import { SEARCH_POINTS } from '../core/layout';
import { AlertState } from '../core/types';
import { clamp01 } from '../core/units';

/** Pressure added by a guard turning suspicious. Four of those escalate. */
export const PRESSURE_SUSPICION = 0.26;
/** Pressure from a heard-but-unseen event. */
export const PRESSURE_NOISE = 0.14;
/** Pressure bled off per second with nothing new happening. */
export const PRESSURE_DECAY = 0.055;
/** Pressure retained after an escalation, so the next one is not free. */
const PRESSURE_CARRY = 0.2;

/** Relayed positions inflate by this factor plus a flat slop. */
export const RADIO_UNCERTAINTY_SCALE = 2.1;
export const RADIO_UNCERTAINTY_SLOP = 14;
/** Second-hand information is believed less than first-hand. */
export const RADIO_CONFIDENCE_SCALE = 0.72;
/** A shout is nearly as good as seeing it yourself. */
export const VOICE_CONFIDENCE_SCALE = 0.88;
export const VOICE_UNCERTAINTY_SCALE = 1.25;

/** Maximum radio messages in flight. Beyond this the net is saturated. */
const RADIO_QUEUE_SIZE = 12;

/** Search assignments closer than this to the believed area are preferred. */
const SEARCH_FOCUS_RADIUS = 55;

// ---------------------------------------------------------------------------

/** Information handed from one combatant to another. Reused; copy what you keep. */
export interface SquadReport {
  position: THREE.Vector3;
  uncertainty: number;
  confidence: number;
  bearing: THREE.Vector3;
  hasBearing: boolean;
  /** Who originated it. The originator never receives their own report. */
  sourceId: number;
  /** True when it arrived over the net rather than as a shout. */
  viaRadio: boolean;
}

export function createSquadReport(): SquadReport {
  return {
    position: new THREE.Vector3(),
    uncertainty: 0,
    confidence: 0,
    bearing: new THREE.Vector3(0, 0, -1),
    hasBearing: false,
    sourceId: -1,
    viaRadio: false,
  };
}

/** What the squad needs a combatant to be. Enemy implements this. */
export interface SquadMember {
  readonly id: number;
  readonly alive: boolean;
  readonly isHVT: boolean;
  readonly position: THREE.Vector3;
  receiveReport(report: Readonly<SquadReport>): void;
  onAlertChanged(state: AlertState, reason: string): void;
}

interface RadioMessage {
  active: boolean;
  due: number;
  position: THREE.Vector3;
  uncertainty: number;
  confidence: number;
  bearing: THREE.Vector3;
  hasBearing: boolean;
  sourceId: number;
}

const ALERT_LABEL: Record<AlertState, string> = {
  [AlertState.Calm]: 'CALM',
  [AlertState.Uneasy]: 'UNEASY',
  [AlertState.Alerted]: 'ALERTED',
  [AlertState.Searching]: 'SEARCHING',
  [AlertState.Engaged]: 'ENGAGED',
};

export class Squad {
  private readonly ctx: GameContext;
  private members: readonly SquadMember[] = [];
  private readonly unsubscribe: (() => void)[] = [];

  private readonly radioQueue: RadioMessage[] = [];
  private readonly outbound: SquadReport = createSquadReport();

  private state: AlertState = AlertState.Calm;
  private pressure = 0;
  private sinceReinforce = 0;
  private elapsed = 0;

  /** True until the comms mast comes down. */
  private radioOnline = true;

  /** Best compound-wide guess at where the threat is. */
  readonly threatPosition = new THREE.Vector3();
  threatUncertainty = 0;
  hasThreat = false;

  /** Last transition reason — the HUD prints this next to the meter. */
  lastReason = 'nominal';

  /** searchPointIndex -> memberId, so two guards never check the same spot. */
  private readonly searchClaims = new Map<number, number>();

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    for (let i = 0; i < RADIO_QUEUE_SIZE; i++) {
      this.radioQueue.push({
        active: false,
        due: 0,
        position: new THREE.Vector3(),
        uncertainty: 0,
        confidence: 0,
        bearing: new THREE.Vector3(0, 0, -1),
        hasBearing: false,
        sourceId: -1,
      });
    }
    this.unsubscribe.push(
      ctx.bus.on('world.propDestroyed', (e) => {
        if (e.id !== 'commsMast' || !this.radioOnline) return;
        this.radioOnline = false;
        for (const m of this.radioQueue) m.active = false;
        this.lastReason = 'comms mast down — net is dead';
        this.ctx.bus.emit('mission.radio', {
          speaker: 'ARBOUR',
          text: 'Their mast just came off the air. They are shouting at each other now.',
          duration: 4.2,
          priority: 2,
        });
      }),
    );
  }

  setMembers(members: readonly SquadMember[]): void {
    this.members = members;
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.members = [];
  }

  reset(): void {
    this.state = AlertState.Calm;
    this.pressure = 0;
    this.sinceReinforce = 0;
    this.elapsed = 0;
    this.radioOnline = true;
    this.hasThreat = false;
    this.threatUncertainty = 0;
    this.threatPosition.set(0, 0, 0);
    this.lastReason = 'nominal';
    this.searchClaims.clear();
    for (const m of this.radioQueue) m.active = false;
  }

  // -- read-only surface ----------------------------------------------------

  get alertState(): AlertState {
    return this.state;
  }

  /** 0..1 toward the next level. Saturates at 1 once fully engaged. */
  get alertPressure(): number {
    if (this.state >= AlertState.Engaged) return 1;
    return clamp01(this.pressure);
  }

  get radioAvailable(): boolean {
    return this.radioOnline;
  }

  /** Seconds until the current level decays, or null when it will not. */
  get decayRemaining(): number | null {
    if (this.state === AlertState.Calm) return null;
    const budget = ALERT_DECAY_SECONDS[this.state] ?? 0;
    if (budget <= 0) return null;
    return Math.max(0, budget - this.sinceReinforce);
  }

  // -- escalation -----------------------------------------------------------

  /**
   * Raise the alert posture. Never lowers — only `fixedUpdate`'s decay does
   * that, and only one level at a time.
   */
  escalate(to: AlertState, reason: string): void {
    this.sinceReinforce = 0;
    if (to <= this.state) {
      // Reinforcement at or below the current level still refreshes the timer
      // and pushes the meter, which is what keeps a busy compound alert.
      this.pressure = clamp01(this.pressure + PRESSURE_SUSPICION * 0.35);
      return;
    }
    const from = this.state;
    this.state = to;
    this.pressure = PRESSURE_CARRY;
    this.lastReason = reason;
    this.ctx.bus.emit('alert.changed', { from, to, reason });
    for (const m of this.members) {
      if (m.alive) m.onAlertChanged(to, reason);
    }
    this.ctx.audio?.setAlertLevel(to);
  }

  /** Soft evidence. Enough of it escalates one level. */
  addPressure(amount: number, reason: string): void {
    if (this.state >= AlertState.Engaged) return;
    this.pressure += amount;
    this.sinceReinforce = 0;
    if (this.pressure >= 1) {
      const next = Math.min(AlertState.Engaged, this.state + 1) as AlertState;
      this.escalate(next, reason);
    }
  }

  /** Record the compound's shared best guess at where the threat is. */
  noteThreat(position: THREE.Vector3, uncertainty: number): void {
    if (this.hasThreat && uncertainty > this.threatUncertainty * 1.6) return;
    this.threatPosition.copy(position);
    this.threatUncertainty = uncertainty;
    this.hasThreat = true;
  }

  // -- information flow -----------------------------------------------------

  /**
   * A combatant shares what they believe. Everyone inside `AI.voiceRadius`
   * hears it now; everyone else gets a degraded version over the net after
   * `AI.radioDelaySeconds`, if the net still exists.
   */
  report(
    sourceId: number,
    position: THREE.Vector3,
    uncertainty: number,
    confidence: number,
    bearing: THREE.Vector3 | null,
  ): void {
    this.noteThreat(position, uncertainty);

    const out = this.outbound;
    out.sourceId = sourceId;
    out.viaRadio = false;
    out.position.copy(position);
    out.uncertainty = uncertainty * VOICE_UNCERTAINTY_SCALE;
    out.confidence = confidence * VOICE_CONFIDENCE_SCALE;
    out.hasBearing = bearing !== null;
    if (bearing) out.bearing.copy(bearing);

    const source = this.findMember(sourceId);
    const radiusSq = AI.voiceRadius * AI.voiceRadius;
    for (const m of this.members) {
      if (!m.alive || m.id === sourceId) continue;
      if (source && m.position.distanceToSquared(source.position) > radiusSq) continue;
      m.receiveReport(out);
    }

    if (!this.radioOnline) return;
    const slot = this.radioQueue.find((s) => !s.active);
    if (!slot) return;
    slot.active = true;
    slot.due = this.elapsed + AI.radioDelaySeconds;
    slot.position.copy(position);
    slot.uncertainty = uncertainty;
    slot.confidence = confidence;
    slot.hasBearing = bearing !== null;
    if (bearing) slot.bearing.copy(bearing);
    slot.sourceId = sourceId;
  }

  // -- search planning ------------------------------------------------------

  /**
   * Hand out a search point, weighted toward the believed threat area and
   * never handing the same point to two guards. Returns the index, or -1 when
   * every point is taken.
   */
  claimSearchPoint(memberId: number, from: THREE.Vector3, out: THREE.Vector3): number {
    this.releaseSearchPoint(memberId);

    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < SEARCH_POINTS.length; i++) {
      if (this.searchClaims.has(i)) continue;
      const p = SEARCH_POINTS[i];
      const dxSelf = p[0] - from.x;
      const dzSelf = p[1] - from.z;
      const selfDistance = Math.hypot(dxSelf, dzSelf);

      let focus = 0.35;
      if (this.hasThreat) {
        const dxT = p[0] - this.threatPosition.x;
        const dzT = p[1] - this.threatPosition.z;
        const threatDistance = Math.hypot(dxT, dzT);
        focus = 1 / (1 + threatDistance / SEARCH_FOCUS_RADIUS);
      }
      // Ordered list: earlier points are the obvious ones, so keep a small
      // ordering bonus and the sweep reads as methodical rather than random.
      const ordering = 1 - i / (SEARCH_POINTS.length * 2.5);
      const score = focus * 2.2 + ordering * 0.5 - selfDistance / 400;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    if (bestIndex < 0) return -1;
    this.searchClaims.set(bestIndex, memberId);
    const chosen = SEARCH_POINTS[bestIndex];
    out.set(chosen[0], 0, chosen[1]);
    return bestIndex;
  }

  releaseSearchPoint(memberId: number): void {
    for (const [index, owner] of this.searchClaims) {
      if (owner === memberId) this.searchClaims.delete(index);
    }
  }

  // -- step -----------------------------------------------------------------

  fixedUpdate(dt: number): void {
    this.elapsed += dt;
    this.sinceReinforce += dt;

    if (this.pressure > 0) {
      this.pressure = Math.max(0, this.pressure - PRESSURE_DECAY * dt);
    }

    // Delayed radio traffic, degraded on arrival.
    for (const msg of this.radioQueue) {
      if (!msg.active || this.elapsed < msg.due) continue;
      msg.active = false;
      if (!this.radioOnline) continue;

      const out = this.outbound;
      out.sourceId = msg.sourceId;
      out.viaRadio = true;
      out.position.copy(msg.position);
      out.uncertainty = msg.uncertainty * RADIO_UNCERTAINTY_SCALE + RADIO_UNCERTAINTY_SLOP;
      out.confidence = msg.confidence * RADIO_CONFIDENCE_SCALE;
      out.hasBearing = msg.hasBearing;
      out.bearing.copy(msg.bearing);

      for (const m of this.members) {
        if (!m.alive || m.id === msg.sourceId) continue;
        m.receiveReport(out);
      }
    }

    // Timed de-escalation, one level at a time.
    if (this.state > AlertState.Calm) {
      const budget = ALERT_DECAY_SECONDS[this.state] ?? 0;
      if (budget > 0 && this.sinceReinforce >= budget) {
        const from = this.state;
        const to = (this.state - 1) as AlertState;
        this.state = to;
        this.sinceReinforce = 0;
        this.pressure = 0;
        this.lastReason =
          to === AlertState.Calm
            ? 'no further contact — routine resumed'
            : `no contact for ${Math.round(budget)} s — standing down to ${ALERT_LABEL[to]}`;
        if (to === AlertState.Calm) {
          this.hasThreat = false;
          this.searchClaims.clear();
        }
        this.ctx.bus.emit('alert.changed', { from, to, reason: this.lastReason });
        for (const m of this.members) {
          if (m.alive) m.onAlertChanged(to, this.lastReason);
        }
        this.ctx.audio?.setAlertLevel(to);
      }
    }
  }

  private findMember(id: number): SquadMember | undefined {
    for (const m of this.members) if (m.id === id) return m;
    return undefined;
  }
}

/** Human-readable label for an alert level. Used by the HUD and the log. */
export const alertLabel = (state: AlertState): string => ALERT_LABEL[state] ?? 'UNKNOWN';
