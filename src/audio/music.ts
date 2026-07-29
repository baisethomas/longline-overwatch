/**
 * ============================================================================
 * TENSION LAYER — a drone, not a tune
 * ============================================================================
 *
 * This is not music in the sense of a melody. It is a slowly-evolving bed of
 * detuned low oscillators, a filtered noise pad, and sparse metallic percussive
 * hits — the sound of a place, not of a composer. At intensity 0 it is very
 * nearly inaudible and the mission is carried by wind and silence, which is the
 * correct default for a piece about waiting. As the compound starts hunting,
 * the filter opens, a harmonic layer fades up, and the hits come more often.
 *
 * Everything runs live rather than from a rendered buffer: six oscillators and
 * a noise source cost almost nothing, and a bed that never repeats is worth far
 * more than one that loops.
 *
 * All state changes happen in `frameUpdate`, damped with the shared `damp()` so
 * the result is frame-rate independent. Nothing here touches gameplay.
 */
import { Rng } from '../core/rng';
import { clamp01, damp, lerp } from '../core/units';

/** Root of the drone, Hz. A low E — deliberately below anything in the mix. */
const ROOT = 41.2;

/**
 * Drone partials: [frequency multiplier, level, waveform, detune in cents].
 * The two near-unison saws beat against each other at roughly 0.35 Hz, which
 * is slow enough to read as unease rather than as chorus.
 */
const DRONE_VOICES: readonly (readonly [number, number, OscillatorType, number])[] = [
  [1, 0.9, 'sawtooth', -7],
  [1, 0.75, 'sawtooth', 9],
  [0.5, 0.5, 'triangle', 0],
  [1.4983, 0.28, 'triangle', 4],
];

/** The harmonic layer that only appears under pressure. */
const HARMONIC_VOICES: readonly (readonly [number, number, OscillatorType, number])[] = [
  [3, 0.35, 'sawtooth', -5],
  [4.4949, 0.22, 'triangle', 6],
  [6, 0.12, 'sine', 0],
];

/** Metallic hit modes — inharmonic, struck, never pitched to the drone. */
const HIT_MODES: readonly (readonly number[])[] = [
  [317, 761, 1289, 2137],
  [241, 593, 1051, 1783],
  [438, 947, 1613, 2591],
  [186, 512, 903, 1471],
];

export interface MusicBedOptions {
  /** Seconds between hits at intensity 0 (they are suppressed anyway). */
  readonly slowHitInterval?: number;
  /** Seconds between hits at intensity 1. */
  readonly fastHitInterval?: number;
}

export class MusicBed {
  private readonly ac: BaseAudioContext;
  private readonly rng: Rng;

  private readonly output: GainNode;
  private readonly droneFilter: BiquadFilterNode;
  private readonly droneGain: GainNode;
  private readonly harmonicGain: GainNode;
  private readonly padGain: GainNode;
  private readonly hitBus: GainNode;

  private readonly sources: (OscillatorNode | AudioBufferSourceNode)[] = [];
  private readonly slowHitInterval: number;
  private readonly fastHitInterval: number;

  private target = 0;
  private current = 0;
  private hitTimer = 6;
  private started = false;
  private disposed = false;

  constructor(
    ac: BaseAudioContext,
    destination: AudioNode,
    seed: number,
    options: MusicBedOptions = {},
  ) {
    this.ac = ac;
    this.rng = new Rng(seed);
    this.slowHitInterval = options.slowHitInterval ?? 16;
    this.fastHitInterval = options.fastHitInterval ?? 3.1;

    this.output = ac.createGain();
    this.output.gain.value = 1;
    this.output.connect(destination);

    // -- drone chain ---------------------------------------------------------
    this.droneFilter = ac.createBiquadFilter();
    this.droneFilter.type = 'lowpass';
    this.droneFilter.frequency.value = 120;
    this.droneFilter.Q.value = 1.1;
    this.droneFilter.connect(this.output);

    this.droneGain = ac.createGain();
    this.droneGain.gain.value = 0.5;
    this.droneGain.connect(this.droneFilter);

    this.harmonicGain = ac.createGain();
    this.harmonicGain.gain.value = 0;
    this.harmonicGain.connect(this.droneFilter);

    // -- noise pad -----------------------------------------------------------
    this.padGain = ac.createGain();
    this.padGain.gain.value = 0.2;
    this.padGain.connect(this.output);

    // -- percussive hits -----------------------------------------------------
    this.hitBus = ac.createGain();
    this.hitBus.gain.value = 0.7;
    this.hitBus.connect(this.output);
  }

  /** Bring the bed up. Idempotent. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const ac = this.ac;
    const now = ac.currentTime;

    for (const [mult, level, type, detune] of DRONE_VOICES) {
      const osc = ac.createOscillator();
      osc.type = type;
      osc.frequency.value = ROOT * mult;
      osc.detune.value = detune;
      const g = ac.createGain();
      g.gain.value = level;
      osc.connect(g);
      g.connect(this.droneGain);
      osc.start(now);
      this.sources.push(osc);
    }

    for (const [mult, level, type, detune] of HARMONIC_VOICES) {
      const osc = ac.createOscillator();
      osc.type = type;
      osc.frequency.value = ROOT * mult;
      osc.detune.value = detune;
      const g = ac.createGain();
      g.gain.value = level;
      osc.connect(g);
      g.connect(this.harmonicGain);
      osc.start(now);
      this.sources.push(osc);
    }

    // Noise pad: a wide band that drifts on two slow, incommensurate LFOs.
    const noise = ac.createBufferSource();
    noise.buffer = this.makeNoise(4);
    noise.loop = true;
    const band = ac.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 420;
    band.Q.value = 2.2;
    noise.connect(band);
    band.connect(this.padGain);
    noise.start(now);
    this.sources.push(noise);

    for (const [period, depth] of [
      [37.3, 260],
      [13.1, 90],
    ] as const) {
      const lfo = ac.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = 1 / period;
      const lfoGain = ac.createGain();
      lfoGain.gain.value = depth;
      lfo.connect(lfoGain);
      lfoGain.connect(band.frequency);
      lfo.start(now);
      this.sources.push(lfo);
    }

    // A very slow breath on the drone filter, independent of intensity, so the
    // bed is never completely static even when nothing is happening.
    const drift = ac.createOscillator();
    drift.type = 'sine';
    drift.frequency.value = 1 / 53;
    const driftGain = ac.createGain();
    driftGain.gain.value = 26;
    drift.connect(driftGain);
    driftGain.connect(this.droneFilter.frequency);
    drift.start(now);
    this.sources.push(drift);

    this.hitTimer = this.rng.range(5, 12);
  }

  /** 0..1. Anything at or below ~0.03 is effectively silence. */
  setIntensity(intensity: number): void {
    this.target = clamp01(intensity);
  }

  get intensity(): number {
    return this.current;
  }

  /** Presentation only — safe to drive from the render frame. */
  frameUpdate(dt: number): void {
    if (!this.started || this.disposed) return;

    // Music must never snap; a 2.4 s half-life means an alert takes a good few
    // seconds to make itself felt, which is the intent.
    this.current = damp(this.current, this.target, 2.4, dt);
    const i = this.current;
    const now = this.ac.currentTime;
    const glide = 0.35;

    // Opening the filter is what "more intense" actually means here.
    this.droneFilter.frequency.setTargetAtTime(lerp(96, 1350, i * i), now, glide);
    this.droneGain.gain.setTargetAtTime(lerp(0.42, 0.95, i), now, glide);
    this.harmonicGain.gain.setTargetAtTime(lerp(0, 0.55, Math.max(0, i - 0.18) / 0.82), now, glide);
    this.padGain.gain.setTargetAtTime(lerp(0.16, 0.5, i), now, glide);
    // The whole bed leans up as well, but only modestly — the mix does the rest.
    this.output.gain.setTargetAtTime(lerp(0.16, 1, i * 0.85 + 0.15), now, glide);

    if (i < 0.06) return;
    this.hitTimer -= dt;
    if (this.hitTimer <= 0) {
      this.scheduleHit(i);
      const base = lerp(this.slowHitInterval, this.fastHitInterval, i);
      this.hitTimer = base * this.rng.range(0.6, 1.5);
    }
  }

  /** A single struck-metal event, stereo-placed and left to decay. */
  private scheduleHit(intensity: number): void {
    const ac = this.ac;
    const t = ac.currentTime + 0.02;
    const modes = HIT_MODES[this.rng.int(0, HIT_MODES.length - 1)];
    const pitch = Math.pow(2, this.rng.spread(0.18));
    const level = lerp(0.16, 0.5, intensity) * this.rng.range(0.6, 1);

    const panner = ac.createStereoPanner();
    panner.pan.value = this.rng.spread(0.65);
    panner.connect(this.hitBus);

    const bodyDecay = lerp(2.6, 1.1, intensity);

    for (let m = 0; m < modes.length; m++) {
      const osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = modes[m] * pitch;
      const g = ac.createGain();
      const peak = level / (1 + m * 0.85);
      const decay = bodyDecay / (1 + m * 0.6);
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(peak, t + 0.004);
      // Piecewise-linear approximation of an exponential decay.
      g.gain.linearRampToValueAtTime(peak * 0.42, t + decay * 0.18);
      g.gain.linearRampToValueAtTime(peak * 0.14, t + decay * 0.48);
      g.gain.linearRampToValueAtTime(0, t + decay);
      osc.connect(g);
      g.connect(panner);
      osc.start(t);
      osc.stop(t + decay + 0.05);
      osc.onended = (): void => {
        osc.disconnect();
        g.disconnect();
      };
    }

    // The strike itself.
    const noise = ac.createBufferSource();
    noise.buffer = this.makeNoise(0.25);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = modes[1] * pitch;
    bp.Q.value = 6;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0, t);
    ng.gain.linearRampToValueAtTime(level * 0.55, t + 0.002);
    ng.gain.linearRampToValueAtTime(0, t + 0.09);
    noise.connect(bp);
    bp.connect(ng);
    ng.connect(panner);
    noise.start(t);
    noise.stop(t + 0.12);
    noise.onended = (): void => {
      noise.disconnect();
      bp.disconnect();
      ng.disconnect();
      panner.disconnect();
    };
  }

  private makeNoise(seconds: number): AudioBuffer {
    const sr = this.ac.sampleRate;
    const length = Math.max(1, Math.floor(seconds * sr));
    const buffer = new AudioBuffer({ length, sampleRate: sr, numberOfChannels: 1 });
    const data = buffer.getChannelData(0);
    // Lightly integrated noise — closer to pink than white, which sits under a
    // drone far better than a hiss does.
    let last = 0;
    for (let k = 0; k < length; k++) {
      const white = this.rng.next() * 2 - 1;
      last = last * 0.86 + white * 0.14;
      data[k] = last * 3.2;
    }
    return buffer;
  }

  /** Silence the bed but keep it constructible again via `start()`. */
  stop(): void {
    if (!this.started) return;
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        /* already stopped */
      }
      source.disconnect();
    }
    this.sources.length = 0;
    this.started = false;
    this.current = 0;
    this.target = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    this.droneGain.disconnect();
    this.harmonicGain.disconnect();
    this.droneFilter.disconnect();
    this.padGain.disconnect();
    this.hitBus.disconnect();
    this.output.disconnect();
  }
}
