/**
 * ============================================================================
 * PARTICLES — one GPU-driven system for the whole game
 * ============================================================================
 *
 * There is exactly ONE simulation here and it runs in the VERTEX SHADER. The
 * CPU never integrates a particle: it writes the initial conditions of a new
 * spawn into a ring buffer of per-instance attributes and then forgets about
 * it. Everything after that — drag, gravity, wind shear, bounce, growth,
 * rotation, velocity stretch, fade — is a closed-form function of
 * `uTime - birth`. That is what lets 3600 live particles cost three draw calls
 * and effectively no CPU time.
 *
 * The pools are split only by BLEND MODE, because blend mode is pipeline state
 * and cannot be a per-instance attribute:
 *
 *   alpha pool      dust, debris chips, smoke, muzzle smoke, blood mist
 *   additive pool   sparks, muzzle flash cards
 *   mote pool       ambient dust motes (additive, and simulated by wrapping
 *                   around the camera rather than by ageing)
 *
 * SOFT PARTICLES
 *   Dust that intersects the ground with a hard straight edge instantly reads
 *   as a flat card and ruins the shot. Two mechanisms fix that:
 *
 *   1. Surface-hug fade (always on, costs nothing). An impact particle knows
 *      the plane it was born on. Every billboard corner measures its signed
 *      distance from that plane and the fragment fades out as it approaches
 *      and crosses it. This kills the specific artefact that matters — dust
 *      slicing into the wall or floor it came off — without needing a depth
 *      buffer at all.
 *   2. True depth fade (opt-in). Call `setSceneDepth()` with the depth texture
 *      of the pass the world was rendered into and the shader recompiles with
 *      SOFT_PARTICLES, fading against real scene depth. The renderer does not
 *      publish its depth attachment today, so this stays dormant until it
 *      does; the geometry-based fade above carries the look meanwhile.
 *
 * FOG
 *   The atmosphere patcher only recognises standard-pipeline materials, so
 *   these shaders apply the same exponential extinction themselves. Without it
 *   a dust plume at 400 m sits in front of the haze instead of inside it.
 */
import * as THREE from 'three';

import { ATMOSPHERE, BUDGETS, LAYER, RENDER_ORDER, WIND } from '../core/constants';
import type { Rng } from '../core/rng';
import type { QualitySettings } from '../core/types';
import { clamp, clamp01, headingToVector } from '../core/units';

// ---------------------------------------------------------------------------
// Kinds
// ---------------------------------------------------------------------------

/** Per-instance behaviour selector. Values are mirrored into GLSL defines. */
export enum ParticleKind {
  /** Slow, expanding, tinted by the surface. The workhorse. */
  Dust = 0,
  /** Fast, ballistic, gravity-heavy, bounces off the surface it came from. */
  Debris = 1,
  /** Very bright, very short, additive, stretched along velocity. */
  Spark = 2,
  /** Large, low opacity, rising, sheared by wind. */
  Smoke = 3,
  /** Denser and shorter-lived than smoke, and it hangs at the muzzle. */
  MuzzleSmoke = 4,
  /** Small, dark, brief. Deliberately restrained. */
  BloodMist = 5,
  /** Ambient motes drifting in the sun. Simulated by wrapping, not ageing. */
  Mote = 6,
  /** The muzzle flash card itself. */
  Flash = 7,
}

/** Which pool a kind is drawn from. */
const isAdditiveKind = (kind: ParticleKind): boolean =>
  kind === ParticleKind.Spark || kind === ParticleKind.Flash;

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/**
 * Particles are unlit — shading 3600 billboards is not worth the bandwidth —
 * so their authored albedo is multiplied by a fixed approximation of the
 * scene's irradiance. Derived from ATMOSPHERE so it tracks the lighting rig:
 * roughly half the sun (a billboard faces the camera, not the sun) plus fill.
 */
export const PARTICLE_LIGHT_SCALE =
  ATMOSPHERE.sunIntensity * 0.42 + ATMOSPHERE.ambientIntensity * 0.9;

/** Metres of separation over which the soft-depth fade ramps in. */
const SOFT_DEPTH_DISTANCE = 0.7;
/** Screen-space stretch applied per m/s of spark velocity. */
const SPARK_STRETCH = 0.055;
/** Edge of the ambient mote volume, metres. Wraps around the camera. */
const MOTE_BOX = new THREE.Vector3(64, 34, 64);
/** Ambient motes drift with the wind at this fraction of its speed. */
const MOTE_WIND_SCALE = 0.16;

const _colour = new THREE.Color();
const _dir = new THREE.Vector3();
const _tangent = new THREE.Vector3();
const _bitangent = new THREE.Vector3();
const _heading = { x: 0, y: 0, z: 0 };

// ---------------------------------------------------------------------------
// Shader
// ---------------------------------------------------------------------------

const KIND_DEFINES: Record<string, string> = {
  KIND_DUST: `${ParticleKind.Dust}.0`,
  KIND_DEBRIS: `${ParticleKind.Debris}.0`,
  KIND_SPARK: `${ParticleKind.Spark}.0`,
  KIND_SMOKE: `${ParticleKind.Smoke}.0`,
  KIND_MUZZLE_SMOKE: `${ParticleKind.MuzzleSmoke}.0`,
  KIND_BLOOD: `${ParticleKind.BloodMist}.0`,
  KIND_FLASH: `${ParticleKind.Flash}.0`,
};

const VERTEX_SHADER = /* glsl */ `
attribute vec3 aOrigin;
attribute vec3 aVelocity;
attribute vec4 aParams;    // birth, life, sizeStart, sizeEnd
attribute vec4 aDynamics;  // drag, gravityScale, windScale, seed
attribute vec4 aColour;    // linear rgb, opacity
attribute vec4 aSurface;   // kind, plane normal xyz

uniform float uTime;
uniform vec3 uWind;
uniform vec3 uSunDirection;
uniform vec3 uMoteCentre;
uniform vec3 uMoteBox;

varying vec4 vColour;
/** uv.x, uv.y, kind, seed */
varying vec4 vSprite;
/** age 0..1, signed plane distance in size units, view depth, sun alignment */
varying vec4 vMisc;

const float GRAV = -9.80665;

void main() {
  float kind = aSurface.x;
  float seed = aDynamics.w;
  vec2 corner = position.xy;
  vec3 p;
  float age = 0.0;
  float size;
  float opacity = aColour.a;

  vec3 camRight = vec3( viewMatrix[ 0 ][ 0 ], viewMatrix[ 1 ][ 0 ], viewMatrix[ 2 ][ 0 ] );
  vec3 camUp    = vec3( viewMatrix[ 0 ][ 1 ], viewMatrix[ 1 ][ 1 ], viewMatrix[ 2 ][ 1 ] );

#ifdef MOTES

  vec3 drift = uWind * aDynamics.z;
  vec3 base = aOrigin + drift * uTime;
  base += vec3(
    sin( uTime * ( 0.21 + seed * 0.17 ) + seed * 43.0 ),
    sin( uTime * ( 0.13 + seed * 0.09 ) + seed * 71.0 ),
    sin( uTime * ( 0.19 + seed * 0.15 ) + seed * 97.0 )
  ) * 0.42;

  vec3 hb = uMoteBox * 0.5;
  vec3 rel = mod( base - uMoteCentre + hb, uMoteBox ) - hb;
  p = uMoteCentre + rel;

  // Fade out at the wrap boundary so motes never pop in or out.
  vec3 edge = 1.0 - abs( rel ) / hb;
  opacity *= smoothstep( 0.0, 0.26, min( min( edge.x, edge.y ), edge.z ) );
  size = aParams.z;

#else

  float birth = aParams.x;
  float life = max( aParams.y, 1.0e-3 );
  float t = uTime - birth;
  if ( t < 0.0 || t > life ) {
    // Dead. Push behind the far plane; the clipper throws the whole quad away.
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    vColour = vec4( 0.0 );
    vSprite = vec4( 0.0, 0.0, kind, seed );
    vMisc = vec4( 1.0, 1.0, 1.0, 0.0 );
    return;
  }

  age = clamp( t / life, 0.0, 1.0 );

  float k = aDynamics.x;
  vec3 disp = ( k > 1.0e-3 ) ? aVelocity * ( ( 1.0 - exp( -k * t ) ) / k ) : aVelocity * t;
  p = aOrigin + disp;
  p.y += 0.5 * GRAV * aDynamics.y * t * t;
  // Wind shear grows with age, so smoke leans over as it climbs.
  p += uWind * aDynamics.z * t * t * 0.5;

  vec3 n = aSurface.yzw;
  if ( kind == KIND_DEBRIS ) {
    // Cheap, convincing bounce: reflect through the spawn plane with a
    // restitution that decays, so chips settle instead of drilling downward.
    float h = dot( p - aOrigin, n );
    if ( h < 0.0 ) p -= n * h * ( 1.0 + 0.45 * exp( -2.6 * t ) );
  }

  float grow = ( kind == KIND_DUST || kind == KIND_SMOKE || kind == KIND_MUZZLE_SMOKE )
    ? pow( age, 0.42 )
    : age;
  size = mix( aParams.z, aParams.w, grow );

  if ( kind == KIND_SPARK ) {
    vec3 vel = aVelocity * exp( -k * t );
    vel.y += GRAV * aDynamics.y * t;
    vec2 sv = vec2( dot( vel, camRight ), dot( vel, camUp ) );
    float sl = length( sv );
    if ( sl > 1.0e-3 ) {
      vec2 d = sv / sl;
      vec2 perp = vec2( d.y, -d.x );
      vec2 local = vec2( dot( corner, perp ), dot( corner, d ) );
      local.y *= 1.0 + min( sl * ${SPARK_STRETCH.toFixed(4)}, 6.0 );
      local.x *= 0.5;
      corner = perp * local.x + d * local.y;
    }
  } else if ( kind != KIND_FLASH ) {
    float spin = ( seed - 0.5 ) * 1.6 * t;
    float c = cos( spin );
    float s = sin( spin );
    corner = vec2( corner.x * c - corner.y * s, corner.x * s + corner.y * c );
  }

#endif

  vec3 world = p + ( camRight * corner.x + camUp * corner.y ) * size;
  vec4 mv = viewMatrix * vec4( world, 1.0 );
  gl_Position = projectionMatrix * mv;

  float plane = 10.0;
#ifndef MOTES
  if ( kind == KIND_DUST || kind == KIND_SMOKE || kind == KIND_BLOOD ) {
    plane = dot( world - aOrigin, aSurface.yzw ) / max( size * 0.55, 1.0e-3 );
  }
#endif

  vec3 toFrag = normalize( world - cameraPosition );
  vColour = vec4( aColour.rgb, opacity );
  vSprite = vec4( uv, kind, seed );
  vMisc = vec4( age, plane, -mv.z, max( dot( toFrag, uSunDirection ), 0.0 ) );
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uFogColour;
uniform float uFogDensity;
uniform vec3 uSunColour;

#ifdef SOFT_PARTICLES
uniform sampler2D uDepthTexture;
uniform vec2 uInvResolution;
uniform vec2 uNearFar;
uniform float uSoftDistance;
#endif

varying vec4 vColour;
varying vec4 vSprite;
varying vec4 vMisc;

float fxHash( vec2 p ) {
  return fract( sin( dot( p, vec2( 41.37, 289.11 ) ) ) * 43758.5453 );
}

void main() {
  vec2 uvc = vSprite.xy * 2.0 - 1.0;
  float r2 = dot( uvc, uvc );
  if ( r2 > 1.35 ) discard;

  float kind = vSprite.z;
  float seed = vSprite.w;
  float a;

#ifdef MOTES

  a = exp( -r2 * 5.5 );
  // Forward scattering: a mote is invisible until the player looks into the
  // sun, at which point the whole volume lights up. That contrast is the
  // entire point of the effect.
  float scatter = pow( vMisc.w, 9.0 );
  vec3 col = vColour.rgb * uSunColour * ( 0.09 + 3.4 * scatter );
  a *= vColour.a * ( 0.16 + 0.84 * scatter );

#else

  // Break the perfect circle: three soft lobes plus a per-particle hash so no
  // two puffs read as the same stamp.
  float ang = atan( uvc.y, uvc.x );
  float lobe = 0.78 + 0.22 * sin( ang * 3.0 + seed * 21.0 ) * sin( ang * 2.0 - seed * 13.0 );

  if ( kind == KIND_SPARK || kind == KIND_FLASH ) {
    a = exp( -r2 * 5.0 ) * 0.55 + exp( -r2 * 34.0 );
  } else if ( kind == KIND_DEBRIS ) {
    float chip = max( abs( uvc.x ), abs( uvc.y ) * 1.45 );
    a = 1.0 - smoothstep( 0.62, 0.94, chip );
    a *= 0.55 + 0.45 * fxHash( floor( uvc * 2.0 ) + seed * 37.0 );
  } else if ( kind == KIND_BLOOD ) {
    a = exp( -r2 * 3.6 ) * lobe;
  } else {
    a = smoothstep( 1.0, 0.02, r2 / lobe );
    a *= 0.72 + 0.28 * fxHash( floor( uvc * 3.0 ) + seed * 53.0 );
  }

  float age = vMisc.x;
  float fadeIn = ( kind == KIND_SPARK || kind == KIND_FLASH || kind == KIND_DEBRIS )
    ? 1.0
    : smoothstep( 0.0, 0.11, age );
  float holdTo = ( kind == KIND_SMOKE || kind == KIND_MUZZLE_SMOKE ) ? 0.18 : 0.42;
  float fadeOut = 1.0 - smoothstep( holdTo, 1.0, age );
  a *= fadeIn * fadeOut * vColour.a;

  // Surface hug — see the header. Fades the billboard out as it reaches the
  // plane it was born on instead of slicing a hard line into it.
  a *= clamp( vMisc.y, 0.0, 1.0 );

  vec3 col = vColour.rgb;

#endif

  float depth = vMisc.z;
  // Never let a particle bloom over the whole screen when it clips the lens.
  a *= smoothstep( 0.07, 0.6, depth );

#ifdef SOFT_PARTICLES
  vec2 suv = gl_FragCoord.xy * uInvResolution;
  float raw = texture2D( uDepthTexture, suv ).x * 2.0 - 1.0;
  float sceneDepth = ( 2.0 * uNearFar.x * uNearFar.y ) /
    ( uNearFar.y + uNearFar.x - raw * ( uNearFar.y - uNearFar.x ) );
  a *= clamp( ( sceneDepth - depth ) / uSoftDistance, 0.0, 1.0 );
#endif

  float fog = 1.0 - exp( -uFogDensity * depth );
#ifdef ADDITIVE
  a *= 1.0 - fog * 0.9;
#else
  col = mix( col, uFogColour, fog );
  a *= 1.0 - fog * 0.55;
#endif

  if ( a < 0.004 ) discard;
  gl_FragColor = vec4( col, a );
}
`;

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

const ITEMS = {
  origin: 3,
  velocity: 3,
  params: 4,
  dynamics: 4,
  colour: 4,
  surface: 4,
} as const;

interface PoolOptions {
  readonly capacity: number;
  readonly additive: boolean;
  readonly motes: boolean;
  readonly uniforms: Record<string, THREE.IUniform>;
}

/**
 * A fixed-capacity ring of instances backed by one draw call. `spawn()` writes
 * 21 floats and marks a dirty span; `flush()` uploads only that span.
 */
class ParticlePool {
  readonly mesh: THREE.Mesh;
  readonly capacity: number;
  readonly material: THREE.ShaderMaterial;

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly origin: Float32Array;
  private readonly velocity: Float32Array;
  private readonly params: Float32Array;
  private readonly dynamics: Float32Array;
  private readonly colour: Float32Array;
  private readonly surface: Float32Array;
  private readonly attributes: readonly [THREE.InstancedBufferAttribute, number][];

  private cursor = 0;
  private dirtyMin = Infinity;
  private dirtyMax = -Infinity;
  private dirtyAll = false;
  /** Rolling count of spawns, used only for perf reporting. */
  private spawned = 0;

  constructor(options: PoolOptions) {
    this.capacity = Math.max(1, options.capacity | 0);
    const n = this.capacity;

    this.origin = new Float32Array(n * ITEMS.origin);
    this.velocity = new Float32Array(n * ITEMS.velocity);
    this.params = new Float32Array(n * ITEMS.params);
    this.dynamics = new Float32Array(n * ITEMS.dynamics);
    this.colour = new Float32Array(n * ITEMS.colour);
    this.surface = new Float32Array(n * ITEMS.surface);

    // Everything starts dead: life 0 means `t > life` on the very first frame.
    for (let i = 0; i < n; i++) this.params[i * 4 + 1] = 0;

    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]),
        3,
      ),
    );
    geometry.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2),
    );
    geometry.setIndex([0, 1, 2, 0, 2, 3]);

    const make = (data: Float32Array, itemSize: number): THREE.InstancedBufferAttribute => {
      const attribute = new THREE.InstancedBufferAttribute(data, itemSize);
      attribute.setUsage(THREE.DynamicDrawUsage);
      return attribute;
    };

    const aOrigin = make(this.origin, ITEMS.origin);
    const aVelocity = make(this.velocity, ITEMS.velocity);
    const aParams = make(this.params, ITEMS.params);
    const aDynamics = make(this.dynamics, ITEMS.dynamics);
    const aColour = make(this.colour, ITEMS.colour);
    const aSurface = make(this.surface, ITEMS.surface);

    geometry.setAttribute('aOrigin', aOrigin);
    geometry.setAttribute('aVelocity', aVelocity);
    geometry.setAttribute('aParams', aParams);
    geometry.setAttribute('aDynamics', aDynamics);
    geometry.setAttribute('aColour', aColour);
    geometry.setAttribute('aSurface', aSurface);
    geometry.instanceCount = n;
    // The vertex shader places every instance, so a CPU bounding volume is
    // meaningless. One draw call is not worth culling.
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.attributes = [
      [aOrigin, ITEMS.origin],
      [aVelocity, ITEMS.velocity],
      [aParams, ITEMS.params],
      [aDynamics, ITEMS.dynamics],
      [aColour, ITEMS.colour],
      [aSurface, ITEMS.surface],
    ];

    const defines: Record<string, string | boolean> = { ...KIND_DEFINES };
    if (options.additive) defines.ADDITIVE = true;
    if (options.motes) defines.MOTES = true;

    this.material = new THREE.ShaderMaterial({
      uniforms: options.uniforms,
      defines,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: options.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.material.name = options.motes
      ? 'fx.particles.motes'
      : options.additive
        ? 'fx.particles.additive'
        : 'fx.particles.alpha';

    this.geometry = geometry;
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = this.material.name;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = RENDER_ORDER.Particles;
    this.mesh.layers.set(LAYER.NonColliding);
  }

  get spawnCount(): number {
    return this.spawned;
  }

  /**
   * Claim the next slot and write it. Returns the instance index so callers
   * that need to touch the slot again (the mote initialiser) can.
   *
   * Deliberately positional rather than an options object: this is called
   * dozens of times per impact and must not allocate.
   */
  spawn(
    kind: ParticleKind,
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    nx: number,
    ny: number,
    nz: number,
    birth: number,
    life: number,
    sizeStart: number,
    sizeEnd: number,
    r: number,
    g: number,
    b: number,
    opacity: number,
    drag: number,
    gravity: number,
    wind: number,
    seed: number,
  ): number {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    this.spawned++;

    const i3 = i * 3;
    const i4 = i * 4;

    this.origin[i3] = px;
    this.origin[i3 + 1] = py;
    this.origin[i3 + 2] = pz;

    this.velocity[i3] = vx;
    this.velocity[i3 + 1] = vy;
    this.velocity[i3 + 2] = vz;

    this.params[i4] = birth;
    this.params[i4 + 1] = life;
    this.params[i4 + 2] = sizeStart;
    this.params[i4 + 3] = sizeEnd;

    this.dynamics[i4] = drag;
    this.dynamics[i4 + 1] = gravity;
    this.dynamics[i4 + 2] = wind;
    this.dynamics[i4 + 3] = seed;

    this.colour[i4] = r;
    this.colour[i4 + 1] = g;
    this.colour[i4 + 2] = b;
    this.colour[i4 + 3] = opacity;

    this.surface[i4] = kind;
    this.surface[i4 + 1] = nx;
    this.surface[i4 + 2] = ny;
    this.surface[i4 + 3] = nz;

    if (i < this.dirtyMin) this.dirtyMin = i;
    if (i > this.dirtyMax) this.dirtyMax = i;
    return i;
  }

  /** Upload whatever changed since the last flush. */
  flush(): void {
    if (!this.dirtyAll && this.dirtyMax < this.dirtyMin) return;
    const start = this.dirtyAll ? 0 : this.dirtyMin;
    const count = (this.dirtyAll ? this.capacity - 1 : this.dirtyMax) - start + 1;
    for (let a = 0; a < this.attributes.length; a++) {
      const [attribute, itemSize] = this.attributes[a];
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(start * itemSize, count * itemSize);
      attribute.needsUpdate = true;
    }
    this.dirtyMin = Infinity;
    this.dirtyMax = -Infinity;
    this.dirtyAll = false;
  }

  /** Kill everything immediately. */
  clear(): void {
    this.params.fill(0);
    this.colour.fill(0);
    this.cursor = 0;
    this.spawned = 0;
    this.dirtyAll = true;
  }

  /** Mark the whole buffer for upload — used after a bulk rewrite. */
  markAll(): void {
    this.dirtyAll = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export interface ParticleSystemOptions {
  readonly quality: QualitySettings;
  /** Deterministic stream for cosmetic jitter. */
  readonly rng: Rng;
}

/**
 * The public particle facade. Owns three pools, one shared uniform block and
 * the ambient dust volume.
 */
export class ParticleSystem {
  /** Add this to the scene. Everything the system draws lives under it. */
  readonly root = new THREE.Group();

  private readonly rng: Rng;
  private quality: QualitySettings;

  private alphaPool!: ParticlePool;
  private additivePool!: ParticlePool;
  private motePool: ParticlePool | null = null;

  private readonly uniforms: Record<string, THREE.IUniform> = {
    uTime: { value: 0 },
    uWind: { value: new THREE.Vector3() },
    uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
    uSunColour: { value: new THREE.Color().setHex(ATMOSPHERE.sunColour, THREE.SRGBColorSpace) },
    uMoteCentre: { value: new THREE.Vector3() },
    uMoteBox: { value: MOTE_BOX.clone() },
    uFogColour: { value: new THREE.Color().setHex(ATMOSPHERE.fogColour, THREE.SRGBColorSpace) },
    uFogDensity: { value: ATMOSPHERE.fogDensity * 1.35 },
    uDepthTexture: { value: null },
    uInvResolution: { value: new THREE.Vector2(1 / 1920, 1 / 1080) },
    uNearFar: { value: new THREE.Vector2(0.08, 4000) },
    uSoftDistance: { value: SOFT_DEPTH_DISTANCE },
  };

  private time = 0;
  private moteCapacity = 0;
  private disposed = false;

  constructor(options: ParticleSystemOptions) {
    this.rng = options.rng;
    this.quality = options.quality;
    this.root.name = 'fx.particles';
    this.root.matrixAutoUpdate = false;
    this.build();
  }

  // -- lifecycle ------------------------------------------------------------

  private build(): void {
    const moteCapacity = Math.max(
      0,
      Math.min(this.quality.dustParticles | 0, Math.floor(BUDGETS.particles * 0.42)),
    );
    const transient = Math.max(256, BUDGETS.particles - moteCapacity);
    const alphaCapacity = Math.floor(transient * 0.74);
    const additiveCapacity = transient - alphaCapacity;
    this.moteCapacity = moteCapacity;

    this.alphaPool = new ParticlePool({
      capacity: alphaCapacity,
      additive: false,
      motes: false,
      uniforms: this.uniforms,
    });
    this.additivePool = new ParticlePool({
      capacity: additiveCapacity,
      additive: true,
      motes: false,
      uniforms: this.uniforms,
    });
    this.root.add(this.alphaPool.mesh, this.additivePool.mesh);

    if (moteCapacity > 0) {
      this.motePool = new ParticlePool({
        capacity: moteCapacity,
        additive: true,
        motes: true,
        uniforms: this.uniforms,
      });
      this.root.add(this.motePool.mesh);
      this.seedMotes();
    }
  }

  private teardown(): void {
    this.root.clear();
    this.alphaPool.dispose();
    this.additivePool.dispose();
    this.motePool?.dispose();
    this.motePool = null;
  }

  /** Rebuild the pools for a new quality preset. Cheap enough to do live. */
  setQuality(quality: QualitySettings): void {
    if (this.disposed) return;
    if (quality.dustParticles === this.quality.dustParticles) {
      this.quality = quality;
      return;
    }
    this.quality = quality;
    this.teardown();
    this.build();
  }

  /**
   * Supply the depth attachment of the pass the world is rendered into and the
   * shaders switch to a true soft-particle fade. Pass null to turn it back off.
   */
  setSceneDepth(
    depth: THREE.Texture | null,
    near: number,
    far: number,
    width: number,
    height: number,
  ): void {
    const enabled = depth !== null;
    this.uniforms.uDepthTexture.value = depth;
    (this.uniforms.uNearFar.value as THREE.Vector2).set(near, far);
    (this.uniforms.uInvResolution.value as THREE.Vector2).set(
      1 / Math.max(1, width),
      1 / Math.max(1, height),
    );
    for (const pool of this.pools()) {
      const has = pool.material.defines.SOFT_PARTICLES === true;
      if (has === enabled) continue;
      if (enabled) pool.material.defines.SOFT_PARTICLES = true;
      else delete pool.material.defines.SOFT_PARTICLES;
      pool.material.needsUpdate = true;
    }
  }

  private *pools(): Generator<ParticlePool> {
    yield this.alphaPool;
    yield this.additivePool;
    if (this.motePool) yield this.motePool;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.teardown();
  }

  reset(): void {
    this.alphaPool.clear();
    this.additivePool.clear();
    this.time = 0;
    this.uniforms.uTime.value = 0;
    if (this.motePool) this.seedMotes();
  }

  /** Live particle spawns since boot — surfaced by the perf overlay. */
  get spawnCount(): number {
    return this.alphaPool.spawnCount + this.additivePool.spawnCount;
  }

  // -- frame ----------------------------------------------------------------

  /**
   * Presentation only. Advances the shader clock, the wind envelope and the
   * ambient mote volume, then uploads the frame's spawns.
   */
  frameUpdate(dt: number, cameraPosition: THREE.Vector3, sunDirection: THREE.Vector3): void {
    if (this.disposed) return;
    this.time += dt;
    this.uniforms.uTime.value = this.time;

    const gust =
      Math.sin((this.time / WIND.gustPeriod) * Math.PI * 2) * 0.62 +
      Math.sin((this.time / WIND.gustPeriod2) * Math.PI * 2 + 1.7) * 0.38;
    const speed = WIND.baseSpeed + WIND.gustAmplitude * gust * 0.5;
    headingToVector(WIND.baseDirection, 0, _heading);
    (this.uniforms.uWind.value as THREE.Vector3).set(
      _heading.x * speed,
      0,
      _heading.z * speed,
    );

    (this.uniforms.uSunDirection.value as THREE.Vector3).copy(sunDirection);
    // Snap the mote volume to a coarse grid: moving it continuously would drag
    // the wrap seam through the frame and make the motes look like they are
    // sliding with the camera instead of hanging in the air.
    (this.uniforms.uMoteCentre.value as THREE.Vector3).set(
      Math.round(cameraPosition.x / 4) * 4,
      Math.round(cameraPosition.y / 4) * 4,
      Math.round(cameraPosition.z / 4) * 4,
    );

    this.alphaPool.flush();
    this.additivePool.flush();
    this.motePool?.flush();
  }

  // -- emitters -------------------------------------------------------------

  private pick(kind: ParticleKind): ParticlePool {
    return isAdditiveKind(kind) ? this.additivePool : this.alphaPool;
  }

  /**
   * Low-level spawn. `colour` is consumed in LINEAR working space and is NOT
   * light-scaled here — the emitters below do that.
   */
  emit(
    kind: ParticleKind,
    position: THREE.Vector3,
    velocity: THREE.Vector3,
    normal: THREE.Vector3,
    life: number,
    sizeStart: number,
    sizeEnd: number,
    colour: THREE.Color,
    opacity: number,
    drag: number,
    gravity: number,
    wind: number,
  ): void {
    this.pick(kind).spawn(
      kind,
      position.x,
      position.y,
      position.z,
      velocity.x,
      velocity.y,
      velocity.z,
      normal.x,
      normal.y,
      normal.z,
      this.time,
      life,
      sizeStart,
      sizeEnd,
      colour.r,
      colour.g,
      colour.b,
      opacity,
      drag,
      gravity,
      wind,
      this.rng.next(),
    );
  }

  /**
   * The dust puff that sells an impact. Slow, expanding, tinted by the
   * surface's own debris colour, hugging the plane it came off.
   */
  emitDustPuff(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    debrisColour: number,
    count: number,
    strength: number,
  ): void {
    if (count <= 0) return;
    orthonormal(normal);
    _colour.setHex(debrisColour, THREE.SRGBColorSpace);
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      // Biased toward the normal but with a wide skirt, which is what a real
      // dust cone off a wall looks like from the side.
      const along = rng.range(0.25, 1);
      const radial = rng.range(0.35, 1.15);
      const theta = rng.next() * Math.PI * 2;
      _dir
        .copy(normal)
        .multiplyScalar(along)
        .addScaledVector(_tangent, Math.cos(theta) * radial)
        .addScaledVector(_bitangent, Math.sin(theta) * radial)
        .multiplyScalar(rng.range(1.1, 3.4) * strength);

      const tint = rng.range(0.72, 1.1) * PARTICLE_LIGHT_SCALE;
      this.pick(ParticleKind.Dust).spawn(
        ParticleKind.Dust,
        point.x + normal.x * 0.04,
        point.y + normal.y * 0.04,
        point.z + normal.z * 0.04,
        _dir.x,
        _dir.y,
        _dir.z,
        normal.x,
        normal.y,
        normal.z,
        this.time,
        rng.range(0.75, 1.6) * (0.6 + strength * 0.6),
        rng.range(0.07, 0.16) * (0.5 + strength),
        rng.range(0.55, 1.25) * (0.5 + strength * 0.9),
        _colour.r * tint,
        _colour.g * tint,
        _colour.b * tint,
        clamp01(rng.range(0.2, 0.42) * (0.45 + strength * 0.75)),
        2.4,
        0.16,
        0.55,
        rng.next(),
      );
    }
  }

  /** Hard fragments. Ballistic, gravity-heavy, bouncing off the spawn plane. */
  emitDebris(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    debrisColour: number,
    count: number,
    strength: number,
  ): void {
    if (count <= 0) return;
    orthonormal(normal);
    _colour.setHex(debrisColour, THREE.SRGBColorSpace);
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      const theta = rng.next() * Math.PI * 2;
      const radial = rng.range(0.2, 1.05);
      _dir
        .copy(normal)
        .multiplyScalar(rng.range(0.55, 1.3))
        .addScaledVector(_tangent, Math.cos(theta) * radial)
        .addScaledVector(_bitangent, Math.sin(theta) * radial)
        .multiplyScalar(rng.range(3.5, 11) * strength);

      const tint = rng.range(0.5, 0.95) * PARTICLE_LIGHT_SCALE;
      this.pick(ParticleKind.Debris).spawn(
        ParticleKind.Debris,
        point.x + normal.x * 0.02,
        point.y + normal.y * 0.02,
        point.z + normal.z * 0.02,
        _dir.x,
        _dir.y,
        _dir.z,
        normal.x,
        normal.y,
        normal.z,
        this.time,
        rng.range(0.7, 1.5),
        rng.range(0.012, 0.032) * (0.7 + strength * 0.5),
        rng.range(0.01, 0.026) * (0.7 + strength * 0.5),
        _colour.r * tint,
        _colour.g * tint,
        _colour.b * tint,
        1,
        0.16,
        1,
        0.02,
        rng.next(),
      );
    }
  }

  /** Bright, brief, additive, velocity-stretched. */
  emitSparks(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    incoming: THREE.Vector3 | null,
    count: number,
    strength: number,
  ): void {
    if (count <= 0) return;
    orthonormal(normal);
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      const theta = rng.next() * Math.PI * 2;
      const radial = rng.range(0.3, 1.4);
      _dir
        .copy(normal)
        .multiplyScalar(rng.range(0.3, 1))
        .addScaledVector(_tangent, Math.cos(theta) * radial)
        .addScaledVector(_bitangent, Math.sin(theta) * radial);
      // A little of the round's own momentum survives the ricochet, which is
      // what makes a spark shower read as directional rather than a firework.
      if (incoming) _dir.addScaledVector(incoming, rng.range(0.15, 0.5));
      _dir.normalize().multiplyScalar(rng.range(7, 26) * strength);

      const heat = rng.range(0.55, 1);
      this.pick(ParticleKind.Spark).spawn(
        ParticleKind.Spark,
        point.x + normal.x * 0.02,
        point.y + normal.y * 0.02,
        point.z + normal.z * 0.02,
        _dir.x,
        _dir.y,
        _dir.z,
        normal.x,
        normal.y,
        normal.z,
        this.time,
        rng.range(0.09, 0.34),
        rng.range(0.012, 0.03),
        0.004,
        6.2 * heat + 2.4,
        3.1 * heat * heat + 0.6,
        0.55 * heat * heat * heat,
        clamp01(0.75 * strength + 0.25),
        1.6,
        1,
        0.02,
        rng.next(),
      );
    }
  }

  /** Slow, large, low opacity, rising, shearing with the wind. */
  emitSmoke(
    point: THREE.Vector3,
    direction: THREE.Vector3,
    count: number,
    scale: number,
    colourHex: number,
    opacity: number,
  ): void {
    if (count <= 0) return;
    _colour.setHex(colourHex, THREE.SRGBColorSpace);
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      _dir
        .copy(direction)
        .multiplyScalar(rng.range(0.4, 1.5))
        .add(
          _tangent.set(rng.spread(0.5), rng.range(0.15, 0.75), rng.spread(0.5)),
        )
        .multiplyScalar(scale);
      const tint = rng.range(0.82, 1.05) * PARTICLE_LIGHT_SCALE;
      this.pick(ParticleKind.Smoke).spawn(
        ParticleKind.Smoke,
        point.x + rng.spread(0.05) * scale,
        point.y + rng.spread(0.05) * scale,
        point.z + rng.spread(0.05) * scale,
        _dir.x,
        _dir.y,
        _dir.z,
        0,
        1,
        0,
        this.time,
        rng.range(2.4, 4.6),
        rng.range(0.14, 0.3) * scale,
        rng.range(1.1, 2.3) * scale,
        _colour.r * tint,
        _colour.g * tint,
        _colour.b * tint,
        clamp01(opacity * rng.range(0.7, 1.15)),
        0.85,
        -0.06,
        0.9,
        rng.next(),
      );
    }
  }

  /** The dense little cloud that hangs at the muzzle after a shot. */
  emitMuzzleSmoke(
    point: THREE.Vector3,
    direction: THREE.Vector3,
    count: number,
    scale: number,
    opacity: number,
  ): void {
    if (count <= 0) return;
    _colour.setHex(0xb9b2a4, THREE.SRGBColorSpace);
    const rng = this.rng;
    for (let i = 0; i < count; i++) {
      _dir
        .copy(direction)
        .multiplyScalar(rng.range(0.8, 3.2) * scale)
        .add(_tangent.set(rng.spread(0.5), rng.range(0, 0.5), rng.spread(0.5)));
      const tint = rng.range(0.8, 1.05) * PARTICLE_LIGHT_SCALE;
      this.pick(ParticleKind.MuzzleSmoke).spawn(
        ParticleKind.MuzzleSmoke,
        point.x,
        point.y,
        point.z,
        _dir.x,
        _dir.y,
        _dir.z,
        0,
        1,
        0,
        this.time,
        rng.range(0.7, 1.9),
        rng.range(0.03, 0.07) * scale,
        rng.range(0.28, 0.62) * scale,
        _colour.r * tint,
        _colour.g * tint,
        _colour.b * tint,
        clamp01(opacity * rng.range(0.6, 1.1)),
        2.2,
        -0.08,
        0.6,
        rng.next(),
      );
    }
  }

  /** Deliberately small, dark and brief. */
  emitBloodMist(
    point: THREE.Vector3,
    direction: THREE.Vector3,
    count: number,
    strength: number,
  ): void {
    if (count <= 0) return;
    _colour.setHex(0x5e1c17, THREE.SRGBColorSpace);
    const rng = this.rng;
    _tangent.copy(direction).normalize();
    for (let i = 0; i < count; i++) {
      _dir
        .copy(_tangent)
        .multiplyScalar(rng.range(0.6, 2.6) * strength)
        .add(_bitangent.set(rng.spread(0.9), rng.range(-0.1, 1), rng.spread(0.9)));
      const tint = rng.range(0.6, 1) * PARTICLE_LIGHT_SCALE * 0.55;
      this.pick(ParticleKind.BloodMist).spawn(
        ParticleKind.BloodMist,
        point.x,
        point.y,
        point.z,
        _dir.x,
        _dir.y,
        _dir.z,
        _tangent.x,
        _tangent.y,
        _tangent.z,
        this.time,
        rng.range(0.2, 0.42),
        rng.range(0.018, 0.05) * strength,
        rng.range(0.05, 0.14) * strength,
        _colour.r * tint,
        _colour.g * tint,
        _colour.b * tint,
        clamp01(rng.range(0.24, 0.46) * strength),
        3.1,
        0.55,
        0.1,
        rng.next(),
      );
    }
  }

  /** The flash card itself: one very short, very bright additive sprite. */
  emitFlash(
    point: THREE.Vector3,
    direction: THREE.Vector3,
    size: number,
    life: number,
    intensity: number,
  ): void {
    const rng = this.rng;
    this.pick(ParticleKind.Flash).spawn(
      ParticleKind.Flash,
      point.x + direction.x * size * 0.35,
      point.y + direction.y * size * 0.35,
      point.z + direction.z * size * 0.35,
      direction.x * 2.5,
      direction.y * 2.5,
      direction.z * 2.5,
      direction.x,
      direction.y,
      direction.z,
      this.time,
      life,
      size,
      size * 1.35,
      14 * intensity,
      9.2 * intensity,
      4.4 * intensity,
      1,
      3.5,
      0,
      0,
      rng.next(),
    );
  }

  // -- ambient --------------------------------------------------------------

  /** Fill the mote volume. Positions are uniform inside the wrapping box. */
  private seedMotes(): void {
    const pool = this.motePool;
    if (!pool) return;
    pool.clear();
    const rng = this.rng;
    _colour.setHex(0xd9c3a0, THREE.SRGBColorSpace);
    const density = clamp01(ATMOSPHERE.dustDensity);
    for (let i = 0; i < this.moteCapacity; i++) {
      pool.spawn(
        ParticleKind.Mote,
        rng.spread(MOTE_BOX.x * 0.5),
        rng.spread(MOTE_BOX.y * 0.5),
        rng.spread(MOTE_BOX.z * 0.5),
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        1e9,
        rng.range(0.012, 0.055),
        rng.range(0.012, 0.055),
        _colour.r,
        _colour.g,
        _colour.b,
        density * rng.range(0.35, 1),
        0,
        0,
        MOTE_WIND_SCALE * rng.range(0.7, 1.4),
        rng.next(),
      );
    }
    pool.markAll();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build an orthonormal basis around `normal` into the module scratch vectors. */
function orthonormal(normal: THREE.Vector3): void {
  // Picking the axis least aligned with the normal keeps the cross product
  // well conditioned for walls, floors and ceilings alike.
  if (Math.abs(normal.y) < 0.92) _tangent.set(0, 1, 0);
  else _tangent.set(1, 0, 0);
  _bitangent.crossVectors(normal, _tangent).normalize();
  _tangent.crossVectors(_bitangent, normal).normalize();
}

/** Clamp a requested particle count against what the pool can usefully absorb. */
export const scaleCount = (base: number, scale: number, max: number): number =>
  Math.max(0, Math.min(max, Math.round(base * clamp(scale, 0, 3))));
