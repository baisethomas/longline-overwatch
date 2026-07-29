/**
 * ============================================================================
 * ATMOSPHERE — exponential height fog + aerial perspective
 * ============================================================================
 *
 * The single most important thing this file does is make a mesa at 1.4 km and
 * a sandbag at 40 m sit in the SAME air. Three's built-in fog cannot do that:
 * it is a flat colour, so distant terrain reads as a cut-out pasted over the
 * sky. Here the fog colour is sampled from the baked sky radiance LUT along the
 * view direction, which is what aerial perspective physically is — the light
 * scattered into the line of sight is the same light the sky is made of.
 *
 * HOW IT ATTACHES
 *   `patchMaterial(material)` chains onto whatever `onBeforeCompile` the
 *   material already has (terrain splat, fabric ripple and vegetation sway all
 *   use one) and injects:
 *     vertex    a world-position varying, instancing/batching aware
 *     fragment  the fog blend, placed immediately after <opaque_fragment> so it
 *               lands in LINEAR space, before tone mapping — which is where fog
 *               belongs and is also the only placement that behaves identically
 *               whether the frame is tone mapped in-material (no-post fallback)
 *               or in the grade pass (post chain active).
 *   Three's own fog is switched off on patched materials so the two can never
 *   double up.
 *
 * INTEGRATION
 *   Every uniform is shared by reference across every patched material, so one
 *   write updates the whole world. `Atmosphere.patchTree(root)` walks a subtree
 *   and is idempotent — call it again whenever new geometry is added.
 *
 * Nothing here allocates per frame.
 */
import * as THREE from 'three';

import { ATMOSPHERE } from '../core/constants';
import { clamp01 } from '../core/units';
import type { QualitySettings } from '../core/types';
import { computeSunDirection } from './sky';

// ---------------------------------------------------------------------------
// Shared uniform block
// ---------------------------------------------------------------------------

export interface AtmosphereUniforms {
  /** Baked sky radiance LUT: u = dot(dir, sun) remapped, v = dir.y remapped. */
  readonly uAtmSkyLut: THREE.IUniform<THREE.Texture | null>;
  readonly uAtmSunDirection: THREE.IUniform<THREE.Vector3>;
  /** Warm dust tint blended over the sampled sky radiance. */
  readonly uAtmFogTint: THREE.IUniform<THREE.Color>;
  /** x: density at datum, y: height falloff, z: datum altitude, w: max opacity. */
  readonly uAtmFogParams: THREE.IUniform<THREE.Vector4>;
  /** x: aerial start, y: aerial end, z: aerial strength, w: LUT radiance scale. */
  readonly uAtmAerial: THREE.IUniform<THREE.Vector4>;
  /** How far the dust tint pulls the fog away from pure sky radiance, 0..1. */
  readonly uAtmTintMix: THREE.IUniform<number>;
  /** Seconds since boot. Reserved for slow haze drift. */
  readonly uAtmTime: THREE.IUniform<number>;
}

const createUniforms = (): AtmosphereUniforms => ({
  uAtmSkyLut: { value: null },
  uAtmSunDirection: { value: computeSunDirection() },
  uAtmFogTint: { value: new THREE.Color(ATMOSPHERE.fogColour).convertSRGBToLinear() },
  uAtmFogParams: {
    value: new THREE.Vector4(ATMOSPHERE.fogDensity, ATMOSPHERE.fogHeightFalloff, 0, 0.985),
  },
  uAtmAerial: {
    value: new THREE.Vector4(
      ATMOSPHERE.aerialStart,
      ATMOSPHERE.aerialEnd,
      ATMOSPHERE.aerialStrength,
      1,
    ),
  },
  uAtmTintMix: { value: 0.26 },
  uAtmTime: { value: 0 },
});

/**
 * Process-wide block. There is exactly one atmosphere in this game and every
 * material must agree with it, so a module singleton is the honest model — it
 * is what lets `patchMaterial(material)` keep the one-argument signature the
 * rest of the project expects.
 */
const UNIFORMS: AtmosphereUniforms = createUniforms();

/** The live shared uniform block. Written by `Atmosphere`, read by materials. */
export const atmosphereUniforms = (): AtmosphereUniforms => UNIFORMS;

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

const VERTEX_HEAD = /* glsl */ `
varying vec3 vAtmWorldPosition;
`;

const VERTEX_BODY = /* glsl */ `
{
  vec4 atmWorld = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    atmWorld = batchingMatrix * atmWorld;
  #endif
  #ifdef USE_INSTANCING
    atmWorld = instanceMatrix * atmWorld;
  #endif
  vAtmWorldPosition = ( modelMatrix * atmWorld ).xyz;
}
`;

const FRAGMENT_HEAD = /* glsl */ `
varying vec3 vAtmWorldPosition;
uniform sampler2D uAtmSkyLut;
uniform vec3 uAtmSunDirection;
uniform vec3 uAtmFogTint;
uniform vec4 uAtmFogParams;
uniform vec4 uAtmAerial;
uniform float uAtmTintMix;

/** Radiance scattered into the line of sight, straight off the sky LUT. */
vec3 atmInscatter( vec3 dir ) {
  float mu = clamp( dir.y, -1.0, 1.0 );
  float cosGamma = clamp( dot( dir, uAtmSunDirection ), -1.0, 1.0 );
  vec2 uv = vec2( cosGamma * 0.5 + 0.5, mu * 0.5 + 0.5 );
  vec3 sky = texture2D( uAtmSkyLut, uv ).rgb * uAtmAerial.w;
  // A little of the authored dust colour, weighted by how bright the sky is in
  // that direction so the near haze never goes brighter than the air it is in.
  float lum = dot( sky, vec3( 0.2126, 0.7152, 0.0722 ) );
  vec3 dust = uAtmFogTint * ( 0.30 + 0.70 * lum );
  return mix( sky, dust, uAtmTintMix );
}

/**
 * Closed-form integral of an exponentially decaying density along the ray.
 *   density(h) = d0 * exp( -k * ( h - datum ) )
 *   optical    = integral over [0, dist]
 */
float atmOpticalDepth( vec3 origin, vec3 dir, float dist ) {
  float d0 = uAtmFogParams.x;
  float k = uAtmFogParams.y;
  float base = d0 * exp( -k * ( origin.y - uAtmFogParams.z ) );
  float ky = k * dir.y;
  float optical;
  if ( abs( ky ) < 1.0e-5 ) {
    optical = base * dist;
  } else {
    optical = base * ( 1.0 - exp( -ky * dist ) ) / ky;
  }
  // Extra haze with distance: this is the term that separates the mesas.
  optical *= 1.0 + uAtmAerial.z * smoothstep( uAtmAerial.x, uAtmAerial.y, dist );
  return max( optical, 0.0 );
}
`;

const FRAGMENT_BODY = /* glsl */ `
{
  vec3 atmDelta = vAtmWorldPosition - cameraPosition;
  float atmDist = length( atmDelta );
  if ( atmDist > 1.0e-4 ) {
    vec3 atmDir = atmDelta / atmDist;
    float atmOptical = atmOpticalDepth( cameraPosition, atmDir, atmDist );
    float atmFactor = min( 1.0 - exp( -atmOptical ), uAtmFogParams.w );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, atmInscatter( atmDir ), atmFactor );
  }
}
`;

// ---------------------------------------------------------------------------
// Patching
// ---------------------------------------------------------------------------

const PATCH_FLAG = '__longlineAtmosphere';
const patched = new WeakSet<THREE.Material>();

interface PatchableMaterial extends THREE.Material {
  [PATCH_FLAG]?: boolean;
  /** Present on every built-in mesh material; absent from the base type. */
  fog?: boolean;
}

const VERTEX_ANCHORS = ['#include <project_vertex>', '#include <begin_vertex>'];
const FRAGMENT_ANCHORS = ['#include <opaque_fragment>', '#include <output_fragment>'];

/**
 * Inject height fog into a standard-pipeline material. Safe to call more than
 * once on the same material and safe on a material that already owns an
 * `onBeforeCompile` — the existing hook runs first, then ours.
 *
 * Materials whose shaders have no recognisable anchor (raw shaders, the sky
 * dome, full-screen passes) are left completely alone.
 */
export function patchMaterial(material: THREE.Material | null | undefined): void {
  if (!material) return;
  const target = material as PatchableMaterial;
  if (patched.has(material) || target[PATCH_FLAG] === true) return;
  patched.add(material);
  target[PATCH_FLAG] = true;

  // Our fog replaces three's entirely; letting both run would double-blend.
  if ('fog' in target) target.fog = false;

  const previousCompile = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;

  material.onBeforeCompile = function atmosphereBeforeCompile(shader, renderer) {
    previousCompile.call(this, shader, renderer);

    const vertexAnchor = VERTEX_ANCHORS.find((a) => shader.vertexShader.includes(a));
    const fragmentAnchor = FRAGMENT_ANCHORS.find((a) => shader.fragmentShader.includes(a));
    if (!vertexAnchor || !fragmentAnchor) return;

    shader.uniforms.uAtmSkyLut = UNIFORMS.uAtmSkyLut;
    shader.uniforms.uAtmSunDirection = UNIFORMS.uAtmSunDirection;
    shader.uniforms.uAtmFogTint = UNIFORMS.uAtmFogTint;
    shader.uniforms.uAtmFogParams = UNIFORMS.uAtmFogParams;
    shader.uniforms.uAtmAerial = UNIFORMS.uAtmAerial;
    shader.uniforms.uAtmTintMix = UNIFORMS.uAtmTintMix;

    shader.vertexShader =
      VERTEX_HEAD + shader.vertexShader.replace(vertexAnchor, vertexAnchor + VERTEX_BODY);
    shader.fragmentShader =
      FRAGMENT_HEAD + shader.fragmentShader.replace(fragmentAnchor, fragmentAnchor + FRAGMENT_BODY);
  };

  material.customProgramCacheKey = function atmosphereCacheKey() {
    return `${previousKey.call(this)}|atm-fog`;
  };

  material.needsUpdate = true;
}

/** Patch every material on `root` and its descendants. Idempotent and cheap. */
export function patchTree(root: THREE.Object3D | null | undefined): void {
  if (!root) return;
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (!material) return;
    if (Array.isArray(material)) {
      for (let i = 0; i < material.length; i++) patchMaterial(material[i]);
    } else {
      patchMaterial(material);
    }
  });
}

// ---------------------------------------------------------------------------
// Atmosphere
// ---------------------------------------------------------------------------

export interface AtmosphereOptions {
  /** Radiance scale applied to LUT samples. 1 keeps fog exactly sky-coloured. */
  readonly lutScale?: number;
  /** 0 = pure sky radiance, 1 = pure authored dust colour. Default 0.26. */
  readonly tintMix?: number;
}

/**
 * Owns the shared fog state. One instance, created by the renderer.
 */
export class Atmosphere {
  readonly uniforms: AtmosphereUniforms = UNIFORMS;

  private elapsed = 0;
  private densityScale = 1;

  constructor(options: AtmosphereOptions = {}) {
    UNIFORMS.uAtmAerial.value.w = options.lutScale ?? 1;
    UNIFORMS.uAtmTintMix.value = clamp01(options.tintMix ?? 0.26);
    computeSunDirection(UNIFORMS.uAtmSunDirection.value);
    this.applyDensity();
  }

  /** Bind the sky's baked radiance LUT. Call once the sky has been baked. */
  setSkyLut(texture: THREE.Texture | null): void {
    UNIFORMS.uAtmSkyLut.value = texture;
  }

  /** Keep the fog's idea of the sun in step with the light. */
  setSunDirection(direction: THREE.Vector3): void {
    UNIFORMS.uAtmSunDirection.value.copy(direction).normalize();
  }

  /**
   * Lower presets thin the air slightly: without SSAO and with a shorter shadow
   * distance, heavy fog reads as mud rather than distance.
   */
  setQuality(quality: QualitySettings): void {
    this.densityScale = quality.ssao ? 1 : 0.9;
    UNIFORMS.uAtmAerial.value.x = ATMOSPHERE.aerialStart;
    UNIFORMS.uAtmAerial.value.y = ATMOSPHERE.aerialEnd;
    UNIFORMS.uAtmAerial.value.z = ATMOSPHERE.aerialStrength;
    this.applyDensity();
  }

  /** Presentation only — no gameplay state lives here. */
  frameUpdate(dt: number): void {
    this.elapsed += dt;
    UNIFORMS.uAtmTime.value = this.elapsed;
  }

  /** Convenience passthroughs so callers need only hold the instance. */
  patchMaterial(material: THREE.Material | null | undefined): void {
    patchMaterial(material);
  }

  patchTree(root: THREE.Object3D | null | undefined): void {
    patchTree(root);
  }

  /**
   * CPU-side fog opacity between two points. Mirrors the shader exactly; used
   * by the HUD range readout and by art checks, never per pixel.
   */
  opacityBetween(from: THREE.Vector3, to: THREE.Vector3): number {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist < 1e-4) return 0;
    const params = UNIFORMS.uAtmFogParams.value;
    const aerial = UNIFORMS.uAtmAerial.value;
    const base = params.x * Math.exp(-params.y * (from.y - params.z));
    const ky = params.y * (dy / dist);
    let optical =
      Math.abs(ky) < 1e-5 ? base * dist : (base * (1 - Math.exp(-ky * dist))) / ky;
    const t = clamp01((dist - aerial.x) / Math.max(aerial.y - aerial.x, 1e-3));
    optical *= 1 + aerial.z * (t * t * (3 - 2 * t));
    return Math.min(1 - Math.exp(-Math.max(optical, 0)), params.w);
  }

  dispose(): void {
    UNIFORMS.uAtmSkyLut.value = null;
  }

  private applyDensity(): void {
    UNIFORMS.uAtmFogParams.value.x = ATMOSPHERE.fogDensity * this.densityScale;
    UNIFORMS.uAtmFogParams.value.y = ATMOSPHERE.fogHeightFalloff;
  }
}
