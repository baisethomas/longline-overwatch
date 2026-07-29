/**
 * Effects facade — implements IFx.
 *
 * Owns the three pooled subsystems (particles, decals, tracers) and the small
 * amount of state that is genuinely shared between them: the muzzle light and
 * the camera shake. Nothing here allocates on a hot path.
 *
 * It subscribes to the event bus directly rather than requiring callers to
 * invoke it, so the composition root stays thin and no gameplay system has to
 * know that effects exist.
 */
import * as THREE from 'three';

import type { GameContext } from '../core/context';
import type { IFx } from '../core/ports';
import { Surface, type QualitySettings, type System } from '../core/types';
import { CARTRIDGE, RIFLE, SURFACES } from '../core/constants';
import { clamp01, damp } from '../core/units';
import { Rng } from '../core/rng';

import { ParticleSystem, scaleCount } from './particles';
import { DecalSystem } from './decals';
import { TracerSystem, type ProjectilePositionProvider } from './tracers';

/** Muzzle energy of the mission cartridge, joules. Impact energy scales to this. */
const MUZZLE_ENERGY = 0.5 * CARTRIDGE.mass * CARTRIDGE.muzzleVelocity * CARTRIDGE.muzzleVelocity;

/** Peak rotational shake at severity 1, radians. Deliberately small. */
const SHAKE_PEAK = 0.028;
/** Shake oscillation rate, Hz-ish. Sampled from noise, not a sine. */
const SHAKE_RATE = 34;

const MUZZLE_LIGHT_DISTANCE = 26;
const MUZZLE_LIGHT_INTENSITY = 140;
const MUZZLE_LIGHT_SUPPRESSED = 0.22;

const scratchDir = new THREE.Vector3();
const scratchPoint = new THREE.Vector3();
const scratchSun = new THREE.Vector3(0, 1, 0);

export interface FxOptions {
  /** Defaults to ctx.quality. */
  readonly quality?: QualitySettings;
  /** Deterministic cosmetic stream. Defaults to a fork of ctx.fxRng. */
  readonly rng?: Rng;
  /** Set false to skip bus subscriptions (headless tests). */
  readonly subscribe?: boolean;
}

export class FxSystem implements IFx, System {
  readonly name = 'fx';

  /** Add this to the scene. */
  readonly root = new THREE.Group();

  readonly particles: ParticleSystem;
  readonly decals: DecalSystem;
  readonly tracers: TracerSystem;

  /**
   * Current shake as a (pitch, yaw) offset in radians. The player camera adds
   * this; FX never touches the camera itself, so a paused or dead player can
   * never be shaken by a stale impulse.
   */
  readonly shakeOffset = new THREE.Vector2();

  /** 0..1 directional damage flash, and the world-space direction it came from. */
  damageFlash = 0;
  readonly damageDirection = new THREE.Vector3(0, 0, -1);

  private readonly ctx: GameContext;
  private readonly rng: Rng;
  private readonly unsubscribe: (() => void)[] = [];

  private shakeAmplitude = 0;
  private shakeRemaining = 0;
  private shakeSeed = 0;
  private elapsed = 0;

  private readonly muzzleLight: THREE.PointLight;
  private muzzleLightRemaining = 0;
  private muzzleLightPeak = 0;

  private disposed = false;

  constructor(ctx: GameContext, options: FxOptions = {}) {
    this.ctx = ctx;
    this.rng = options.rng ?? ctx.fxRng.fork(0x0f_1e_2d_3c);
    const quality = options.quality ?? ctx.quality;

    this.root.name = 'fx';

    this.particles = new ParticleSystem({ quality, rng: this.rng.fork(0x9a1) });
    this.decals = new DecalSystem({ quality, rng: this.rng.fork(0x9a2) });
    this.tracers = new TracerSystem({});

    this.root.add(this.particles.root, this.decals.root, this.tracers.root);

    this.muzzleLight = new THREE.PointLight(0xffcf8a, 0, MUZZLE_LIGHT_DISTANCE, 2);
    this.muzzleLight.name = 'muzzleFlash';
    this.muzzleLight.castShadow = false;
    this.muzzleLight.visible = false;
    this.root.add(this.muzzleLight);

    if (options.subscribe !== false) this.subscribe();
  }

  // -------------------------------------------------------------------------
  // Bus wiring
  // -------------------------------------------------------------------------

  private subscribe(): void {
    const bus = this.ctx.bus;

    this.unsubscribe.push(
      bus.on('bullet.impact', (hit) => {
        this.spawnImpact(hit.point, hit.normal, hit.surface, hit.energy);
        // A combatant hit adds a restrained mist on top of the surface effect.
        if (hit.enemyId !== undefined) {
          this.spawnBloodHit(hit.point, hit.direction, hit.surface === Surface.Flesh && hit.speed > 400);
        }
      }),
    );

    this.unsubscribe.push(
      bus.on('shot.fired', (shot) => {
        this.spawnMuzzleFlash(shot.origin, shot.direction, shot.suppressed);
        // Only the player's own rifle kicks the camera.
        if (shot.fromPlayer && !this.ctx.settings.reducedMotion) {
          this.shake(shot.suppressed ? 0.22 : 0.42, 0.24);
        }
      }),
    );

    this.unsubscribe.push(
      bus.on('player.damaged', (d) => {
        this.flashDamage(d.fromDirection, clamp01(d.amount / 45));
        this.shake(clamp01(d.amount / 60) * 0.8, 0.34);
      }),
    );

    this.unsubscribe.push(
      bus.on('world.explosion', (e) => {
        const strength = clamp01(e.power);
        this.particles.emitSmoke(e.position, UP, scaleCount(26, strength, 60), 3.4 * (0.6 + strength), 0x2c2620, 0.62);
        this.particles.emitFlash(e.position, UP, 3.2 * (0.5 + strength), 0.22, 2.4 * strength);
        this.particles.emitDebris(e.position, UP, 0x6a5c48, scaleCount(24, strength, 64), strength);
        const listener = this.ctx.player?.eye;
        if (listener) {
          const d = listener.distanceTo(e.position);
          this.shake(clamp01(1 - d / Math.max(e.radius * 6, 1)) * 0.9, 0.6);
        }
      }),
    );

    this.unsubscribe.push(
      bus.on('settings.qualityChanged', () => {
        this.particles.setQuality(this.ctx.quality);
        this.decals.setQuality(this.ctx.quality);
      }),
    );
  }

  // -------------------------------------------------------------------------
  // IFx
  // -------------------------------------------------------------------------

  spawnImpact(point: THREE.Vector3, normal: THREE.Vector3, surface: Surface, energy: number): void {
    if (this.disposed) return;
    const profile = SURFACES[surface];
    if (!profile) return;

    // A round that has bled most of its energy at 700 m must visibly hit
    // softer than one at 150 m. Square-rooted so the falloff reads without the
    // far end becoming invisible.
    const e = Math.sqrt(clamp01(energy / MUZZLE_ENERGY));

    if (profile.dustiness > 0.01) {
      this.particles.emitDustPuff(
        point,
        normal,
        profile.debrisColour,
        scaleCount(10, profile.dustiness * e, 26),
        profile.dustiness * e,
      );
    }

    if (profile.density > 0.3) {
      this.particles.emitDebris(
        point,
        normal,
        profile.debrisColour,
        scaleCount(7, profile.density * e, 18),
        profile.density * e,
      );
    }

    if (profile.sparks) {
      this.particles.emitSparks(point, normal, null, scaleCount(6, profile.brightness * e, 16), profile.brightness * e);
    }

    if (profile.decal) this.decals.spawn(point, normal, surface, e);
  }

  spawnBloodHit(point: THREE.Vector3, direction: THREE.Vector3, lethal: boolean): void {
    if (this.disposed) return;
    // Restrained by design. A brief dark mist, a little larger when lethal.
    this.particles.emitBloodMist(point, direction, lethal ? 9 : 5, lethal ? 0.75 : 0.45);
  }

  spawnMuzzleFlash(point: THREE.Vector3, direction: THREE.Vector3, suppressed: boolean): void {
    if (this.disposed) return;
    const scale = suppressed ? 0.32 : 1;

    this.particles.emitFlash(point, direction, 0.62 * scale, RIFLE.muzzleFlashSeconds * 1.6, 1.6 * scale);
    // Suppressed: far less light, noticeably more smoke.
    this.particles.emitMuzzleSmoke(
      point,
      direction,
      suppressed ? 10 : 6,
      suppressed ? 0.5 : 0.34,
      suppressed ? 0.5 : 0.34,
    );

    this.muzzleLight.position.copy(point);
    this.muzzleLightPeak = MUZZLE_LIGHT_INTENSITY * (suppressed ? MUZZLE_LIGHT_SUPPRESSED : 1);
    this.muzzleLightRemaining = RIFLE.muzzleFlashSeconds;
    this.muzzleLight.intensity = this.muzzleLightPeak;
    this.muzzleLight.visible = true;
  }

  spawnTracer(from: THREE.Vector3, to: THREE.Vector3, intensity: number): void {
    if (this.disposed) return;
    scratchDir.subVectors(to, from);
    const distance = scratchDir.length();
    if (distance < 1e-4) return;
    this.tracers.spawnSegment(from, to, intensity, distance);
  }

  spawnDecal(point: THREE.Vector3, normal: THREE.Vector3, surface: Surface): void {
    if (this.disposed) return;
    this.decals.spawn(point, normal, surface, 1);
  }

  flashDamage(fromDirection: THREE.Vector3, severity: number): void {
    this.damageDirection.copy(fromDirection);
    this.damageFlash = Math.max(this.damageFlash, clamp01(severity));
  }

  shake(severity: number, durationSeconds: number): void {
    if (this.ctx.settings.reducedMotion) severity *= 0.15;
    const amplitude = clamp01(severity);
    // Take the stronger of the two rather than summing, so a burst of small
    // impacts cannot stack into something nauseating.
    if (amplitude >= this.shakeAmplitude) {
      this.shakeAmplitude = amplitude;
      this.shakeRemaining = Math.max(this.shakeRemaining, durationSeconds);
      this.shakeSeed = this.rng.next() * 1000;
    }
  }

  reset(): void {
    this.particles.reset();
    this.decals.reset();
    this.tracers.reset();
    this.shakeAmplitude = 0;
    this.shakeRemaining = 0;
    this.shakeOffset.set(0, 0);
    this.damageFlash = 0;
    this.muzzleLightRemaining = 0;
    this.muzzleLight.visible = false;
    this.muzzleLight.intensity = 0;
    this.elapsed = 0;
  }

  // -------------------------------------------------------------------------
  // System
  // -------------------------------------------------------------------------

  /** Hand the tracer system a way to read live projectile positions. */
  setProjectilePositionProvider(provider: ProjectilePositionProvider | null): void {
    this.tracers.setPositionProvider(provider);
  }

  frameUpdate(dt: number): void {
    if (this.disposed) return;
    this.elapsed += dt;

    const camera = this.ctx.player?.camera;
    const cameraPosition = camera ? camera.position : scratchPoint.set(0, 0, 0);
    const sun = this.ctx.world?.sun;
    if (sun) scratchSun.copy(sun.position).normalize();

    this.particles.frameUpdate(dt, cameraPosition, scratchSun);
    this.tracers.frameUpdate(dt, scratchSun);

    // -- shake: decaying value noise, not a sine ----------------------------
    if (this.shakeRemaining > 0) {
      this.shakeRemaining -= dt;
      const t = clamp01(this.shakeRemaining > 0 ? this.shakeRemaining : 0);
      // Quadratic decay reads as a snap that settles rather than a wobble.
      const envelope = this.shakeAmplitude * t * t;
      const p = this.elapsed * SHAKE_RATE + this.shakeSeed;
      this.shakeOffset.set(
        (noise1(p) * 2 - 1) * envelope * SHAKE_PEAK,
        (noise1(p + 137.13) * 2 - 1) * envelope * SHAKE_PEAK,
      );
      if (this.shakeRemaining <= 0) {
        this.shakeAmplitude = 0;
        this.shakeOffset.set(0, 0);
      }
    } else if (this.shakeOffset.lengthSq() > 0) {
      this.shakeOffset.set(0, 0);
    }

    // -- muzzle light -------------------------------------------------------
    if (this.muzzleLightRemaining > 0) {
      this.muzzleLightRemaining -= dt;
      const k = clamp01(this.muzzleLightRemaining / Math.max(RIFLE.muzzleFlashSeconds, 1e-4));
      this.muzzleLight.intensity = this.muzzleLightPeak * k * k;
      if (this.muzzleLightRemaining <= 0) {
        this.muzzleLight.visible = false;
        this.muzzleLight.intensity = 0;
      }
    }

    // -- damage flash decays fast ------------------------------------------
    if (this.damageFlash > 0) {
      this.damageFlash = damp(this.damageFlash, 0, 0.16, dt);
      if (this.damageFlash < 0.002) this.damageFlash = 0;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.particles.dispose();
    this.decals.dispose();
    this.tracers.dispose();
    this.root.clear();
  }
}

const UP = new THREE.Vector3(0, 1, 0);

/** Cheap deterministic 1-D value noise in [0,1]. Smooth enough for shake. */
function noise1(x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const s = f * f * (3 - 2 * f);
  return hash1(i) * (1 - s) + hash1(i + 1) * s;
}

function hash1(n: number): number {
  let h = Math.imul(n | 0, 0x27d4eb2d);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}

export const createFx = (ctx: GameContext, options?: FxOptions): FxSystem =>
  new FxSystem(ctx, options);
