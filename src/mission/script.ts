/**
 * ============================================================================
 * RADIO SCRIPT — "LONGLINE / OVERWATCH"
 * ============================================================================
 * Two competent people doing a difficult job quietly. ARBOUR is a handler in a
 * room somewhere with a map and a clock; LONGLINE is on the ridge. Neither of
 * them is enjoying this and neither of them says so.
 *
 * Rules the writing follows:
 *   · Procedure, not exposition. Nobody explains the world to the audience.
 *   · The radio TEACHES. The identify mechanic, the alternative firing
 *     positions and the two destructible levers are all taught by a handler
 *     mentioning them in passing, never by a tutorial card.
 *   · Every beat has more than one variant, so a second run is not
 *     word-identical.
 *   · Nothing here quotes, imitates or references any existing work.
 *
 * The class at the bottom is a small priority queue that steps on the fixed
 * clock and emits 'mission.radio'. It allocates its slots once, up front.
 * ============================================================================
 */
import { MISSION } from '../core/layout';
import type { GameContext } from '../core/context';

const OP = MISSION.playerCallsign; // LONGLINE — the operator on the ridge
const HQ = MISSION.handlerCallsign; // ARBOUR   — the handler on the other end

/** Priority bands. Higher interrupts lower; the HUD sorts on the same number. */
export const RADIO_PRIORITY = {
  /** Colour, hints, anything the player may safely miss. */
  ambient: 1,
  /** Normal mission procedure. */
  routine: 2,
  /** Something has changed and the player needs to know now. */
  urgent: 3,
  /** The mission is being decided in the next few seconds. */
  critical: 4,
  /** It is over. */
  terminal: 5,
} as const;

export interface RadioLine {
  readonly speaker: string;
  readonly text: string;
  /** Seconds the subtitle holds on screen. */
  readonly duration: number;
  readonly priority: number;
  /** Seconds of silence before this line, after the previous one finishes. */
  readonly gap?: number;
}

/** Every scripted moment the director can call for. */
export type RadioBeatId =
  | 'intro'
  | 'hintPower'
  | 'hintShade'
  | 'observeNudge'
  | 'observeComplete'
  | 'hvtAppeared'
  | 'identified'
  | 'firstShotSuppressed'
  | 'firstShotLoud'
  | 'searching'
  | 'fleeing'
  | 'generatorDown'
  | 'fuelDown'
  | 'targetDown'
  | 'extractionReady'
  | 'success'
  | 'failPlayerKilled'
  | 'failTargetEscaped'
  | 'failAborted';

type Beat = readonly (readonly RadioLine[])[];

const A = RADIO_PRIORITY.ambient;
const R = RADIO_PRIORITY.routine;
const U = RADIO_PRIORITY.urgent;
const C = RADIO_PRIORITY.critical;
const T = RADIO_PRIORITY.terminal;

/**
 * Beat -> variants -> lines. Order inside a variant is the order spoken.
 */
export const RADIO_SCRIPT: Record<RadioBeatId, Beat> = {
  // -- opening frame and handover -------------------------------------------
  // Deliberately three lines. The coordinator steps outside about twenty-five
  // seconds in, and a longer handover would still be talking over him.
  intro: [
    [
      { speaker: HQ, text: `${OP}, ${HQ}. Net check.`, duration: 2.6, priority: R },
      { speaker: OP, text: `${HQ}, ${OP}. Set at ANVIL. Glass up.`, duration: 3.0, priority: R },
      {
        speaker: HQ,
        text: "Good. Picture first — count what moves and mark it. You have half an hour of usable light, then it's shapes.",
        duration: 6.4,
        priority: R,
        gap: 0.5,
      },
    ],
    [
      { speaker: HQ, text: `${OP}, ${HQ}. Reading you.`, duration: 2.4, priority: R },
      { speaker: OP, text: 'In position. Ridge is quiet.', duration: 2.8, priority: R },
      {
        speaker: HQ,
        text: 'Then use it. Work the compound left to right and mark what you find. The sun is going down behind them and it will not stay this generous.',
        duration: 7.2,
        priority: R,
        gap: 0.5,
      },
    ],
    [
      { speaker: HQ, text: `${OP}, this is ${HQ}. You are on the net.`, duration: 3.0, priority: R },
      { speaker: OP, text: 'Copy. On the ridge, settled.', duration: 2.6, priority: R },
      {
        speaker: HQ,
        text: 'Build me a count before anything else. Light is against us in half an hour — work at your own pace until then.',
        duration: 6.8,
        priority: R,
        gap: 0.5,
      },
    ],
  ],

  // -- teaching the two levers ----------------------------------------------
  // One line each. A handler passing on a detail does not make a speech, and a
  // single line survives being pre-empted by something that actually matters.
  hintPower: [
    [
      {
        speaker: HQ,
        text: 'One for your map. The generator in the west yard runs their lights, the mast beside it runs their radios. Both inside the wire, both in your reach.',
        duration: 7.4,
        priority: A,
      },
    ],
    [
      {
        speaker: HQ,
        text: 'Worth knowing — their power and their comms sit on the same plot west of the yard. A generator and a mast, and nothing feeding them from outside.',
        duration: 7.4,
        priority: A,
      },
    ],
  ],
  hintShade: [
    [
      {
        speaker: HQ,
        text: 'One more thing. The overhang north of your nest stays in shadow until the sun drops. A flash under rock does not travel.',
        duration: 6.6,
        priority: A,
      },
    ],
    [
      {
        speaker: HQ,
        text: 'If that ridge gets warm — the undercut north of you is in deep shade. Dark is worth more than height this late in the day.',
        duration: 6.6,
        priority: A,
      },
    ],
  ],

  observeNudge: [
    [{ speaker: HQ, text: 'Anything on the glass yet?', duration: 2.8, priority: A }],
    [{ speaker: HQ, text: 'Talk to me when you have a count.', duration: 3.0, priority: A }],
    [{ speaker: HQ, text: 'Still waiting on your picture.', duration: 2.8, priority: A }],
  ],

  observeComplete: [
    [
      { speaker: OP, text: 'Contacts marked. Compound is awake but relaxed.', duration: 3.8, priority: R },
      { speaker: HQ, text: 'Copy. Hold and wait for him to show himself.', duration: 3.6, priority: R, gap: 0.4 },
    ],
    [
      { speaker: OP, text: "That's the count. Nobody is looking this way.", duration: 3.6, priority: R },
      { speaker: HQ, text: 'Understood. Sit on it. He comes out on his own schedule.', duration: 4.2, priority: R, gap: 0.4 },
    ],
  ],

  // -- HVT appears: teach the identify mechanic without saying "press F" -----
  hvtAppeared: [
    [
      { speaker: HQ, text: 'Movement. Admin block, south door.', duration: 3.0, priority: U },
      {
        speaker: HQ,
        text: 'Do not take a man on a coat. Hold your optic on him until you are certain it is the coordinator.',
        duration: 5.6,
        priority: U,
        gap: 0.4,
      },
    ],
    [
      { speaker: HQ, text: 'Somebody is out. South face of the admin block.', duration: 3.6, priority: U },
      {
        speaker: HQ,
        text: 'Stay on him through the glass and confirm the face. I want it from you, not from me.',
        duration: 5.2,
        priority: U,
        gap: 0.4,
      },
    ],
    [
      { speaker: HQ, text: 'Door on the admin block. One out.', duration: 2.8, priority: U },
      {
        speaker: HQ,
        text: 'Keep the optic steady on him. Nothing happens until you can say it is him.',
        duration: 5.0,
        priority: U,
        gap: 0.4,
      },
    ],
  ],

  identified: [
    [
      { speaker: OP, text: "That's him. Positive.", duration: 2.2, priority: U },
      { speaker: HQ, text: 'Copy positive identification. You are authorised.', duration: 3.8, priority: U, gap: 0.4 },
      { speaker: HQ, text: 'Timing is yours. I am not going to rush you.', duration: 3.6, priority: R, gap: 0.6 },
    ],
    [
      { speaker: OP, text: 'Identity confirmed. It is the coordinator.', duration: 3.2, priority: U },
      { speaker: HQ, text: 'Understood. Authorised. Take him when it is clean.', duration: 4.0, priority: U, gap: 0.4 },
      { speaker: HQ, text: 'He does not know you exist. Keep it that way as long as you can.', duration: 4.4, priority: R, gap: 0.6 },
    ],
  ],

  // -- the first shot: the window just narrowed ------------------------------
  firstShotSuppressed: [
    [
      { speaker: HQ, text: 'Round away. Nothing is moving down there yet.', duration: 3.8, priority: U },
      { speaker: HQ, text: 'That is a gift and it does not last. Work.', duration: 3.4, priority: U, gap: 0.4 },
    ],
    [
      { speaker: HQ, text: 'Quiet shot. They have not tied it to you.', duration: 3.6, priority: U },
      { speaker: HQ, text: 'You have a little time. Not much of it.', duration: 3.2, priority: U, gap: 0.4 },
    ],
  ],
  firstShotLoud: [
    [
      { speaker: HQ, text: 'That was loud. Half the compound has a bearing now.', duration: 4.2, priority: U },
      { speaker: HQ, text: 'Whatever plan you had, it just got shorter.', duration: 3.6, priority: U, gap: 0.4 },
    ],
    [
      { speaker: HQ, text: 'They heard that. Everyone heard that.', duration: 3.2, priority: U },
      { speaker: HQ, text: 'Your window closed to a crack. Move it along.', duration: 3.6, priority: U, gap: 0.4 },
    ],
  ],

  // -- escalation: pressure, and the nudge toward the other positions --------
  searching: [
    [
      { speaker: HQ, text: 'That is a search pattern, not a patrol. They are hunting.', duration: 4.4, priority: U },
      {
        speaker: HQ,
        text: 'Get off that firing point. You have other ground on that ridge — use it.',
        duration: 4.8,
        priority: U,
        gap: 0.4,
      },
    ],
    [
      { speaker: HQ, text: 'Two of them are working the wall toward your side.', duration: 4.0, priority: U },
      {
        speaker: HQ,
        text: 'Do not fire twice from the same rock. Shift along the ridge and settle again.',
        duration: 5.0,
        priority: U,
        gap: 0.4,
      },
    ],
    [
      { speaker: HQ, text: 'They are sweeping outward. Somebody gave them a direction.', duration: 4.4, priority: U },
      {
        speaker: HQ,
        text: 'Relocate. Anywhere on that ridge that is not where you just were.',
        duration: 4.6,
        priority: U,
        gap: 0.4,
      },
    ],
  ],

  fleeing: [
    [
      { speaker: HQ, text: 'He is running. East, toward the motor pool.', duration: 3.4, priority: C },
      {
        speaker: HQ,
        text: 'If that vehicle clears the north gate this is finished. Take him before it moves.',
        duration: 5.0,
        priority: C,
        gap: 0.3,
      },
    ],
    [
      { speaker: HQ, text: 'Coordinator is moving. He is going for the vehicle.', duration: 3.8, priority: C },
      {
        speaker: HQ,
        text: 'You have until he is aboard. After that he is behind steel and gone.',
        duration: 4.8,
        priority: C,
        gap: 0.3,
      },
    ],
  ],

  // -- destructibles ---------------------------------------------------------
  generatorDown: [
    [
      { speaker: HQ, text: 'Power is off the compound. Somebody will come and look at that.', duration: 4.4, priority: R },
    ],
    [
      { speaker: HQ, text: 'Lights are out west side. That will pull a man off his round.', duration: 4.4, priority: R },
    ],
  ],
  fuelDown: [
    [
      { speaker: HQ, text: 'Fuel is burning. That will hold their attention for a while.', duration: 4.4, priority: R },
      { speaker: HQ, text: 'Everyone west of the yard is looking at the fire. Not at you.', duration: 4.4, priority: R, gap: 0.4 },
    ],
    [
      { speaker: HQ, text: 'Tank is open and alight. They cannot ignore that.', duration: 4.0, priority: R },
      { speaker: HQ, text: 'Use the minute it buys you.', duration: 2.8, priority: R, gap: 0.4 },
    ],
  ],

  // -- resolution ------------------------------------------------------------
  targetDown: [
    [
      { speaker: OP, text: 'Target down.', duration: 1.8, priority: C },
      { speaker: HQ, text: 'Confirmed. Good work. Break contact.', duration: 3.2, priority: C, gap: 0.4 },
    ],
    [
      { speaker: OP, text: 'Coordinator is down. Confirmed.', duration: 2.6, priority: C },
      { speaker: HQ, text: 'Copy. That is the task. Get off the ridge.', duration: 3.6, priority: C, gap: 0.4 },
    ],
  ],

  extractionReady: [
    [
      {
        speaker: HQ,
        text: 'Go east and drop into the wadi. Wheels are turning at the basin — do not keep them waiting.',
        duration: 5.4,
        priority: U,
      },
    ],
    [
      {
        speaker: HQ,
        text: 'Extraction is the basin east of you, down off the ridge. They are already moving.',
        duration: 5.0,
        priority: U,
      },
    ],
  ],

  success: [
    [
      { speaker: OP, text: 'At the basin.', duration: 1.8, priority: T },
      { speaker: HQ, text: 'We have you. Get in.', duration: 2.4, priority: T, gap: 0.4 },
      { speaker: HQ, text: `${HQ} out.`, duration: 2.0, priority: T, gap: 0.8 },
    ],
    [
      { speaker: OP, text: 'Extraction, in sight.', duration: 2.0, priority: T },
      { speaker: HQ, text: 'Copy. You are recovered. Stand down.', duration: 3.2, priority: T, gap: 0.4 },
      { speaker: HQ, text: `${HQ} out.`, duration: 2.0, priority: T, gap: 0.8 },
    ],
  ],

  // -- failures. Flat. Nobody makes a speech. --------------------------------
  failPlayerKilled: [
    [
      { speaker: HQ, text: `${OP}. Say again.`, duration: 2.4, priority: T },
      { speaker: HQ, text: `${OP}, ${HQ}. Nothing heard. Out.`, duration: 3.4, priority: T, gap: 1.4 },
    ],
    [
      { speaker: HQ, text: `${OP}, respond.`, duration: 2.2, priority: T },
      { speaker: HQ, text: 'No contact. Closing the net. Out.', duration: 3.4, priority: T, gap: 1.4 },
    ],
  ],
  failTargetEscaped: [
    [
      { speaker: HQ, text: 'He is through the gate and clear.', duration: 3.0, priority: T },
      { speaker: HQ, text: 'That is the mission. Come home.', duration: 3.0, priority: T, gap: 0.6 },
    ],
    [
      { speaker: HQ, text: 'Vehicle is away. We are not catching it.', duration: 3.4, priority: T },
      { speaker: HQ, text: 'Task failed. Break off and walk out.', duration: 3.4, priority: T, gap: 0.6 },
    ],
  ],
  failAborted: [
    [{ speaker: HQ, text: 'Understood. Task cancelled. Out.', duration: 3.0, priority: T }],
    [{ speaker: HQ, text: 'Copy your abort. Closing the net. Out.', duration: 3.4, priority: T }],
  ],
};

/** Stable ordinal per beat, so variant rotation is deterministic. */
const BEAT_ORDER: readonly RadioBeatId[] = Object.keys(RADIO_SCRIPT) as RadioBeatId[];

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

const QUEUE_CAPACITY = 16;
/** Default silence between two lines of the same beat. */
const DEFAULT_GAP = 0.4;

interface Slot {
  active: boolean;
  /** Seconds until this line may be spoken. */
  due: number;
  speaker: string;
  text: string;
  duration: number;
  priority: number;
  /** Monotonic sequence so equal-priority lines keep their written order. */
  seq: number;
}

/**
 * Priority queue for radio traffic. Steps on the fixed clock, emits
 * 'mission.radio'. Slots are allocated once at construction — nothing here
 * allocates during play.
 */
export class RadioScript {
  private readonly ctx: GameContext;
  private readonly slots: Slot[] = [];
  private speakTimer = 0;
  private speakingPriority = 0;
  private seqCounter = 0;
  /** Bumped by reset() so a replay picks different variants. */
  private runIndex = 0;
  /** Beats already played this run — the director relies on this for once-only. */
  private readonly played = new Set<RadioBeatId>();

  constructor(ctx: GameContext) {
    this.ctx = ctx;
    for (let i = 0; i < QUEUE_CAPACITY; i++) {
      this.slots.push({
        active: false,
        due: 0,
        speaker: '',
        text: '',
        duration: 0,
        priority: 0,
        seq: 0,
      });
    }
  }

  /** True once `beat` has been played at least once this run. */
  hasPlayed(beat: RadioBeatId): boolean {
    return this.played.has(beat);
  }

  /** Queue `beat` unless it has already run this mission. Returns true if queued. */
  playOnce(beat: RadioBeatId, delay = 0): boolean {
    if (this.played.has(beat)) return false;
    this.play(beat, delay);
    return true;
  }

  /**
   * Queue every line of `beat`, starting no earlier than `delay` seconds from
   * now.
   *
   * Two behaviours matter here and both were arrived at by listening to the
   * result rather than by reasoning about it:
   *
   *   · A beat is ATOMIC. Its lines are scheduled after the tail of everything
   *     already queued at or above its own priority, so two exchanges never
   *     interleave line-for-line into nonsense.
   *   · Only genuinely urgent traffic pre-empts. A routine beat waits its turn;
   *     an urgent one cuts the current line and bins the chatter behind it.
   *     Without that threshold a passing remark about the generator would eat
   *     half of the hint that preceded it.
   */
  play(beat: RadioBeatId, delay = 0): void {
    const variants = RADIO_SCRIPT[beat];
    if (!variants || variants.length === 0) return;
    this.played.add(beat);

    const ordinal = BEAT_ORDER.indexOf(beat);
    const lines = variants[(this.runIndex + (ordinal < 0 ? 0 : ordinal)) % variants.length];

    let top = 0;
    for (const line of lines) if (line.priority > top) top = line.priority;

    if (top >= RADIO_PRIORITY.urgent) {
      if (top > this.speakingPriority) {
        this.speakTimer = 0;
        this.speakingPriority = 0;
      }
      for (const slot of this.slots) {
        if (slot.active && slot.priority < top) slot.active = false;
      }
    }

    let cursor = Math.max(delay, this.tailFor(top));
    for (const line of lines) {
      cursor += line.gap ?? DEFAULT_GAP;
      this.enqueue(line, cursor);
      cursor += line.duration;
    }
  }

  /** Seconds until nothing at or above `priority` is still speaking or queued. */
  private tailFor(priority: number): number {
    let tail = this.speakingPriority >= priority ? Math.max(0, this.speakTimer) : 0;
    for (const slot of this.slots) {
      if (!slot.active || slot.priority < priority) continue;
      const end = slot.due + slot.duration;
      if (end > tail) tail = end;
    }
    return tail;
  }

  private enqueue(line: RadioLine, due: number): void {
    let target: Slot | null = null;
    for (const slot of this.slots) {
      if (!slot.active) {
        target = slot;
        break;
      }
    }
    if (!target) {
      // Full. Evict the least important queued line; never grow the pool.
      let worst = this.slots[0];
      for (const slot of this.slots) {
        if (slot.priority < worst.priority || (slot.priority === worst.priority && slot.due > worst.due)) {
          worst = slot;
        }
      }
      if (worst.priority > line.priority) return;
      target = worst;
    }
    target.active = true;
    target.due = due;
    target.speaker = line.speaker;
    target.text = line.text;
    target.duration = line.duration;
    target.priority = line.priority;
    target.seq = this.seqCounter++;
  }

  /** Gameplay-domain step. Radio timing must not depend on frame rate. */
  fixedUpdate(dt: number): void {
    for (const slot of this.slots) {
      if (slot.active) slot.due -= dt;
    }

    if (this.speakTimer > 0) {
      this.speakTimer -= dt;
      if (this.speakTimer > 0) return;
      this.speakingPriority = 0;
    }

    let best: Slot | null = null;
    for (const slot of this.slots) {
      if (!slot.active || slot.due > 0) continue;
      if (
        best === null ||
        slot.priority > best.priority ||
        (slot.priority === best.priority && slot.seq < best.seq)
      ) {
        best = slot;
      }
    }
    if (!best) return;

    best.active = false;
    this.speakTimer = best.duration;
    this.speakingPriority = best.priority;
    this.ctx.bus.emit('mission.radio', {
      speaker: best.speaker,
      text: best.text,
      duration: best.duration,
      priority: best.priority,
    });
  }

  /** True while a line is on screen. */
  get speaking(): boolean {
    return this.speakTimer > 0;
  }

  /** Queued lines not yet spoken. */
  get queued(): number {
    let n = 0;
    for (const slot of this.slots) if (slot.active) n++;
    return n;
  }

  /**
   * Drop everything and advance the variant rotation, so the next run is not
   * word-identical to this one. Allocates nothing.
   */
  reset(): void {
    for (const slot of this.slots) slot.active = false;
    this.speakTimer = 0;
    this.speakingPriority = 0;
    this.seqCounter = 0;
    this.played.clear();
    this.runIndex++;
  }

  /** Silence the net without touching the variant rotation. */
  silence(): void {
    for (const slot of this.slots) slot.active = false;
    this.speakTimer = 0;
    this.speakingPriority = 0;
  }
}

/**
 * Structural check on the script itself. Every beat must have at least one
 * variant, every line must have a speaker the player recognises, and no line
 * may be so long it outlives its own beat.
 */
export function scriptSelfTest(): { pass: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const beat of BEAT_ORDER) {
    const variants = RADIO_SCRIPT[beat];
    if (variants.length === 0) {
      problems.push(`${beat}: no variants`);
      continue;
    }
    for (let v = 0; v < variants.length; v++) {
      const lines = variants[v];
      if (lines.length === 0) problems.push(`${beat}[${v}]: empty`);
      for (const line of lines) {
        if (line.speaker !== OP && line.speaker !== HQ) {
          problems.push(`${beat}[${v}]: unknown speaker "${line.speaker}"`);
        }
        if (line.text.trim().length === 0) problems.push(`${beat}[${v}]: empty text`);
        if (line.duration < 1 || line.duration > 8) {
          problems.push(`${beat}[${v}]: implausible duration ${line.duration}`);
        }
        if (line.priority < 1 || line.priority > 5) {
          problems.push(`${beat}[${v}]: priority out of band ${line.priority}`);
        }
      }
    }
  }
  return { pass: problems.length === 0, problems };
}

/** Beats that must offer more than one wording, so replays vary. */
export const VARIED_BEATS: readonly RadioBeatId[] = [
  'intro',
  'hvtAppeared',
  'identified',
  'searching',
  'fleeing',
  'success',
  'failPlayerKilled',
  'failTargetEscaped',
];
