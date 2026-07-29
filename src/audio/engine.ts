/**
 * ============================================================================
 * AUDIO ENGINE — mixing, spatialisation and the physics of hearing
 * ============================================================================
 *
 * Implements `IAudio`. Everything it plays was synthesised at load by
 * `audio/synth.ts`; this file is concerned only with *where* a sound is, *when*
 * it arrives, and what else has to get out of its way.
 *
 * The three things here that matter most to how the game feels:
 *
 *  1. DELAY BY DISTANCE. `playDelayedAt()` schedules a cue with its real
 *     physical travel time, distance / 343 s. The player hears their own report
 *     instantly and then, most of a second later, a small dull thump arrives
 *     from where they were aiming. Nothing else in the project communicates
 *     400 metres as convincingly as that gap does.
 *
 *  2. THE MOMENT AFTER FIRING. An unsuppressed report leaves a ringing sine on
 *     a bus that nothing else can duck, and drops a heavy low-pass and a large
 *     duck over the entire rest of the mix, recovering over about a second.
 *     Firing should cost the player their situational awareness.
 *
 *  3. VOICE BUDGET WITH PRIORITY. `BUDGETS.audioVoices` sources, stolen by
 *     priority first and age second, so a footstep can never starve a gunshot.
 *
 * FAIL-SOFT IS A HARD REQUIREMENT. If `AudioContext` is missing, blocked, or
 * synthesis throws, this class logs exactly one warning and becomes a silent
 * no-op. A browser with broken audio must still be a playable game.
 */
import type * as THREE from 'three';

import { BUDGETS, CARTRIDGE, CRACK_RADIUS, HIT_ZONES, RIFLE } from '../core/constants';
import type { GameContext } from '../core/context';
import { NoiseKind } from '../core/events';
import { COMPOUND, COMMS_MAST, POINTS_OF_INTEREST } from '../core/layout';
import type { IAudio } from '../core/ports';
import { Rng } from '../core/rng';
import {
  AlertState,
  HitZone,
  MissionState,
  ObjectiveStatus,
  Stance,
  Surface,
  type System,
} from '../core/types';
import { clamp, clamp01, damp, lerp } from '../core/units';
import { LOOPING_CUES, resolveProfile, type CueName } from './cues';
import { MusicBed } from './music';
import { canSynthesise, synthesiseCues, type CueBank } from './synth';

// ---------------------------------------------------------------------------
// Tuning that belongs to the mixer and to nothing else
// ---------------------------------------------------------------------------

const AUDIO = {
  /** Longest physical delay we will honour. Beyond this, nothing is audible. */
  maxDelaySeconds: 4,
  /** Impacts further away than this arrive delayed, with the distant variant. */
  distantImpactMetres: 55,
  /** Half-life of the occlusion filter and duck, seconds. */
  occlusionHalfLife: 0.11,
  /** Half-life of the post-shot deafness recovery, seconds. */
  deafnessHalfLife: 0.26,
  /** Seconds the tinnitus ring is held before it is released. */
  tinnitusSeconds: 1.5,
  /** Cutoff at full occlusion, Hz. */
  occludedCutoffHz: 620,
  /** Duck applied to everything else at full occlusion. */
  occludedDuck: 0.42,
  /** Extra duck at full deafness, on top of occlusion. */
  deafenedDuck: 0.16,
  /** Baseline occlusion applied while scoped — the world recedes. */
  scopedOcclusion: 0.4,
  /** Music bed level relative to the music volume setting. */
  musicTrim: 0.5,
  /** Seconds between wind gusts, scaled by the alert level. */
  gustInterval: 21,
  /** Seconds between opportunistic distant voices once the compound is hunting. */
  chatterInterval: 13,
} as const;

/** Music intensity floor implied by each alert level. */
const ALERT_MUSIC: Record<AlertState, number> = {
  [AlertState.Calm]: 0,
  [AlertState.Uneasy]: 0.16,
  [AlertState.Alerted]: 0.42,
  [AlertState.Searching]: 0.66,
  [AlertState.Engaged]: 0.92,
};

const IMPACT_CUE: Record<Surface, CueName> = {
  [Surface.Sand]: 'impact.sand',
  [Surface.Gravel]: 'impact.gravel',
  [Surface.Rock]: 'impact.rock',
  [Surface.Concrete]: 'impact.concrete',
  [Surface.Metal]: 'impact.metal',
  [Surface.MetalThin]: 'impact.metalThin',
  [Surface.Wood]: 'impact.wood',
  [Surface.Fabric]: 'impact.fabric',
  [Surface.Glass]: 'impact.glass',
  [Surface.Foliage]: 'impact.foliage',
  [Surface.Flesh]: 'impact.flesh',
};

/** Not every surface has its own footstep; these are the honest substitutes. */
const FOOT_CUE: Record<Surface, CueName> = {
  [Surface.Sand]: 'foot.sand',
  [Surface.Gravel]: 'foot.gravel',
  [Surface.Rock]: 'foot.rock',
  [Surface.Concrete]: 'foot.concrete',
  [Surface.Metal]: 'foot.metal',
  [Surface.MetalThin]: 'foot.metal',
  [Surface.Wood]: 'foot.rock',
  [Surface.Fabric]: 'foot.sand',
  [Surface.Glass]: 'foot.concrete',
  [Surface.Foliage]: 'foot.sand',
  [Surface.Flesh]: 'foot.sand',
};

/** Fixed positions for the compound's machinery beds. */
const GENERATOR_POS: readonly [number, number, number] = [
  POINTS_OF_INTEREST.generator[0],
  1.4,
  POINTS_OF_INTEREST.generator[1],
];
const MAST_POS: readonly [number, number, number] = [
  COMMS_MAST.position[0],
  COMMS_MAST.height * 0.6,
  COMMS_MAST.position[1],
];
const ALARM_POS: readonly [number, number, number] = [
  COMPOUND.centre[0],
  6.5,
  COMPOUND.centre[2],
];

interface AmbienceBed {
  readonly cue: CueName;
  /** Null for a non-positional bed. */
  readonly position: readonly [number, number, number] | null;
  readonly volume: number;
  /** Only audible at or above this alert level. */
  readonly minAlert: AlertState;
}

const AMBIENCE: readonly AmbienceBed[] = [
  { cue: 'world.wind', position: null, volume: 0.85, minAlert: AlertState.Calm },
  { cue: 'world.generator', position: GENERATOR_POS, volume: 0.8, minAlert: AlertState.Calm },
  { cue: 'world.antennaHum', position: MAST_POS, volume: 0.55, minAlert: AlertState.Calm },
  { cue: 'world.alarm', position: ALARM_POS, volume: 0.6, minAlert: AlertState.Alerted },
];

// ---------------------------------------------------------------------------
// Internal voice bookkeeping
// ---------------------------------------------------------------------------

/** A pooled positional signal chain: gain -> air-absorption filter -> panner. */
interface SpatialChain {
  readonly panner: PannerNode;
  readonly filter: BiquadFilterNode;
  readonly gain: GainNode;
}

interface Voice {
  readonly source: AudioBufferSourceNode;
  /** For a 2D voice this is the pooled gain; for a 3D voice, the chain's gain. */
  readonly gain: GainNode;
  chain: SpatialChain | null;
  readonly cue: CueName;
  readonly priority: number;
  /** Context time the source was scheduled to begin. */
  readonly startTime: number;
  /** Context time after which the voice can be reaped. Infinity while looping. */
  endTime: number;
  readonly loop: boolean;
  released: boolean;
}

interface PlayOptions {
  readonly position?: { readonly x: number; readonly y: number; readonly z: number } | null;
  readonly volume: number;
  readonly pitch: number;
  /** Extra scheduling delay in seconds, on top of any physical travel time. */
  readonly delay: number;
  readonly bus: 'sfx' | 'voice' | 'ambience';
  readonly loop: boolean;
  /** Overrides the profile priority; used to protect the report. */
  readonly priority?: number;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class AudioEngine implements IAudio, System {
  readonly name = 'audio';

  private readonly game: GameContext;
  private readonly rng = new Rng(0x41d0_5e11);

  private ac: AudioContext | null = null;
  private bank: CueBank | null = null;
  private music: MusicBed | null = null;

  private failed = false;
  private warned = false;
  private loaded = false;
  private loading: Promise<void> | null = null;

  /** Wall-clock milliseconds the cue bake took. Reported by main.ts. */
  private _synthesisMillis = 0;
  private _synthesisBuffers = 0;

  // -- graph ---------------------------------------------------------------
  private master!: GainNode;
  private limiter!: DynamicsCompressorNode;
  private busSfx!: GainNode;
  private busVoice!: GainNode;
  private busAmbience!: GainNode;
  private busMusic!: GainNode;
  /** The tinnitus bus — deliberately outside the duck so it cuts through. */
  private busEars!: GainNode;
  private muffleSfx!: BiquadFilterNode;
  private muffleVoice!: BiquadFilterNode;
  private muffleAmbience!: BiquadFilterNode;
  private muffleMusic!: BiquadFilterNode;
  private duckSfx!: GainNode;
  private duckVoice!: GainNode;
  private duckAmbience!: GainNode;
  private duckMusic!: GainNode;

  // -- state ---------------------------------------------------------------
  private readonly voices: Voice[] = [];
  private readonly chainPool: SpatialChain[] = [];
  private readonly gainPool: GainNode[] = [];
  private readonly loops = new Map<CueName, Voice>();
  private readonly maxVoices = BUDGETS.audioVoices;

  private listenerX = 0;
  private listenerY = 0;
  private listenerZ = 0;

  private externalOcclusion = 0;
  private scopedOcclusion = 0;
  private pauseDuck = 0;
  private occlusion = 0;
  private deafness = 0;
  private deafnessTarget = 0;

  private alert: AlertState = AlertState.Calm;
  private musicRequest = 0;
  private tinnitusVoice: Voice | null = null;

  private gustTimer = 9;
  private chatterTimer = 7;
  private heartbeatOn = false;
  /**
   * Set by `enemy.calledOut` immediately before the AI plays its vocal cue, so
   * each combatant keeps the same throat every time they open their mouth.
   */
  private pendingVoiceId: number | null = null;

  private readonly unsubscribe: (() => void)[] = [];

  constructor(game: GameContext) {
    this.game = game;
    this.subscribe();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  get ready(): boolean {
    // A failed engine reports ready so callers stop trying to wake it.
    return this.failed || (this.loaded && this.ac?.state === 'running');
  }

  get synthesisMillis(): number {
    return this._synthesisMillis;
  }

  get synthesisBuffers(): number {
    return this._synthesisBuffers;
  }

  /** Live voice count — useful for the debug overlay. */
  get activeVoices(): number {
    return this.voices.length;
  }

  /**
   * Create the context and bake every cue. Safe to call once; concurrent calls
   * share the same promise. Never rejects — audio failure is not fatal.
   */
  async load(onProgress?: (fraction: number, label: string) => void): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = this.runLoad(onProgress);
    return this.loading;
  }

  private async runLoad(onProgress?: (fraction: number, label: string) => void): Promise<void> {
    if (this.failed || this.loaded) return;
    try {
      if (!canSynthesise()) {
        this.fail('OfflineAudioContext is unavailable');
        return;
      }
      const ac = createContext();
      if (!ac) {
        this.fail('AudioContext could not be created');
        return;
      }
      this.ac = ac;
      this.buildGraph(ac);

      const result = await synthesiseCues(ac.sampleRate, onProgress);
      this.bank = result.bank;
      this._synthesisMillis = result.millis;
      this._synthesisBuffers = result.buffers;

      this.music = new MusicBed(ac, this.busMusic, 0x2b_1f_09_c3);
      this.loaded = true;
      this.applyVolumes(0);
    } catch (err) {
      this.fail('synthesis failed', err);
    }
  }

  /** Resume the context from a user gesture. Idempotent and never throws. */
  async unlock(): Promise<void> {
    if (this.failed) return;
    if (!this.loading) await this.load();
    const ac = this.ac;
    if (!ac) return;
    try {
      if (ac.state !== 'running') await ac.resume();
      if (ac.state === 'running') {
        this.music?.start();
        this.refreshAmbience();
      }
    } catch (err) {
      this.fail('AudioContext could not be resumed', err);
    }
  }

  private fail(reason: string, err?: unknown): void {
    this.failed = true;
    this.loaded = false;
    if (!this.warned) {
      this.warned = true;
      // Exactly one warning, by contract.
      console.warn(`[audio] disabled — ${reason}`, err ?? '');
    }
    try {
      this.music?.dispose();
      this.ac?.close();
    } catch {
      /* nothing left to salvage */
    }
    this.music = null;
    this.ac = null;
    this.bank = null;
  }

  private get live(): boolean {
    return !this.failed && this.loaded && this.ac !== null && this.bank !== null;
  }

  // -------------------------------------------------------------------------
  // Graph
  // -------------------------------------------------------------------------

  private buildGraph(ac: AudioContext): void {
    // A true limiter at the end so the rifle can be genuinely loud without
    // flattening everything behind it.
    this.limiter = ac.createDynamicsCompressor();
    this.limiter.threshold.value = -4;
    this.limiter.knee.value = 2;
    this.limiter.ratio.value = 20;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.16;
    this.limiter.connect(ac.destination);

    this.master = ac.createGain();
    this.master.gain.value = this.game.settings.masterVolume;
    this.master.connect(this.limiter);

    const makeBus = (
      compress: boolean,
      trim: number,
    ): { bus: GainNode; muffle: BiquadFilterNode; duck: GainNode } => {
      const duck = ac.createGain();
      duck.gain.value = 1;
      duck.connect(this.master);

      const muffle = ac.createBiquadFilter();
      muffle.type = 'lowpass';
      muffle.frequency.value = 22050;
      muffle.Q.value = 0.7;
      muffle.connect(duck);

      let head: AudioNode = muffle;
      if (compress) {
        const comp = ac.createDynamicsCompressor();
        comp.threshold.value = -18;
        comp.knee.value = 12;
        comp.ratio.value = 3.2;
        comp.attack.value = 0.004;
        comp.release.value = 0.22;
        comp.connect(muffle);
        head = comp;
      }

      const bus = ac.createGain();
      bus.gain.value = trim;
      bus.connect(head);
      return { bus, muffle, duck };
    };

    const sfx = makeBus(true, 0.9);
    this.busSfx = sfx.bus;
    this.muffleSfx = sfx.muffle;
    this.duckSfx = sfx.duck;

    const voice = makeBus(true, 0.95);
    this.busVoice = voice.bus;
    this.muffleVoice = voice.muffle;
    this.duckVoice = voice.duck;

    const ambience = makeBus(false, 0.7);
    this.busAmbience = ambience.bus;
    this.muffleAmbience = ambience.muffle;
    this.duckAmbience = ambience.duck;

    const music = makeBus(false, AUDIO.musicTrim);
    this.busMusic = music.bus;
    this.muffleMusic = music.muffle;
    this.duckMusic = music.duck;

    // Straight to master: the ringing in the player's ears is the one thing
    // the ducking does not touch.
    this.busEars = ac.createGain();
    this.busEars.gain.value = 0;
    this.busEars.connect(this.master);
  }

  private busNode(bus: PlayOptions['bus']): GainNode {
    if (bus === 'voice') return this.busVoice;
    if (bus === 'ambience') return this.busAmbience;
    return this.busSfx;
  }

  // -------------------------------------------------------------------------
  // IAudio
  // -------------------------------------------------------------------------

  play(cue: string, volume = 1, pitch = 1): void {
    this.emit(cue, { volume, pitch, delay: 0, bus: this.busFor(cue), loop: this.isLoop(cue) });
  }

  playAt(cue: string, position: THREE.Vector3, volume = 1, pitch = 1): void {
    this.emit(cue, {
      position,
      volume,
      pitch,
      delay: 0,
      bus: this.busFor(cue),
      loop: this.isLoop(cue),
    });
  }

  playDelayedAt(cue: string, position: THREE.Vector3, volume = 1, pitch = 1): void {
    const distance = this.distanceTo(position);
    const delay = clamp(distance / CARTRIDGE.speedOfSound, 0, AUDIO.maxDelaySeconds);
    this.emit(cue, {
      position,
      volume,
      pitch,
      delay,
      bus: this.busFor(cue),
      loop: this.isLoop(cue),
    });
  }

  setListener(position: THREE.Vector3, forward: THREE.Vector3, up: THREE.Vector3): void {
    this.listenerX = position.x;
    this.listenerY = position.y;
    this.listenerZ = position.z;
    const ac = this.ac;
    if (!ac || this.failed) return;
    const l = ac.listener;
    const t = ac.currentTime;
    if (l.positionX) {
      l.positionX.setValueAtTime(position.x, t);
      l.positionY.setValueAtTime(position.y, t);
      l.positionZ.setValueAtTime(position.z, t);
      l.forwardX.setValueAtTime(forward.x, t);
      l.forwardY.setValueAtTime(forward.y, t);
      l.forwardZ.setValueAtTime(forward.z, t);
      l.upX.setValueAtTime(up.x, t);
      l.upY.setValueAtTime(up.y, t);
      l.upZ.setValueAtTime(up.z, t);
    } else {
      // Older implementations. Deprecated but harmless.
      l.setPosition(position.x, position.y, position.z);
      l.setOrientation(forward.x, forward.y, forward.z, up.x, up.y, up.z);
    }
  }

  /**
   * 0..1 — how muffled the world is. Combined with the internal scoped and
   * post-shot terms rather than replacing them, so a caller pushing 0 every
   * frame cannot cancel the tinnitus duck.
   */
  setOcclusion(amount: number): void {
    this.externalOcclusion = clamp01(amount);
  }

  setAlertLevel(level: AlertState): void {
    if (level === this.alert) return;
    this.alert = level;
    this.refreshAmbience();
  }

  setMusicIntensity(intensity: number): void {
    this.musicRequest = clamp01(intensity);
  }

  reset(): void {
    this.stopAllVoices();
    this.externalOcclusion = 0;
    this.scopedOcclusion = 0;
    this.pauseDuck = 0;
    this.occlusion = 0;
    this.deafness = 0;
    this.deafnessTarget = 0;
    this.alert = AlertState.Calm;
    this.musicRequest = 0;
    this.heartbeatOn = false;
    this.pendingVoiceId = null;
    this.gustTimer = 9;
    this.chatterTimer = 7;
    this.music?.setIntensity(0);
    if (this.ac?.state === 'running') this.refreshAmbience();
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  /** Presentation only. Never called from the fixed step. */
  frameUpdate(dt: number): void {
    if (!this.live) return;
    const ac = this.ac!;
    if (ac.state !== 'running') return;

    this.reap(ac.currentTime);

    // Occlusion: the loudest of everything that wants the world quieter.
    const target = Math.max(this.externalOcclusion, this.scopedOcclusion, this.pauseDuck);
    this.occlusion = damp(this.occlusion, target, AUDIO.occlusionHalfLife, dt);
    this.deafness = damp(this.deafness, this.deafnessTarget, AUDIO.deafnessHalfLife, dt);
    if (this.deafness < 0.004) this.deafness = 0;

    const muffle = clamp01(Math.max(this.occlusion, this.deafness * 0.92));
    // Logarithmic sweep — a linear cutoff sweep sounds like a filter, not a wall.
    const cutoff = 22050 * Math.pow(AUDIO.occludedCutoffHz / 22050, muffle);
    const duck = lerp(1, AUDIO.occludedDuck, this.occlusion) * lerp(1, AUDIO.deafenedDuck, this.deafness);

    const now = ac.currentTime;
    const glide = 0.03;
    for (const filter of [this.muffleSfx, this.muffleVoice, this.muffleAmbience]) {
      filter.frequency.setTargetAtTime(cutoff, now, glide);
    }
    // Music is filtered less — it is the layer that survives the deafness.
    this.muffleMusic.frequency.setTargetAtTime(lerp(22050, 2400, muffle), now, glide);
    this.duckSfx.gain.setTargetAtTime(duck, now, glide);
    this.duckVoice.gain.setTargetAtTime(duck * lerp(1, 0.7, this.occlusion), now, glide);
    this.duckAmbience.gain.setTargetAtTime(duck, now, glide);
    this.duckMusic.gain.setTargetAtTime(lerp(1, 0.72, this.deafness), now, glide);
    this.busEars.gain.setTargetAtTime(this.deafness * 0.32, now, 0.04);

    this.applyVolumes(glide);

    // Music intensity is the greater of what the mission asked for and what the
    // compound's posture implies.
    const musicTarget = Math.max(this.musicRequest, ALERT_MUSIC[this.alert]);
    this.music?.setIntensity(musicTarget);
    this.music?.frameUpdate(dt);

    this.updateAmbientEvents(dt);
  }

  /** Gusts and distant chatter — the things that make the place feel occupied. */
  private updateAmbientEvents(dt: number): void {
    this.gustTimer -= dt;
    if (this.gustTimer <= 0) {
      this.gustTimer = AUDIO.gustInterval * this.rng.range(0.55, 1.6);
      this.emit('world.windGust', {
        volume: this.rng.range(0.4, 0.9),
        pitch: this.rng.range(0.88, 1.14),
        delay: 0,
        bus: 'ambience',
        loop: false,
      });
    }

    if (this.alert >= AlertState.Alerted) {
      this.chatterTimer -= dt;
      if (this.chatterTimer <= 0) {
        const urgency = this.alert >= AlertState.Engaged ? 1 : 0.5;
        this.chatterTimer = AUDIO.chatterInterval * this.rng.range(0.5, 1.4) * (1.4 - urgency * 0.5);
        // Somewhere inside the wall, out of sight. Deliberately not a real guard.
        const x = lerp(COMPOUND.minX, COMPOUND.maxX, this.rng.next());
        const z = lerp(COMPOUND.minZ, COMPOUND.maxZ, this.rng.next());
        const cue: CueName = this.rng.chance(urgency * 0.5) ? 'voice.alert' : 'voice.searching';
        this.pendingVoiceId = this.rng.int(1000, 9999);
        this.emit(cue, {
          position: { x, y: 1.6, z },
          volume: 0.55,
          pitch: this.rng.range(0.94, 1.07),
          delay: 0,
          bus: 'voice',
          loop: false,
        });
      }
    } else {
      this.chatterTimer = AUDIO.chatterInterval;
    }
  }

  private applyVolumes(glide: number): void {
    const ac = this.ac;
    if (!ac) return;
    const s = this.game.settings;
    const now = ac.currentTime;
    if (glide <= 0) {
      this.master.gain.value = clamp01(s.masterVolume);
      this.busSfx.gain.value = clamp01(s.sfxVolume) * 0.9;
      this.busVoice.gain.value = clamp01(s.sfxVolume) * 0.95;
      this.busAmbience.gain.value = clamp01(s.sfxVolume) * 0.7;
      this.busMusic.gain.value = clamp01(s.musicVolume) * AUDIO.musicTrim;
      return;
    }
    this.master.gain.setTargetAtTime(clamp01(s.masterVolume), now, glide);
    this.busSfx.gain.setTargetAtTime(clamp01(s.sfxVolume) * 0.9, now, glide);
    this.busVoice.gain.setTargetAtTime(clamp01(s.sfxVolume) * 0.95, now, glide);
    this.busAmbience.gain.setTargetAtTime(clamp01(s.sfxVolume) * 0.7, now, glide);
    this.busMusic.gain.setTargetAtTime(clamp01(s.musicVolume) * AUDIO.musicTrim, now, glide);
  }

  // -------------------------------------------------------------------------
  // Playback core
  // -------------------------------------------------------------------------

  private isLoop(cue: string): boolean {
    return (LOOPING_CUES as readonly string[]).includes(cue);
  }

  private busFor(cue: string): PlayOptions['bus'] {
    if (cue.startsWith('voice.') || cue === 'enemy.death') return 'voice';
    if (cue.startsWith('world.') && this.isLoop(cue)) return 'ambience';
    return 'sfx';
  }

  private distanceTo(p: { x: number; y: number; z: number }): number {
    const dx = p.x - this.listenerX;
    const dy = p.y - this.listenerY;
    const dz = p.z - this.listenerZ;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** Central play path. Every public entry point funnels through here. */
  private emit(cue: string, opts: PlayOptions): void {
    if (!this.live) return;
    const ac = this.ac!;
    if (ac.state !== 'running') return;
    const name = cue as CueName;
    const variants = this.bank!.get(name);
    if (!variants || variants.length === 0) return;
    if (opts.volume <= 0.0005) return;

    // Every vocal gesture routes through here, so this is the one place that
    // can give a combatant a consistent throat. voicePitchFor() consumes the id
    // parked by `enemy.calledOut`; with no id pending it returns a mild random
    // spread, which is what the ambient off-screen chatter wants.
    if (name.startsWith('voice.')) {
      opts = { ...opts, pitch: this.voicePitchFor() };
    }

    try {
      // One instance per looping cue; asking again is a no-op.
      if (opts.loop && this.loops.has(name)) return;

      const profile = resolveProfile(name);
      const priority = opts.priority ?? profile.priority;
      if (!opts.loop && !this.acquireSlot(priority)) return;

      const buffer =
        variants.length === 1 ? variants[0] : variants[this.rng.int(0, variants.length - 1)];

      const source = ac.createBufferSource();
      source.buffer = buffer;
      source.loop = opts.loop;
      source.playbackRate.value = clamp(opts.pitch, 0.25, 4);

      const when = ac.currentTime + Math.max(0, opts.delay) + 0.005;
      const bus = this.busNode(opts.bus);

      let gain: GainNode;
      let chain: SpatialChain | null = null;
      if (opts.position) {
        chain = this.acquireChain(bus);
        this.configureChain(chain, opts.position, profile, when);
        gain = chain.gain;
      } else {
        gain = this.acquireGain(bus);
      }
      gain.gain.cancelScheduledValues(0);
      gain.gain.setValueAtTime(clamp(opts.volume, 0, 4), when > 0 ? 0 : 0);
      source.connect(gain);
      source.start(when);

      const duration = opts.loop
        ? Number.POSITIVE_INFINITY
        : when + buffer.duration / source.playbackRate.value + 0.05;

      const voice: Voice = {
        source,
        gain,
        chain,
        cue: name,
        priority,
        startTime: when,
        endTime: duration,
        loop: opts.loop,
        released: false,
      };
      this.voices.push(voice);
      if (opts.loop) this.loops.set(name, voice);
      source.onended = (): void => this.release(voice);
    } catch (err) {
      this.fail('playback failed', err);
    }
  }

  /**
   * Distance attenuation is the panner's job; air absorption is ours. The
   * cutoff falls logarithmically from full bandwidth at the reference distance
   * to `distanceCutoffHz` at the profile's maximum.
   */
  private configureChain(
    chain: SpatialChain,
    position: { x: number; y: number; z: number },
    profile: ReturnType<typeof resolveProfile>,
    when: number,
  ): void {
    const { panner, filter } = chain;
    panner.refDistance = profile.refDistance;
    panner.maxDistance = profile.maxDistance;
    panner.rolloffFactor = profile.rolloff;
    if (panner.positionX) {
      panner.positionX.setValueAtTime(position.x, when);
      panner.positionY.setValueAtTime(position.y, when);
      panner.positionZ.setValueAtTime(position.z, when);
    } else {
      panner.setPosition(position.x, position.y, position.z);
    }

    const distance = this.distanceTo(position);
    const span = Math.max(1, profile.maxDistance - profile.refDistance);
    const t = clamp01((distance - profile.refDistance) / span);
    const cutoff = 22050 * Math.pow(profile.distanceCutoffHz / 22050, Math.pow(t, 0.62));
    filter.frequency.cancelScheduledValues(0);
    filter.frequency.setValueAtTime(clamp(cutoff, 120, 22050), 0);
  }

  private acquireChain(bus: GainNode): SpatialChain {
    const pooled = this.chainPool.pop();
    if (pooled) {
      pooled.panner.connect(bus);
      return pooled;
    }
    const ac = this.ac!;
    const gain = ac.createGain();
    const filter = ac.createBiquadFilter();
    filter.type = 'lowpass';
    filter.Q.value = 0.6;
    const panner = ac.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.coneInnerAngle = 360;
    gain.connect(filter);
    filter.connect(panner);
    panner.connect(bus);
    return { panner, filter, gain };
  }

  private acquireGain(bus: GainNode): GainNode {
    const pooled = this.gainPool.pop();
    if (pooled) {
      pooled.connect(bus);
      return pooled;
    }
    const gain = this.ac!.createGain();
    gain.connect(bus);
    return gain;
  }

  /**
   * Voice stealing: lowest priority first, oldest as the tie-break. A voice is
   * never stolen for something less important than itself, which is the rule
   * that stops a burst of footsteps from cutting the rifle off.
   */
  private acquireSlot(priority: number): boolean {
    if (this.voices.length < this.maxVoices) return true;
    let worst = -1;
    let worstPriority = Number.POSITIVE_INFINITY;
    let worstStart = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (v.loop || v.released) continue;
      if (v.priority < worstPriority || (v.priority === worstPriority && v.startTime < worstStart)) {
        worst = i;
        worstPriority = v.priority;
        worstStart = v.startTime;
      }
    }
    if (worst < 0 || worstPriority > priority) return false;
    this.kill(this.voices[worst]);
    return true;
  }

  private kill(voice: Voice): void {
    if (voice.released) return;
    try {
      // Short fade so a stolen voice does not click on its way out.
      const ac = this.ac;
      if (ac) {
        const now = ac.currentTime;
        voice.gain.gain.cancelScheduledValues(now);
        voice.gain.gain.setValueAtTime(voice.gain.gain.value, now);
        voice.gain.gain.linearRampToValueAtTime(0, now + 0.012);
        voice.source.stop(now + 0.02);
      } else {
        voice.source.stop();
      }
    } catch {
      /* already stopped */
    }
    this.release(voice);
  }

  private release(voice: Voice): void {
    if (voice.released) return;
    voice.released = true;
    const index = this.voices.indexOf(voice);
    if (index >= 0) this.voices.splice(index, 1);
    if (voice.loop && this.loops.get(voice.cue) === voice) this.loops.delete(voice.cue);
    if (this.tinnitusVoice === voice) this.tinnitusVoice = null;

    try {
      voice.source.onended = null;
      voice.source.disconnect();
    } catch {
      /* already torn down */
    }
    if (voice.chain) {
      voice.chain.panner.disconnect();
      this.chainPool.push(voice.chain);
      voice.chain = null;
    } else {
      voice.gain.disconnect();
      this.gainPool.push(voice.gain);
    }
  }

  /** Safety net for engines that do not fire `onended` promptly. */
  private reap(now: number): void {
    for (let i = this.voices.length - 1; i >= 0; i--) {
      const v = this.voices[i];
      if (!v.loop && now > v.endTime + 0.25) this.release(v);
    }
  }

  private stopAllVoices(): void {
    for (let i = this.voices.length - 1; i >= 0; i--) this.kill(this.voices[i]);
    this.voices.length = 0;
    this.loops.clear();
    this.tinnitusVoice = null;
  }

  /** Stop a looping cue. Non-looping cues are left to finish. */
  stopCue(cue: string): void {
    const voice = this.loops.get(cue as CueName);
    if (voice) this.kill(voice);
  }

  // -------------------------------------------------------------------------
  // Ambience
  // -------------------------------------------------------------------------

  private refreshAmbience(): void {
    if (!this.live || this.ac?.state !== 'running') return;
    for (const bed of AMBIENCE) {
      const wanted = this.alert >= bed.minAlert;
      const running = this.loops.has(bed.cue);
      if (wanted && !running) {
        this.emit(bed.cue, {
          position: bed.position
            ? { x: bed.position[0], y: bed.position[1], z: bed.position[2] }
            : null,
          volume: bed.volume,
          pitch: 1,
          delay: 0,
          bus: 'ambience',
          loop: true,
        });
      } else if (!wanted && running) {
        this.stopCue(bed.cue);
      }
    }
  }

  // -------------------------------------------------------------------------
  // The moment after firing
  // -------------------------------------------------------------------------

  /**
   * Loud report -> a ringing sine on a bus nothing can duck, a heavy low-pass
   * and a large duck over everything else, recovering over about a second.
   */
  private triggerTinnitus(strength: number): void {
    if (!this.live) return;
    this.deafnessTarget = clamp01(strength);
    this.deafness = Math.max(this.deafness, this.deafnessTarget);
    // Release the deafness immediately; the damping in frameUpdate does the
    // recovery curve, so this is a decay from full, not a sustain.
    this.deafnessTarget = 0;

    if (this.tinnitusVoice) this.kill(this.tinnitusVoice);
    const before = this.voices.length;
    this.emit('player.tinnitus', {
      volume: strength,
      pitch: this.rng.range(0.97, 1.04),
      delay: 0,
      bus: 'sfx',
      loop: true,
      priority: 10,
    });
    if (this.voices.length > before) {
      const voice = this.voices[this.voices.length - 1];
      this.tinnitusVoice = voice;
      // Route it around the duck and give it its own decay.
      try {
        voice.gain.disconnect();
        voice.gain.connect(this.busEars);
        const ac = this.ac!;
        const now = ac.currentTime;
        voice.gain.gain.cancelScheduledValues(now);
        voice.gain.gain.setValueAtTime(0, now);
        voice.gain.gain.linearRampToValueAtTime(strength, now + 0.008);
        voice.gain.gain.linearRampToValueAtTime(strength * 0.34, now + AUDIO.tinnitusSeconds * 0.35);
        voice.gain.gain.linearRampToValueAtTime(strength * 0.08, now + AUDIO.tinnitusSeconds * 0.7);
        voice.gain.gain.linearRampToValueAtTime(0, now + AUDIO.tinnitusSeconds);
        voice.source.stop(now + AUDIO.tinnitusSeconds + 0.02);
        voice.endTime = now + AUDIO.tinnitusSeconds + 0.05;
      } catch {
        /* if the reroute fails the ring simply plays on the sfx bus */
      }
    }
  }

  // -------------------------------------------------------------------------
  // Event wiring. Systems that already call us directly (the rifle's bolt, the
  // AI's callouts) are deliberately NOT duplicated here.
  // -------------------------------------------------------------------------

  private subscribe(): void {
    const bus = this.game.bus;
    const on = <K extends Parameters<typeof bus.on>[0]>(
      name: K,
      handler: Parameters<typeof bus.on<K>>[1],
    ): void => {
      this.unsubscribe.push(bus.on(name, handler));
    };

    // -- firing --------------------------------------------------------------
    on('shot.fired', (e) => {
      if (!e.fromPlayer) return;
      // The rifle plays its own report; what we own is the consequence.
      this.triggerTinnitus(e.suppressed ? RIFLE.suppressedLoudness * 1.4 : 0.95);
    });

    on('bullet.impact', (hit) => {
      const lethal = hit.zone !== undefined && HIT_ZONES[hit.zone as HitZone]?.lethal === true;
      const cue: CueName =
        hit.surface === Surface.Flesh
          ? lethal
            ? 'impact.fleshLethal'
            : 'impact.flesh'
          : IMPACT_CUE[hit.surface];
      const energy = clamp01(hit.energy / 4200);
      const volume = lerp(0.45, 1, energy);
      const pitch = this.rng.range(0.94, 1.07);
      const distance = this.distanceTo(hit.point);

      if (distance > AUDIO.distantImpactMetres) {
        // The signature of range: the report, then a long pause, then this.
        this.playDelayedAt(cue, hit.point, volume * 0.5, pitch);
        this.playDelayedAt('impact.distant', hit.point, volume, pitch * 0.96);
      } else {
        this.playAt(cue, hit.point, volume, pitch);
      }
    });

    on('bullet.crack', (e) => {
      const closeness = clamp01(1 - e.distance / Math.max(1, CRACK_RADIUS));
      if (closeness <= 0.02) return;
      this.emit('ballistic.crack', {
        position: e.point,
        volume: lerp(0.35, 1, closeness * closeness),
        // Closest approach reads as a higher, tighter zip.
        pitch: lerp(0.88, 1.14, closeness),
        delay: 0,
        bus: 'sfx',
        loop: false,
      });
      if (!e.fromPlayer && closeness > 0.35) {
        this.playAt('enemy.impactNear', e.point, closeness * 0.6, this.rng.range(0.95, 1.06));
      }
    });

    // -- the player ----------------------------------------------------------
    on('player.footstep', (e) => {
      const cue = FOOT_CUE[e.surface];
      const effort = clamp01(e.speed / 4.6);
      this.emit(cue, {
        position: e.position,
        volume: lerp(0.4, 1, effort),
        pitch: this.rng.range(0.9, 1.12),
        delay: 0,
        bus: 'sfx',
        loop: false,
      });
    });

    on('player.landed', (e) => {
      const severity = clamp01(e.impact / 12);
      this.emit(FOOT_CUE[e.surface], {
        position: e.position,
        volume: lerp(0.7, 1.3, severity),
        pitch: lerp(0.95, 0.76, severity),
        delay: 0,
        bus: 'sfx',
        loop: false,
      });
      this.play('gear.shift', lerp(0.4, 0.9, severity), this.rng.range(0.92, 1.08));
    });

    on('player.stanceChanged', (e) => {
      if (e.to === Stance.Prone) this.play('gear.proneDown', 0.9);
      else if (e.from === Stance.Prone) this.play('gear.proneUp', 0.8);
      else this.play('gear.crouch', 0.75, this.rng.range(0.94, 1.06));
    });

    on('player.damaged', (e) => {
      const heavy = e.amount >= 22;
      this.play(heavy ? 'player.hitHeavy' : 'player.hit', 1, this.rng.range(0.96, 1.05));
      // A hit knocks the world back for a moment too, just far less than a shot.
      this.deafness = Math.max(this.deafness, heavy ? 0.5 : 0.24);
      this.updateHeartbeat(e.remaining);
    });

    on('player.healthRegenerating', (e) => this.updateHeartbeat(e.remaining));
    on('player.killed', () => {
      this.stopCue('player.heartbeat');
      this.heartbeatOn = false;
      this.play('player.death', 1);
      this.externalOcclusion = 1;
    });

    // -- enemies -------------------------------------------------------------
    on('enemy.calledOut', (e) => {
      // Consumed by the very next voice.* cue, which the AI plays synchronously
      // on the line after this event is emitted.
      this.pendingVoiceId = e.enemyId;
    });

    on('enemy.killed', (e) => {
      // The body arrives after the man does.
      this.emit('enemy.bodyFall', {
        position: e.position,
        volume: 0.9,
        pitch: this.rng.range(0.93, 1.07),
        delay: 0.42 + this.rng.range(0, 0.16),
        bus: 'sfx',
        loop: false,
      });
    });

    on('alert.changed', (e) => this.setAlertLevel(e.to));

    // -- perception ----------------------------------------------------------
    on('noise.emitted', (e) => {
      // Destruction is the only noise class with no other owner.
      if (e.kind !== NoiseKind.Destruction) return;
      this.playAt('world.debris', e.position, clamp01(e.intensity) * 0.7);
    });

    // -- recon ---------------------------------------------------------------
    on('recon.binocularsToggled', (e) =>
      this.play(e.active ? 'optic.binocularsUp' : 'optic.binocularsDown', 0.7),
    );
    on('recon.rangeTaken', () => this.play('optic.rangefinder', 0.6));
    on('recon.markAdded', () => {
      this.play('optic.mark', 0.6);
      this.play('ui.markConfirm', 0.5);
    });

    // -- weapon --------------------------------------------------------------
    on('weapon.adsChanged', (e) => {
      // Scoped in, the world recedes — this is a deliberate perceptual choice,
      // not a bug: the player trades hearing for magnification.
      this.scopedOcclusion = e.scoped ? AUDIO.scopedOcclusion : 0;
    });

    // -- mission / UI --------------------------------------------------------
    on('mission.objectiveChanged', (e) => {
      if (e.status === ObjectiveStatus.Complete) this.play('ui.objectiveComplete', 0.8);
      else if (e.status === ObjectiveStatus.Active) this.play('ui.objectiveUpdate', 0.7);
    });
    on('mission.stateChanged', (e) => {
      if (e.to === MissionState.Success) this.play('ui.missionSuccess', 0.9);
      else if (e.to === MissionState.Failure) this.play('ui.missionFailure', 0.9);
    });
    on('mission.radio', () => {
      this.play('ui.radioBeep', 0.5);
      this.emit('voice.radio', {
        volume: 0.45,
        pitch: this.rng.range(0.97, 1.04),
        delay: 0.12,
        bus: 'voice',
        loop: false,
      });
    });
    on('mission.restart', () => this.reset());
    on('ui.pauseToggled', (e) => {
      this.pauseDuck = e.paused ? 0.75 : 0;
    });

    // -- world ---------------------------------------------------------------
    on('world.explosion', (e) => {
      this.playAt('world.explosion', e.position, clamp01(e.power));
      this.emit('world.debris', {
        position: e.position,
        volume: 0.7,
        pitch: this.rng.range(0.9, 1.1),
        delay: 0.35,
        bus: 'sfx',
        loop: false,
      });
      this.triggerTinnitus(clamp01(e.power) * 0.7);
    });

    on('world.propDestroyed', (e) => {
      if (e.id.includes('generator')) {
        this.stopCue('world.generator');
        this.playAt('world.generatorDie', e.position, 1);
      } else if (e.surface === Surface.Glass) {
        this.playAt('world.glassFall', e.position, 0.9);
      } else {
        this.playAt('world.debris', e.position, 0.8, this.rng.range(0.9, 1.1));
      }
    });

    // -- settings ------------------------------------------------------------
    on('settings.changed', () => this.applyVolumes(0.05));
  }

  private updateHeartbeat(remaining: number): void {
    const wanted = remaining > 0 && remaining < 34;
    if (wanted === this.heartbeatOn) return;
    this.heartbeatOn = wanted;
    if (wanted) {
      this.emit('player.heartbeat', {
        volume: 0.6,
        pitch: 1.1,
        delay: 0,
        bus: 'sfx',
        loop: true,
        priority: 9,
      });
    } else {
      this.stopCue('player.heartbeat');
    }
  }

  /**
   * Which throat speaks next. Combatants keep their voice: the AI emits
   * `enemy.calledOut` immediately before playing the cue, so the id is still
   * sitting here when the cue arrives.
   */
  private voicePitchFor(): number {
    const id = this.pendingVoiceId;
    this.pendingVoiceId = null;
    if (id === null) return this.rng.range(0.92, 1.09);
    // Deterministic per combatant, spread across just over a musical third.
    const h = (Math.imul(id + 1, 0x9e37_79b1) >>> 16) / 65536;
    return 0.9 + h * 0.24;
  }

  // -------------------------------------------------------------------------
  // Teardown
  // -------------------------------------------------------------------------

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.stopAllVoices();
    this.music?.dispose();
    this.music = null;
    for (const chain of this.chainPool) {
      chain.gain.disconnect();
      chain.filter.disconnect();
      chain.panner.disconnect();
    }
    this.chainPool.length = 0;
    for (const gain of this.gainPool) gain.disconnect();
    this.gainPool.length = 0;
    this.bank = null;
    this.loaded = false;
    const ac = this.ac;
    this.ac = null;
    if (ac) void ac.close().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

interface AudioContextCtor {
  new (options?: AudioContextOptions): AudioContext;
}

const createContext = (): AudioContext | null => {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor({ latencyHint: 'interactive' });
  } catch {
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
};

/**
 * Build the audio system. Construction is cheap and synchronous — it only
 * subscribes to the bus. Call `load()` during the loading screen and `unlock()`
 * from the first user gesture.
 */
export const createAudioEngine = (game: GameContext): AudioEngine => new AudioEngine(game);
