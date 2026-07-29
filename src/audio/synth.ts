/**
 * ============================================================================
 * OFFLINE CUE SYNTHESIS — every sound in the game, generated from nothing
 * ============================================================================
 *
 * There is not one recorded sample in this project. Each `CueName` is rendered
 * once at load into an `AudioBuffer` through a throw-away `OfflineAudioContext`,
 * after which the runtime only ever plays cheap `AudioBufferSourceNode` copies.
 * Frequently repeated cues (footsteps, impacts, bolt clicks, vocal gestures)
 * get 2–4 randomised variants so nothing machine-guns.
 *
 * Design notes that matter:
 *
 *  * All randomness comes from the seeded `Rng`, never `Math.random()`, so the
 *    same build always produces the same audio. Two people hearing "the sand
 *    impact" are hearing the identical waveform.
 *
 *  * Every envelope is built from linear ramp segments that approximate an
 *    exponential decay. `setTargetAtTime` is deliberately avoided: its
 *    interaction with a following `linearRampToValueAtTime` is under-specified
 *    across engines and produces audible jumps.
 *
 *  * Reverb tails come from impulse responses that are *synthesised* here —
 *    exponentially decaying noise with discrete early reflections placed at the
 *    flight times of the ridge rock (~40 ms) and the far mesa (~95 ms). The
 *    tail arriving just after the crack, and rolling away over nearly two
 *    seconds, is what tells the player how big this valley is.
 *
 *  * Each cue is normalised to a *designed* peak rather than to full scale, so
 *    the relative loudness of the mix is decided here, once, and the engine's
 *    gains stay near unity. Nothing can clip on its own.
 */
import { WIND } from '../core/constants';
import { Rng } from '../core/rng';
import { clamp, clamp01, lerp } from '../core/units';
import { LOOPING_CUES, type CueName } from './cues';

// ---------------------------------------------------------------------------
// Shared noise source
// ---------------------------------------------------------------------------

/** Seconds of white noise shared by every noise-based layer. */
const NOISE_SECONDS = 4;
/** Deterministic stream for the whole audio bake. */
const AUDIO_SEED = 0x5a17d0c9;

let noiseCache: { rate: number; buffer: AudioBuffer } | null = null;

const noiseFor = (sampleRate: number): AudioBuffer => {
  if (noiseCache && noiseCache.rate === sampleRate) return noiseCache.buffer;
  const length = Math.floor(NOISE_SECONDS * sampleRate);
  const buffer = new AudioBuffer({ length, sampleRate, numberOfChannels: 1 });
  const data = buffer.getChannelData(0);
  const rng = new Rng(AUDIO_SEED ^ 0x13579bdf);
  for (let i = 0; i < length; i++) data[i] = rng.next() * 2 - 1;
  noiseCache = { rate: sampleRate, buffer };
  return buffer;
};

// ---------------------------------------------------------------------------
// Impulse responses
// ---------------------------------------------------------------------------

export type IrKind = 'canyon' | 'ridge' | 'room' | 'distant';

interface IrSpec {
  /** Total tail length, seconds. */
  readonly seconds: number;
  /** Gap before the diffuse tail begins, seconds. */
  readonly preDelay: number;
  /** Exponential decay constant — higher is shorter. */
  readonly decay: number;
  /** Discrete early reflections: [time seconds, gain]. */
  readonly reflections: readonly (readonly [number, number])[];
  /** One-pole damping at t=0 and at the end — the tail darkens as it decays. */
  readonly dampStart: number;
  readonly dampEnd: number;
}

const IR_SPECS: Record<IrKind, IrSpec> = {
  // The signature: the near ridge answers at 40 ms, the far mesa at 95 ms, and
  // the diffuse valley wash rolls away over most of two seconds.
  canyon: {
    seconds: 1.85,
    preDelay: 0.018,
    decay: 3.1,
    reflections: [
      [0.04, 0.52],
      [0.061, 0.24],
      [0.095, 0.38],
      [0.148, 0.17],
      [0.212, 0.11],
    ],
    dampStart: 0.42,
    dampEnd: 0.965,
  },
  // Tight rock reflection close to the firing position.
  ridge: {
    seconds: 0.62,
    preDelay: 0.008,
    decay: 8.5,
    reflections: [
      [0.026, 0.6],
      [0.049, 0.3],
    ],
    dampStart: 0.3,
    dampEnd: 0.86,
  },
  // Small hard interior — concrete rooms and the compound yard.
  room: {
    seconds: 0.34,
    preDelay: 0.005,
    decay: 15,
    reflections: [
      [0.013, 0.55],
      [0.027, 0.31],
      [0.044, 0.18],
    ],
    dampStart: 0.24,
    dampEnd: 0.72,
  },
  // What a sound 400 m away leaves behind: almost no direct, all wash.
  distant: {
    seconds: 2.2,
    preDelay: 0.032,
    decay: 2.4,
    reflections: [
      [0.052, 0.34],
      [0.118, 0.3],
      [0.196, 0.2],
    ],
    dampStart: 0.78,
    dampEnd: 0.99,
  },
};

const irCache = new Map<string, AudioBuffer>();

/**
 * Build a stereo impulse response. The two channels use decorrelated noise so
 * the tail opens up in width as it decays, which is what makes a synthesised
 * space read as a space rather than as a delay line.
 */
export const makeImpulseResponse = (sampleRate: number, kind: IrKind): AudioBuffer => {
  const key = `${kind}@${sampleRate}`;
  const cached = irCache.get(key);
  if (cached) return cached;

  const spec = IR_SPECS[kind];
  const length = Math.max(1, Math.floor(spec.seconds * sampleRate));
  const buffer = new AudioBuffer({ length, sampleRate, numberOfChannels: 2 });
  const rng = new Rng(AUDIO_SEED ^ (kind.length * 0x9e37));

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    const preDelaySamples = Math.floor((spec.preDelay + ch * 0.0017) * sampleRate);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      if (i < preDelaySamples) {
        data[i] = 0;
        continue;
      }
      const tt = (i - preDelaySamples) / (length - preDelaySamples);
      const env = Math.exp(-spec.decay * t);
      // Progressive one-pole damping: the air and the rock eat the top end.
      const damp = lerp(spec.dampStart, spec.dampEnd, tt);
      const white = rng.next() * 2 - 1;
      lp += (white - lp) * (1 - damp);
      data[i] = lp * env;
    }
    // Discrete early reflections — short decorrelated noise grains.
    for (const [time, gain] of spec.reflections) {
      const start = Math.floor((time + ch * 0.0009) * sampleRate);
      const grain = Math.floor(0.006 * sampleRate);
      for (let i = 0; i < grain && start + i < length; i++) {
        const w = 1 - i / grain;
        data[start + i] += (rng.next() * 2 - 1) * gain * w * w;
      }
    }
  }

  irCache.set(key, buffer);
  return buffer;
};

// ---------------------------------------------------------------------------
// Build context handed to every recipe
// ---------------------------------------------------------------------------

interface Build {
  readonly ctx: OfflineAudioContext;
  readonly sr: number;
  readonly rng: Rng;
  /** 0-based variant index. Recipes use it to shift timbre deliberately. */
  readonly variant: number;
  /** Main bus — reaches the reverb send if the cue has one. */
  readonly out: GainNode;
  /** Dry-only bus — mechanical layers that should not be smeared by the tail. */
  readonly dry: GainNode;
}

// ---------------------------------------------------------------------------
// Envelope + layer primitives
// ---------------------------------------------------------------------------

/** Fractions of the decay time at which the piecewise envelope is pinned. */
const DECAY_T = [0.07, 0.17, 0.31, 0.5, 0.73, 1] as const;
/** Matching amplitudes — a good linear-segment fit to exp(-4.5t). */
const DECAY_V = [0.58, 0.36, 0.2, 0.09, 0.028, 0] as const;

/**
 * Attack / hold / piecewise-exponential decay, expressed entirely with linear
 * ramps so it behaves identically on every implementation.
 */
const envelope = (
  param: AudioParam,
  t0: number,
  attack: number,
  hold: number,
  decay: number,
  peak: number,
): void => {
  const a = Math.max(0.0002, attack);
  param.setValueAtTime(0, t0);
  param.linearRampToValueAtTime(peak, t0 + a);
  const ts = t0 + a + hold;
  if (hold > 0) param.linearRampToValueAtTime(peak, ts);
  for (let i = 0; i < DECAY_T.length; i++) {
    param.linearRampToValueAtTime(peak * DECAY_V[i], ts + decay * DECAY_T[i]);
  }
};

/** Total wall time an envelope occupies. */
const envSpan = (attack: number, hold: number, decay: number): number =>
  Math.max(0.0002, attack) + hold + decay;

interface BurstOpts {
  /** Start time, seconds. Default 0. */
  t?: number;
  /** Decay time, seconds. */
  dur: number;
  peak: number;
  attack?: number;
  hold?: number;
  /** Band shaping. Omit for full-range noise. */
  type?: BiquadFilterType;
  freq?: number;
  /** Sweep the filter to this frequency across the envelope. */
  freqEnd?: number;
  q?: number;
  /** Extra high-pass to keep mud out. */
  hp?: number;
  /** Extra low-pass. */
  lp?: number;
  dest?: AudioNode;
}

/** Filtered noise burst — the workhorse behind transients, dust and scuffs. */
const burst = (b: Build, o: BurstOpts): void => {
  const t0 = o.t ?? 0;
  const attack = o.attack ?? 0.0008;
  const hold = o.hold ?? 0;
  const span = envSpan(attack, hold, o.dur);

  const src = b.ctx.createBufferSource();
  src.buffer = noiseFor(b.sr);
  src.loop = true;
  let node: AudioNode = src;

  if (o.freq !== undefined) {
    const f = b.ctx.createBiquadFilter();
    f.type = o.type ?? 'bandpass';
    f.Q.value = o.q ?? 1;
    const f0 = clamp(o.freq, 20, b.sr * 0.45);
    f.frequency.setValueAtTime(f0, t0);
    if (o.freqEnd !== undefined) {
      f.frequency.exponentialRampToValueAtTime(clamp(o.freqEnd, 20, b.sr * 0.45), t0 + span);
    }
    node.connect(f);
    node = f;
  }
  if (o.hp !== undefined) {
    const h = b.ctx.createBiquadFilter();
    h.type = 'highpass';
    h.frequency.value = clamp(o.hp, 20, b.sr * 0.45);
    node.connect(h);
    node = h;
  }
  if (o.lp !== undefined) {
    const l = b.ctx.createBiquadFilter();
    l.type = 'lowpass';
    l.frequency.value = clamp(o.lp, 20, b.sr * 0.45);
    node.connect(l);
    node = l;
  }

  const g = b.ctx.createGain();
  node.connect(g);
  g.connect(o.dest ?? b.out);
  envelope(g.gain, t0, attack, hold, o.dur, o.peak);

  // The noise table loops, so any offset inside it is legal — this is purely
  // to keep two bursts from landing on identical samples.
  src.start(t0, b.rng.range(0, NOISE_SECONDS * 0.9));
  src.stop(t0 + span + 0.01);
};

interface ToneOpts {
  t?: number;
  dur: number;
  peak: number;
  type?: OscillatorType;
  f0: number;
  /** Sweep target. Omit for a steady pitch. */
  f1?: number;
  /** Seconds the sweep takes. Defaults to the decay time. */
  sweep?: number;
  attack?: number;
  hold?: number;
  /**
   * Skip the envelope entirely and hold `peak` for the whole of `dur`. Used by
   * perfectly periodic loop content, where any envelope at all would put a
   * discontinuity at the loop join.
   */
  steady?: boolean;
  dest?: AudioNode;
}

/** Pitched layer — chest punch, bonks, hums, heartbeats. */
const tone = (b: Build, o: ToneOpts): void => {
  const t0 = o.t ?? 0;
  const attack = o.attack ?? 0.002;
  const hold = o.hold ?? 0;
  const span = envSpan(attack, hold, o.dur);

  const osc = b.ctx.createOscillator();
  osc.type = o.type ?? 'sine';
  const f0 = clamp(o.f0, 8, b.sr * 0.45);
  osc.frequency.setValueAtTime(f0, t0);
  if (o.f1 !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(
      clamp(o.f1, 8, b.sr * 0.45),
      t0 + Math.max(0.004, o.sweep ?? o.dur),
    );
  }
  const g = b.ctx.createGain();
  osc.connect(g);
  g.connect(o.dest ?? b.out);
  if (o.steady) {
    g.gain.setValueAtTime(o.peak, t0);
    osc.start(t0);
    osc.stop(t0 + o.dur + 0.01);
    return;
  }
  envelope(g.gain, t0, attack, hold, o.dur, o.peak);
  osc.start(t0);
  osc.stop(t0 + span + 0.01);
};

interface RingOpts {
  t?: number;
  /** Modal frequencies. Inharmonic ratios are what make metal sound like metal. */
  freqs: readonly number[];
  /** Per-mode decay times, seconds. Reused cyclically if shorter than `freqs`. */
  decays: readonly number[];
  peak: number;
  /** Strike noise level relative to `peak`. */
  strike?: number;
  /** Q of the resonant strike filters. */
  q?: number;
  /** Detune spread applied to each mode, fraction. */
  detune?: number;
  dest?: AudioNode;
}

/**
 * A struck metal object: a hard broadband strike pushed through a bank of
 * high-Q band-passes, plus decaying sine modes that carry the actual ring.
 * The filters give the clang its grain; the modes give it its pitch.
 */
const ring = (b: Build, o: RingOpts): void => {
  const t0 = o.t ?? 0;
  const dest = o.dest ?? b.out;
  const detune = o.detune ?? 0.004;

  // Resonant strike.
  const strike = o.strike ?? 0.5;
  if (strike > 0) {
    for (let i = 0; i < Math.min(4, o.freqs.length); i++) {
      burst(b, {
        t: t0,
        dur: 0.018 + i * 0.004,
        peak: o.peak * strike * (1 - i * 0.18),
        attack: 0.0004,
        freq: o.freqs[i],
        q: o.q ?? 26,
        dest,
      });
    }
  }

  // Modes.
  for (let i = 0; i < o.freqs.length; i++) {
    const f = o.freqs[i] * (1 + b.rng.spread(detune));
    const d = o.decays[i % o.decays.length];
    tone(b, {
      t: t0,
      dur: d,
      peak: o.peak * (0.62 / (1 + i * 0.55)),
      type: 'sine',
      f0: f,
      attack: 0.0006,
      dest,
    });
  }
};

/** A scatter of tiny grains — gravel, debris, glass, case bounces. */
const grains = (
  b: Build,
  count: number,
  o: { t?: number; spread: number; freq: number; freqJitter: number; dur: number; peak: number; q?: number; dest?: AudioNode },
): void => {
  const t0 = o.t ?? 0;
  for (let i = 0; i < count; i++) {
    const frac = i / Math.max(1, count - 1);
    burst(b, {
      t: t0 + b.rng.next() * b.rng.next() * o.spread,
      dur: o.dur * b.rng.range(0.6, 1.4),
      peak: o.peak * (1 - frac * 0.55) * b.rng.range(0.45, 1),
      attack: 0.0005,
      freq: o.freq * Math.pow(2, b.rng.spread(o.freqJitter)),
      q: o.q ?? 3.5,
      dest: o.dest,
    });
  }
};

// ---------------------------------------------------------------------------
// Vocal gestures — wordless, formant-shaped, deliberately not speech
// ---------------------------------------------------------------------------

interface VoiceTimbre {
  /** Base pitch, Hz. */
  readonly f0: number;
  /** Formant centres at rest, Hz. */
  readonly formants: readonly [number, number, number, number];
  /** Relative formant amplitudes. */
  readonly gains: readonly [number, number, number, number];
  /** Pitch jitter fraction — a strained voice wobbles more. */
  readonly jitter: number;
}

/**
 * Four distinct throats. The engine picks one per combatant so the guard on
 * the north wall and the guard by the motor pool are recognisably different
 * people without a single word being spoken.
 */
const VOICE_TIMBRES: readonly VoiceTimbre[] = [
  { f0: 116, formants: [530, 1180, 2480, 3350], gains: [1, 0.62, 0.34, 0.16], jitter: 0.013 },
  { f0: 94, formants: [430, 1010, 2280, 3050], gains: [1, 0.55, 0.3, 0.13], jitter: 0.011 },
  { f0: 141, formants: [615, 1420, 2690, 3610], gains: [1, 0.7, 0.4, 0.2], jitter: 0.016 },
  { f0: 105, formants: [480, 1560, 2380, 3200], gains: [1, 0.66, 0.28, 0.15], jitter: 0.014 },
];

interface Syllable {
  /** Offset from the gesture start, seconds. */
  readonly at: number;
  readonly dur: number;
  /** Pitch multipliers at the start and end of the syllable. */
  readonly p0: number;
  readonly p1: number;
  readonly level: number;
  /** Vowel shift: multiplies F1 and divides F2 — moves between open and close. */
  readonly open: number;
  readonly openEnd?: number;
}

interface GestureOpts {
  readonly timbre: VoiceTimbre;
  readonly syllables: readonly Syllable[];
  /** Extra pitch multiplier for the whole gesture. */
  readonly pitch?: number;
  /** Breath noise level. */
  readonly breath?: number;
  /** Vocal effort — adds high-harmonic bite. */
  readonly effort?: number;
  readonly dest?: AudioNode;
}

/** Number of control points in the pitch and formant curves per syllable. */
const CURVE_POINTS = 48;

const vocalGesture = (b: Build, o: GestureOpts): void => {
  const dest = o.dest ?? b.out;
  const t = o.timbre;
  const pitchScale = o.pitch ?? 1;
  const effort = o.effort ?? 0.5;

  for (const syl of o.syllables) {
    const t0 = syl.at;
    const dur = syl.dur;

    // -- glottal source: sawtooth with a jittered pitch contour --------------
    const osc = b.ctx.createOscillator();
    osc.type = 'sawtooth';
    const curve = new Float32Array(CURVE_POINTS);
    for (let i = 0; i < CURVE_POINTS; i++) {
      const u = i / (CURVE_POINTS - 1);
      // Slight arch on top of the linear contour so it never sounds like a ramp.
      const arch = Math.sin(u * Math.PI) * 0.06;
      const p = lerp(syl.p0, syl.p1, u * u * (3 - 2 * u)) + arch;
      curve[i] = clamp(t.f0 * pitchScale * p * (1 + b.rng.spread(t.jitter)), 40, 900);
    }
    osc.frequency.setValueCurveAtTime(curve, t0, dur);

    const source = b.ctx.createGain();
    source.gain.value = 1;
    osc.connect(source);

    // -- formant bank --------------------------------------------------------
    const sum = b.ctx.createGain();
    for (let i = 0; i < 4; i++) {
      const f = b.ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 7 + i * 2.2;
      const shift0 = i === 0 ? syl.open : i === 1 ? 1 / syl.open : 1;
      const openEnd = syl.openEnd ?? syl.open;
      const shift1 = i === 0 ? openEnd : i === 1 ? 1 / openEnd : 1;
      const fc = new Float32Array(16);
      for (let k = 0; k < 16; k++) {
        const u = k / 15;
        fc[k] = clamp(t.formants[i] * lerp(shift0, shift1, u), 90, b.sr * 0.45);
      }
      f.frequency.setValueCurveAtTime(fc, t0, dur);
      const fg = b.ctx.createGain();
      fg.gain.value = t.gains[i] * (i >= 2 ? 0.6 + effort * 0.9 : 1);
      source.connect(f);
      f.connect(fg);
      fg.connect(sum);
    }

    // -- breath / turbulence -------------------------------------------------
    const breathLevel = (o.breath ?? 0.14) * syl.level;
    if (breathLevel > 0.001) {
      burst(b, {
        t: t0,
        dur: dur * 0.85,
        attack: dur * 0.12,
        peak: breathLevel,
        freq: 1900,
        q: 0.85,
        dest: sum,
      });
    }

    // -- syllable envelope ---------------------------------------------------
    const env = b.ctx.createGain();
    sum.connect(env);
    env.connect(dest);
    const attack = dur * 0.13;
    const hold = dur * 0.22;
    envelope(env.gain, t0, attack, hold, dur - attack - hold, syl.level);

    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }
};

/** Band-limit + distort + squelch: turns a gesture into a radio transmission. */
const radioChain = (b: Build): GainNode => {
  const input = b.ctx.createGain();
  const hp = b.ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 300;
  hp.Q.value = 0.7;
  const lp = b.ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 3000;
  lp.Q.value = 0.7;
  const shaper = b.ctx.createWaveShaper();
  const n = 1024;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * 3.4) * 0.72;
  }
  shaper.curve = curve;
  shaper.oversample = '2x';
  const peak = b.ctx.createBiquadFilter();
  peak.type = 'peaking';
  peak.frequency.value = 1700;
  peak.Q.value = 1.4;
  peak.gain.value = 7;
  input.connect(hp);
  hp.connect(lp);
  lp.connect(shaper);
  shaper.connect(peak);
  peak.connect(b.out);
  return input;
};

// ---------------------------------------------------------------------------
// Composite recipes shared by several cues
// ---------------------------------------------------------------------------

/** Four metallic events of a bolt cycle share this shape at different pitches. */
const boltEvent = (
  b: Build,
  o: { t?: number; base: number; peak: number; travel: number; bright: number },
): void => {
  const t0 = o.t ?? 0;
  // Contact click.
  burst(b, {
    t: t0,
    dur: 0.012,
    peak: o.peak,
    attack: 0.0004,
    freq: 2600 * o.bright,
    q: 1.1,
    hp: 500,
    dest: b.dry,
  });
  // Steel ring.
  ring(b, {
    t: t0 + 0.001,
    freqs: [o.base, o.base * 1.71, o.base * 2.63, o.base * 4.11],
    decays: [0.055, 0.036, 0.024, 0.014],
    peak: o.peak * 0.75,
    strike: 0.35,
    q: 34,
    dest: b.out,
  });
  // Sliding travel noise for the longer movements.
  if (o.travel > 0) {
    burst(b, {
      t: t0 + 0.004,
      dur: o.travel,
      attack: 0.004,
      hold: o.travel * 0.3,
      peak: o.peak * 0.2,
      freq: 3200,
      freqEnd: 1900,
      q: 0.8,
      dest: b.dry,
    });
  }
};

/** Generic surface impact skeleton. Each surface overrides what matters. */
interface ImpactShape {
  /** Low thud. */
  readonly thudFreq: number;
  readonly thudDur: number;
  readonly thudPeak: number;
  /** Broadband puff. */
  readonly puffFreq: number;
  readonly puffDur: number;
  readonly puffPeak: number;
  readonly puffQ?: number;
  /** Sharp crack transient. */
  readonly crackFreq: number;
  readonly crackPeak: number;
  /** Debris scatter count. */
  readonly debris: number;
  readonly debrisFreq: number;
  readonly debrisPeak: number;
  /** Metallic modes, if any. */
  readonly modes?: readonly number[];
  readonly modeDecays?: readonly number[];
  readonly modePeak?: number;
}

const impact = (b: Build, s: ImpactShape): void => {
  if (s.crackPeak > 0) {
    burst(b, {
      dur: 0.008,
      peak: s.crackPeak,
      attack: 0.0003,
      freq: s.crackFreq * Math.pow(2, b.rng.spread(0.12)),
      q: 0.7,
      hp: 600,
    });
  }
  if (s.thudPeak > 0) {
    tone(b, {
      dur: s.thudDur,
      peak: s.thudPeak,
      type: 'sine',
      f0: s.thudFreq * Math.pow(2, b.rng.spread(0.1)),
      f1: s.thudFreq * 0.45,
      sweep: s.thudDur * 0.7,
      attack: 0.0012,
    });
  }
  if (s.puffPeak > 0) {
    burst(b, {
      dur: s.puffDur,
      peak: s.puffPeak,
      attack: 0.0009,
      freq: s.puffFreq * Math.pow(2, b.rng.spread(0.14)),
      freqEnd: s.puffFreq * 0.4,
      q: s.puffQ ?? 0.6,
    });
  }
  if (s.modes && s.modes.length > 0) {
    ring(b, {
      t: 0.0015,
      freqs: s.modes,
      decays: s.modeDecays ?? [0.3, 0.2, 0.13, 0.08],
      peak: s.modePeak ?? 0.5,
      strike: 0.3,
      q: 30,
    });
  }
  if (s.debris > 0) {
    grains(b, s.debris, {
      t: 0.014,
      spread: 0.16,
      freq: s.debrisFreq,
      freqJitter: 0.7,
      dur: 0.012,
      peak: s.debrisPeak,
    });
  }
};

/** Footstep skeleton: heel contact, body of the surface, a gear rustle. */
const footstep = (
  b: Build,
  o: {
    heelFreq: number;
    heelPeak: number;
    heelDur: number;
    bodyFreq: number;
    bodyPeak: number;
    bodyDur: number;
    bodyQ?: number;
    grainCount: number;
    grainFreq: number;
    grainPeak: number;
    modes?: readonly number[];
    modePeak?: number;
  },
): void => {
  burst(b, {
    dur: o.heelDur,
    peak: o.heelPeak,
    attack: 0.0006,
    freq: o.heelFreq * Math.pow(2, b.rng.spread(0.16)),
    q: 1.2,
  });
  burst(b, {
    t: 0.004,
    dur: o.bodyDur,
    peak: o.bodyPeak,
    attack: 0.003,
    freq: o.bodyFreq * Math.pow(2, b.rng.spread(0.12)),
    freqEnd: o.bodyFreq * 0.45,
    q: o.bodyQ ?? 0.65,
  });
  if (o.grainCount > 0) {
    grains(b, o.grainCount, {
      t: 0.006,
      spread: 0.07,
      freq: o.grainFreq,
      freqJitter: 0.6,
      dur: 0.008,
      peak: o.grainPeak,
    });
  }
  if (o.modes) {
    ring(b, {
      t: 0.002,
      freqs: o.modes,
      decays: [0.16, 0.1, 0.06],
      peak: o.modePeak ?? 0.25,
      strike: 0.2,
      q: 22,
      dest: b.out,
    });
  }
  // Kit and fabric always move with the foot.
  burst(b, {
    t: 0.012,
    dur: 0.1,
    attack: 0.01,
    peak: 0.09,
    freq: 2700,
    q: 0.7,
    dest: b.dry,
  });
};

/** Cloth and webbing. */
const clothShift = (b: Build, o: { t?: number; dur: number; peak: number; bright: number }): void => {
  const t0 = o.t ?? 0;
  const n = 3;
  for (let i = 0; i < n; i++) {
    burst(b, {
      t: t0 + i * o.dur * 0.28 + b.rng.range(0, 0.02),
      dur: o.dur * b.rng.range(0.5, 1),
      attack: o.dur * 0.16,
      peak: o.peak * b.rng.range(0.5, 1) * (1 - i * 0.2),
      freq: 2100 * o.bright * Math.pow(2, b.rng.spread(0.3)),
      freqEnd: 900 * o.bright,
      q: 0.55,
      dest: b.dry,
    });
  }
};

/** Breath: filtered noise with a slow arc and a faint voiced undertone. */
const breath = (
  b: Build,
  o: { t?: number; dur: number; peak: number; freq: number; inhale: boolean; voiced?: number },
): void => {
  const t0 = o.t ?? 0;
  const attack = o.inhale ? o.dur * 0.55 : o.dur * 0.09;
  burst(b, {
    t: t0,
    dur: o.dur - attack,
    attack,
    peak: o.peak,
    freq: o.freq,
    freqEnd: o.inhale ? o.freq * 1.5 : o.freq * 0.55,
    q: 0.55,
    hp: 220,
    dest: b.dry,
  });
  if (o.voiced && o.voiced > 0.001) {
    tone(b, {
      t: t0,
      dur: o.dur * 0.7,
      attack: o.dur * 0.2,
      peak: o.voiced,
      type: 'sawtooth',
      f0: o.inhale ? 108 : 132,
      f1: o.inhale ? 128 : 96,
      dest: b.dry,
    });
  }
};

/** A short interface blip. */
const blip = (
  b: Build,
  o: { t?: number; f0: number; f1?: number; dur: number; peak: number; type?: OscillatorType },
): void => {
  tone(b, {
    t: o.t,
    dur: o.dur,
    peak: o.peak,
    type: o.type ?? 'triangle',
    f0: o.f0,
    f1: o.f1,
    sweep: o.dur * 0.5,
    attack: 0.002,
    hold: o.dur * 0.15,
    dest: b.dry,
  });
};

// ---------------------------------------------------------------------------
// The rifle — the sound the whole project is built around
// ---------------------------------------------------------------------------

const rifleReport = (b: Build): void => {
  const v = b.variant;
  const detune = 1 + (v === 0 ? 0 : b.rng.spread(0.03));

  // (a) The transient. Nearly instantaneous, gone in a handful of milliseconds.
  burst(b, {
    dur: 0.0055,
    peak: 1,
    attack: 0.00035,
    freq: 5200 * detune,
    q: 0.45,
    hp: 900,
  });
  burst(b, {
    dur: 0.0028,
    peak: 0.85,
    attack: 0.0002,
    hp: 2000,
  });

  // (b) The low body — the chest punch. A fast downward sweep.
  tone(b, {
    dur: 0.115,
    peak: 0.92,
    type: 'triangle',
    f0: 142 * detune,
    f1: 45,
    sweep: 0.052,
    attack: 0.0016,
  });
  tone(b, {
    dur: 0.19,
    peak: 0.55,
    type: 'sine',
    f0: 88 * detune,
    f1: 31,
    sweep: 0.09,
    attack: 0.003,
  });

  // (c) The mid crack — the part that actually carries across the valley.
  burst(b, {
    dur: 0.015,
    peak: 0.9,
    attack: 0.0004,
    freq: 2250 * detune,
    freqEnd: 1400,
    q: 0.85,
  });
  burst(b, {
    dur: 0.028,
    peak: 0.62,
    attack: 0.0006,
    freq: 1150 * detune,
    q: 1.4,
  });
  // Muzzle blast wash — the wide, dirty part between the crack and the tail.
  burst(b, {
    t: 0.004,
    dur: 0.075,
    peak: 0.42,
    attack: 0.002,
    freq: 700,
    freqEnd: 240,
    q: 0.4,
  });

  // (d) The action taking the recoil.
  ring(b, {
    t: 0.011,
    freqs: [1680, 2890, 4310, 6120],
    decays: [0.05, 0.032, 0.02, 0.012],
    peak: 0.3,
    strike: 0.45,
    q: 30,
    dest: b.dry,
  });
  burst(b, {
    t: 0.026,
    dur: 0.05,
    attack: 0.003,
    peak: 0.12,
    freq: 900,
    q: 0.8,
    dest: b.dry,
  });
};

const rifleSuppressed = (b: Build): void => {
  // Mechanical layer survives intact — a suppressed rifle is still a machine.
  ring(b, {
    t: 0.008,
    freqs: [1710, 2930, 4380, 6210],
    decays: [0.055, 0.036, 0.022, 0.013],
    peak: 0.62,
    strike: 0.6,
    q: 32,
    dest: b.dry,
  });
  // Flat, mid-heavy thwack instead of a crack.
  burst(b, {
    dur: 0.022,
    peak: 0.78,
    attack: 0.0011,
    freq: 780 * (1 + b.rng.spread(0.04)),
    freqEnd: 420,
    q: 0.75,
  });
  burst(b, {
    dur: 0.045,
    peak: 0.44,
    attack: 0.002,
    freq: 1650,
    q: 1.1,
  });
  // Heavily reduced low body — pressure, not punch.
  tone(b, {
    dur: 0.06,
    peak: 0.3,
    type: 'sine',
    f0: 118,
    f1: 58,
    sweep: 0.04,
    attack: 0.003,
  });
  // Gas bleed.
  burst(b, {
    t: 0.012,
    dur: 0.09,
    attack: 0.006,
    peak: 0.12,
    freq: 3400,
    freqEnd: 1800,
    q: 0.5,
    dest: b.dry,
  });
};

// ---------------------------------------------------------------------------
// Cue recipe table. `Record<CueName, …>` is the completeness check: if a cue
// is added to the registry and not implemented here, this file stops compiling.
// ---------------------------------------------------------------------------

interface CueSpec {
  /** Rendered length, seconds. */
  readonly seconds: number;
  readonly variants: number;
  /** Peak the finished buffer is normalised to. This *is* the mix balance. */
  readonly peak: number;
  readonly channels?: number;
  /** Reverb send gain. 0 skips the convolver entirely. */
  readonly reverb?: number;
  readonly ir?: IrKind;
  /** Crossfade length for looping cues, seconds. */
  readonly loopFade?: number;
  build(b: Build): void;
}

const LOOPING = new Set<string>(LOOPING_CUES);

const RECIPES: Record<CueName, CueSpec> = {
  // -- rifle ---------------------------------------------------------------
  'rifle.fire': {
    seconds: 2.6,
    variants: 2,
    peak: 1,
    reverb: 0.5,
    ir: 'canyon',
    build: rifleReport,
  },
  'rifle.fireSuppressed': {
    seconds: 0.9,
    variants: 2,
    peak: 0.66,
    reverb: 0.22,
    ir: 'ridge',
    build: rifleSuppressed,
  },
  'rifle.tailNear': {
    seconds: 1.1,
    variants: 1,
    peak: 0.46,
    reverb: 1,
    ir: 'ridge',
    build: (b) => {
      burst(b, { dur: 0.02, peak: 0.9, attack: 0.001, freq: 1400, q: 0.6 });
      burst(b, { t: 0.004, dur: 0.06, peak: 0.5, attack: 0.003, freq: 520, q: 0.5 });
    },
  },
  'rifle.tailFar': {
    seconds: 2.4,
    variants: 1,
    peak: 0.4,
    reverb: 1.3,
    ir: 'canyon',
    build: (b) => {
      burst(b, { dur: 0.03, peak: 0.8, attack: 0.002, freq: 640, q: 0.5, lp: 2200 });
      burst(b, { t: 0.09, dur: 0.05, peak: 0.5, attack: 0.004, freq: 380, q: 0.5, lp: 1400 });
    },
  },
  'rifle.boltUp': {
    seconds: 0.3,
    variants: 3,
    peak: 0.5,
    reverb: 0.1,
    ir: 'room',
    build: (b) => boltEvent(b, { base: 2350, peak: 0.8, travel: 0.012, bright: 1.15 }),
  },
  'rifle.boltBack': {
    seconds: 0.34,
    variants: 3,
    peak: 0.52,
    reverb: 0.1,
    ir: 'room',
    build: (b) => {
      boltEvent(b, { base: 1450, peak: 0.55, travel: 0.075, bright: 0.85 });
      boltEvent(b, { t: 0.082, base: 1180, peak: 0.7, travel: 0, bright: 0.7 });
    },
  },
  'rifle.boltForward': {
    seconds: 0.34,
    variants: 3,
    peak: 0.54,
    reverb: 0.1,
    ir: 'room',
    build: (b) => {
      boltEvent(b, { base: 1520, peak: 0.5, travel: 0.07, bright: 0.9 });
      boltEvent(b, { t: 0.078, base: 1960, peak: 0.85, travel: 0, bright: 1.05 });
    },
  },
  'rifle.boltDown': {
    seconds: 0.3,
    variants: 3,
    peak: 0.56,
    reverb: 0.1,
    ir: 'room',
    build: (b) => boltEvent(b, { base: 1720, peak: 0.9, travel: 0.008, bright: 0.95 }),
  },
  'rifle.caseEject': {
    seconds: 0.24,
    variants: 3,
    peak: 0.34,
    reverb: 0.08,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.01, peak: 0.6, attack: 0.0004, freq: 5200, q: 1.2, hp: 1800, dest: b.dry });
      ring(b, {
        freqs: [4300, 6900, 9400],
        decays: [0.045, 0.03, 0.018],
        peak: 0.7,
        strike: 0.4,
        q: 26,
      });
    },
  },
  'rifle.caseGround': {
    seconds: 0.6,
    variants: 3,
    peak: 0.3,
    reverb: 0.14,
    ir: 'room',
    build: (b) => {
      const bounces = 3 + (b.variant % 2);
      let t = 0;
      let level = 1;
      for (let i = 0; i < bounces; i++) {
        ring(b, {
          t,
          freqs: [3800 * b.rng.range(0.94, 1.06), 6100, 8700],
          decays: [0.04, 0.026, 0.015],
          peak: 0.8 * level,
          strike: 0.5,
          q: 24,
        });
        t += 0.055 * b.rng.range(0.7, 1.3) * (i + 1) * 0.7;
        level *= 0.52;
      }
    },
  },
  'rifle.magOut': {
    seconds: 0.4,
    variants: 2,
    peak: 0.48,
    reverb: 0.1,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.014, peak: 0.7, attack: 0.0005, freq: 1900, q: 1, dest: b.dry });
      burst(b, { t: 0.01, dur: 0.09, attack: 0.006, peak: 0.24, freq: 2400, freqEnd: 1100, q: 0.7, dest: b.dry });
      ring(b, { t: 0.062, freqs: [980, 1640, 2430], decays: [0.07, 0.045, 0.028], peak: 0.5, strike: 0.5, q: 22 });
    },
  },
  'rifle.magIn': {
    seconds: 0.36,
    variants: 2,
    peak: 0.5,
    reverb: 0.1,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.07, attack: 0.008, peak: 0.28, freq: 1800, freqEnd: 900, q: 0.6, dest: b.dry });
      ring(b, { t: 0.05, freqs: [860, 1420, 2210], decays: [0.06, 0.04, 0.024], peak: 0.6, strike: 0.5, q: 20 });
    },
  },
  'rifle.magSeat': {
    seconds: 0.34,
    variants: 2,
    peak: 0.6,
    reverb: 0.12,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.011, peak: 0.9, attack: 0.0004, freq: 2100, q: 0.9, hp: 400, dest: b.dry });
      tone(b, { dur: 0.05, peak: 0.5, type: 'sine', f0: 180, f1: 92, attack: 0.0015 });
      ring(b, { freqs: [1150, 1880, 2960, 4100], decays: [0.06, 0.04, 0.025, 0.014], peak: 0.7, strike: 0.55, q: 26 });
    },
  },
  'rifle.dryFire': {
    seconds: 0.2,
    variants: 2,
    peak: 0.42,
    reverb: 0.08,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.007, peak: 0.85, attack: 0.0003, freq: 3100, q: 1.3, hp: 800, dest: b.dry });
      ring(b, { freqs: [2450, 3980, 5700], decays: [0.03, 0.02, 0.012], peak: 0.5, strike: 0.5, q: 28 });
    },
  },
  'rifle.safety': {
    seconds: 0.16,
    variants: 2,
    peak: 0.36,
    build: (b) => {
      burst(b, { dur: 0.005, peak: 0.8, attack: 0.0003, freq: 3600, q: 1.6, hp: 1200, dest: b.dry });
      ring(b, { freqs: [3100, 5200], decays: [0.018, 0.011], peak: 0.45, strike: 0.6, q: 30, dest: b.dry });
    },
  },
  'rifle.adsIn': {
    seconds: 0.42,
    variants: 2,
    peak: 0.3,
    build: (b) => {
      clothShift(b, { dur: 0.2, peak: 0.7, bright: 1 });
      burst(b, { t: 0.13, dur: 0.05, attack: 0.004, peak: 0.2, freq: 1200, q: 0.9, dest: b.dry });
    },
  },
  'rifle.adsOut': {
    seconds: 0.42,
    variants: 2,
    peak: 0.28,
    build: (b) => {
      clothShift(b, { dur: 0.22, peak: 0.65, bright: 0.86 });
    },
  },
  'rifle.zeroClick': {
    seconds: 0.1,
    variants: 2,
    peak: 0.34,
    build: (b) => {
      burst(b, { dur: 0.004, peak: 0.8, attack: 0.0002, freq: 4200, q: 2, hp: 1500, dest: b.dry });
      ring(b, { freqs: [4100, 6300], decays: [0.014, 0.009], peak: 0.5, strike: 0.55, q: 34, dest: b.dry });
    },
  },
  'rifle.zoomClick': {
    seconds: 0.1,
    variants: 2,
    peak: 0.3,
    build: (b) => {
      burst(b, { dur: 0.005, peak: 0.7, attack: 0.0003, freq: 3300, q: 1.8, hp: 1100, dest: b.dry });
      ring(b, { freqs: [3200, 4900], decays: [0.016, 0.01], peak: 0.45, strike: 0.5, q: 30, dest: b.dry });
    },
  },

  // -- ballistics ----------------------------------------------------------
  'ballistic.crack': {
    seconds: 0.4,
    variants: 3,
    peak: 0.95,
    reverb: 0.4,
    ir: 'ridge',
    build: (b) => {
      const j = Math.pow(2, b.rng.spread(0.1));
      // Near-instantaneous shock. Almost no low end at all.
      burst(b, { dur: 0.0022, peak: 1, attack: 0.00012, hp: 2400 });
      burst(b, { dur: 0.005, peak: 0.85, attack: 0.0002, freq: 4600 * j, q: 0.5, hp: 1400 });
      // The zip: pitch falls through the closest approach.
      burst(b, {
        t: 0.0035,
        dur: 0.03,
        peak: 0.42,
        attack: 0.0008,
        freq: 3600 * j,
        freqEnd: 1100,
        q: 2.4,
      });
      // A whisper of body so it doesn't sound like a click track.
      tone(b, { t: 0.002, dur: 0.022, peak: 0.16, type: 'sine', f0: 320, f1: 150, attack: 0.001 });
    },
  },
  'ballistic.whizz': {
    seconds: 0.55,
    variants: 3,
    peak: 0.46,
    reverb: 0.18,
    ir: 'ridge',
    build: (b) => {
      const j = Math.pow(2, b.rng.spread(0.14));
      burst(b, {
        dur: 0.13,
        attack: 0.03,
        peak: 0.9,
        freq: 2400 * j,
        freqEnd: 700,
        q: 6.5,
      });
      burst(b, { t: 0.02, dur: 0.08, attack: 0.02, peak: 0.3, freq: 1200 * j, freqEnd: 450, q: 3 });
    },
  },

  // -- impacts -------------------------------------------------------------
  'impact.sand': {
    seconds: 0.45,
    variants: 3,
    peak: 0.62,
    reverb: 0.1,
    ir: 'ridge',
    build: (b) =>
      impact(b, {
        thudFreq: 130,
        thudDur: 0.07,
        thudPeak: 0.75,
        puffFreq: 950,
        puffDur: 0.14,
        puffPeak: 0.55,
        puffQ: 0.45,
        crackFreq: 1800,
        crackPeak: 0.12,
        debris: 0,
        debrisFreq: 0,
        debrisPeak: 0,
      }),
  },
  'impact.gravel': {
    seconds: 0.5,
    variants: 3,
    peak: 0.66,
    reverb: 0.14,
    ir: 'ridge',
    build: (b) =>
      impact(b, {
        thudFreq: 165,
        thudDur: 0.055,
        thudPeak: 0.7,
        puffFreq: 1400,
        puffDur: 0.1,
        puffPeak: 0.5,
        puffQ: 0.5,
        crackFreq: 2600,
        crackPeak: 0.3,
        debris: 9,
        debrisFreq: 3600,
        debrisPeak: 0.3,
      }),
  },
  'impact.rock': {
    seconds: 0.55,
    variants: 3,
    peak: 0.78,
    reverb: 0.24,
    ir: 'ridge',
    build: (b) => {
      impact(b, {
        thudFreq: 190,
        thudDur: 0.045,
        thudPeak: 0.55,
        puffFreq: 2200,
        puffDur: 0.06,
        puffPeak: 0.45,
        crackFreq: 4200,
        crackPeak: 0.95,
        debris: 7,
        debrisFreq: 5200,
        debrisPeak: 0.26,
        modes: [1850, 3120, 4870],
        modeDecays: [0.045, 0.03, 0.018],
        modePeak: 0.3,
      });
    },
  },
  'impact.concrete': {
    seconds: 0.55,
    variants: 3,
    peak: 0.76,
    reverb: 0.28,
    ir: 'room',
    build: (b) => {
      impact(b, {
        thudFreq: 210,
        thudDur: 0.05,
        thudPeak: 0.6,
        puffFreq: 1700,
        puffDur: 0.085,
        puffPeak: 0.5,
        crackFreq: 3600,
        crackPeak: 0.9,
        debris: 8,
        debrisFreq: 4300,
        debrisPeak: 0.3,
        modes: [1420, 2380, 3910],
        modeDecays: [0.06, 0.036, 0.02],
        modePeak: 0.28,
      });
    },
  },
  'impact.metal': {
    seconds: 0.9,
    variants: 3,
    peak: 0.86,
    reverb: 0.2,
    ir: 'room',
    build: (b) => {
      const base = 640 * Math.pow(2, b.rng.spread(0.16));
      burst(b, { dur: 0.006, peak: 0.85, attack: 0.00025, freq: 5600, q: 0.6, hp: 1800 });
      tone(b, { dur: 0.04, peak: 0.35, type: 'sine', f0: 220, f1: 110, attack: 0.001 });
      ring(b, {
        freqs: [base, base * 2.41, base * 3.87, base * 5.63, base * 8.1],
        decays: [0.42, 0.3, 0.21, 0.13, 0.07],
        peak: 1,
        strike: 0.55,
        q: 44,
        detune: 0.006,
      });
      grains(b, 4, { t: 0.01, spread: 0.05, freq: 7000, freqJitter: 0.5, dur: 0.008, peak: 0.16 });
    },
  },
  'impact.metalThin': {
    seconds: 0.75,
    variants: 3,
    peak: 0.8,
    reverb: 0.18,
    ir: 'room',
    build: (b) => {
      const base = 330 * Math.pow(2, b.rng.spread(0.2));
      burst(b, { dur: 0.005, peak: 0.7, attack: 0.0003, freq: 4200, q: 0.7, hp: 1200 });
      // The dent: a pitch that sags then warbles as the panel settles.
      tone(b, { dur: 0.28, peak: 0.9, type: 'triangle', f0: base * 1.5, f1: base * 0.72, sweep: 0.11, attack: 0.0012 });
      tone(b, { t: 0.02, dur: 0.22, peak: 0.4, type: 'sine', f0: base * 2.2, f1: base * 1.15, sweep: 0.15, attack: 0.002 });
      ring(b, {
        freqs: [base * 3.1, base * 5.4, base * 7.9],
        decays: [0.12, 0.08, 0.045],
        peak: 0.4,
        strike: 0.4,
        q: 30,
      });
    },
  },
  'impact.wood': {
    seconds: 0.5,
    variants: 3,
    peak: 0.7,
    reverb: 0.16,
    ir: 'room',
    build: (b) => {
      impact(b, {
        thudFreq: 240,
        thudDur: 0.06,
        thudPeak: 0.75,
        puffFreq: 1100,
        puffDur: 0.05,
        puffPeak: 0.35,
        crackFreq: 2400,
        crackPeak: 0.55,
        debris: 5,
        debrisFreq: 3000,
        debrisPeak: 0.22,
        modes: [420, 690, 1180],
        modeDecays: [0.09, 0.06, 0.035],
        modePeak: 0.4,
      });
      // Splinters.
      grains(b, 7, { t: 0.02, spread: 0.11, freq: 4600, freqJitter: 0.8, dur: 0.006, peak: 0.16 });
    },
  },
  'impact.fabric': {
    seconds: 0.4,
    variants: 3,
    peak: 0.42,
    build: (b) => {
      burst(b, { dur: 0.055, peak: 0.8, attack: 0.0025, freq: 1500, freqEnd: 520, q: 0.5, dest: b.dry });
      burst(b, { t: 0.03, dur: 0.11, attack: 0.012, peak: 0.3, freq: 2600, freqEnd: 1200, q: 0.6, dest: b.dry });
      tone(b, { dur: 0.045, peak: 0.2, type: 'sine', f0: 150, f1: 80, attack: 0.003, dest: b.dry });
    },
  },
  'impact.glass': {
    seconds: 0.85,
    variants: 3,
    peak: 0.76,
    reverb: 0.2,
    ir: 'room',
    build: (b) => {
      burst(b, { dur: 0.005, peak: 0.8, attack: 0.0002, freq: 6800, q: 0.6, hp: 2400 });
      // Many short random-pitched resonances — the shatter.
      for (let i = 0; i < 14; i++) {
        const f = b.rng.range(1800, 9200);
        tone(b, {
          t: b.rng.next() * b.rng.next() * 0.22,
          dur: b.rng.range(0.03, 0.14),
          peak: 0.4 * b.rng.range(0.3, 1),
          type: 'sine',
          f0: f,
          attack: 0.0006,
        });
      }
      grains(b, 12, { t: 0.03, spread: 0.4, freq: 7600, freqJitter: 0.7, dur: 0.007, peak: 0.24 });
    },
  },
  'impact.foliage': {
    seconds: 0.45,
    variants: 3,
    peak: 0.4,
    build: (b) => {
      burst(b, { dur: 0.09, attack: 0.002, peak: 0.7, freq: 3200, freqEnd: 1400, q: 0.6, dest: b.dry });
      grains(b, 10, { t: 0.004, spread: 0.14, freq: 5200, freqJitter: 0.9, dur: 0.006, peak: 0.3, q: 2.2, dest: b.dry });
      burst(b, { t: 0.05, dur: 0.16, attack: 0.02, peak: 0.16, freq: 2200, q: 0.5, dest: b.dry });
    },
  },
  'impact.flesh': {
    seconds: 0.4,
    variants: 3,
    peak: 0.56,
    reverb: 0.06,
    ir: 'room',
    build: (b) => {
      // Wet, dull, low. No ring, no gore — restraint is the point.
      tone(b, { dur: 0.085, peak: 0.9, type: 'sine', f0: 118, f1: 52, sweep: 0.05, attack: 0.0018 });
      burst(b, { dur: 0.03, peak: 0.4, attack: 0.0012, freq: 620, freqEnd: 260, q: 0.7 });
      burst(b, { t: 0.008, dur: 0.06, attack: 0.004, peak: 0.14, freq: 1500, q: 0.9, dest: b.dry });
    },
  },
  'impact.fleshLethal': {
    seconds: 0.5,
    variants: 3,
    peak: 0.66,
    reverb: 0.08,
    ir: 'room',
    build: (b) => {
      tone(b, { dur: 0.11, peak: 1, type: 'sine', f0: 132, f1: 44, sweep: 0.055, attack: 0.0015 });
      tone(b, { dur: 0.16, peak: 0.4, type: 'triangle', f0: 76, f1: 34, sweep: 0.08, attack: 0.003 });
      burst(b, { dur: 0.035, peak: 0.45, attack: 0.001, freq: 760, freqEnd: 240, q: 0.6 });
      burst(b, { t: 0.01, dur: 0.09, attack: 0.005, peak: 0.16, freq: 1300, q: 0.8, dest: b.dry });
    },
  },
  'impact.distant': {
    seconds: 1.9,
    variants: 2,
    peak: 0.62,
    reverb: 2.2,
    ir: 'distant',
    build: (b) => {
      // Almost nothing dry. What arrives from 400 m away is the room, not the hit.
      burst(b, { dur: 0.02, peak: 0.5, attack: 0.0016, freq: 620, q: 0.7, lp: 900 });
      tone(b, { dur: 0.05, peak: 0.3, type: 'sine', f0: 150, f1: 70, attack: 0.003 });
      burst(b, { t: 0.006, dur: 0.05, peak: 0.22, attack: 0.003, freq: 340, q: 0.5, lp: 700 });
    },
  },

  // -- footsteps -----------------------------------------------------------
  'foot.sand': {
    seconds: 0.42,
    variants: 4,
    peak: 0.36,
    build: (b) =>
      footstep(b, {
        heelFreq: 1100,
        heelPeak: 0.35,
        heelDur: 0.02,
        bodyFreq: 1600,
        bodyPeak: 0.9,
        bodyDur: 0.11,
        bodyQ: 0.4,
        grainCount: 0,
        grainFreq: 0,
        grainPeak: 0,
      }),
  },
  'foot.gravel': {
    seconds: 0.45,
    variants: 4,
    peak: 0.42,
    build: (b) =>
      footstep(b, {
        heelFreq: 1800,
        heelPeak: 0.5,
        heelDur: 0.014,
        bodyFreq: 2100,
        bodyPeak: 0.6,
        bodyDur: 0.07,
        grainCount: 11,
        grainFreq: 4200,
        grainPeak: 0.38,
      }),
  },
  'foot.rock': {
    seconds: 0.4,
    variants: 4,
    peak: 0.44,
    reverb: 0.1,
    ir: 'ridge',
    build: (b) =>
      footstep(b, {
        heelFreq: 3200,
        heelPeak: 0.9,
        heelDur: 0.009,
        bodyFreq: 1400,
        bodyPeak: 0.4,
        bodyDur: 0.05,
        grainCount: 4,
        grainFreq: 5000,
        grainPeak: 0.2,
        modes: [980, 1740, 2620],
        modePeak: 0.16,
      }),
  },
  'foot.concrete': {
    seconds: 0.4,
    variants: 4,
    peak: 0.44,
    reverb: 0.16,
    ir: 'room',
    build: (b) =>
      footstep(b, {
        heelFreq: 2600,
        heelPeak: 0.95,
        heelDur: 0.008,
        bodyFreq: 900,
        bodyPeak: 0.45,
        bodyDur: 0.045,
        grainCount: 3,
        grainFreq: 4400,
        grainPeak: 0.14,
        modes: [760, 1310, 2080],
        modePeak: 0.18,
      }),
  },
  'foot.metal': {
    seconds: 0.6,
    variants: 4,
    peak: 0.48,
    reverb: 0.14,
    ir: 'room',
    build: (b) => {
      const base = 260 * Math.pow(2, b.rng.spread(0.14));
      footstep(b, {
        heelFreq: 3400,
        heelPeak: 0.7,
        heelDur: 0.007,
        bodyFreq: 1200,
        bodyPeak: 0.28,
        bodyDur: 0.035,
        grainCount: 2,
        grainFreq: 5200,
        grainPeak: 0.1,
      });
      // The hollow deck answering underneath.
      ring(b, {
        t: 0.001,
        freqs: [base, base * 2.2, base * 3.6, base * 5.9],
        decays: [0.26, 0.17, 0.1, 0.055],
        peak: 0.7,
        strike: 0.3,
        q: 34,
      });
    },
  },

  // -- gear / breath -------------------------------------------------------
  'gear.shift': {
    seconds: 0.5,
    variants: 3,
    peak: 0.24,
    build: (b) => clothShift(b, { dur: 0.24, peak: 0.7, bright: 1 }),
  },
  'gear.proneDown': {
    seconds: 0.9,
    variants: 2,
    peak: 0.44,
    reverb: 0.08,
    ir: 'ridge',
    build: (b) => {
      clothShift(b, { dur: 0.34, peak: 0.6, bright: 0.8 });
      // Body meeting ground.
      tone(b, { t: 0.2, dur: 0.11, peak: 0.8, type: 'sine', f0: 96, f1: 42, sweep: 0.06, attack: 0.004 });
      burst(b, { t: 0.2, dur: 0.16, attack: 0.003, peak: 0.5, freq: 900, freqEnd: 300, q: 0.4 });
      grains(b, 6, { t: 0.215, spread: 0.1, freq: 2600, freqJitter: 0.7, dur: 0.01, peak: 0.18 });
      clothShift(b, { t: 0.3, dur: 0.3, peak: 0.4, bright: 0.7 });
    },
  },
  'gear.proneUp': {
    seconds: 0.8,
    variants: 2,
    peak: 0.36,
    build: (b) => {
      burst(b, { dur: 0.2, attack: 0.05, peak: 0.4, freq: 1400, freqEnd: 600, q: 0.45, dest: b.dry });
      clothShift(b, { t: 0.06, dur: 0.36, peak: 0.7, bright: 0.9 });
      grains(b, 5, { t: 0.02, spread: 0.2, freq: 2400, freqJitter: 0.7, dur: 0.012, peak: 0.16, dest: b.dry });
    },
  },
  'gear.crouch': {
    seconds: 0.55,
    variants: 3,
    peak: 0.3,
    build: (b) => {
      clothShift(b, { dur: 0.26, peak: 0.75, bright: 0.92 });
      burst(b, { t: 0.1, dur: 0.07, attack: 0.006, peak: 0.22, freq: 900, q: 0.7, dest: b.dry });
    },
  },
  'breath.in': {
    seconds: 0.75,
    variants: 3,
    peak: 0.34,
    build: (b) => breath(b, { dur: 0.62, peak: 0.9, freq: 900, inhale: true, voiced: 0.05 }),
  },
  'breath.hold': {
    seconds: 0.4,
    variants: 2,
    peak: 0.18,
    build: (b) => {
      burst(b, { dur: 0.22, attack: 0.05, peak: 0.6, freq: 620, freqEnd: 340, q: 0.7, hp: 180, dest: b.dry });
      tone(b, { dur: 0.14, attack: 0.03, peak: 0.1, type: 'sine', f0: 90, f1: 70, dest: b.dry });
    },
  },
  'breath.out': {
    seconds: 0.8,
    variants: 3,
    peak: 0.32,
    build: (b) => breath(b, { dur: 0.7, peak: 0.85, freq: 780, inhale: false, voiced: 0.04 }),
  },
  'breath.gasp': {
    seconds: 1,
    variants: 3,
    peak: 0.52,
    build: (b) => {
      breath(b, { dur: 0.34, peak: 1, freq: 1150, inhale: true, voiced: 0.16 });
      breath(b, { t: 0.38, dur: 0.4, peak: 0.55, freq: 820, inhale: false, voiced: 0.1 });
      // The voiced catch at the top of the gasp.
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[0],
        breath: 0.4,
        effort: 0.9,
        pitch: 1.25,
        syllables: [{ at: 0.26, dur: 0.13, p0: 1.1, p1: 0.86, level: 0.28, open: 1.25 }],
        dest: b.dry,
      });
    },
  },
  'breath.laboured': {
    seconds: 2.2,
    variants: 2,
    peak: 0.34,
    loopFade: 0.35,
    build: (b) => {
      // Two full cycles, slightly unequal, so the loop point is not a
      // rhythmic landmark the player can lock on to.
      const periods = [0, 1.08];
      for (const t of periods) {
        breath(b, { t, dur: 0.42, peak: 0.85, freq: 1000, inhale: true, voiced: 0.07 });
        breath(b, { t: t + 0.5, dur: 0.5, peak: 0.62, freq: 760, inhale: false, voiced: 0.05 });
      }
    },
  },

  // -- player --------------------------------------------------------------
  'player.hit': {
    seconds: 0.7,
    variants: 3,
    peak: 0.7,
    reverb: 0.08,
    ir: 'room',
    build: (b) => {
      tone(b, { dur: 0.1, peak: 0.9, type: 'sine', f0: 128, f1: 48, sweep: 0.05, attack: 0.0016 });
      burst(b, { dur: 0.04, peak: 0.45, attack: 0.0012, freq: 700, freqEnd: 260, q: 0.6 });
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[0],
        effort: 0.85,
        breath: 0.35,
        pitch: 1.1,
        syllables: [{ at: 0.03, dur: 0.2, p0: 1.15, p1: 0.82, level: 0.5, open: 1.3, openEnd: 0.9 }],
      });
    },
  },
  'player.hitHeavy': {
    seconds: 0.95,
    variants: 3,
    peak: 0.88,
    reverb: 0.12,
    ir: 'room',
    build: (b) => {
      tone(b, { dur: 0.15, peak: 1, type: 'sine', f0: 96, f1: 34, sweep: 0.07, attack: 0.0014 });
      tone(b, { dur: 0.22, peak: 0.4, type: 'triangle', f0: 62, f1: 28, sweep: 0.1, attack: 0.003 });
      burst(b, { dur: 0.06, peak: 0.55, attack: 0.001, freq: 820, freqEnd: 200, q: 0.5 });
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[0],
        effort: 1,
        breath: 0.45,
        pitch: 1.2,
        syllables: [{ at: 0.02, dur: 0.36, p0: 1.3, p1: 0.72, level: 0.65, open: 1.45, openEnd: 0.85 }],
      });
    },
  },
  'player.death': {
    seconds: 2.4,
    variants: 1,
    peak: 0.9,
    reverb: 0.3,
    ir: 'canyon',
    build: (b) => {
      tone(b, { dur: 0.3, peak: 1, type: 'sine', f0: 88, f1: 26, sweep: 0.16, attack: 0.002 });
      burst(b, { dur: 0.12, peak: 0.5, attack: 0.002, freq: 600, freqEnd: 150, q: 0.4 });
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[0],
        effort: 1,
        breath: 0.6,
        pitch: 1.05,
        syllables: [{ at: 0.02, dur: 0.6, p0: 1.2, p1: 0.55, level: 0.6, open: 1.5, openEnd: 0.7 }],
      });
      // The world receding.
      tone(b, { t: 0.15, dur: 1.8, peak: 0.22, type: 'sine', f0: 3800, f1: 3400, sweep: 1.6, attack: 0.06, dest: b.dry });
      burst(b, { t: 0.2, dur: 1.6, attack: 0.12, peak: 0.16, freq: 300, freqEnd: 120, q: 0.4 });
    },
  },
  'player.heartbeat': {
    seconds: 1,
    variants: 1,
    peak: 0.7,
    loopFade: 0.12,
    build: (b) => {
      const thump = (t: number, peak: number, f: number): void => {
        tone(b, { t, dur: 0.13, peak, type: 'sine', f0: f, f1: f * 0.42, sweep: 0.07, attack: 0.006, dest: b.dry });
        tone(b, { t, dur: 0.08, peak: peak * 0.4, type: 'triangle', f0: f * 1.7, f1: f * 0.8, sweep: 0.04, attack: 0.004, dest: b.dry });
      };
      thump(0.02, 1, 62);
      thump(0.29, 0.62, 54);
    },
  },
  'player.tinnitus': {
    seconds: 1,
    variants: 1,
    peak: 0.9,
    channels: 2,
    loopFade: 0,
    build: (b) => {
      // Whole numbers of cycles across a 1.000 s buffer, held at a constant
      // level: the loop is seamless by construction rather than by crossfade,
      // which matters because a crossfaded sine is a phasing sine.
      tone(b, { dur: 1, peak: 0.9, type: 'sine', f0: 4180, steady: true, dest: b.dry });
      tone(b, { dur: 1, peak: 0.34, type: 'sine', f0: 6271, steady: true, dest: b.dry });
      tone(b, { dur: 1, peak: 0.12, type: 'sine', f0: 9413, steady: true, dest: b.dry });
      // A thread of hiss so it is not a laboratory test tone.
      burst(b, { dur: 0.4, attack: 0.06, hold: 1.2, peak: 0.045, freq: 5200, q: 1.6, dest: b.dry });
    },
  },

  // -- optics --------------------------------------------------------------
  'optic.binocularsUp': {
    seconds: 0.5,
    variants: 2,
    peak: 0.3,
    build: (b) => {
      clothShift(b, { dur: 0.2, peak: 0.55, bright: 1.1 });
      burst(b, { t: 0.16, dur: 0.03, attack: 0.002, peak: 0.35, freq: 1600, q: 1.2, dest: b.dry });
      ring(b, { t: 0.17, freqs: [2200, 3600], decays: [0.03, 0.02], peak: 0.28, strike: 0.5, q: 24, dest: b.dry });
    },
  },
  'optic.binocularsDown': {
    seconds: 0.45,
    variants: 2,
    peak: 0.26,
    build: (b) => {
      burst(b, { dur: 0.03, attack: 0.002, peak: 0.35, freq: 1300, q: 1.1, dest: b.dry });
      clothShift(b, { t: 0.03, dur: 0.22, peak: 0.5, bright: 0.9 });
    },
  },
  'optic.rangefinder': {
    seconds: 0.45,
    variants: 1,
    peak: 0.36,
    build: (b) => {
      // A capacitor charging, then the return.
      tone(b, { dur: 0.13, attack: 0.02, hold: 0.05, peak: 0.35, type: 'sawtooth', f0: 2600, f1: 5200, sweep: 0.16, dest: b.dry });
      blip(b, { t: 0.2, f0: 2400, dur: 0.05, peak: 0.6 });
      blip(b, { t: 0.27, f0: 3200, dur: 0.07, peak: 0.75 });
    },
  },
  'optic.mark': {
    seconds: 0.3,
    variants: 1,
    peak: 0.34,
    build: (b) => {
      blip(b, { f0: 1800, f1: 2700, dur: 0.06, peak: 0.7 });
      blip(b, { t: 0.06, f0: 3600, dur: 0.08, peak: 0.5 });
    },
  },

  // -- enemies -------------------------------------------------------------
  'enemy.fire': {
    seconds: 2,
    variants: 3,
    peak: 0.86,
    reverb: 0.55,
    ir: 'canyon',
    build: (b) => {
      const j = Math.pow(2, b.rng.spread(0.06));
      // Lighter, faster, harsher than the player's rifle.
      burst(b, { dur: 0.004, peak: 1, attack: 0.00025, freq: 6200 * j, q: 0.5, hp: 1200 });
      tone(b, { dur: 0.06, peak: 0.65, type: 'triangle', f0: 190 * j, f1: 62, sweep: 0.03, attack: 0.0014 });
      burst(b, { dur: 0.012, peak: 0.85, attack: 0.0004, freq: 2900 * j, freqEnd: 1700, q: 0.8 });
      burst(b, { t: 0.003, dur: 0.05, peak: 0.35, attack: 0.0018, freq: 850, freqEnd: 300, q: 0.45 });
      ring(b, { t: 0.008, freqs: [2100, 3400, 5200], decays: [0.03, 0.02, 0.012], peak: 0.22, strike: 0.5, q: 28, dest: b.dry });
    },
  },
  'enemy.impactNear': {
    seconds: 0.7,
    variants: 3,
    peak: 0.82,
    reverb: 0.2,
    ir: 'ridge',
    build: (b) => {
      burst(b, { dur: 0.0025, peak: 1, attack: 0.00015, hp: 2600 });
      burst(b, { t: 0.004, dur: 0.03, peak: 0.55, attack: 0.0006, freq: 3200, freqEnd: 900, q: 1.6 });
      tone(b, { t: 0.006, dur: 0.08, peak: 0.6, type: 'sine', f0: 175, f1: 62, sweep: 0.045, attack: 0.0015 });
      burst(b, { t: 0.006, dur: 0.12, peak: 0.4, attack: 0.0015, freq: 1300, freqEnd: 380, q: 0.5 });
      grains(b, 7, { t: 0.02, spread: 0.14, freq: 4200, freqJitter: 0.8, dur: 0.01, peak: 0.24 });
    },
  },
  'enemy.death': {
    seconds: 1.4,
    variants: 3,
    peak: 0.66,
    reverb: 0.18,
    ir: 'room',
    build: (b) => {
      const timbre = VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length];
      vocalGesture(b, {
        timbre,
        effort: 0.9,
        breath: 0.5,
        pitch: 1.08,
        syllables: [
          { at: 0.01, dur: 0.24, p0: 1.25, p1: 0.78, level: 0.75, open: 1.4, openEnd: 0.9 },
          { at: 0.3, dur: 0.34, p0: 0.8, p1: 0.5, level: 0.34, open: 0.95, openEnd: 0.75 },
        ],
      });
      burst(b, { t: 0.6, dur: 0.4, attack: 0.06, peak: 0.16, freq: 700, freqEnd: 300, q: 0.5, dest: b.dry });
    },
  },
  'enemy.bodyFall': {
    seconds: 1.1,
    variants: 3,
    peak: 0.62,
    reverb: 0.2,
    ir: 'ridge',
    build: (b) => {
      const t1 = 0.09 + b.rng.range(0, 0.05);
      tone(b, { dur: 0.14, peak: 0.9, type: 'sine', f0: 88, f1: 34, sweep: 0.07, attack: 0.003 });
      burst(b, { dur: 0.18, peak: 0.5, attack: 0.003, freq: 800, freqEnd: 240, q: 0.4 });
      grains(b, 8, { t: 0.01, spread: 0.12, freq: 2400, freqJitter: 0.7, dur: 0.012, peak: 0.2 });
      clothShift(b, { t: 0.01, dur: 0.3, peak: 0.5, bright: 0.75 });
      // Limbs following the torso.
      tone(b, { t: t1, dur: 0.1, peak: 0.4, type: 'sine', f0: 110, f1: 44, sweep: 0.05, attack: 0.003 });
      burst(b, { t: t1, dur: 0.1, peak: 0.24, attack: 0.003, freq: 900, freqEnd: 300, q: 0.45 });
    },
  },
  'enemy.footstep': {
    seconds: 0.42,
    variants: 4,
    peak: 0.34,
    build: (b) =>
      footstep(b, {
        heelFreq: 1500,
        heelPeak: 0.6,
        heelDur: 0.014,
        bodyFreq: 1800,
        bodyPeak: 0.7,
        bodyDur: 0.08,
        grainCount: 7,
        grainFreq: 3800,
        grainPeak: 0.26,
      }),
  },

  // -- voices --------------------------------------------------------------
  'voice.query': {
    seconds: 0.85,
    variants: 4,
    peak: 0.6,
    reverb: 0.18,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.35,
        breath: 0.1,
        syllables: [
          { at: 0.02, dur: 0.16, p0: 0.92, p1: 1, level: 0.5, open: 1, openEnd: 1.2 },
          { at: 0.22, dur: 0.26, p0: 0.95, p1: 1.34, level: 0.62, open: 1.15, openEnd: 0.85 },
        ],
      }),
  },
  'voice.alert': {
    seconds: 0.95,
    variants: 4,
    peak: 0.82,
    reverb: 0.28,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.85,
        breath: 0.16,
        pitch: 1.12,
        syllables: [
          { at: 0.01, dur: 0.19, p0: 1.45, p1: 1.05, level: 0.95, open: 1.45, openEnd: 1 },
          { at: 0.25, dur: 0.24, p0: 1.2, p1: 0.72, level: 0.8, open: 1.2, openEnd: 0.8 },
        ],
      }),
  },
  'voice.contact': {
    seconds: 1.3,
    variants: 4,
    peak: 1,
    reverb: 0.34,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 1,
        breath: 0.2,
        pitch: 1.2,
        syllables: [
          { at: 0.01, dur: 0.26, p0: 1.55, p1: 1.15, level: 1, open: 1.55, openEnd: 1.05 },
          { at: 0.31, dur: 0.17, p0: 1.25, p1: 1.1, level: 0.8, open: 1.1, openEnd: 0.95 },
          { at: 0.53, dur: 0.32, p0: 1.35, p1: 0.68, level: 0.92, open: 1.3, openEnd: 0.72 },
        ],
      }),
  },
  'voice.bodyFound': {
    seconds: 1.2,
    variants: 4,
    peak: 0.86,
    reverb: 0.3,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.9,
        breath: 0.22,
        pitch: 1.14,
        syllables: [
          { at: 0.02, dur: 0.3, p0: 0.95, p1: 1.42, level: 0.9, open: 1.1, openEnd: 1.5 },
          { at: 0.4, dur: 0.34, p0: 1.3, p1: 0.7, level: 0.85, open: 1.35, openEnd: 0.78 },
        ],
      }),
  },
  'voice.searching': {
    seconds: 1.1,
    variants: 4,
    peak: 0.66,
    reverb: 0.24,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.55,
        breath: 0.14,
        syllables: [
          { at: 0.02, dur: 0.22, p0: 1.08, p1: 1, level: 0.65, open: 1.15, openEnd: 1 },
          { at: 0.3, dur: 0.2, p0: 1, p1: 0.94, level: 0.5, open: 0.95, openEnd: 1.05 },
          { at: 0.56, dur: 0.26, p0: 1.02, p1: 0.8, level: 0.58, open: 1.1, openEnd: 0.85 },
        ],
      }),
  },
  'voice.clear': {
    seconds: 1,
    variants: 4,
    peak: 0.5,
    reverb: 0.2,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.25,
        breath: 0.12,
        pitch: 0.94,
        syllables: [{ at: 0.03, dur: 0.46, p0: 1.02, p1: 0.82, level: 0.6, open: 1.1, openEnd: 0.92 }],
      }),
  },
  'voice.pain': {
    seconds: 1,
    variants: 4,
    peak: 0.8,
    reverb: 0.22,
    ir: 'room',
    build: (b) =>
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 1,
        breath: 0.4,
        pitch: 1.3,
        syllables: [
          { at: 0.005, dur: 0.22, p0: 1.5, p1: 0.85, level: 0.95, open: 1.5, openEnd: 0.85 },
          { at: 0.27, dur: 0.2, p0: 0.9, p1: 0.62, level: 0.4, open: 0.95, openEnd: 0.75 },
        ],
      }),
  },
  'voice.radio': {
    seconds: 1.5,
    variants: 4,
    peak: 0.6,
    build: (b) => {
      const chain = radioChain(b);
      // Squelch open.
      burst(b, { dur: 0.035, attack: 0.001, peak: 0.5, freq: 2200, q: 0.6, dest: chain });
      vocalGesture(b, {
        timbre: VOICE_TIMBRES[b.variant % VOICE_TIMBRES.length],
        effort: 0.7,
        breath: 0.1,
        pitch: 1.05,
        dest: chain,
        syllables: [
          { at: 0.09, dur: 0.19, p0: 1.15, p1: 1, level: 0.85, open: 1.2, openEnd: 0.95 },
          { at: 0.32, dur: 0.15, p0: 1.02, p1: 1.1, level: 0.6, open: 1, openEnd: 1.2 },
          { at: 0.52, dur: 0.27, p0: 1.1, p1: 0.76, level: 0.8, open: 1.15, openEnd: 0.8 },
        ],
      });
      // Squelch close.
      burst(b, { t: 0.83, dur: 0.055, attack: 0.0008, peak: 0.45, freq: 2600, freqEnd: 1400, q: 0.7, dest: chain });
      burst(b, { t: 0.84, dur: 0.03, attack: 0.0006, peak: 0.25, freq: 5200, q: 0.9, dest: chain });
    },
  },

  // -- world ---------------------------------------------------------------
  'world.wind': {
    // Exactly one primary gust period, so the loop join lands where the gust
    // envelope is already continuous instead of cutting a gust in half.
    seconds: WIND.gustPeriod,
    variants: 2,
    peak: 0.55,
    channels: 2,
    loopFade: 0.9,
    build: (b) => {
      // A shaped noise bed whose band wanders on the WIND gust periods, so what
      // the player hears and what the projectile does agree about the air. The
      // gust depth is the constants' own gust-to-steady ratio, not a guess.
      const gustDepth = clamp01(WIND.gustAmplitude / (WIND.baseSpeed + WIND.gustAmplitude));
      for (let i = 0; i < 3; i++) {
        const src = b.ctx.createBufferSource();
        src.buffer = noiseFor(b.sr);
        src.loop = true;
        const bp = b.ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.Q.value = 0.55 + i * 0.5;
        const centre = [280, 620, 1500][i];
        bp.frequency.value = centre;
        // Slow modulation from two incommensurate periods.
        const lfo = b.ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = 1 / (WIND.gustPeriod + i * 2.7);
        const lfoGain = b.ctx.createGain();
        lfoGain.gain.value = centre * 0.42;
        lfo.connect(lfoGain);
        lfoGain.connect(bp.frequency);
        const lfo2 = b.ctx.createOscillator();
        lfo2.type = 'sine';
        lfo2.frequency.value = 1 / (WIND.gustPeriod2 + i * 1.3);
        const lfo2Gain = b.ctx.createGain();
        lfo2Gain.gain.value = centre * 0.18;
        lfo2.connect(lfo2Gain);
        lfo2Gain.connect(bp.frequency);

        const g = b.ctx.createGain();
        g.gain.value = [0.85, 0.5, 0.22][i];
        // Gust envelope on the two WIND periods, at the WIND gust depth.
        const gust = b.ctx.createOscillator();
        gust.type = 'sine';
        gust.frequency.value = 1 / WIND.gustPeriod;
        const gustGain = b.ctx.createGain();
        gustGain.gain.value = gustDepth * 0.7;
        gust.connect(gustGain);
        gustGain.connect(g.gain);
        const gust2 = b.ctx.createOscillator();
        gust2.type = 'sine';
        gust2.frequency.value = 1 / WIND.gustPeriod2;
        const gust2Gain = b.ctx.createGain();
        gust2Gain.gain.value = gustDepth * 0.3;
        gust2.connect(gust2Gain);
        gust2Gain.connect(g.gain);

        const stopAt = WIND.gustPeriod + 1.5;
        src.connect(bp);
        bp.connect(g);
        g.connect(b.dry);
        src.start(0, b.rng.range(0, 2));
        src.stop(stopAt);
        lfo.start(0);
        lfo.stop(stopAt);
        lfo2.start(0);
        lfo2.stop(stopAt);
        gust.start(0);
        gust.stop(stopAt);
        gust2.start(0);
        gust2.stop(stopAt);
      }
      // Low rumble under it all, level for the whole loop.
      burst(b, {
        dur: 0.5,
        attack: 0.5,
        hold: WIND.gustPeriod + 1,
        peak: 0.16,
        freq: 90,
        q: 0.7,
        dest: b.dry,
      });
    },
  },
  'world.windGust': {
    seconds: 3.4,
    variants: 3,
    peak: 0.5,
    build: (b) => {
      const dur = b.rng.range(1.6, 2.6);
      burst(b, {
        dur: dur * 0.65,
        attack: dur * 0.35,
        peak: 0.9,
        freq: 700 * b.rng.range(0.8, 1.3),
        freqEnd: 1800,
        q: 0.5,
        dest: b.dry,
      });
      burst(b, {
        t: 0.1,
        dur: dur * 0.6,
        attack: dur * 0.4,
        peak: 0.45,
        freq: 220,
        freqEnd: 520,
        q: 0.6,
        dest: b.dry,
      });
      // Grit picked up by the gust.
      grains(b, 14, { t: 0.4, spread: 1.4, freq: 5200, freqJitter: 0.9, dur: 0.01, peak: 0.08, dest: b.dry });
    },
  },
  'world.generator': {
    seconds: 3,
    variants: 1,
    peak: 0.42,
    loopFade: 0.4,
    build: (b) => {
      // Low pulse train — a single-cylinder diesel loping along at ~21 Hz.
      const fundamental = 21;
      for (const [mult, level, type] of [
        [1, 0.9, 'sawtooth'],
        [2, 0.4, 'triangle'],
        [3, 0.22, 'triangle'],
        [5, 0.1, 'sine'],
      ] as const) {
        const osc = b.ctx.createOscillator();
        osc.type = type;
        osc.frequency.value = fundamental * mult;
        const g = b.ctx.createGain();
        g.gain.value = level;
        // Wow — nothing mechanical is perfectly steady.
        const wow = b.ctx.createOscillator();
        wow.type = 'sine';
        wow.frequency.value = 1 / 1.5;
        const wowGain = b.ctx.createGain();
        wowGain.gain.value = fundamental * mult * 0.012;
        wow.connect(wowGain);
        wowGain.connect(osc.frequency);
        osc.connect(g);
        g.connect(b.dry);
        osc.start(0);
        osc.stop(3.6);
        wow.start(0);
        wow.stop(3.6);
      }
      // Mechanical rattle riding on top.
      const rattleCount = 64;
      for (let i = 0; i < rattleCount; i++) {
        burst(b, {
          t: (i / rattleCount) * 3.4 + b.rng.spread(0.006),
          dur: 0.012,
          peak: 0.09 * b.rng.range(0.4, 1),
          attack: 0.0006,
          freq: b.rng.range(1400, 4200),
          q: 5,
          dest: b.dry,
        });
      }
      // Exhaust hiss.
      burst(b, { dur: 3.6, attack: 0.2, hold: 3.3, peak: 0.1, freq: 900, q: 0.5, dest: b.dry });
    },
  },
  'world.generatorDie': {
    seconds: 3.2,
    variants: 1,
    peak: 0.72,
    reverb: 0.4,
    ir: 'canyon',
    build: (b) => {
      // Rupture, then the engine losing its pitch and stopping.
      burst(b, { dur: 0.02, peak: 1, attack: 0.0004, freq: 2400, q: 0.5, hp: 300 });
      tone(b, { dur: 0.3, peak: 0.7, type: 'triangle', f0: 160, f1: 40, sweep: 0.15, attack: 0.002 });
      ring(b, { t: 0.005, freqs: [420, 760, 1240, 2100], decays: [0.4, 0.28, 0.18, 0.1], peak: 0.55, strike: 0.6, q: 30 });
      for (let i = 0; i < 5; i++) {
        const t = 0.25 + i * 0.19;
        tone(b, {
          t,
          dur: 0.16,
          peak: 0.42 * (1 - i * 0.17),
          type: 'sawtooth',
          f0: 21 * (1 - i * 0.16),
          f1: 14 * (1 - i * 0.16),
          attack: 0.01,
          dest: b.dry,
        });
      }
      grains(b, 10, { t: 0.05, spread: 0.6, freq: 3200, freqJitter: 0.8, dur: 0.014, peak: 0.18 });
    },
  },
  'world.antennaHum': {
    seconds: 2,
    variants: 1,
    peak: 0.3,
    loopFade: 0.3,
    build: (b) => {
      for (const [f, level] of [
        [58, 0.9],
        [116, 0.35],
        [174, 0.14],
        [301, 0.07],
      ] as const) {
        const osc = b.ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f;
        const g = b.ctx.createGain();
        g.gain.value = level;
        osc.connect(g);
        g.connect(b.dry);
        osc.start(0);
        osc.stop(2.6);
      }
      // Wind singing in the guy wires.
      burst(b, { dur: 2.4, attack: 0.3, hold: 2, peak: 0.09, freq: 2600, q: 8, dest: b.dry });
      burst(b, { dur: 2.4, attack: 0.5, hold: 1.8, peak: 0.05, freq: 3900, q: 12, dest: b.dry });
    },
  },
  'world.flagFlap': {
    seconds: 2.6,
    variants: 1,
    peak: 0.34,
    loopFade: 0.35,
    build: (b) => {
      // Irregular canvas snaps over a continuous rustle.
      burst(b, { dur: 3, attack: 0.3, hold: 2.4, peak: 0.14, freq: 1800, q: 0.5, dest: b.dry });
      let t = 0.05;
      while (t < 2.9) {
        burst(b, {
          t,
          dur: b.rng.range(0.05, 0.13),
          attack: 0.004,
          peak: b.rng.range(0.35, 0.9),
          freq: b.rng.range(900, 2600),
          freqEnd: b.rng.range(300, 800),
          q: 0.5,
          dest: b.dry,
        });
        t += b.rng.range(0.16, 0.42);
      }
    },
  },
  'world.vehicleStart': {
    seconds: 2.6,
    variants: 1,
    peak: 0.6,
    reverb: 0.16,
    ir: 'room',
    build: (b) => {
      // Starter motor whine, then catch, then settle to idle.
      tone(b, { dur: 0.75, attack: 0.06, hold: 0.5, peak: 0.4, type: 'sawtooth', f0: 260, f1: 320, sweep: 0.7, dest: b.dry });
      for (let i = 0; i < 9; i++) {
        burst(b, { t: i * 0.085, dur: 0.03, peak: 0.28, attack: 0.001, freq: 620, q: 3, dest: b.dry });
      }
      tone(b, { t: 0.8, dur: 0.5, peak: 0.9, type: 'sawtooth', f0: 46, f1: 30, sweep: 0.4, attack: 0.01 });
      burst(b, { t: 0.8, dur: 0.4, peak: 0.4, attack: 0.006, freq: 700, freqEnd: 260, q: 0.5 });
      for (let i = 0; i < 22; i++) {
        tone(b, {
          t: 1.25 + i * 0.055,
          dur: 0.05,
          peak: 0.34,
          type: 'triangle',
          f0: 62 * b.rng.range(0.94, 1.06),
          f1: 40,
          attack: 0.004,
          dest: b.dry,
        });
      }
    },
  },
  'world.vehicleIdle': {
    seconds: 2.4,
    variants: 1,
    peak: 0.4,
    loopFade: 0.35,
    build: (b) => {
      const f = 27;
      for (const [mult, level, type] of [
        [1, 0.9, 'sawtooth'],
        [2, 0.45, 'triangle'],
        [4, 0.16, 'sine'],
      ] as const) {
        const osc = b.ctx.createOscillator();
        osc.type = type;
        osc.frequency.value = f * mult;
        const g = b.ctx.createGain();
        g.gain.value = level;
        const wow = b.ctx.createOscillator();
        wow.type = 'sine';
        wow.frequency.value = 1 / 1.2;
        const wowGain = b.ctx.createGain();
        wowGain.gain.value = f * mult * 0.02;
        wow.connect(wowGain);
        wowGain.connect(osc.frequency);
        osc.connect(g);
        g.connect(b.dry);
        osc.start(0);
        osc.stop(3);
        wow.start(0);
        wow.stop(3);
      }
      burst(b, { dur: 3, attack: 0.2, hold: 2.6, peak: 0.12, freq: 1100, q: 0.6, dest: b.dry });
      for (let i = 0; i < 40; i++) {
        burst(b, {
          t: b.rng.range(0, 2.8),
          dur: 0.01,
          peak: 0.06,
          attack: 0.0005,
          freq: b.rng.range(1800, 5000),
          q: 6,
          dest: b.dry,
        });
      }
    },
  },
  'world.vehicleDepart': {
    seconds: 3.6,
    variants: 1,
    peak: 0.6,
    reverb: 0.24,
    ir: 'canyon',
    build: (b) => {
      // Revving away, pitch and level falling with distance.
      for (const [mult, level] of [
        [1, 0.9],
        [2, 0.4],
        [3, 0.18],
      ] as const) {
        const osc = b.ctx.createOscillator();
        osc.type = mult === 1 ? 'sawtooth' : 'triangle';
        osc.frequency.setValueAtTime(30 * mult, 0);
        osc.frequency.exponentialRampToValueAtTime(64 * mult, 0.9);
        osc.frequency.exponentialRampToValueAtTime(38 * mult, 1.4);
        osc.frequency.exponentialRampToValueAtTime(72 * mult, 2.6);
        const g = b.ctx.createGain();
        osc.connect(g);
        g.connect(b.out);
        envelope(g.gain, 0, 0.1, 1.4, 1.9, level);
        osc.start(0);
        osc.stop(3.7);
      }
      burst(b, { dur: 2.6, attack: 0.15, hold: 0.5, peak: 0.3, freq: 900, freqEnd: 260, q: 0.5 });
      grains(b, 10, { t: 0.1, spread: 1.2, freq: 2600, freqJitter: 0.8, dur: 0.012, peak: 0.14 });
    },
  },
  'world.explosion': {
    seconds: 3.4,
    variants: 2,
    peak: 1,
    reverb: 1.1,
    ir: 'canyon',
    build: (b) => {
      burst(b, { dur: 0.01, peak: 1, attack: 0.0004, hp: 800 });
      tone(b, { dur: 0.5, peak: 1, type: 'sine', f0: 96, f1: 22, sweep: 0.28, attack: 0.004 });
      tone(b, { dur: 0.8, peak: 0.5, type: 'triangle', f0: 54, f1: 17, sweep: 0.45, attack: 0.008 });
      burst(b, { dur: 0.5, peak: 0.75, attack: 0.003, freq: 1400, freqEnd: 180, q: 0.35 });
      burst(b, { t: 0.05, dur: 1.1, attack: 0.05, peak: 0.3, freq: 420, freqEnd: 120, q: 0.4 });
      grains(b, 22, { t: 0.08, spread: 1.1, freq: 3000, freqJitter: 1, dur: 0.016, peak: 0.22 });
    },
  },
  'world.fireLoop': {
    seconds: 3,
    variants: 1,
    peak: 0.42,
    loopFade: 0.5,
    build: (b) => {
      burst(b, { dur: 3.6, attack: 0.3, hold: 3, peak: 0.55, freq: 460, q: 0.35, dest: b.dry });
      burst(b, { dur: 3.6, attack: 0.5, hold: 2.8, peak: 0.22, freq: 1800, q: 0.4, dest: b.dry });
      // Crackle.
      for (let i = 0; i < 90; i++) {
        burst(b, {
          t: b.rng.range(0, 3.5),
          dur: b.rng.range(0.004, 0.016),
          peak: 0.28 * b.rng.range(0.25, 1),
          attack: 0.0005,
          freq: b.rng.range(1600, 6500),
          q: 4,
          dest: b.dry,
        });
      }
      tone(b, { dur: 3.6, attack: 0.4, hold: 2.8, peak: 0.1, type: 'sine', f0: 62, dest: b.dry });
    },
  },
  'world.debris': {
    seconds: 1.2,
    variants: 3,
    peak: 0.5,
    reverb: 0.2,
    ir: 'ridge',
    build: (b) => {
      grains(b, 24, { spread: 0.85, freq: 2800, freqJitter: 1.1, dur: 0.014, peak: 0.7 });
      tone(b, { dur: 0.1, peak: 0.35, type: 'sine', f0: 150, f1: 60, attack: 0.003 });
      burst(b, { dur: 0.3, attack: 0.01, peak: 0.22, freq: 1100, freqEnd: 380, q: 0.4 });
    },
  },
  'world.glassFall': {
    seconds: 1.6,
    variants: 3,
    peak: 0.56,
    reverb: 0.24,
    ir: 'room',
    build: (b) => {
      for (let i = 0; i < 26; i++) {
        const t = b.rng.next() * b.rng.next() * 1.1;
        tone(b, {
          t,
          dur: b.rng.range(0.02, 0.1),
          peak: 0.5 * b.rng.range(0.25, 1),
          type: 'sine',
          f0: b.rng.range(2200, 9800),
          attack: 0.0005,
        });
      }
      grains(b, 20, { spread: 1.1, freq: 8200, freqJitter: 0.6, dur: 0.006, peak: 0.28 });
    },
  },
  'world.alarm': {
    seconds: 2.4,
    variants: 1,
    peak: 0.72,
    loopFade: 0.16,
    reverb: 0.5,
    ir: 'canyon',
    build: (b) => {
      // Two-tone electro-mechanical klaxon; 2.4 s carries exactly two cycles,
      // so the loop lands on the downbeat rather than mid-blast.
      for (let i = 0; i < 2; i++) {
        const t = i * 1.2;
        for (const [f, level] of [
          [523, 0.9],
          [1046, 0.3],
          [392, 0.5],
        ] as const) {
          tone(b, { t, dur: 0.3, attack: 0.03, hold: 0.22, peak: level * 0.6, type: 'square', f0: f });
        }
        for (const [f, level] of [
          [392, 0.9],
          [784, 0.28],
          [294, 0.45],
        ] as const) {
          tone(b, { t: t + 0.6, dur: 0.3, attack: 0.03, hold: 0.22, peak: level * 0.6, type: 'square', f0: f });
        }
      }
    },
  },

  // -- interface -----------------------------------------------------------
  'ui.hover': {
    seconds: 0.12,
    variants: 1,
    peak: 0.18,
    channels: 2,
    build: (b) => blip(b, { f0: 1400, dur: 0.05, peak: 0.6, type: 'sine' }),
  },
  'ui.select': {
    seconds: 0.2,
    variants: 1,
    peak: 0.3,
    channels: 2,
    build: (b) => {
      blip(b, { f0: 900, f1: 1700, dur: 0.07, peak: 0.7 });
      blip(b, { t: 0.045, f0: 2400, dur: 0.06, peak: 0.35, type: 'sine' });
    },
  },
  'ui.back': {
    seconds: 0.2,
    variants: 1,
    peak: 0.26,
    channels: 2,
    build: (b) => {
      blip(b, { f0: 1500, f1: 700, dur: 0.09, peak: 0.7 });
    },
  },
  'ui.objectiveUpdate': {
    seconds: 0.6,
    variants: 1,
    peak: 0.34,
    channels: 2,
    build: (b) => {
      blip(b, { f0: 660, dur: 0.11, peak: 0.6, type: 'sine' });
      blip(b, { t: 0.11, f0: 880, dur: 0.16, peak: 0.55, type: 'sine' });
      burst(b, { t: 0.005, dur: 0.05, attack: 0.001, peak: 0.1, freq: 3400, q: 1.4, dest: b.dry });
    },
  },
  'ui.objectiveComplete': {
    seconds: 0.9,
    variants: 1,
    peak: 0.4,
    channels: 2,
    build: (b) => {
      blip(b, { f0: 587, dur: 0.12, peak: 0.6, type: 'sine' });
      blip(b, { t: 0.1, f0: 784, dur: 0.14, peak: 0.6, type: 'sine' });
      blip(b, { t: 0.22, f0: 1175, dur: 0.34, peak: 0.55, type: 'sine' });
    },
  },
  'ui.missionSuccess': {
    seconds: 2.6,
    variants: 1,
    peak: 0.5,
    channels: 2,
    build: (b) => {
      // Restrained. Nobody cheers at the end of this.
      for (const [t, f, level, dur] of [
        [0, 110, 0.5, 1.6],
        [0, 165, 0.35, 1.6],
        [0.5, 220, 0.3, 1.4],
        [1, 330, 0.22, 1.2],
      ] as const) {
        tone(b, { t, dur, attack: 0.2, peak: level, type: 'triangle', f0: f, dest: b.dry });
      }
      ring(b, { t: 0.02, freqs: [880, 1320, 2200], decays: [1.4, 0.9, 0.5], peak: 0.24, strike: 0.15, q: 30, dest: b.dry });
    },
  },
  'ui.missionFailure': {
    seconds: 2.8,
    variants: 1,
    peak: 0.5,
    channels: 2,
    build: (b) => {
      for (const [t, f0, f1, level] of [
        [0, 130, 92, 0.55],
        [0.1, 98, 65, 0.4],
        [0.3, 196, 138, 0.22],
      ] as const) {
        tone(b, { t, dur: 2, attack: 0.12, peak: level, type: 'triangle', f0, f1, sweep: 1.8, dest: b.dry });
      }
      burst(b, { dur: 2, attack: 0.3, peak: 0.12, freq: 320, freqEnd: 120, q: 0.4, dest: b.dry });
    },
  },
  'ui.markConfirm': {
    seconds: 0.3,
    variants: 1,
    peak: 0.3,
    channels: 2,
    build: (b) => {
      blip(b, { f0: 1760, dur: 0.05, peak: 0.6, type: 'sine' });
      blip(b, { t: 0.06, f0: 2640, dur: 0.09, peak: 0.4, type: 'sine' });
    },
  },
  'ui.radioBeep': {
    seconds: 0.35,
    variants: 1,
    peak: 0.28,
    channels: 2,
    build: (b) => {
      const chain = radioChain(b);
      burst(b, { dur: 0.02, attack: 0.001, peak: 0.35, freq: 2400, q: 0.7, dest: chain });
      tone(b, { t: 0.03, dur: 0.06, attack: 0.003, hold: 0.03, peak: 0.7, type: 'square', f0: 1200, dest: chain });
      tone(b, { t: 0.13, dur: 0.07, attack: 0.003, hold: 0.03, peak: 0.55, type: 'square', f0: 1600, dest: chain });
    },
  },
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Scale a rendered buffer so its loudest sample sits exactly at `peak`. */
const normalise = (buffer: AudioBuffer, peak: number): AudioBuffer => {
  let max = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = data[i] < 0 ? -data[i] : data[i];
      if (a > max) max = a;
    }
  }
  if (max < 1e-6) return buffer;
  const scale = peak / max;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) data[i] *= scale;
  }
  return buffer;
};

/**
 * Fold the overflow tail back over the head of the buffer so the loop point is
 * inaudible. Classic tape-loop crossfade: at the join, the incoming head is
 * ramping up exactly as the continuation of the tail is ramping down.
 */
const crossfadeLoop = (source: AudioBuffer, seconds: number, fade: number): AudioBuffer => {
  const sr = source.sampleRate;
  const n = Math.min(source.length, Math.floor(seconds * sr));
  const f = Math.min(Math.floor(fade * sr), Math.max(0, source.length - n), Math.floor(n / 2));
  const out = new AudioBuffer({ length: n, sampleRate: sr, numberOfChannels: source.numberOfChannels });
  for (let ch = 0; ch < source.numberOfChannels; ch++) {
    const src = source.getChannelData(ch);
    const dst = out.getChannelData(ch);
    dst.set(src.subarray(0, n));
    for (let i = 0; i < f; i++) {
      const w = i / f;
      dst[i] = dst[i] * w + src[n + i] * (1 - w);
    }
  }
  return out;
};

const renderVariant = async (
  cue: CueName,
  spec: CueSpec,
  variant: number,
  sampleRate: number,
): Promise<AudioBuffer> => {
  const looping = LOOPING.has(cue);
  const fade = looping ? (spec.loopFade ?? 0.25) : 0;
  const channels = spec.channels ?? 1;
  // Render past the nominal length so tails and the loop crossfade have room.
  const extra = looping ? fade + 0.05 : 0;
  const length = Math.max(64, Math.ceil((spec.seconds + extra) * sampleRate));
  const ctx = new OfflineAudioContext(channels, length, sampleRate);

  const out = ctx.createGain();
  const dry = ctx.createGain();
  dry.connect(ctx.destination);
  out.connect(ctx.destination);

  if (spec.reverb && spec.reverb > 0) {
    const convolver = ctx.createConvolver();
    convolver.normalize = true;
    convolver.buffer = makeImpulseResponse(sampleRate, spec.ir ?? 'room');
    const wet = ctx.createGain();
    wet.gain.value = spec.reverb;
    out.connect(convolver);
    convolver.connect(wet);
    wet.connect(ctx.destination);
  }

  // Per-cue, per-variant deterministic stream.
  let salt = variant * 7919 + 13;
  for (let i = 0; i < cue.length; i++) salt = (Math.imul(salt, 31) + cue.charCodeAt(i)) | 0;
  const rng = new Rng(AUDIO_SEED ^ salt);

  spec.build({ ctx, sr: sampleRate, rng, variant, out, dry });

  const rendered = await ctx.startRendering();
  const finished = looping ? crossfadeLoop(rendered, spec.seconds, fade) : rendered;
  return normalise(finished, spec.peak);
};

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export type CueBank = ReadonlyMap<CueName, readonly AudioBuffer[]>;

export interface SynthesisResult {
  readonly bank: CueBank;
  /** Wall-clock time the whole bake took, milliseconds. */
  readonly millis: number;
  /** Number of distinct buffers rendered. */
  readonly buffers: number;
  /** Total audio rendered, seconds. */
  readonly seconds: number;
}

/** How many offline renders are kept in flight at once. */
const BATCH = 6;

const yieldToPaint = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/**
 * Render every cue. Work is issued in small concurrent batches with a yield
 * between them so the loading screen keeps painting; `onProgress` reports
 * 0..1 with a human-readable label.
 */
export const synthesiseCues = async (
  sampleRate: number,
  onProgress?: (fraction: number, label: string) => void,
): Promise<SynthesisResult> => {
  const started = performance.now();
  const bank = new Map<CueName, AudioBuffer[]>();

  // Warm the shared noise table and the impulse responses first — every render
  // wants them, and generating them inside a batch would serialise the batch.
  noiseFor(sampleRate);
  for (const kind of ['canyon', 'ridge', 'room', 'distant'] as const) {
    makeImpulseResponse(sampleRate, kind);
  }

  interface Job {
    readonly cue: CueName;
    readonly spec: CueSpec;
    readonly variant: number;
  }
  const jobs: Job[] = [];
  let seconds = 0;
  for (const key of Object.keys(RECIPES) as CueName[]) {
    const spec = RECIPES[key];
    bank.set(key, []);
    for (let v = 0; v < spec.variants; v++) {
      jobs.push({ cue: key, spec, variant: v });
      seconds += spec.seconds;
    }
  }

  let done = 0;
  for (let i = 0; i < jobs.length; i += BATCH) {
    const slice = jobs.slice(i, i + BATCH);
    const results = await Promise.all(
      slice.map((job) => renderVariant(job.cue, job.spec, job.variant, sampleRate)),
    );
    for (let k = 0; k < slice.length; k++) {
      bank.get(slice[k].cue)!.push(results[k]);
    }
    done += slice.length;
    onProgress?.(clamp01(done / jobs.length), `Synthesising audio (${done}/${jobs.length})`);
    await yieldToPaint();
  }

  return {
    bank,
    millis: performance.now() - started,
    buffers: jobs.length,
    seconds,
  };
};

/** Every cue this module knows how to render. Used by the engine's validation. */
export const ALL_CUES = Object.keys(RECIPES) as readonly CueName[];

/** True when the browser can do offline rendering at all. */
export const canSynthesise = (): boolean =>
  typeof OfflineAudioContext !== 'undefined' && typeof AudioBuffer !== 'undefined';
