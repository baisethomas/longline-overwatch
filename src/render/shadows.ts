/**
 * ============================================================================
 * SUN SHADOWS — practical cascaded shadow maps for an 11.5 degree sun
 * ============================================================================
 *
 * The sun sits eleven and a half degrees above the horizon, so every shadow in
 * this piece is roughly five times longer than the thing casting it. A 24 m
 * antenna mast lays 118 m of shadow across the compound. That single fact
 * drives every decision here:
 *
 *   * the shadow volume is extended a long way UP-SUN (light-space +Z) so those
 *     casters are inside the depth range even when the caster itself is well
 *     outside the region being shaded;
 *   * bias is done almost entirely with `normalBias` (a world-space offset
 *     along the surface normal) because a constant depth bias large enough to
 *     stop acne at grazing incidence would detach every shadow from its object;
 *   * splits are logarithmic-weighted, because the interesting range runs from
 *     a sandbag 1.5 m from the player's eye to a wall 560 m away.
 *
 * HOW THE CASCADES ARE WIRED
 *   Three has no cascade support. Rather than fight it, we exploit two facts:
 *   a DirectionalLight with intensity 0 still renders its shadow map and still
 *   publishes `directionalShadowMap[i]` / `vDirectionalShadowCoord[i]`, and the
 *   `lights_fragment_begin` chunk can be rewritten per material. So:
 *
 *     cascade 0   full-intensity sun. Its shadow lookup is replaced with a
 *                 nearest-cascade-wins selection across all cascades.
 *     cascade 1+  intensity 0 — contributes no light, only a shadow map.
 *
 *   The rewrite is done by reading three's OWN chunk source at runtime and
 *   substituting one statement. If that statement is not found (a three version
 *   we do not know), the patch is skipped and the renderer degrades to a single
 *   well-fitted cascade with no visual glitch and no shader risk.
 *
 * STABILITY
 *   Each cascade fits the bounding SPHERE of its view-frustum slice, so the
 *   fitted radius is independent of camera orientation, and the fitted centre
 *   is snapped to whole shadow-map texels in light space. Together those stop
 *   the shadow edges crawling as the player pans — the artefact that makes a
 *   scoped 8x view unusable.
 *
 * Zero allocation per frame.
 */
import * as THREE from 'three';

import { ATMOSPHERE } from '../core/constants';
import type { QualitySettings } from '../core/types';
import { clamp, rad } from '../core/units';
import { computeSunDirection } from './sky';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Cascade splits are blended between uniform and logarithmic by this weight. */
const SPLIT_LAMBDA = 0.8;
/** Cascades never start closer than this; a 0.08 m split is degenerate. */
const MIN_SPLIT_NEAR = 0.6;
/** Hard ceiling on the fitted distance, metres. The far mesas are unshadowed. */
const MAX_FIT_DISTANCE = 900;
/** FOV the preset shadow distances are authored against. */
const REFERENCE_FOV = 74;
/** Extra depth range up-sun, metres. This is what catches the tall casters. */
const UP_SUN_MARGIN = 420;
/** Fraction of a texel used as the cascade cross-fade band, in shadow-coord units. */
const CASCADE_FADE = 0.055;
/** normalBias is scaled off texel size and clamped into this window, metres. */
const NORMAL_BIAS_MIN = 0.02;
const NORMAL_BIAS_MAX = 0.30;
const NORMAL_BIAS_SCALE = 2.2;
/**
 * Effective PCF kernel width in texels. The comparison is taken over a
 * neighbourhood, so the depth error to defeat is the error across the whole
 * kernel, not across one texel.
 */
const PCF_KERNEL_TEXELS = 1.6;
/** Headroom on the computed depth bias. Below ~1.15 the acne comes back. */
const DEPTH_BIAS_SAFETY = 1.25;
/** Ceiling on the depth bias in normalised units, so a cascade cannot detach. */
const DEPTH_BIAS_MAX = 0.006;

const MAX_CASCADES = 4;

// ---------------------------------------------------------------------------
// Scratch — module scope, never allocated per frame
// ---------------------------------------------------------------------------

const scratchForward = new THREE.Vector3();
const scratchCentre = new THREE.Vector3();
const scratchAxisX = new THREE.Vector3();
const scratchAxisY = new THREE.Vector3();
const scratchAxisZ = new THREE.Vector3();
const scratchUp = new THREE.Vector3(0, 1, 0);
const scratchPosition = new THREE.Vector3();

// ---------------------------------------------------------------------------
// The lights_fragment_begin rewrite
// ---------------------------------------------------------------------------

const shadowLookup = (index: number): string =>
  `getShadow( directionalShadowMap[ ${index} ], directionalLightShadows[ ${index} ].shadowMapSize, ` +
  `directionalLightShadows[ ${index} ].shadowIntensity, directionalLightShadows[ ${index} ].shadowBias, ` +
  `directionalLightShadows[ ${index} ].shadowRadius, vDirectionalShadowCoord[ ${index} ] )`;

/**
 * `weight` is 1 deep inside a cascade, ramping to 0 across a thin band at its
 * border and exactly 0 outside it — including outside in depth, which is what
 * stops a cascade claiming fragments behind its far plane.
 */
const cascadeWeight = (index: number): string => `
      vec3 csmC${index} = vDirectionalShadowCoord[ ${index} ].xyz / vDirectionalShadowCoord[ ${index} ].w;
      float csmW${index} = ( csmC${index}.z > 1.0 || csmC${index}.z < 0.0 ) ? 0.0 : smoothstep(
        0.0, ${CASCADE_FADE.toFixed(4)},
        min( min( csmC${index}.x, csmC${index}.y ), min( 1.0 - csmC${index}.x, 1.0 - csmC${index}.y ) ) );`;

const CASCADE_SELECT_GLSL = /* glsl */ `
#if ( UNROLLED_LOOP_INDEX == 0 ) && ( NUM_DIR_LIGHT_SHADOWS > 1 )
    {
${cascadeWeight(0)}
      #if NUM_DIR_LIGHT_SHADOWS > 2
${cascadeWeight(1)}
      #endif
      #if NUM_DIR_LIGHT_SHADOWS > 3
${cascadeWeight(2)}
      #endif

      float csmShadow;
      if ( csmW0 > 0.0 ) {
        csmShadow = ${shadowLookup(0)};
        if ( csmW0 < 1.0 ) csmShadow = mix( ${shadowLookup(1)}, csmShadow, csmW0 );
      }
      #if NUM_DIR_LIGHT_SHADOWS > 2
      else if ( csmW1 > 0.0 ) {
        csmShadow = ${shadowLookup(1)};
        if ( csmW1 < 1.0 ) csmShadow = mix( ${shadowLookup(2)}, csmShadow, csmW1 );
      }
      #endif
      #if NUM_DIR_LIGHT_SHADOWS > 3
      else if ( csmW2 > 0.0 ) {
        csmShadow = ${shadowLookup(2)};
        if ( csmW2 < 1.0 ) csmShadow = mix( ${shadowLookup(3)}, csmShadow, csmW2 );
      }
      #endif
      else {
        #if NUM_DIR_LIGHT_SHADOWS > 3
          csmShadow = ${shadowLookup(3)};
        #elif NUM_DIR_LIGHT_SHADOWS > 2
          csmShadow = ${shadowLookup(2)};
        #else
          csmShadow = ${shadowLookup(1)};
        #endif
      }

      directLight.color *= ( directLight.visible && receiveShadow ) ? csmShadow : 1.0;
    }
#else
    directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
#endif
`;

const ORIGINAL_SHADOW_STATEMENT =
  'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], ' +
  'directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, ' +
  'directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

let cascadeChunkCache: string | null | undefined;

/**
 * Build the patched chunk from three's live source. Returns null when the
 * expected statement is absent, which is the signal to run single-cascade.
 */
function cascadeChunk(): string | null {
  if (cascadeChunkCache !== undefined) return cascadeChunkCache;
  const source = THREE.ShaderChunk.lights_fragment_begin;
  cascadeChunkCache =
    typeof source === 'string' && source.includes(ORIGINAL_SHADOW_STATEMENT)
      ? source.replace(ORIGINAL_SHADOW_STATEMENT, CASCADE_SELECT_GLSL)
      : null;
  return cascadeChunkCache;
}

/** True when the running three exposes the chunk shape the cascade patch needs. */
export const cascadeSupportAvailable = (): boolean => cascadeChunk() !== null;

const PATCH_FLAG = '__longlineCascades';
const patchedMaterials = new WeakSet<THREE.Material>();

interface PatchableMaterial extends THREE.Material {
  [PATCH_FLAG]?: boolean;
}

/**
 * Give a lit material cascade-aware shadow lookups. Unlit materials and any
 * material that does not use the standard lighting chunk are untouched, and an
 * unpatched material still renders correctly — it simply only sees cascade 0.
 */
export function patchMaterial(material: THREE.Material | null | undefined): void {
  if (!material) return;
  const chunk = cascadeChunk();
  if (chunk === null) return;
  const target = material as PatchableMaterial;
  if (patchedMaterials.has(material) || target[PATCH_FLAG] === true) return;
  patchedMaterials.add(material);
  target[PATCH_FLAG] = true;

  const previousCompile = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;

  material.onBeforeCompile = function cascadeBeforeCompile(shader, renderer) {
    previousCompile.call(this, shader, renderer);
    if (!shader.fragmentShader.includes('#include <lights_fragment_begin>')) return;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_begin>',
      chunk,
    );
  };

  material.customProgramCacheKey = function cascadeCacheKey() {
    return `${previousKey.call(this)}|atm-csm`;
  };

  material.needsUpdate = true;
}

/** Patch every material under `root`. Idempotent; safe to re-run. */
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
// SunShadows
// ---------------------------------------------------------------------------

interface Cascade {
  readonly light: THREE.DirectionalLight;
  /** View-space near/far of this split, metres. */
  near: number;
  far: number;
  /** Fitted radius, metres. */
  radius: number;
}

export interface SunShadowOptions {
  readonly quality: QualitySettings;
  /** Overrides ATMOSPHERE.sunIntensity when supplied. */
  readonly intensity?: number;
  /** Set false to run a single fitted cascade regardless of the preset. */
  readonly cascades?: boolean;
}

export class SunShadows {
  /** Parent for every cascade light and its target. Add this to the scene. */
  readonly group = new THREE.Group();
  /** The light that actually carries the sun's radiance. */
  readonly light: THREE.DirectionalLight;
  /** Unit vector from the world toward the sun. */
  readonly direction = new THREE.Vector3();

  private readonly cascades: Cascade[] = [];
  private readonly allowCascades: boolean;
  private quality: QualitySettings;
  private activeCount = 1;
  private mapSize = 2048;
  private disposed = false;

  constructor(options: SunShadowOptions) {
    this.quality = options.quality;
    this.allowCascades = (options.cascades ?? true) && cascadeSupportAvailable();
    computeSunDirection(this.direction);

    this.group.name = 'sun.rig';
    this.group.matrixAutoUpdate = true;

    for (let i = 0; i < MAX_CASCADES; i++) {
      const light = new THREE.DirectionalLight(0xffffff, 0);
      light.name = `sun.cascade${i}`;
      light.castShadow = true;
      light.visible = false;
      light.matrixAutoUpdate = true;
      light.target.matrixAutoUpdate = true;
      light.shadow.autoUpdate = true;
      light.shadow.bias = -0.0005;
      light.shadow.normalBias = NORMAL_BIAS_MIN;
      light.shadow.camera.near = 0.5;
      light.shadow.camera.far = 1000;
      this.group.add(light);
      this.group.add(light.target);
      this.cascades.push({ light, near: 0.1, far: 100, radius: 50 });
    }

    this.light = this.cascades[0].light;
    this.light.color.setHex(ATMOSPHERE.sunColour, THREE.SRGBColorSpace);
    this.light.intensity = options.intensity ?? ATMOSPHERE.sunIntensity;

    this.applyQuality();
  }

  /** How many shadow maps are actually being rendered this frame. */
  get cascadeCount(): number {
    return this.activeCount;
  }

  /** Configure the renderer's shadow map state to match the preset. */
  configureRenderer(renderer: THREE.WebGLRenderer): void {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = this.quality.softShadows
      ? THREE.PCFSoftShadowMap
      : THREE.PCFShadowMap;
    renderer.shadowMap.needsUpdate = true;
  }

  setQuality(quality: QualitySettings, renderer?: THREE.WebGLRenderer): void {
    this.quality = quality;
    this.applyQuality();
    if (renderer) this.configureRenderer(renderer);
  }

  /**
   * Fit every cascade to the current view. Presentation only — call once per
   * rendered frame, before the renderer walks the scene.
   */
  update(camera: THREE.PerspectiveCamera): void {
    if (this.disposed) return;

    const aspect = camera.aspect > 0 ? camera.aspect : 1;
    const tanHalf = Math.tan(rad(camera.fov) * 0.5);
    const referenceTan = Math.tan(rad(REFERENCE_FOV) * 0.5);
    // Narrowing the FOV shrinks the frustum cross-section, so the same texel
    // budget reaches much further. This is what puts crisp shadows on the
    // compound the moment the player goes to glass.
    const zoom = clamp(referenceTan / Math.max(tanHalf, 1e-4), 1, 16);
    const fitDistance = Math.min(this.quality.shadowDistance * zoom, MAX_FIT_DISTANCE);
    const nearBase = Math.max(camera.near, MIN_SPLIT_NEAR);

    camera.getWorldDirection(scratchForward);
    if (scratchForward.lengthSq() < 1e-8) scratchForward.set(0, 0, -1);

    // Light-space basis. Constant frame to frame, which is what makes texel
    // snapping actually stabilise anything.
    scratchAxisZ.copy(this.direction).normalize();
    scratchUp.set(0, 1, 0);
    if (Math.abs(scratchAxisZ.y) > 0.995) scratchUp.set(0, 0, 1);
    scratchAxisX.crossVectors(scratchUp, scratchAxisZ).normalize();
    scratchAxisY.crossVectors(scratchAxisZ, scratchAxisX).normalize();

    const count = this.activeCount;
    let splitNear = nearBase;
    for (let i = 0; i < count; i++) {
      const cascade = this.cascades[i];
      const splitFar = this.splitDistance(i + 1, count, nearBase, fitDistance);
      cascade.near = splitNear;
      cascade.far = splitFar;
      this.fitCascade(cascade, camera, aspect, tanHalf, splitNear, splitFar);
      splitNear = splitFar;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const cascade of this.cascades) {
      cascade.light.shadow.map?.dispose();
      cascade.light.shadow.dispose();
      cascade.light.dispose();
      this.group.remove(cascade.light.target);
      this.group.remove(cascade.light);
    }
    this.cascades.length = 0;
    this.group.removeFromParent();
  }

  // -------------------------------------------------------------------------

  private applyQuality(): void {
    const requested = clamp(Math.round(this.quality.shadowCascades), 1, MAX_CASCADES);
    this.activeCount = this.allowCascades ? requested : 1;
    const size = clamp(Math.round(this.quality.shadowMapSize), 256, 4096);
    const sizeChanged = size !== this.mapSize;
    this.mapSize = size;

    for (let i = 0; i < this.cascades.length; i++) {
      const light = this.cascades[i].light;
      const active = i < this.activeCount;
      light.visible = active;
      light.castShadow = active;
      if (i > 0) light.intensity = 0;
      light.shadow.radius = this.quality.softShadows ? 2 : 1;
      if (sizeChanged || light.shadow.mapSize.x !== size) {
        light.shadow.mapSize.set(size, size);
        // The map is sized at creation; force three to rebuild it.
        light.shadow.map?.dispose();
        light.shadow.map = null;
      }
    }
  }

  /** Uniform/logarithmic blended split, the standard practical distribution. */
  private splitDistance(
    index: number,
    count: number,
    near: number,
    far: number,
  ): number {
    if (index >= count) return far;
    const t = index / count;
    const uniform = near + (far - near) * t;
    const logarithmic = near * Math.pow(far / near, t);
    return uniform + (logarithmic - uniform) * SPLIT_LAMBDA;
  }

  private fitCascade(
    cascade: Cascade,
    camera: THREE.PerspectiveCamera,
    aspect: number,
    tanHalf: number,
    near: number,
    far: number,
  ): void {
    // Bounding sphere of the frustum slice. Orientation independent, so the
    // radius — and therefore the texel size — never changes as the player pans.
    const k = Math.hypot(1, aspect) * tanHalf;
    const k2 = k * k;
    let centreZ: number;
    let radius: number;
    if (k2 >= (far - near) / (far + near)) {
      centreZ = far;
      radius = far * k;
    } else {
      centreZ = 0.5 * (far + near) * (1 + k2);
      const a = (far - near) * (far - near);
      const b = 2 * (far * far + near * near) * k2;
      const c = (far + near) * (far + near) * k2 * k2;
      radius = 0.5 * Math.sqrt(a + b + c);
    }
    radius = Math.max(radius, 1);
    cascade.radius = radius;

    scratchCentre.copy(camera.position).addScaledVector(scratchForward, centreZ);

    // Snap the centre to whole texels along the light's own axes.
    const texel = (radius * 2) / this.mapSize;
    const lx = scratchCentre.dot(scratchAxisX);
    const ly = scratchCentre.dot(scratchAxisY);
    const lz = scratchCentre.dot(scratchAxisZ);
    const sx = Math.round(lx / texel) * texel;
    const sy = Math.round(ly / texel) * texel;
    scratchCentre
      .copy(scratchAxisX)
      .multiplyScalar(sx)
      .addScaledVector(scratchAxisY, sy)
      .addScaledVector(scratchAxisZ, lz);

    const light = cascade.light;
    light.target.position.copy(scratchCentre);
    scratchPosition
      .copy(scratchCentre)
      .addScaledVector(scratchAxisZ, radius + UP_SUN_MARGIN);
    light.position.copy(scratchPosition);

    const shadowCamera = light.shadow.camera;
    shadowCamera.left = -radius;
    shadowCamera.right = radius;
    shadowCamera.top = radius;
    shadowCamera.bottom = -radius;
    shadowCamera.near = 0.5;
    shadowCamera.far = radius * 2 + UP_SUN_MARGIN + 1;
    shadowCamera.updateProjectionMatrix();

    // ---- bias -------------------------------------------------------------
    // On a horizontal surface with the sun at 11.5 degrees, the depth stored
    // for one shadow texel changes by texel / tan(elevation) METRES across that
    // texel — at a 2 cm texel that is 10 cm of depth error, five times what a
    // conventional bias would allow for. Solve for it directly instead of
    // guessing: work out the error in metres, subtract what the normal offset
    // already buys (which is only normalBias * sin(elevation), because the
    // normal is nearly perpendicular to this light), and convert what remains
    // into the cascade's normalised depth range.
    const normalBias = clamp(texel * NORMAL_BIAS_SCALE, NORMAL_BIAS_MIN, NORMAL_BIAS_MAX);
    const grazing = Math.max(Math.tan(ATMOSPHERE.sunElevation), 0.05);
    const errorMetres = (texel * PCF_KERNEL_TEXELS) / grazing;
    const coveredByNormal = normalBias * Math.sin(ATMOSPHERE.sunElevation);
    const depthRange = shadowCamera.far - shadowCamera.near;
    const biasMetres = Math.max(errorMetres * DEPTH_BIAS_SAFETY - coveredByNormal, 0);

    light.shadow.normalBias = normalBias;
    light.shadow.bias = -clamp(biasMetres / depthRange, 0, DEPTH_BIAS_MAX);
  }
}
