/**
 * ============================================================================
 * TEXTURE BAKERY
 * ============================================================================
 *
 * Turns a per-texel shader function into a matched triple of GPU textures:
 *
 *   albedo   RGBA8, sRGB       base colour (+ alpha for cut-outs and decals)
 *   orm      RGB8,  linear     R = ambient occlusion, G = roughness, B = metal
 *   normal   RGB8,  linear     tangent-space normal, SOBEL-DERIVED from the
 *                              same height field the albedo was shaded from
 *
 * That last point is the whole reason this file exists. A procedural material
 * looks fake when its colour, its bumps and its gloss are three unrelated noise
 * fields. Here a recipe writes ONE height value per texel and shades its albedo
 * and roughness from that same value, so a groove is dark because it is deep,
 * and it is deep because the normal map says so. The three maps describe one
 * surface.
 *
 * The ORM packing is the glTF convention, which three.js consumes directly:
 * a single texture can be assigned to `aoMap`, `roughnessMap` and
 * `metalnessMap` simultaneously and each reads its own channel. Since three
 * r152 `aoMap` samples the texture's own UV channel, so no second UV set is
 * required.
 *
 * Everything is rendered into an OffscreenCanvas where available, falling back
 * to a detached HTMLCanvasElement. Baking is synchronous per texture; the
 * caller is expected to yield to the event loop between textures so the
 * loading screen keeps animating.
 */
import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Canvas plumbing
// ---------------------------------------------------------------------------

export type BakeCanvas = OffscreenCanvas | HTMLCanvasElement;

const hasOffscreen = typeof OffscreenCanvas !== 'undefined';

export const createBakeCanvas = (width: number, height: number): BakeCanvas => {
  if (hasOffscreen) return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

/**
 * `OffscreenCanvas.getContext` and `HTMLCanvasElement.getContext` have
 * incompatible overload sets in lib.dom, but the 2D contexts they return share
 * every member this file touches. One cast, contained here.
 */
const getContext2D = (canvas: BakeCanvas): CanvasRenderingContext2D => {
  const ctx = (canvas as HTMLCanvasElement).getContext('2d', {
    willReadFrequently: false,
  });
  if (!ctx) throw new Error('[bakery] 2D canvas context unavailable');
  return ctx;
};

// ---------------------------------------------------------------------------
// Shader contract
// ---------------------------------------------------------------------------

/**
 * What a recipe writes for a single texel. The bakery pre-fills sane defaults
 * before every call, so a recipe only has to set what it cares about.
 *
 * Colours are DISPLAY sRGB in 0..1 — i.e. the numbers you would pick in a
 * colour picker. The albedo texture is tagged SRGBColorSpace so three converts
 * them to linear on sample.
 */
export interface TexelSample {
  r: number;
  g: number;
  b: number;
  /** Albedo alpha. Only written out when the spec asks for it. */
  a: number;
  /** Surface height, 0..1. The normal map is derived from this. */
  h: number;
  /** Baked ambient occlusion, 0 = fully occluded. */
  ao: number;
  rough: number;
  metal: number;
}

export type TexelShader = (u: number, v: number, out: TexelSample) => void;

export interface BakeSpec {
  /** Diagnostic name; also used for the texture's `name`. */
  readonly name: string;
  readonly size: number;
  readonly shader: TexelShader;
  /**
   * How hard the Sobel gradient is pushed into the normal. Roughly "millimetres
   * of relief per unit of height across one texel"; 1–3 for most surfaces,
   * 6+ for deep corrugations.
   */
  readonly normalStrength: number;
  /** Write the alpha channel of the albedo map (cut-outs, decals). */
  readonly alpha?: boolean;
  /** Skip the ORM and normal maps entirely — used by flat decal sprites. */
  readonly albedoOnly?: boolean;
  /** Clamp instead of repeat. Decals and foliage cards want this. */
  readonly clampWrap?: boolean;
}

export interface BakedMaps {
  readonly name: string;
  readonly size: number;
  readonly albedo: THREE.Texture;
  readonly orm: THREE.Texture | null;
  readonly normal: THREE.Texture | null;
  /** Approximate GPU bytes, including the mip chain. */
  readonly bytes: number;
}

/** GPU cost of one RGBA8 texture of this size, including mips (×4/3). */
export const textureBytes = (size: number): number => size * size * 4 * 1.33;

// ---------------------------------------------------------------------------
// Bakery
// ---------------------------------------------------------------------------

const SAMPLE_DEFAULTS: TexelSample = {
  r: 0.5,
  g: 0.5,
  b: 0.5,
  a: 1,
  h: 0.5,
  ao: 1,
  rough: 0.8,
  metal: 0,
};

export class TextureBakery {
  private readonly textures: THREE.Texture[] = [];
  private heightScratch: Float32Array | null = null;
  private anisotropy: number;
  private totalBytes = 0;

  constructor(anisotropy: number) {
    this.anisotropy = Math.max(1, Math.floor(anisotropy));
  }

  /** Approximate GPU texture memory consumed so far, in bytes. */
  get bytes(): number {
    return this.totalBytes;
  }

  get textureCount(): number {
    return this.textures.length;
  }

  bake(spec: BakeSpec): BakedMaps {
    const size = spec.size;
    const texels = size * size;

    if (!this.heightScratch || this.heightScratch.length < texels) {
      this.heightScratch = new Float32Array(texels);
    }
    const height = this.heightScratch;

    const albedoData = new Uint8ClampedArray(texels * 4);
    const wantsSurface = spec.albedoOnly !== true;
    const ormData = wantsSurface ? new Uint8ClampedArray(texels * 4) : null;

    // One reused sample object — the inner loop must not allocate.
    const sample: TexelSample = { ...SAMPLE_DEFAULTS };
    const inv = 1 / size;
    const writeAlpha = spec.alpha === true;

    for (let y = 0; y < size; y++) {
      // Canvas row 0 is the TOP; three flips textures on upload, so row 0 is
      // v = 1. Recipes are authored with v = 0 at the bottom (gravity's end).
      const v = 1 - (y + 0.5) * inv;
      const row = y * size;
      for (let x = 0; x < size; x++) {
        sample.r = SAMPLE_DEFAULTS.r;
        sample.g = SAMPLE_DEFAULTS.g;
        sample.b = SAMPLE_DEFAULTS.b;
        sample.a = SAMPLE_DEFAULTS.a;
        sample.h = SAMPLE_DEFAULTS.h;
        sample.ao = SAMPLE_DEFAULTS.ao;
        sample.rough = SAMPLE_DEFAULTS.rough;
        sample.metal = SAMPLE_DEFAULTS.metal;

        spec.shader((x + 0.5) * inv, v, sample);

        const i = row + x;
        const o = i * 4;
        albedoData[o] = sample.r * 255;
        albedoData[o + 1] = sample.g * 255;
        albedoData[o + 2] = sample.b * 255;
        albedoData[o + 3] = writeAlpha ? sample.a * 255 : 255;

        height[i] = sample.h;

        if (ormData) {
          ormData[o] = sample.ao * 255;
          ormData[o + 1] = sample.rough * 255;
          ormData[o + 2] = sample.metal * 255;
          ormData[o + 3] = 255;
        }
      }
    }

    const albedo = this.publish(
      albedoData,
      size,
      `${spec.name}.albedo`,
      THREE.SRGBColorSpace,
      spec.clampWrap === true,
    );

    let orm: THREE.Texture | null = null;
    let normal: THREE.Texture | null = null;
    if (ormData) {
      orm = this.publish(
        ormData,
        size,
        `${spec.name}.orm`,
        THREE.NoColorSpace,
        spec.clampWrap === true,
      );
      const normalData = deriveNormalMap(
        height,
        size,
        spec.normalStrength,
        spec.clampWrap === true,
      );
      normal = this.publish(
        normalData,
        size,
        `${spec.name}.normal`,
        THREE.NoColorSpace,
        spec.clampWrap === true,
      );
    }

    const perTexture = textureBytes(size);
    const bytes = perTexture * (ormData ? 3 : 1);

    return { name: spec.name, size, albedo, orm, normal, bytes };
  }

  private publish(
    data: Uint8ClampedArray,
    size: number,
    name: string,
    colorSpace: THREE.ColorSpace,
    clampWrap: boolean,
  ): THREE.Texture {
    const canvas = createBakeCanvas(size, size);
    const ctx = getContext2D(canvas);
    // Build via createImageData rather than `new ImageData(data, ...)`: TS 5.7+
    // types Uint8ClampedArray over ArrayBufferLike, which the ImageData
    // constructor overload rejects. This route is also colour-space correct.
    const image = ctx.createImageData(size, size);
    image.data.set(data);
    ctx.putImageData(image, 0, 0);

    const texture = new THREE.CanvasTexture(canvas);
    texture.name = name;
    texture.colorSpace = colorSpace;
    const wrap = clampWrap ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    texture.wrapS = wrap;
    texture.wrapT = wrap;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.anisotropy = this.anisotropy;
    texture.needsUpdate = true;

    this.textures.push(texture);
    this.totalBytes += textureBytes(size);
    return texture;
  }

  /** Re-apply the anisotropy level to every texture this bakery produced. */
  setAnisotropy(anisotropy: number): void {
    const a = Math.max(1, Math.floor(anisotropy));
    if (a === this.anisotropy) return;
    this.anisotropy = a;
    for (const texture of this.textures) {
      texture.anisotropy = a;
      texture.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const texture of this.textures) texture.dispose();
    this.textures.length = 0;
    this.heightScratch = null;
    this.totalBytes = 0;
  }
}

// ---------------------------------------------------------------------------
// Height -> normal
// ---------------------------------------------------------------------------

/**
 * Sobel-derive a tangent-space normal map from a height field.
 *
 * Green-channel convention: OpenGL / three.js expects +G to mean "+V", and V
 * increases UPWARD while the array's y index increases DOWNWARD, so the sign of
 * the vertical gradient is flipped exactly once, here.
 */
export const deriveNormalMap = (
  height: Float32Array,
  size: number,
  strength: number,
  clampEdges: boolean,
): Uint8ClampedArray => {
  const out = new Uint8ClampedArray(size * size * 4);
  const last = size - 1;

  const idx = (x: number, y: number): number => {
    let cx = x;
    let cy = y;
    if (clampEdges) {
      cx = cx < 0 ? 0 : cx > last ? last : cx;
      cy = cy < 0 ? 0 : cy > last ? last : cy;
    } else {
      cx = cx < 0 ? cx + size : cx > last ? cx - size : cx;
      cy = cy < 0 ? cy + size : cy > last ? cy - size : cy;
    }
    return cy * size + cx;
  };

  // Scale by resolution so the same `strength` gives the same visual relief at
  // any texture size.
  const k = strength * (size / 512);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const h00 = height[idx(x - 1, y - 1)];
      const h10 = height[idx(x, y - 1)];
      const h20 = height[idx(x + 1, y - 1)];
      const h01 = height[idx(x - 1, y)];
      const h21 = height[idx(x + 1, y)];
      const h02 = height[idx(x - 1, y + 1)];
      const h12 = height[idx(x, y + 1)];
      const h22 = height[idx(x + 1, y + 1)];

      const gx = h20 + 2 * h21 + h22 - (h00 + 2 * h01 + h02);
      const gy = h02 + 2 * h12 + h22 - (h00 + 2 * h10 + h20);

      // nx = -dH/du, ny = -dH/dv = +dH/dy_pixel.
      const nx = -gx * k;
      const ny = gy * k;
      const nz = 1;
      const invLen = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);

      const o = (y * size + x) * 4;
      out[o] = (nx * invLen * 0.5 + 0.5) * 255;
      out[o + 1] = (ny * invLen * 0.5 + 0.5) * 255;
      out[o + 2] = (nz * invLen * 0.5 + 0.5) * 255;
      out[o + 3] = 255;
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

/**
 * Pick a global resolution scale so the whole material set fits inside its
 * share of the texture budget.
 *
 * The Ultra tier's nominal sizes (2048 hero / 1024 standard) would cost roughly
 * 450 MB for this many recipes, which blows BUDGETS.textureMemoryMb on its own
 * before a single shadow map or render target is allocated. Rather than
 * silently starving whichever materials happen to bake last, the scale is
 * applied uniformly to every recipe up front.
 *
 * Returns 1, 0.5 or 0.25.
 */
export const resolveBudgetScale = (nominalBytes: number, limitBytes: number): number => {
  let scale = 1;
  let bytes = nominalBytes;
  while (bytes > limitBytes && scale > 0.25) {
    scale *= 0.5;
    bytes = nominalBytes * scale * scale;
  }
  return scale;
};

/** Round a scaled size to a sane power of two, never below 64. */
export const scaledSize = (nominal: number, scale: number): number => {
  const raw = Math.max(64, Math.round(nominal * scale));
  return 1 << Math.round(Math.log2(raw));
};

/** Yield to the event loop so a loading screen can paint between bakes. */
/**
 * Hand the event loop a turn between bakes.
 *
 * Which primitive matters more than it looks. While the tab is VISIBLE we want
 * requestAnimationFrame, because that is what lets the loading screen actually
 * repaint between materials. While it is HIDDEN, rAF is paused outright and
 * setTimeout is clamped to roughly 1 Hz, so an 0.3 s bake with ~90 yields in it
 * becomes a 90 s one and the game looks hung. A MessageChannel macrotask is
 * clamped by neither, and nothing needs painting when nobody is looking.
 */
export const yieldToEventLoop = (): Promise<void> => {
  const visible = typeof document === 'undefined' || document.visibilityState === 'visible';

  if (visible && typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }

  if (typeof MessageChannel === 'function') {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(0);
    });
  }

  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
};
