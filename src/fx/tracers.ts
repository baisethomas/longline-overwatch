/**
 * ============================================================================
 * TRACERS — what a round passing through the air actually looks like
 * ============================================================================
 *
 * This rifle fires match ammunition. Match ammunition does not glow. Putting a
 * bright streak on every shot would turn a patient, deliberate weapon into a
 * laser pointer and would tell every guard in the compound exactly where the
 * player is lying.
 *
 * So what is drawn here is not a tracer in the pyrotechnic sense: it is the
 * momentary condensation and pressure disturbance left in the air behind a
 * supersonic projectile. Short, thin, pale, gone in under a fifth of a second,
 * additively blended so it is essentially invisible against a bright sky and
 * only really reads against dark interiors, deep shadow, or when the low sun
 * is behind it. It should register as "something went past", never as a line
 * drawn on the screen.
 *
 * INCOMING FIRE IS DIFFERENT. A player who cannot tell they are being shot at,
 * or from roughly which bearing, is not being challenged, they are being
 * ambushed by an invisible system. Rounds fired at the player therefore get a
 * longer, wider, brighter streak. That asymmetry is a deliberate readability
 * decision, not an inconsistency.
 *
 * The module cannot import the ballistics solver, so it takes a position
 * provider callback: give it one and each live streak tracks its projectile
 * exactly; withhold it and streaks travel analytically from their muzzle
 * velocity, which is within a couple of per cent over the visible lifetime.
 */
import * as THREE from 'three';

import { ATMOSPHERE, BUDGETS, LAYER, RENDER_ORDER } from '../core/constants';

/**
 * Reports the current world position of a live projectile. Return false once
 * the projectile no longer exists; the streak then freezes and fades.
 */
export type ProjectilePositionProvider = (id: number, out: THREE.Vector3) => boolean;

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Seconds a streak persists. Short enough to read as a disturbance. */
const OUTGOING_LIFE = 0.16;
const INCOMING_LIFE = 0.24;
/** Metres of visible streak behind the projectile. */
const OUTGOING_LENGTH = 11;
const INCOMING_LENGTH = 26;
/** Ribbon width, metres. */
const OUTGOING_WIDTH = 0.045;
const INCOMING_WIDTH = 0.1;
/**
 * Floor on apparent width, radians. Without it a streak 300 m away collapses
 * below a pixel and flickers; with it the ribbon stays a hairline instead.
 */
const MIN_ANGULAR_WIDTH = 0.00075;
/** Seconds the streak takes to extrude to full length from the muzzle. */
const EXTRUDE_SECONDS = 0.012;

const OUTGOING_COLOUR = 0xcfd9e2;
const INCOMING_COLOUR = 0xf0e2c4;

const _head = new THREE.Vector3();
const _dir = new THREE.Vector3();

// ---------------------------------------------------------------------------
// Shader
// ---------------------------------------------------------------------------

const VERTEX_SHADER = /* glsl */ `
attribute vec3 aHead;
attribute vec3 aDir;
attribute vec4 aParams;  // birth, life, speed, maxDistance
attribute vec4 aStyle;   // width, length, intensity, mode (0 analytic, 1 tracked)
attribute vec3 aColour;

uniform float uTime;
uniform vec3 uSunDirection;
uniform float uMinAngularWidth;

varying vec4 vColour;
/** uv.x, uv.y, view depth, sun alignment */
varying vec4 vMisc;

void main() {
  float t = uTime - aParams.x;
  float life = max( aParams.y, 1.0e-3 );
  if ( t < 0.0 || t > life ) {
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    vColour = vec4( 0.0 );
    vMisc = vec4( 0.0, 0.0, 1.0, 0.0 );
    return;
  }

  // mode 0 analytic travel, 1 tracked and still flying, 2 frozen and fading.
  float mode = aStyle.w;
  float tracked = step( 0.5, mode );
  float frozen = step( 1.5, mode );

  float travelled = min( aParams.z * t, aParams.w );
  vec3 head = mix( aHead + aDir * travelled, aHead, tracked );

  float extrude = mix( clamp( t / ${EXTRUDE_SECONDS.toFixed(4)}, 0.0, 1.0 ), 1.0, frozen );
  float reach = mix( max( travelled, 0.05 ), aStyle.y, frozen );
  float len = min( aStyle.y * extrude, reach );
  vec3 tail = head - aDir * len;

  vec3 p = mix( tail, head, uv.y );
  vec3 toCam = cameraPosition - p;
  float dist = length( toCam );
  toCam /= max( dist, 1.0e-4 );

  vec3 side = cross( aDir, toCam );
  float sl = length( side );
  if ( sl < 1.0e-3 ) {
    // Looking straight down the flight path: there is no ribbon to build.
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    vColour = vec4( 0.0 );
    vMisc = vec4( 0.0, 0.0, 1.0, 0.0 );
    return;
  }
  side /= sl;

  float width = max( aStyle.x, dist * uMinAngularWidth );
  // Taper: the disturbance is tightest right behind the round and spreads as
  // it decays, so the ribbon is narrow at the head and soft at the tail.
  float taper = mix( 1.35, 0.55, uv.y );
  p += side * ( uv.x - 0.5 ) * width * taper;

  vec4 mv = viewMatrix * vec4( p, 1.0 );
  gl_Position = projectionMatrix * mv;

  float fade = pow( 1.0 - t / life, 1.6 );
  vColour = vec4( aColour, aStyle.z * fade );
  vMisc = vec4( uv, -mv.z, max( dot( -toCam, uSunDirection ), 0.0 ) );
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uFogDensity;

varying vec4 vColour;
varying vec4 vMisc;

void main() {
  float across = vMisc.x * 2.0 - 1.0;
  float a = 1.0 - across * across;
  a *= a;
  // Soft at both ends so the ribbon never shows a cut edge.
  a *= smoothstep( 0.0, 0.22, vMisc.y ) * ( 1.0 - smoothstep( 0.86, 1.0, vMisc.y ) );

  float depth = vMisc.z;
  a *= smoothstep( 0.4, 2.5, depth );
  a *= 1.0 - ( 1.0 - exp( -uFogDensity * depth ) ) * 0.85;

  // Backlit by the low sun the disturbance flares; away from it, it is almost
  // nothing. This is the whole reason the effect reads as air and not neon.
  float backlight = 1.0 + 2.6 * pow( vMisc.w, 12.0 );

  float alpha = a * vColour.a;
  if ( alpha < 0.002 ) discard;
  gl_FragColor = vec4( vColour.rgb * backlight, alpha );
}
`;

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export interface TracerSystemOptions {
  /** Defaults to one slot per concurrent projectile plus headroom. */
  readonly capacity?: number;
  /**
   * Optional exact position source. Without it streaks travel analytically,
   * which is accurate to a couple of per cent over their visible lifetime.
   */
  readonly positionProvider?: ProjectilePositionProvider;
}

/**
 * A pooled ring of instanced, camera-facing stretched quads. Nothing here
 * allocates after construction.
 */
export class TracerSystem {
  /** Add this to the scene. */
  readonly root = new THREE.Group();

  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly mesh: THREE.Mesh;
  private readonly capacity: number;

  private readonly head: Float32Array;
  private readonly dir: Float32Array;
  private readonly params: Float32Array;
  private readonly style: Float32Array;
  private readonly colour: Float32Array;
  private readonly attributes: readonly [THREE.InstancedBufferAttribute, number][];

  /** Projectile id occupying each slot, or -1. */
  private readonly trackedId: Int32Array;
  /** Dense list of slots currently tracking a projectile. */
  private readonly trackedSlots: number[] = [];

  private readonly uniforms: Record<string, THREE.IUniform> = {
    uTime: { value: 0 },
    uSunDirection: { value: new THREE.Vector3(0, 1, 0) },
    uMinAngularWidth: { value: MIN_ANGULAR_WIDTH },
    uFogDensity: { value: ATMOSPHERE.fogDensity * 1.1 },
  };

  private provider: ProjectilePositionProvider | null;
  private cursor = 0;
  private time = 0;
  private dirty = false;
  private disposed = false;

  constructor(options: TracerSystemOptions = {}) {
    this.capacity = Math.max(16, options.capacity ?? BUDGETS.projectiles + 32);
    this.provider = options.positionProvider ?? null;

    const n = this.capacity;
    this.head = new Float32Array(n * 3);
    this.dir = new Float32Array(n * 3);
    this.params = new Float32Array(n * 4);
    this.style = new Float32Array(n * 4);
    this.colour = new Float32Array(n * 3);
    this.trackedId = new Int32Array(n).fill(-1);

    // A single quad, oriented in uv space: uv.y runs tail (0) to head (1).
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 3),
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
    const aHead = make(this.head, 3);
    const aDir = make(this.dir, 3);
    const aParams = make(this.params, 4);
    const aStyle = make(this.style, 4);
    const aColour = make(this.colour, 3);
    geometry.setAttribute('aHead', aHead);
    geometry.setAttribute('aDir', aDir);
    geometry.setAttribute('aParams', aParams);
    geometry.setAttribute('aStyle', aStyle);
    geometry.setAttribute('aColour', aColour);
    geometry.instanceCount = n;
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.attributes = [
      [aHead, 3],
      [aDir, 3],
      [aParams, 4],
      [aStyle, 4],
      [aColour, 3],
    ];

    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.material.name = 'fx.tracer';

    this.geometry = geometry;
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = 'fx.tracers';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = RENDER_ORDER.Particles - 1;
    this.mesh.layers.set(LAYER.NonColliding);

    this.root.name = 'fx.tracers.root';
    this.root.matrixAutoUpdate = false;
    this.root.add(this.mesh);
  }

  /** Swap the exact-position source at any time. */
  setPositionProvider(provider: ProjectilePositionProvider | null): void {
    this.provider = provider;
    if (!provider) this.detachAll();
  }

  get liveTracked(): number {
    return this.trackedSlots.length;
  }

  // -- spawning -------------------------------------------------------------

  private claim(): number {
    const slot = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    // Recycling a slot that is still tracking would leave a stale id behind.
    if (this.trackedId[slot] >= 0) this.releaseSlot(slot);
    return slot;
  }

  private write(
    slot: number,
    hx: number,
    hy: number,
    hz: number,
    dx: number,
    dy: number,
    dz: number,
    life: number,
    speed: number,
    maxDistance: number,
    width: number,
    length: number,
    intensity: number,
    mode: number,
    colourHex: number,
  ): void {
    const i3 = slot * 3;
    const i4 = slot * 4;
    this.head[i3] = hx;
    this.head[i3 + 1] = hy;
    this.head[i3 + 2] = hz;
    this.dir[i3] = dx;
    this.dir[i3 + 1] = dy;
    this.dir[i3 + 2] = dz;
    this.params[i4] = this.time;
    this.params[i4 + 1] = life;
    this.params[i4 + 2] = speed;
    this.params[i4 + 3] = maxDistance;
    this.style[i4] = width;
    this.style[i4 + 1] = length;
    this.style[i4 + 2] = intensity;
    this.style[i4 + 3] = mode;
    // Streaks are additive light, so the colour is authored bright and the
    // per-instance intensity does the dimming.
    this.colour[i3] = ((colourHex >> 16) & 0xff) / 255;
    this.colour[i3 + 1] = ((colourHex >> 8) & 0xff) / 255;
    this.colour[i3 + 2] = (colourHex & 0xff) / 255;
    this.dirty = true;
  }

  /**
   * One-shot streak along a known segment. `intensity` above 0.5 is treated as
   * incoming fire and gets the readable treatment.
   */
  spawnSegment(from: THREE.Vector3, to: THREE.Vector3, intensity: number, speed: number): void {
    if (this.disposed) return;
    _dir.subVectors(to, from);
    const distance = _dir.length();
    if (distance < 0.05) return;
    _dir.multiplyScalar(1 / distance);

    const incoming = intensity > 0.5;
    const slot = this.claim();
    this.write(
      slot,
      from.x,
      from.y,
      from.z,
      _dir.x,
      _dir.y,
      _dir.z,
      incoming ? INCOMING_LIFE : OUTGOING_LIFE,
      Math.max(50, speed),
      distance,
      incoming ? INCOMING_WIDTH : OUTGOING_WIDTH,
      incoming ? INCOMING_LENGTH : OUTGOING_LENGTH,
      incoming ? 0.34 + intensity * 0.5 : 0.06 + intensity * 0.26,
      0,
      incoming ? INCOMING_COLOUR : OUTGOING_COLOUR,
    );
  }

  /**
   * Streak that follows a live projectile. Requires a position provider to be
   * exact; without one it degrades gracefully to analytic travel.
   */
  attach(
    id: number,
    origin: THREE.Vector3,
    direction: THREE.Vector3,
    speed: number,
    intensity: number,
    incoming: boolean,
  ): void {
    if (this.disposed) return;
    _dir.copy(direction);
    if (_dir.lengthSq() < 1e-8) return;
    _dir.normalize();

    const tracked = this.provider !== null;
    const slot = this.claim();
    this.write(
      slot,
      origin.x,
      origin.y,
      origin.z,
      _dir.x,
      _dir.y,
      _dir.z,
      incoming ? INCOMING_LIFE : OUTGOING_LIFE,
      Math.max(50, speed),
      1e6,
      incoming ? INCOMING_WIDTH : OUTGOING_WIDTH,
      incoming ? INCOMING_LENGTH : OUTGOING_LENGTH,
      incoming ? 0.34 + intensity * 0.5 : 0.06 + intensity * 0.26,
      tracked ? 1 : 0,
      incoming ? INCOMING_COLOUR : OUTGOING_COLOUR,
    );

    if (tracked) {
      this.trackedId[slot] = id;
      this.trackedSlots.push(slot);
    }
  }

  /** Stop tracking a projectile. The streak freezes where it is and fades. */
  detach(id: number): void {
    for (let i = this.trackedSlots.length - 1; i >= 0; i--) {
      const slot = this.trackedSlots[i];
      if (this.trackedId[slot] !== id) continue;
      this.trackedId[slot] = -1;
      this.trackedSlots.splice(i, 1);
    }
  }

  private releaseSlot(slot: number): void {
    this.trackedId[slot] = -1;
    const at = this.trackedSlots.indexOf(slot);
    if (at >= 0) this.trackedSlots.splice(at, 1);
  }

  private detachAll(): void {
    for (let i = 0; i < this.trackedSlots.length; i++) {
      this.trackedId[this.trackedSlots[i]] = -1;
    }
    this.trackedSlots.length = 0;
  }

  // -- frame ----------------------------------------------------------------

  frameUpdate(dt: number, sunDirection: THREE.Vector3): void {
    if (this.disposed) return;
    this.time += dt;
    this.uniforms.uTime.value = this.time;
    (this.uniforms.uSunDirection.value as THREE.Vector3).copy(sunDirection);

    const provider = this.provider;
    if (provider) {
      for (let i = this.trackedSlots.length - 1; i >= 0; i--) {
        const slot = this.trackedSlots[i];
        const id = this.trackedId[slot];
        if (id < 0 || !provider(id, _head)) {
          this.trackedId[slot] = -1;
          this.trackedSlots.splice(i, 1);
          continue;
        }
        // A tracked streak's life is refreshed while its round is alive, so a
        // long shot leaves a continuous disturbance rather than blinking out.
        const i3 = slot * 3;
        this.head[i3] = _head.x;
        this.head[i3 + 1] = _head.y;
        this.head[i3 + 2] = _head.z;
        this.params[slot * 4] = this.time - 0.001;
        this.dirty = true;
      }
    }

    if (!this.dirty) return;
    this.dirty = false;
    for (let a = 0; a < this.attributes.length; a++) {
      const [attribute] = this.attributes[a];
      attribute.needsUpdate = true;
    }
  }

  reset(): void {
    this.params.fill(0);
    this.style.fill(0);
    this.detachAll();
    this.cursor = 0;
    this.time = 0;
    this.uniforms.uTime.value = 0;
    this.dirty = true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.clear();
    this.geometry.dispose();
    this.material.dispose();
  }
}
