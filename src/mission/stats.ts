/**
 * ============================================================================
 * MISSION STATISTICS
 * ============================================================================
 * A passive recorder. It subscribes to the bus once, counts, and never touches
 * gameplay. The mission director owns its lifetime and feeds it the clock; the
 * success/failure screen reads `snapshot()`.
 *
 * Three rules this file exists to enforce:
 *   1. Nothing here allocates per frame. `snapshot()` fills and returns one
 *      reused object, so the HUD may poll it every frame for free. Because that
 *      object is BORROWED, anything that keeps it past the current frame must
 *      take `copy()` instead — see the note on `snapshot()`.
 *   2. `reset()` zeroes counters but NEVER re-subscribes. Subscriptions are
 *      made once in the constructor and released once in `dispose()`. That is
 *      what makes restart-without-reload leak-free.
 *   3. The internals are `#private`, not `private`. TypeScript's `private` is
 *      erased at compile time, so the scratch buffer stayed an ordinary own
 *      property at runtime: anything that enumerated a MissionStats — a debug
 *      overlay, a JSON dump, DevTools — saw a second object with exactly the
 *      shape of a MissionStatsSnapshot sitting beside the real counters, reading
 *      all zeros until the next `snapshot()` call. A decoy that looks precisely
 *      like the thing it is not is worse than no field at all, so it is now
 *      genuinely unreachable from outside this class.
 * ============================================================================
 */
import { AlertState, HitZone } from '../core/types';
import type { EventBus } from '../core/events';

/**
 * How the player actually solved the problem, judged by outcome rather than by
 * intent. Silent means the coordinator went down while the compound never
 * escalated past Uneasy — nobody ever confirmed anything was wrong. Anything
 * else is disruptive, which is a legitimate way to play, not a demerit.
 */
export enum MissionApproach {
  /** The coordinator is still alive, so there is nothing to judge yet. */
  Undetermined = 'undetermined',
  Silent = 'silent',
  Disruptive = 'disruptive',
}

export interface MissionStatsSnapshot {
  readonly shotsFired: number;
  readonly hits: number;
  readonly misses: number;
  readonly headshots: number;
  /** hits / shotsFired, 0..1. Zero when nothing has been fired. */
  readonly accuracy: number;
  /** Longest range at which a round connected with a combatant, metres. */
  readonly longestHitMetres: number;
  /** Seconds of Active mission time. Briefing and pause do not count. */
  readonly elapsedSeconds: number;
  readonly highestAlert: AlertState;
  /** True once any combatant positively confirmed the player. */
  readonly everDetected: boolean;
  readonly guardsKilled: number;
  readonly bodyDiscovered: boolean;
  readonly hvtNeutralised: boolean;
  readonly hvtNeutralisedRange: number;
  readonly hvtNeutralisedZone: HitZone | null;
  /** Generator / fuel / mast. */
  readonly destructiblesDestroyed: number;
  readonly approach: MissionApproach;
}

type MutableStats = { -readonly [K in keyof MissionStatsSnapshot]: MissionStatsSnapshot[K] };

/** A label/value pair ready to be printed on the debrief screen. */
export interface StatLine {
  readonly label: string;
  readonly value: string;
}

const ALERT_LABELS: Record<AlertState, string> = {
  [AlertState.Calm]: 'CALM',
  [AlertState.Uneasy]: 'UNEASY',
  [AlertState.Alerted]: 'ALERTED',
  [AlertState.Searching]: 'SEARCHING',
  [AlertState.Engaged]: 'ENGAGED',
};

const ZONE_LABELS: Record<HitZone, string> = {
  [HitZone.Head]: 'head',
  [HitZone.Neck]: 'neck',
  [HitZone.Chest]: 'chest',
  [HitZone.Abdomen]: 'abdomen',
  [HitZone.ArmLeft]: 'left arm',
  [HitZone.ArmRight]: 'right arm',
  [HitZone.LegLeft]: 'left leg',
  [HitZone.LegRight]: 'right leg',
};

export class MissionStats {
  readonly #unsubscribe: (() => void)[] = [];

  private shotsFired = 0;
  private hits = 0;
  private headshots = 0;
  private longestHitMetres = 0;
  private elapsed = 0;
  private highestAlert: AlertState = AlertState.Calm;
  private everDetected = false;
  private guardsKilled = 0;
  private bodyDiscovered = false;
  private hvtNeutralised = false;
  private hvtRange = 0;
  private hvtZone: HitZone | null = null;
  private destroyed = 0;
  /** Snapshot of `highestAlert` taken at the instant the coordinator died. */
  private alertAtNeutralisation: AlertState = AlertState.Calm;

  /**
   * Reused so polling this every frame costs nothing. Never leaves this class
   * except as the borrowed return of `snapshot()`.
   */
  readonly #out: MutableStats = {
    shotsFired: 0,
    hits: 0,
    misses: 0,
    headshots: 0,
    accuracy: 0,
    longestHitMetres: 0,
    elapsedSeconds: 0,
    highestAlert: AlertState.Calm,
    everDetected: false,
    guardsKilled: 0,
    bodyDiscovered: false,
    hvtNeutralised: false,
    hvtNeutralisedRange: 0,
    hvtNeutralisedZone: null,
    destructiblesDestroyed: 0,
    approach: MissionApproach.Undetermined,
  };

  readonly #lines: StatLine[] = [];

  constructor(bus: EventBus) {
    this.#unsubscribe.push(
      bus.on('shot.fired', (e) => {
        if (e.fromPlayer) this.shotsFired++;
      }),
      bus.on('enemy.hit', (e) => {
        this.hits++;
        if (e.zone === HitZone.Head) this.headshots++;
        if (e.range > this.longestHitMetres) this.longestHitMetres = e.range;
      }),
      bus.on('enemy.killed', (e) => {
        if (e.byPlayer && !e.isHVT) this.guardsKilled++;
      }),
      bus.on('hvt.neutralized', (e) => {
        if (this.hvtNeutralised) return;
        this.hvtNeutralised = true;
        this.hvtRange = e.range;
        this.hvtZone = e.zone;
        this.alertAtNeutralisation = this.highestAlert;
      }),
      bus.on('enemy.bodyDiscovered', () => {
        this.bodyDiscovered = true;
      }),
      bus.on('enemy.spottedPlayer', () => {
        this.everDetected = true;
      }),
      bus.on('alert.changed', (e) => {
        if (e.to > this.highestAlert) this.highestAlert = e.to;
      }),
      bus.on('world.propDestroyed', () => {
        this.destroyed++;
      }),
    );
  }

  /** Called from the mission director's fixed step, only while Active. */
  tick(dt: number): void {
    this.elapsed += dt;
  }

  get approach(): MissionApproach {
    if (!this.hvtNeutralised) return MissionApproach.Undetermined;
    return this.alertAtNeutralisation <= AlertState.Uneasy
      ? MissionApproach.Silent
      : MissionApproach.Disruptive;
  }

  get elapsedSeconds(): number {
    return this.elapsed;
  }

  get misses(): number {
    return Math.max(0, this.shotsFired - this.hits);
  }

  /**
   * BORROWED. The returned object is reused and is only valid until the next
   * call to `snapshot()` or `reset()` — a restart zeroes it under any holder.
   * Correct for reading fields immediately; use `copy()` to retain it.
   */
  snapshot(): MissionStatsSnapshot {
    const o = this.#out;
    o.shotsFired = this.shotsFired;
    o.hits = this.hits;
    o.misses = this.misses;
    o.headshots = this.headshots;
    o.accuracy = this.shotsFired > 0 ? this.hits / this.shotsFired : 0;
    o.longestHitMetres = this.longestHitMetres;
    o.elapsedSeconds = this.elapsed;
    o.highestAlert = this.highestAlert;
    o.everDetected = this.everDetected;
    o.guardsKilled = this.guardsKilled;
    o.bodyDiscovered = this.bodyDiscovered;
    o.hvtNeutralised = this.hvtNeutralised;
    o.hvtNeutralisedRange = this.hvtRange;
    o.hvtNeutralisedZone = this.hvtZone;
    o.destructiblesDestroyed = this.destroyed;
    o.approach = this.approach;
    return o;
  }

  /**
   * A detached copy, safe to keep. The debrief screen holds its numbers across
   * a restart — which zeroes the shared buffer — so it must take one of these.
   * Called once per outcome, so the allocation is free.
   */
  copy(): MissionStatsSnapshot {
    return { ...this.snapshot() };
  }

  /**
   * Debrief rows, in reading order. Reuses one array and one object per row so
   * the success screen can rebuild itself without churning the heap.
   */
  format(): readonly StatLine[] {
    const s = this.snapshot();
    const lines = this.#lines;
    lines.length = 0;
    lines.push({ label: 'TIME ON STATION', value: formatClock(s.elapsedSeconds) });
    lines.push({
      label: 'APPROACH',
      value:
        s.approach === MissionApproach.Silent
          ? 'SILENT'
          : s.approach === MissionApproach.Disruptive
            ? 'DISRUPTIVE'
            : 'INCOMPLETE',
    });
    lines.push({
      label: 'ROUNDS',
      value: `${s.shotsFired} fired · ${s.hits} hit · ${s.misses} missed`,
    });
    lines.push({
      label: 'ACCURACY',
      value: s.shotsFired > 0 ? `${Math.round(s.accuracy * 100)}%` : '—',
    });
    lines.push({ label: 'HEAD SHOTS', value: `${s.headshots}` });
    lines.push({
      label: 'LONGEST HIT',
      value: s.longestHitMetres > 0 ? `${Math.round(s.longestHitMetres)} m` : '—',
    });
    lines.push({
      label: 'COORDINATOR',
      value: s.hvtNeutralised
        ? `down at ${Math.round(s.hvtNeutralisedRange)} m · ${
            s.hvtNeutralisedZone ? ZONE_LABELS[s.hvtNeutralisedZone] : 'unknown'
          }`
        : 'alive',
    });
    lines.push({ label: 'GUARDS DOWN', value: `${s.guardsKilled}` });
    lines.push({ label: 'HIGHEST ALERT', value: ALERT_LABELS[s.highestAlert] });
    lines.push({ label: 'CONFIRMED SEEN', value: s.everDetected ? 'YES' : 'NO' });
    lines.push({ label: 'BODY FOUND', value: s.bodyDiscovered ? 'YES' : 'NO' });
    lines.push({ label: 'STRUCTURES HIT', value: `${s.destructiblesDestroyed}` });
    return lines;
  }

  /** Zero every counter. Does NOT touch subscriptions — see the header. */
  reset(): void {
    this.shotsFired = 0;
    this.hits = 0;
    this.headshots = 0;
    this.longestHitMetres = 0;
    this.elapsed = 0;
    this.highestAlert = AlertState.Calm;
    this.everDetected = false;
    this.guardsKilled = 0;
    this.bodyDiscovered = false;
    this.hvtNeutralised = false;
    this.hvtRange = 0;
    this.hvtZone = null;
    this.destroyed = 0;
    this.alertAtNeutralisation = AlertState.Calm;
    this.#lines.length = 0;
  }

  dispose(): void {
    for (const off of this.#unsubscribe) off();
    this.#unsubscribe.length = 0;
    this.#lines.length = 0;
  }

  /** Number of live bus subscriptions. Used by the restart acceptance check. */
  get subscriptionCount(): number {
    return this.#unsubscribe.length;
  }
}

/** mm:ss. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}
