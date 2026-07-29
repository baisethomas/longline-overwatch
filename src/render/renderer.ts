/**
 * ============================================================================
 * RENDERER — device, scenes, lighting rig, and the frame itself
 * ============================================================================
 *
 * Implements `IRenderer` (core/ports.ts). It owns:
 *
 *   the WebGL device            one context, created once, reconfigured live
 *   the world scene             everything the player can shoot
 *   the view-model overlay      a second scene + camera so the rifle can never
 *                               clip into a wall, drawn after a depth clear
 *   the sky                     the procedural dome and its baked LUT/IBL
 *   the sun rig                 cascaded shadow lights (see shadows.ts)
 *   the atmosphere              height fog injected into every world material
 *   the post chain              AO, bloom, haze, optics, grade (see postfx.ts)
 *
 * TONE MAPPING — read this before changing anything
 *   The sky dome is authored `toneMapped: false`, because its radiance is
 *   physical and can reach 130 at the sun disc. That means the tone map cannot
 *   live in the materials when a post chain is running, or the sky would clip
 *   to white while the ground was already mapped. So:
 *
 *     post chain active  ->  renderer.toneMapping = NoToneMapping, and the
 *                            grade pass applies ACES with the adapted exposure.
 *     fallback (no post) ->  renderer.toneMapping = ACESFilmicToneMapping, and
 *                            `toneMappingExposure` carries the same value.
 *
 *   The grade pass uses three's exact ACES fit, so the two paths agree. The
 *   switch happens at most once per session, so the shader recompile it forces
 *   is a one-off.
 *
 * DEGRADATION
 *   If the post chain fails to construct, or throws while rendering, it is torn
 *   down, a single warning is logged, tone mapping moves back into the
 *   materials and the frame falls through to a plain `renderer.render()`. A
 *   broken effect must never cost the player the game.
 */
import * as THREE from 'three';

import { ATMOSPHERE, LAYER, QUALITY } from '../core/constants';
import type { EventBus } from '../core/events';
import type { IRenderer } from '../core/ports';
import { QualityPreset, type QualitySettings } from '../core/types';
import { clamp, damp } from '../core/units';

import { Atmosphere, patchTree as patchFogTree } from './atmosphere';
import { PostFx } from './postfx';
import { SunShadows, patchTree as patchShadowTree } from './shadows';
import { Sky } from './sky';

// ---------------------------------------------------------------------------
// Tuning
// ---------------------------------------------------------------------------

/** Vertical FOV of the view-model overlay camera, degrees. */
const VIEW_MODEL_FOV = 55;
/** Fallback near/far for cameras this module creates. */
const DEFAULT_NEAR = 0.08;
const DEFAULT_FAR = 4000;
/**
 * `exposureAdaptSeconds` is read as "time to close 90% of the gap", which is
 * how a light meter is normally specified. damp() wants a half life.
 */
const EXPOSURE_HALF_LIFE_SCALE = 0.301;
/** Frames between automatic material sweeps for newly added geometry. */
const MATERIAL_SYNC_INTERVAL = 120;
/**
 * The baked sky cube carries physical radiance, so at full strength its diffuse
 * irradiance swamps the authored `ambientIntensity` and the frame goes flat:
 * measured lit-to-shadow contrast falls from 8.3:1 to 3.3:1. Held at 0.3 the
 * ratio sits at 5.7:1 — the sun still owns the image, and metal still has a sky
 * to reflect. Tune with setEnvironmentIntensity().
 */
const ENVIRONMENT_INTENSITY = 0.3;

const scratchSize = new THREE.Vector2();

export interface RendererOptions {
  /** Defaults to the High preset. */
  readonly quality?: QualitySettings;
  /** Emits 'settings.qualityChanged' when supplied and enabled. */
  readonly bus?: EventBus;
  /**
   * GameContext already emits 'settings.qualityChanged' from updateSettings();
   * set false when wiring through it so handlers do not fire twice.
   */
  readonly emitQualityChanged?: boolean;
  /** Where the canvas is appended. Defaults to #app, then document.body. */
  readonly container?: HTMLElement | null;
  /** Supply an existing canvas instead of creating one. */
  readonly canvas?: HTMLCanvasElement;
  readonly width?: number;
  readonly height?: number;
  /** Set false to run the plain renderer path from the start. */
  readonly postProcessing?: boolean;
  /** Set false to force a single fitted shadow cascade. */
  readonly cascadedShadows?: boolean;
  /** Sweep the scene for unpatched materials every couple of seconds. */
  readonly autoPatchMaterials?: boolean;
  readonly viewModelFov?: number;
  /** Strength of the baked sky IBL. Defaults to 0.3 — see ENVIRONMENT_INTENSITY. */
  readonly environmentIntensity?: number;
}

export class Renderer implements IRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly viewModelScene: THREE.Scene;
  readonly viewModelCamera: THREE.PerspectiveCamera;
  /** Eye-space parent for view-model geometry. Slaved to the world camera. */
  readonly viewModelRoot: THREE.Object3D;

  /** The procedural sky dome. Its LUT feeds the fog; its cube feeds the IBL. */
  readonly sky: Sky;
  /** Cascade rig. `shadows.light` is the sun the world should read. */
  readonly shadows: SunShadows;
  /** Height fog and aerial perspective. */
  readonly atmosphere: Atmosphere;
  /** Sky/bounce fill. */
  readonly hemisphere: THREE.HemisphereLight;
  /** Key light for the first-person overlay scene. */
  readonly viewModelSun: THREE.DirectionalLight;
  /** Fill light for the first-person overlay scene. */
  readonly viewModelFill: THREE.HemisphereLight;

  private readonly bus: EventBus | null;
  private readonly emitQualityChanged: boolean;
  private readonly autoPatchMaterials: boolean;
  private readonly ownsCanvas: boolean;

  private postfx: PostFx | null = null;
  private postEnabled: boolean;
  private postWarned = false;

  private qualitySettings: QualitySettings;
  private width = 1;
  private height = 1;
  private exposure: number = ATMOSPHERE.exposureExterior;
  private exposureTarget: number = ATMOSPHERE.exposureExterior;
  private environmentIntensity = ENVIRONMENT_INTENSITY;
  private scopeProgress = 0;
  private scopeMagnification = 1;
  private frameIndex = 0;
  private lastCamera: THREE.PerspectiveCamera | null = null;
  private disposed = false;

  private drawCallCount = 0;
  private triangleCount = 0;
  private programCount = 0;

  private readonly onContextLost = (event: Event): void => {
    event.preventDefault();
  };

  private readonly onContextRestored = (): void => {
    this.bakeSky();
    this.shadows.configureRenderer(this.renderer);
    this.renderer.shadowMap.needsUpdate = true;
  };

  constructor(options: RendererOptions = {}) {
    this.qualitySettings = options.quality ?? QUALITY[QualityPreset.High];
    this.bus = options.bus ?? null;
    this.emitQualityChanged = options.emitQualityChanged ?? true;
    this.autoPatchMaterials = options.autoPatchMaterials ?? true;
    this.postEnabled = options.postProcessing ?? true;
    this.environmentIntensity = options.environmentIntensity ?? ENVIRONMENT_INTENSITY;

    // -- device -------------------------------------------------------------
    const canvas = options.canvas ?? document.createElement('canvas');
    this.ownsCanvas = options.canvas === undefined;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.qualitySettings.antialias,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
      depth: true,
      // Retaining the drawing buffer costs a little bandwidth but makes the
      // canvas readable and screenshot-able at any moment. Without it the
      // buffer is undefined once the frame is composited, so an automated
      // capture taken between frames returns black — which looks exactly like
      // a broken render pipeline and is not one. Dev only.
      preserveDrawingBuffer: import.meta.env?.DEV ?? false,
      failIfMajorPerformanceCaveat: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Starts neutral so the sky bakes as raw radiance; applyToneMappingMode()
    // moves it to ACES if the post chain turns out to be unavailable.
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = this.exposure;
    this.renderer.autoClear = true;
    this.renderer.info.autoReset = false;
    this.renderer.setClearColor(0x000000, 1);

    if (this.ownsCanvas) {
      const container = options.container ?? document.getElementById('app') ?? document.body;
      canvas.style.display = 'block';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.touchAction = 'none';
      canvas.style.outline = 'none';
      container.appendChild(canvas);
    }
    canvas.addEventListener('webglcontextlost', this.onContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored, false);

    // -- scenes -------------------------------------------------------------
    this.scene = new THREE.Scene();
    this.scene.name = 'world';
    this.scene.background = null;
    this.scene.matrixWorldAutoUpdate = true;

    this.viewModelScene = new THREE.Scene();
    this.viewModelScene.name = 'viewModel';
    this.viewModelScene.matrixWorldAutoUpdate = true;

    this.viewModelCamera = new THREE.PerspectiveCamera(
      options.viewModelFov ?? VIEW_MODEL_FOV,
      1,
      DEFAULT_NEAR,
      DEFAULT_FAR,
    );
    this.viewModelCamera.rotation.order = 'YXZ';
    this.viewModelCamera.matrixAutoUpdate = true;
    // Isolation is already absolute — the overlay is a different scene — so the
    // overlay camera sees every layer. That removes a whole class of "my rifle
    // is invisible" bugs for whoever builds the weapon.
    this.viewModelCamera.layers.enableAll();

    // Anything added here is authored in EYE SPACE: -Z forward, +X right,
    // +Y up, origin at the eye. Its world transform is slaved to the camera
    // every frame, so the weapon never has to copy a matrix.
    this.viewModelRoot = new THREE.Object3D();
    this.viewModelRoot.name = 'viewModel.root';
    this.viewModelRoot.matrixAutoUpdate = false;
    this.viewModelRoot.layers.enableAll();
    this.viewModelScene.add(this.viewModelRoot);

    // -- lighting rig -------------------------------------------------------
    this.shadows = new SunShadows({
      quality: this.qualitySettings,
      cascades: options.cascadedShadows ?? true,
    });
    this.scene.add(this.shadows.group);
    this.shadows.configureRenderer(this.renderer);

    this.hemisphere = new THREE.HemisphereLight(
      ATMOSPHERE.skyColour,
      ATMOSPHERE.groundBounceColour,
      ATMOSPHERE.ambientIntensity,
    );
    this.hemisphere.name = 'ambient.fill';
    this.hemisphere.position.set(0, 1, 0);
    this.scene.add(this.hemisphere);

    // A hemisphere light alone leaves shadowed interiors dead flat, and this
    // scene is built on the contrast between blinding outside and near-black
    // inside. A very small omnidirectional term keeps them readable.
    const ambient = new THREE.AmbientLight(
      ATMOSPHERE.groundBounceColour,
      ATMOSPHERE.ambientIntensity * 0.16,
    );
    ambient.name = 'ambient.floor';
    this.scene.add(ambient);

    // The rifle lives in its own scene, so it needs its own light rig or it
    // renders black. Same sun, same fill, no shadow casting — it is 40 cm from
    // the lens and nothing can occlude it.
    const viewSun = new THREE.DirectionalLight(0xffffff, ATMOSPHERE.sunIntensity);
    viewSun.color.setHex(ATMOSPHERE.sunColour, THREE.SRGBColorSpace);
    viewSun.name = 'viewModel.sun';
    viewSun.castShadow = false;
    viewSun.layers.enableAll();
    viewSun.target.layers.enableAll();
    this.viewModelScene.add(viewSun);
    this.viewModelScene.add(viewSun.target);
    this.viewModelSun = viewSun;

    const viewFill = new THREE.HemisphereLight(
      ATMOSPHERE.skyColour,
      ATMOSPHERE.groundBounceColour,
      ATMOSPHERE.ambientIntensity * 1.15,
    );
    viewFill.name = 'viewModel.fill';
    viewFill.layers.enableAll();
    this.viewModelScene.add(viewFill);
    this.viewModelFill = viewFill;

    // -- sky ----------------------------------------------------------------
    this.sky = new Sky();
    this.scene.add(this.sky.mesh);

    this.atmosphere = new Atmosphere();
    this.atmosphere.setSunDirection(this.shadows.direction);
    this.atmosphere.setQuality(this.qualitySettings);
    this.bakeSky();
    patchSkyToneMapping(this.sky);

    // The overlay sun points the same way as the world sun.
    viewSun.position.copy(this.shadows.direction).multiplyScalar(60);
    viewSun.target.position.set(0, 0, 0);

    // -- sizing and post ----------------------------------------------------
    const width = options.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
    const height = options.height ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
    this.applyPixelRatio();
    this.resize(width, height);
    this.createPostFx();
    this.applyToneMappingMode();
  }

  // -------------------------------------------------------------------------
  // IRenderer
  // -------------------------------------------------------------------------

  get quality(): QualitySettings {
    return this.qualitySettings;
  }

  /** Draw calls issued on the last completed frame, all passes included. */
  get drawCalls(): number {
    return this.drawCallCount;
  }

  /** Triangles rasterised on the last completed frame. */
  get triangles(): number {
    return this.triangleCount;
  }

  /** Compiled shader programs currently resident. */
  get programs(): number {
    return this.programCount;
  }

  /** True while the post chain is live. False means the fallback path. */
  get postProcessingActive(): boolean {
    return this.postfx !== null;
  }

  /** The sun the world should read for IWorld.sun. */
  get sun(): THREE.DirectionalLight {
    return this.shadows.light;
  }

  setQuality(quality: QualitySettings): void {
    if (this.disposed) return;
    const changed = quality.preset !== this.qualitySettings.preset;
    this.qualitySettings = quality;

    this.applyPixelRatio();
    this.shadows.setQuality(quality, this.renderer);
    this.atmosphere.setQuality(quality);

    if (this.postEnabled && !this.postfx) this.createPostFx();
    this.postfx?.setQuality(quality);
    // setPixelRatio only takes effect on the next setSize.
    this.resize(this.width, this.height);
    this.applyToneMappingMode();

    if (changed && this.emitQualityChanged) {
      this.bus?.emit('settings.qualityChanged', { preset: quality.preset });
    }
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));

    this.renderer.setSize(this.width, this.height, this.ownsCanvas);

    const aspect = this.width / this.height;
    this.viewModelCamera.aspect = aspect;
    this.viewModelCamera.updateProjectionMatrix();
    if (this.lastCamera && this.lastCamera.aspect !== aspect) {
      this.lastCamera.aspect = aspect;
      this.lastCamera.updateProjectionMatrix();
    }

    this.syncPostSize();
  }

  /** 0..1 scope coverage, and the optic's magnification. Drives the optics pass. */
  setScopeState(progress: number, magnification: number): void {
    this.scopeProgress = clamp(progress, 0, 1);
    this.scopeMagnification = Math.max(1, magnification);
    this.postfx?.setScope(this.scopeProgress, this.scopeMagnification);
  }

  /** Where the eye should end up. Reached over ATMOSPHERE.exposureAdaptSeconds. */
  setExposureTarget(value: number): void {
    this.exposureTarget = clamp(value, 0.05, 8);
  }

  render(camera: THREE.PerspectiveCamera, dt: number): void {
    if (this.disposed) return;
    this.lastCamera = camera;
    this.frameIndex++;

    // -- presentation state --------------------------------------------------
    const halfLife = Math.max(ATMOSPHERE.exposureAdaptSeconds * EXPOSURE_HALF_LIFE_SCALE, 1e-3);
    this.exposure = damp(this.exposure, this.exposureTarget, halfLife, dt);
    this.renderer.toneMappingExposure = this.exposure;

    // The world camera must never see the first-person overlay.
    camera.layers.disable(LAYER.ViewModel);
    camera.layers.disable(LAYER.ScopeOptics);

    this.sky.frameUpdate(dt, camera.position);
    this.atmosphere.frameUpdate(dt);
    this.shadows.update(camera);
    this.syncViewModelCamera(camera);

    if (this.autoPatchMaterials && this.frameIndex % MATERIAL_SYNC_INTERVAL === 1) {
      this.registerMaterials(this.scene);
    }

    this.renderer.info.reset();

    const post = this.postfx;
    if (post) {
      try {
        post.setExposure(this.exposure);
        this.renderer.autoClear = true;
        this.renderer.setRenderTarget(post.target);
        this.renderer.render(this.scene, camera);

        // The chain composites the view model itself, late enough that its
        // depth clear cannot destroy the world depth AO and the haze read, and
        // early enough that it is still graded and anti-aliased.
        this.renderer.autoClear = false;
        post.render(camera, dt, this.viewModelScene, this.viewModelCamera);
        this.renderer.autoClear = true;
      } catch (error) {
        this.disablePostFx(error);
      }
    }

    if (!this.postfx) {
      this.renderer.setRenderTarget(null);
      this.renderer.autoClear = true;
      this.renderer.render(this.scene, camera);
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.viewModelScene, this.viewModelCamera);
      this.renderer.autoClear = true;
    }

    const info = this.renderer.info;
    this.drawCallCount = info.render.calls;
    this.triangleCount = info.render.triangles;
    this.programCount = info.programs ? info.programs.length : 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const canvas = this.renderer.domElement;
    canvas.removeEventListener('webglcontextlost', this.onContextLost);
    canvas.removeEventListener('webglcontextrestored', this.onContextRestored);

    this.postfx?.dispose();
    this.postfx = null;
    this.shadows.dispose();
    this.atmosphere.dispose();
    this.sky.dispose();
    this.hemisphere.dispose();
    this.viewModelSun.dispose();
    this.viewModelFill.dispose();

    this.scene.environment = null;
    this.viewModelScene.environment = null;
    this.renderer.dispose();
    if (this.ownsCanvas) canvas.remove();
  }

  // -------------------------------------------------------------------------
  // Integration surface
  // -------------------------------------------------------------------------

  /**
   * Give every material under `root` the shared height fog and cascade-aware
   * shadow lookups. Call it once after the world is built and again after any
   * new geometry is added; it is idempotent and skips anything already done.
   */
  registerMaterials(root: THREE.Object3D | null | undefined): void {
    if (!root) return;
    patchFogTree(root);
    patchShadowTree(root);
  }

  /** Convenience for the loading screen: force programs to compile up front. */
  precompile(camera: THREE.PerspectiveCamera): void {
    this.renderer.compile(this.scene, camera);
    this.renderer.compile(this.viewModelScene, this.viewModelCamera);
  }

  // -------------------------------------------------------------------------

  private syncViewModelCamera(camera: THREE.PerspectiveCamera): void {
    const view = this.viewModelCamera;
    view.position.copy(camera.position);
    view.quaternion.copy(camera.quaternion);
    // Matching near/far keeps the depth buffer — and therefore AO and the haze
    // depth mask — linearisable with a single set of parameters.
    if (view.near !== camera.near || view.far !== camera.far) {
      view.near = camera.near;
      view.far = camera.far;
      view.updateProjectionMatrix();
    }
    view.updateMatrixWorld(true);

    // Eye-space authoring: the root carries the camera's world transform, so a
    // rifle placed at (0.09, -0.11, -0.42) sits where it looks like it should.
    this.viewModelRoot.matrix.copy(view.matrixWorld);
    this.viewModelRoot.matrixWorldNeedsUpdate = true;
  }

  private applyPixelRatio(): void {
    const device = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    this.renderer.setPixelRatio(Math.min(device, Math.max(0.5, this.qualitySettings.pixelRatio)));
  }

  /**
   * Bake the sky's fog LUT and IBL cube. Tone mapping is forced off across the
   * bake: both products must be raw radiance, or the fog would be graded twice
   * and every metal in the compound would reflect a clipped sky.
   */
  private bakeSky(): void {
    const previous = this.renderer.toneMapping;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.sky.bake(this.renderer);
    this.renderer.toneMapping = previous;

    this.atmosphere.setSkyLut(this.sky.lut);
    this.scene.environment = this.sky.environment;
    this.viewModelScene.environment = this.sky.environment;
    this.setEnvironmentIntensity(this.environmentIntensity);
  }

  /** Strength of the baked sky IBL. 0 kills reflections, 1 flattens the frame. */
  setEnvironmentIntensity(value: number): void {
    this.environmentIntensity = Math.max(0, value);
    this.scene.environmentIntensity = this.environmentIntensity;
    this.viewModelScene.environmentIntensity = this.environmentIntensity;
  }

  private syncPostSize(): void {
    if (!this.postfx) return;
    this.renderer.getDrawingBufferSize(scratchSize);
    this.postfx.setSize(scratchSize.x, scratchSize.y);
  }

  private createPostFx(): void {
    if (!this.postEnabled || this.postfx || this.disposed) return;
    try {
      this.renderer.getDrawingBufferSize(scratchSize);
      this.postfx = new PostFx({
        renderer: this.renderer,
        width: scratchSize.x,
        height: scratchSize.y,
        quality: this.qualitySettings,
      });
      this.postfx.setScope(this.scopeProgress, this.scopeMagnification);
      this.postfx.setExposure(this.exposure);
    } catch (error) {
      this.postfx = null;
      this.postEnabled = false;
      this.warnPostFailure(error);
    }
  }

  private disablePostFx(error: unknown): void {
    this.postEnabled = false;
    try {
      this.postfx?.dispose();
    } catch {
      /* the chain is already broken; nothing useful left to do */
    }
    this.postfx = null;
    this.renderer.setRenderTarget(null);
    this.applyToneMappingMode();
    this.warnPostFailure(error);
  }

  private warnPostFailure(error: unknown): void {
    if (this.postWarned) return;
    this.postWarned = true;
    console.warn(
      '[Renderer] post-processing unavailable — falling back to direct rendering.',
      error,
    );
  }

  /**
   * With a post chain the tone map belongs to the grade pass, so the buffer
   * stays HDR and the untone-mapped sky survives to be mapped correctly.
   * Without one it has to happen in the materials.
   */
  private applyToneMappingMode(): void {
    const desired = this.postfx ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
    if (this.renderer.toneMapping !== desired) {
      this.renderer.toneMapping = desired;
    }
  }
}

// ---------------------------------------------------------------------------
// Sky tone mapping
// ---------------------------------------------------------------------------

const SKY_OUTPUT_STATEMENT = 'gl_FragColor = vec4( colour, 1.0 );';

/**
 * The dome writes raw radiance — up to ~130 at the sun disc — and is authored
 * `toneMapped: false` because the grade pass is supposed to map it. In the
 * no-post fallback there is no grade pass, so the dome would clip to a flat
 * white sheet. This appends three's own tone mapping function, guarded by the
 * TONE_MAPPING define, which means it is completely inert while the post chain
 * is running and only wakes up in the fallback.
 */
function patchSkyToneMapping(sky: Sky): void {
  const material = sky.mesh.material as THREE.Material;
  const previousCompile = material.onBeforeCompile;
  material.onBeforeCompile = function skyToneMapping(shader, renderer) {
    previousCompile.call(this, shader, renderer);
    if (!shader.fragmentShader.includes(SKY_OUTPUT_STATEMENT)) return;
    shader.fragmentShader = shader.fragmentShader.replace(
      SKY_OUTPUT_STATEMENT,
      `${SKY_OUTPUT_STATEMENT}
  #ifdef TONE_MAPPING
    gl_FragColor.rgb = toneMapping( gl_FragColor.rgb );
  #endif`,
    );
  };
  material.needsUpdate = true;
}

// ---------------------------------------------------------------------------
// Composition helper
// ---------------------------------------------------------------------------

/** The shape of GameContext this module needs. Kept structural to avoid a cycle. */
export interface RendererHostContext {
  readonly bus: EventBus;
  readonly quality: QualitySettings;
  viewportWidth: number;
  viewportHeight: number;
}

/**
 * Build a renderer from the game context and keep the context's viewport
 * dimensions in step. `emitQualityChanged` is off because GameContext already
 * publishes that event from `updateSettings()`.
 */
export function createRenderer(
  context: RendererHostContext,
  options: RendererOptions = {},
): Renderer {
  const width = options.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
  const height = options.height ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
  const renderer = new Renderer({
    quality: context.quality,
    bus: context.bus,
    emitQualityChanged: false,
    width,
    height,
    ...options,
  });
  context.viewportWidth = width;
  context.viewportHeight = height;
  return renderer;
}
