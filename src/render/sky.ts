/**
 * Original procedural sky — analytic single-scattering.
 *
 * Not three's Sky addon. The model is a closed-form single-scattering solution
 * through a uniform medium whose optical depth is driven by a Kasten–Young
 * air-mass term, with three extinction species:
 *
 *   Rayleigh   wavelength^-4, keeps the zenith blue
 *   Mie        near-neutral aerosol with a Henyey–Greenstein phase; its air
 *              mass is raised to a power > 1 so it hugs the horizon and builds
 *              the dusty band this piece needs
 *   Ozone      absorption only, strongest in the Chappuis band (green/red),
 *              which is what stops the zenith washing out to grey when the sun
 *              is this low
 *
 * The sun path is shortened for high scattering points (`sunPathScale`) so the
 * zenith does not inherit the full sunset reddening — without that term the
 * whole dome goes amber and the piece loses its blue.
 *
 * The same `skyRadiance()` GLSL is used by:
 *   - the dome mesh
 *   - the 2D LUT bake, which the fog/aerial-perspective shader samples
 *   - the cube bake that becomes the IBL environment for metals
 * so all three agree by construction.
 */
import * as THREE from 'three';
import { ATMOSPHERE, LAYER, RENDER_ORDER } from '../core/constants';

// ---------------------------------------------------------------------------
// Shared GLSL
// ---------------------------------------------------------------------------

/**
 * Uniform block + `skyRadiance( mu, cosGamma )`.
 *   mu       cosine of the view zenith angle, i.e. direction.y
 *   cosGamma cosine of the angle between the view direction and the sun
 * The model is azimuthally symmetric in exactly these two parameters, which is
 * why a 2D LUT reproduces it without error.
 */
export const SKY_RADIANCE_GLSL = /* glsl */ `
uniform vec3  uSunDirection;
uniform float uSunMu;
uniform vec3  uBetaRayleigh;
uniform vec3  uBetaMie;
uniform vec3  uBetaOzone;
uniform float uMieG;
uniform float uMieHeightPower;
uniform float uTurbidity;
uniform float uSkyIntensity;
uniform float uSunDiscIntensity;
uniform float uSunAngularRadius;
uniform vec3  uGroundColour;

const float SKY_PI = 3.141592653589793;

/** Kasten–Young relative air mass. 1 at the zenith, ~38 at the horizon. */
float atmAirMass( float mu ) {
  float m = clamp( mu, -0.12, 1.0 );
  float zenithDeg = degrees( acos( clamp( m, -1.0, 1.0 ) ) );
  return 1.0 / ( m + 0.15 * pow( max( 93.885 - zenithDeg, 1.0e-3 ), -1.253 ) );
}

/** Ozone sits high and thin, so its path length grows far more gently. */
float atmOzoneMass( float mu ) {
  float m = max( mu, 0.0 );
  return min( 1.0 / sqrt( m * m + 0.0025 ), 20.0 );
}

float atmRayleighPhase( float c ) {
  return 0.0596831036594607 * ( 1.0 + c * c );
}

float atmHenyeyGreenstein( float c, float g ) {
  float g2 = g * g;
  float d = max( 1.0 + g2 - 2.0 * g * c, 1.0e-4 );
  return ( 1.0 - g2 ) / ( 4.0 * SKY_PI * d * sqrt( d ) );
}

vec3 skyRadiance( float mu, float cosGamma ) {
  float amView = atmAirMass( mu );
  float amViewMie = pow( amView, uMieHeightPower );
  float ozView = atmOzoneMass( mu );

  // Scattering points near the zenith are high in the column, so the sunlight
  // reaching them has travelled through much less atmosphere than the ground.
  float sunPathScale = mix( 0.34, 1.0, clamp( 1.0 - mu * 1.15, 0.0, 1.0 ) );
  float amSun = max( atmAirMass( uSunMu ) * sunPathScale, 1.0 );
  float amSunMie = pow( amSun, uMieHeightPower );
  float ozSun = max( atmOzoneMass( uSunMu ) * sunPathScale, 1.0 );

  vec3 betaM = uBetaMie * uTurbidity;

  vec3 extView = uBetaRayleigh * amView + betaM * amViewMie + uBetaOzone * ozView;
  vec3 extSun  = uBetaRayleigh * amSun  + betaM * amSunMie  + uBetaOzone * ozSun;

  vec3 transView = exp( -extView );
  vec3 transSun  = exp( -extSun );

  float phaseR = atmRayleighPhase( cosGamma );
  float phaseM = atmHenyeyGreenstein( cosGamma, uMieG );

  vec3 scatter = uBetaRayleigh * amView * phaseR + betaM * amViewMie * phaseM;

  // Closed-form single scattering through a uniform slab: the albedo of the
  // path times how opaque the path is, attenuated by the sun's own transit.
  vec3 inscatter = ( scatter / max( extView, vec3( 1.0e-4 ) ) ) * ( 1.0 - transView ) * transSun;
  vec3 colour = inscatter * uSkyIntensity;

  // Sun disc. Deliberately a touch wider and softer than the true 0.27 deg —
  // this air has enough dust in it that the limb is never crisp.
  float disc = smoothstep(
    cos( uSunAngularRadius * 2.4 ),
    cos( uSunAngularRadius * 0.55 ),
    cosGamma
  );
  colour += disc * uSunDiscIntensity * transSun;

  // Below the horizon the dome is mostly hidden by terrain, but the sliver that
  // shows past a distant mesa must read as dust, not as a hole.
  float below = smoothstep( 0.0, -0.055, mu );
  vec3 groundHaze = uGroundColour * ( 0.45 + 0.55 * transSun ) * uSkyIntensity * 0.030;
  colour = mix( colour, groundHaze, below );

  return max( colour, vec3( 0.0 ) );
}
`;

const CIRRUS_GLSL = /* glsl */ `
uniform float uCirrusStrength;
uniform float uCirrusScale;
uniform vec2  uCirrusDrift;
uniform vec3  uCirrusLit;
uniform vec3  uCirrusShadow;

float skyHash21( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float skyValueNoise( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = skyHash21( i );
  float b = skyHash21( i + vec2( 1.0, 0.0 ) );
  float c = skyHash21( i + vec2( 0.0, 1.0 ) );
  float d = skyHash21( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

/** Three octaves. Low contrast on purpose — cirrus is texture, not a feature. */
float skyCirrusField( vec2 p ) {
  float n = 0.0;
  float a = 0.56;
  for ( int i = 0; i < 3; i ++ ) {
    n += skyValueNoise( p ) * a;
    p = p * 2.17 + vec2( 11.3, 7.7 );
    a *= 0.48;
  }
  return n;
}

vec3 skyAddCirrus( vec3 colour, vec3 dir, float cosGamma ) {
  if ( dir.y <= 0.015 || uCirrusStrength <= 0.0 ) return colour;

  // Flat-sheet projection onto a deck a few kilometres up.
  vec2 p = ( dir.xz / dir.y ) * uCirrusScale + uCirrusDrift;
  float field = skyCirrusField( p );

  float cover = smoothstep( 0.49, 0.86, field );
  cover *= smoothstep( 0.015, 0.24, dir.y );
  cover *= uCirrusStrength;

  // Lit from below and behind by the low sun.
  float lit = pow( clamp( cosGamma * 0.5 + 0.5, 0.0, 1.0 ), 2.2 );
  vec3 cloud = mix( uCirrusShadow, uCirrusLit, lit ) * uSkyIntensity * 0.021;

  return mix( colour, colour * 0.62 + cloud, clamp( cover, 0.0, 1.0 ) );
}
`;

const DOME_VERTEX = /* glsl */ `
varying vec3 vSkyDir;
void main() {
  vec4 world = modelMatrix * vec4( position, 1.0 );
  vSkyDir = world.xyz - cameraPosition;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const DOME_FRAGMENT = /* glsl */ `
varying vec3 vSkyDir;
${SKY_RADIANCE_GLSL}
${CIRRUS_GLSL}
void main() {
  vec3 dir = normalize( vSkyDir );
  float cosGamma = dot( dir, uSunDirection );
  vec3 colour = skyRadiance( dir.y, cosGamma );
  colour = skyAddCirrus( colour, dir, cosGamma );
  gl_FragColor = vec4( colour, 1.0 );
}
`;

const LUT_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const LUT_FRAGMENT = /* glsl */ `
varying vec2 vUv;
${SKY_RADIANCE_GLSL}
void main() {
  float cosGamma = clamp( vUv.x * 2.0 - 1.0, -1.0, 1.0 );
  float mu = clamp( vUv.y * 2.0 - 1.0, -1.0, 1.0 );
  gl_FragColor = vec4( skyRadiance( mu, cosGamma ), 1.0 );
}
`;

// ---------------------------------------------------------------------------

export interface SkyOptions {
  /** 0 disables the cirrus deck entirely. Default 0.34 — deliberately faint. */
  readonly cirrusStrength?: number;
  /** Master radiance scale. Raise for a punchier sky. Default 42. */
  readonly intensity?: number;
  /** Aerosol multiplier. Above ~1.6 the sky turns to soup. Default 1. */
  readonly turbidity?: number;
  /** Edge of the LUT used for fog / aerial perspective. */
  readonly lutSize?: number;
  /** Cube face size for the baked IBL environment. 64 or 128. */
  readonly envSize?: number;
}

const SCRATCH_VEC = new THREE.Vector3();

/**
 * Direction FROM the world TOWARD the sun.
 *
 * `ATMOSPHERE.sunAzimuth` is the yaw of the direction the *light travels*, so
 * the sun itself is on the opposite bearing. With sunAzimuth = -108 deg this
 * puts the sun west-north-west, which is what the constants file documents.
 */
export function computeSunDirection(out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
  const cosE = Math.cos(ATMOSPHERE.sunElevation);
  const sinE = Math.sin(ATMOSPHERE.sunElevation);
  return out.set(Math.sin(ATMOSPHERE.sunAzimuth) * cosE, sinE, Math.cos(ATMOSPHERE.sunAzimuth) * cosE).normalize();
}

export class Sky {
  /** Inverted icosphere, parented to nothing — add it to the world scene. */
  readonly mesh: THREE.Mesh;

  /** 2D radiance LUT indexed by (dot(dir,sun), dir.y). Populated by bake(). */
  get lut(): THREE.Texture {
    return this.lutTarget.texture;
  }

  /** Prefiltered IBL environment. Null until bake() runs. */
  get environment(): THREE.Texture | null {
    return this.envTexture;
  }

  private readonly geometry: THREE.IcosahedronGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly lutMaterial: THREE.ShaderMaterial;
  private readonly lutTarget: THREE.WebGLRenderTarget;
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly sunDirection = new THREE.Vector3();
  private readonly sunColour = new THREE.Color();
  private envTexture: THREE.Texture | null = null;
  private disposed = false;

  constructor(options: SkyOptions = {}) {
    computeSunDirection(this.sunDirection);
    // The light colour is authored in constants.ts; convert the sRGB hex into
    // the renderer's linear working space once.
    this.sunColour.setHex(ATMOSPHERE.sunColour, THREE.SRGBColorSpace);

    const lutSize = options.lutSize ?? 64;

    this.uniforms = {
      uSunDirection: { value: this.sunDirection.clone() },
      uSunMu: { value: Math.sin(ATMOSPHERE.sunElevation) },
      // Zenith optical depths at 680 / 550 / 440 nm.
      uBetaRayleigh: { value: new THREE.Vector3(0.0411, 0.0973, 0.2427) },
      // Desert aerosol: very slightly blue-suppressed, essentially neutral.
      uBetaMie: { value: new THREE.Vector3(0.0405, 0.038, 0.0355) },
      // Chappuis-band absorption — this is what protects the blue overhead.
      uBetaOzone: { value: new THREE.Vector3(0.035, 0.023, 0.003) },
      uMieG: { value: 0.62 },
      uMieHeightPower: { value: 1.2 },
      uTurbidity: { value: options.turbidity ?? 1 },
      uSkyIntensity: { value: options.intensity ?? 42 },
      uSunDiscIntensity: { value: 130 },
      uSunAngularRadius: { value: 0.0075 },
      uGroundColour: { value: new THREE.Color(0xc7a271).convertSRGBToLinear() },
      uCirrusStrength: { value: options.cirrusStrength ?? 0.34 },
      uCirrusScale: { value: 0.055 },
      uCirrusDrift: { value: new THREE.Vector2(0, 0) },
      uCirrusLit: { value: new THREE.Color(0xffd2a0).convertSRGBToLinear() },
      uCirrusShadow: { value: new THREE.Color(0x8ea3c0).convertSRGBToLinear() },
    };

    this.material = new THREE.ShaderMaterial({
      name: 'sky.dome',
      uniforms: this.uniforms,
      vertexShader: DOME_VERTEX,
      fragmentShader: DOME_FRAGMENT,
      side: THREE.BackSide,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });

    // Two subdivisions is plenty: perspective-correct interpolation of a point
    // on a triangle gives the exact ray/plane intersection, so normalising it
    // in the fragment shader recovers the exact view direction regardless of
    // how coarse the sphere is.
    this.geometry = new THREE.IcosahedronGeometry(1, 2);

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'sky';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = RENDER_ORDER.Sky;
    this.mesh.layers.set(LAYER.Default);
    this.mesh.layers.enable(LAYER.Sky);

    this.lutMaterial = new THREE.ShaderMaterial({
      name: 'sky.lut',
      uniforms: this.uniforms,
      vertexShader: LUT_VERTEX,
      fragmentShader: LUT_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });

    this.lutTarget = new THREE.WebGLRenderTarget(lutSize, lutSize, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    this.lutTarget.texture.name = 'sky.lut';
  }

  /** Unit vector from the world toward the sun. */
  getSunDirection(out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.sunDirection);
  }

  /** Linear-space sun colour, matching ATMOSPHERE.sunColour. */
  getSunColour(out: THREE.Color = new THREE.Color()): THREE.Color {
    return out.copy(this.sunColour);
  }

  /** Master radiance scale, exposed so the grade can be balanced against it. */
  get intensity(): number {
    return this.uniforms.uSkyIntensity.value as number;
  }

  /**
   * One-shot GPU bake. The sun does not move, so this runs exactly once at
   * boot: it fills the fog LUT and prefilters a small environment cube for IBL
   * on metals. Safe to call again after a context restore.
   */
  bake(renderer: THREE.WebGLRenderer, envSize = 128): void {
    if (this.disposed) return;
    this.bakeLut(renderer);
    this.bakeEnvironment(renderer, envSize);
  }

  private bakeLut(renderer: THREE.WebGLRenderer): void {
    const quad = new FullScreenTri(this.lutMaterial);
    const previousTarget = renderer.getRenderTarget();
    const previousAutoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.lutTarget);
    quad.render(renderer);
    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = previousAutoClear;
    quad.dispose();
  }

  private bakeEnvironment(renderer: THREE.WebGLRenderer, envSize: number): void {
    const cubeTarget = new THREE.WebGLCubeRenderTarget(envSize, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    const cubeCamera = new THREE.CubeCamera(0.05, 4, cubeTarget);

    // A throwaway proxy so the live mesh's transform is never disturbed.
    const proxy = new THREE.Mesh(this.geometry, this.material);
    proxy.frustumCulled = false;
    const scene = new THREE.Scene();
    scene.add(proxy);

    const previousTarget = renderer.getRenderTarget();
    cubeCamera.update(renderer, scene);
    renderer.setRenderTarget(previousTarget);

    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileCubemapShader();
    const prefiltered = pmrem.fromCubemap(cubeTarget.texture);
    pmrem.dispose();

    this.envTexture?.dispose();
    this.envTexture = prefiltered.texture;
    this.envTexture.name = 'sky.environment';

    scene.remove(proxy);
    cubeTarget.dispose();
  }

  /**
   * Presentation only: keeps the dome centred on the eye and drifts the cirrus.
   * Never touches gameplay state.
   */
  frameUpdate(dt: number, cameraPosition: THREE.Vector3): void {
    this.mesh.position.copy(cameraPosition);
    this.mesh.updateMatrix();
    this.mesh.matrixWorldNeedsUpdate = true;

    const drift = this.uniforms.uCirrusDrift.value as THREE.Vector2;
    drift.x += dt * 0.0042;
    drift.y += dt * 0.0017;
  }

  /**
   * CPU-side approximation of the dome colour along `direction`. Used for
   * one-off queries (debug readouts, art checks). The per-pixel path uses the
   * baked LUT instead; this is a convenience, not a hot path.
   */
  sampleDirection(direction: THREE.Vector3, out: THREE.Color = new THREE.Color()): THREE.Color {
    SCRATCH_VEC.copy(direction).normalize();
    const mu = SCRATCH_VEC.y;
    const cosGamma = SCRATCH_VEC.dot(this.sunDirection);
    return evaluateSkyRadianceCpu(this.uniforms, mu, cosGamma, out);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.geometry.dispose();
    this.material.dispose();
    this.lutMaterial.dispose();
    this.lutTarget.dispose();
    this.envTexture?.dispose();
    this.envTexture = null;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * Minimal full-screen triangle. Kept local so sky.ts has no dependency on the
 * post-processing chain — the sky must be bakeable before postfx exists.
 */
export class FullScreenTri {
  private readonly geometry: THREE.BufferGeometry;
  private readonly mesh: THREE.Mesh;
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly scene = new THREE.Scene();

  constructor(material: THREE.Material) {
    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    this.geometry.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2),
    );
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  set material(material: THREE.Material) {
    this.mesh.material = material;
  }

  render(renderer: THREE.WebGLRenderer): void {
    renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.geometry.dispose();
  }
}

const CPU_TMP = new THREE.Vector3();

/** Mirrors skyRadiance() closely enough for colour queries off the hot path. */
function evaluateSkyRadianceCpu(
  uniforms: Record<string, THREE.IUniform>,
  mu: number,
  cosGamma: number,
  out: THREE.Color,
): THREE.Color {
  const betaR = uniforms.uBetaRayleigh.value as THREE.Vector3;
  const betaMBase = uniforms.uBetaMie.value as THREE.Vector3;
  const betaO = uniforms.uBetaOzone.value as THREE.Vector3;
  const g = uniforms.uMieG.value as number;
  const heightPower = uniforms.uMieHeightPower.value as number;
  const turbidity = uniforms.uTurbidity.value as number;
  const intensity = uniforms.uSkyIntensity.value as number;
  const sunMu = uniforms.uSunMu.value as number;

  const amView = airMassCpu(mu);
  const amViewMie = Math.pow(amView, heightPower);
  const ozView = ozoneMassCpu(mu);

  const sunPathScale = 0.34 + (1 - 0.34) * Math.min(Math.max(1 - mu * 1.15, 0), 1);
  const amSun = Math.max(airMassCpu(sunMu) * sunPathScale, 1);
  const amSunMie = Math.pow(amSun, heightPower);
  const ozSun = Math.max(ozoneMassCpu(sunMu) * sunPathScale, 1);

  CPU_TMP.copy(betaMBase).multiplyScalar(turbidity);
  const phaseR = 0.0596831036594607 * (1 + cosGamma * cosGamma);
  const g2 = g * g;
  const denom = Math.max(1 + g2 - 2 * g * cosGamma, 1e-4);
  const phaseM = (1 - g2) / (4 * Math.PI * denom * Math.sqrt(denom));

  const channel = (r: number, m: number, o: number): number => {
    const extView = r * amView + m * amViewMie + o * ozView;
    const extSun = r * amSun + m * amSunMie + o * ozSun;
    const scatter = r * amView * phaseR + m * amViewMie * phaseM;
    return (scatter / Math.max(extView, 1e-4)) * (1 - Math.exp(-extView)) * Math.exp(-extSun);
  };

  out.setRGB(
    channel(betaR.x, CPU_TMP.x, betaO.x) * intensity,
    channel(betaR.y, CPU_TMP.y, betaO.y) * intensity,
    channel(betaR.z, CPU_TMP.z, betaO.z) * intensity,
    THREE.LinearSRGBColorSpace,
  );
  return out;
}

function airMassCpu(mu: number): number {
  const m = Math.min(Math.max(mu, -0.12), 1);
  const zenithDeg = (Math.acos(Math.min(Math.max(m, -1), 1)) * 180) / Math.PI;
  return 1 / (m + 0.15 * Math.pow(Math.max(93.885 - zenithDeg, 1e-3), -1.253));
}

function ozoneMassCpu(mu: number): number {
  const m = Math.max(mu, 0);
  return Math.min(1 / Math.sqrt(m * m + 0.0025), 20);
}
