/**
 * ============================================================================
 * DECALS — the marks that stay
 * ============================================================================
 *
 * Bullet holes are not decoration in this game. The player is expected to fire
 * at 400 m, miss, find the strike through a 16x optic, read the offset off the
 * reticle and correct. That only works if the mark is physically sized,
 * correctly placed, survives the whole mission and is never faded out or
 * culled. Everything below is arranged around that requirement.
 *
 * ONE DRAW CALL
 *   Every decal, whatever surface it is on, is an instance of the same unit
 *   quad drawn from one `InstancedMesh`. The surface look is selected by a
 *   per-instance sub-rectangle of a procedurally painted atlas (`aCell`), and
 *   the colour is trimmed per instance through `instanceColor`. Two hundred
 *   bullet holes therefore cost exactly one draw call and zero CPU per frame.
 *
 * THE ATLAS
 *   Painted once, in code, with the seeded RNG — never downloaded. Four by
 *   four cells, two variants of each surface treatment so a burst into one
 *   wall does not read as a row of identical stamps:
 *
 *     concrete   light crater, radial cracking, dust halo
 *     metal      bright dimple with a dark rim and a torn lip
 *     sand       soft crater with a raised lip, no cracks
 *     wood       splintered hole, fibres torn outward
 *     glass      spiderweb, milky centre
 *     rock       angular spall around a dark hole
 *     gravel     small hole, displaced stones
 *     scorch     soft dark blotch for blast marks
 *
 * DEPTH
 *   Offset along the surface normal AND `polygonOffset`. The normal offset
 *   alone loses to shadow-map acne on the terrain; the polygon offset alone
 *   loses at 400 m where depth precision is coarse. Both together hold.
 */
import * as THREE from 'three';

import { LAYER, RENDER_ORDER, SURFACES } from '../core/constants';
import { Rng } from '../core/rng';
import { Surface, type QualitySettings } from '../core/types';
import { clamp, clamp01 } from '../core/units';

// ---------------------------------------------------------------------------
// Atlas
// ---------------------------------------------------------------------------

/** Which painted treatment a decal instance uses. */
export enum DecalStyle {
  Concrete = 0,
  Metal = 1,
  Sand = 2,
  Wood = 3,
  Glass = 4,
  Rock = 5,
  Gravel = 6,
  Scorch = 7,
}

const ATLAS_GRID = 4;
const ATLAS_CELL = 256;
const ATLAS_SIZE = ATLAS_GRID * ATLAS_CELL;
/** Texels trimmed off each cell edge so mip levels cannot bleed neighbours in. */
const ATLAS_INSET = 3;
/** Two painted variants per style. */
const VARIANTS = 2;

/** Physical diameter of a strike mark, metres, before energy scaling. */
const STYLE_SIZE: Record<DecalStyle, number> = {
  [DecalStyle.Concrete]: 0.19,
  [DecalStyle.Metal]: 0.11,
  [DecalStyle.Sand]: 0.3,
  [DecalStyle.Wood]: 0.16,
  [DecalStyle.Glass]: 0.42,
  [DecalStyle.Rock]: 0.21,
  [DecalStyle.Gravel]: 0.26,
  [DecalStyle.Scorch]: 1.1,
};

const SURFACE_STYLE: Record<Surface, DecalStyle | null> = {
  [Surface.Sand]: DecalStyle.Sand,
  [Surface.Gravel]: DecalStyle.Gravel,
  [Surface.Rock]: DecalStyle.Rock,
  [Surface.Concrete]: DecalStyle.Concrete,
  [Surface.Metal]: DecalStyle.Metal,
  [Surface.MetalThin]: DecalStyle.Metal,
  [Surface.Wood]: DecalStyle.Wood,
  [Surface.Glass]: DecalStyle.Glass,
  [Surface.Fabric]: null,
  [Surface.Foliage]: null,
  [Surface.Flesh]: null,
};

/** The style a surface strikes as, or null if it takes no mark. */
export const styleForSurface = (surface: Surface): DecalStyle | null => SURFACE_STYLE[surface];

// ---------------------------------------------------------------------------
// Atlas painting
// ---------------------------------------------------------------------------

type Ctx2D = CanvasRenderingContext2D;

const rgba = (hex: number, alpha: number): string => {
  const r = (hex >> 16) & 0xff;
  const g = (hex >> 8) & 0xff;
  const b = hex & 0xff;
  return `rgba(${r},${g},${b},${alpha.toFixed(4)})`;
};

/** Soft radial blob: the building block of every treatment here. */
function blob(
  ctx: Ctx2D,
  cx: number,
  cy: number,
  inner: number,
  outer: number,
  hex: number,
  alpha: number,
): void {
  if (outer <= 0.01) return;
  const gradient = ctx.createRadialGradient(cx, cy, Math.max(0, inner), cx, cy, outer);
  gradient.addColorStop(0, rgba(hex, alpha));
  gradient.addColorStop(0.6, rgba(hex, alpha * 0.45));
  gradient.addColorStop(1, rgba(hex, 0));
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(cx, cy, outer, 0, Math.PI * 2);
  ctx.fill();
}

/** A crack that thins and wanders as it travels — never a straight spoke. */
function crack(
  ctx: Ctx2D,
  cx: number,
  cy: number,
  angle: number,
  length: number,
  width: number,
  hex: number,
  alpha: number,
  rng: Rng,
): void {
  const segments = 4;
  let x = cx;
  let y = cy;
  let a = angle;
  ctx.strokeStyle = rgba(hex, alpha);
  ctx.lineCap = 'round';
  for (let i = 0; i < segments; i++) {
    const t = i / segments;
    const step = (length / segments) * rng.range(0.7, 1.3);
    a += rng.spread(0.42);
    const nx = x + Math.cos(a) * step;
    const ny = y + Math.sin(a) * step;
    ctx.lineWidth = Math.max(0.6, width * (1 - t * 0.85));
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(nx, ny);
    ctx.stroke();
    x = nx;
    y = ny;
    // Occasional branch, which is what makes cracking read as cracking.
    if (i === 1 && rng.chance(0.55)) {
      crack(ctx, x, y, a + rng.spread(1.1), length * 0.42, width * 0.6, hex, alpha * 0.8, rng);
    }
  }
}

function paintConcrete(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, r * 0.2, r * 0.98, 0xded5c4, 0.2); // dust halo
  blob(ctx, c, c, 0, r * 0.5, 0xcfc6b3, 0.82); // exposed aggregate
  for (let i = 0; i < 9; i++) {
    crack(
      ctx,
      c,
      c,
      (i / 9) * Math.PI * 2 + rng.spread(0.3),
      r * rng.range(0.4, 0.95),
      r * 0.045,
      0x554f43,
      rng.range(0.35, 0.62),
      rng,
    );
  }
  // Spall flakes around the rim.
  for (let i = 0; i < 14; i++) {
    const a = rng.next() * Math.PI * 2;
    const d = r * rng.range(0.25, 0.55);
    blob(ctx, c + Math.cos(a) * d, c + Math.sin(a) * d, 0, r * rng.range(0.04, 0.1), 0xd8cfbd, 0.5);
  }
  blob(ctx, c, c, 0, r * 0.22, 0x14120f, 0.98); // the hole
  blob(ctx, c, c, 0, r * 0.1, 0x000000, 1);
}

function paintMetal(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  // Torn, brightened lip: the paint is gone and the bare steel flashes.
  blob(ctx, c, c, r * 0.18, r * 0.62, 0xe8dfc9, 0.42);
  ctx.strokeStyle = rgba(0xf6efdc, 0.85);
  ctx.lineWidth = r * 0.075;
  ctx.beginPath();
  ctx.arc(c, c, r * 0.3, 0, Math.PI * 2);
  ctx.stroke();
  for (let i = 0; i < 11; i++) {
    const a = rng.next() * Math.PI * 2;
    const len = r * rng.range(0.12, 0.4);
    ctx.strokeStyle = rgba(0xf2ead6, rng.range(0.25, 0.6));
    ctx.lineWidth = r * rng.range(0.012, 0.03);
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * r * 0.26, c + Math.sin(a) * r * 0.26);
    ctx.lineTo(c + Math.cos(a) * (r * 0.26 + len), c + Math.sin(a) * (r * 0.26 + len));
    ctx.stroke();
  }
  // Rust bleed under the strike — this installation is not maintained.
  blob(ctx, c, c + r * 0.42, 0, r * 0.3, 0x7a4a24, 0.28);
  blob(ctx, c, c, 0, r * 0.26, 0x0d0c0b, 1);
}

function paintSand(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, r * 0.3, r * 0.99, 0xe3cfa8, 0.32); // thrown dust
  blob(ctx, c, c, r * 0.34, r * 0.72, 0xeeddb8, 0.55); // raised lip
  blob(ctx, c, c, 0, r * 0.42, 0x8a7351, 0.72); // shadowed crater
  blob(ctx, c, c, 0, r * 0.2, 0x6a563c, 0.85);
  for (let i = 0; i < 40; i++) {
    const a = rng.next() * Math.PI * 2;
    const d = r * rng.range(0.4, 0.98);
    blob(
      ctx,
      c + Math.cos(a) * d,
      c + Math.sin(a) * d,
      0,
      r * rng.range(0.012, 0.038),
      0xd6bd93,
      rng.range(0.2, 0.55),
    );
  }
}

function paintWood(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, 0, r * 0.6, 0x6d552f, 0.4);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2 + rng.spread(0.24);
    const len = r * rng.range(0.3, 0.92);
    const wide = rng.range(0.05, 0.16);
    ctx.fillStyle = rgba(0xb79567, rng.range(0.45, 0.85));
    ctx.beginPath();
    ctx.moveTo(c + Math.cos(a) * r * 0.14, c + Math.sin(a) * r * 0.14);
    ctx.lineTo(c + Math.cos(a + wide) * len, c + Math.sin(a + wide) * len);
    ctx.lineTo(c + Math.cos(a - wide) * len * 0.72, c + Math.sin(a - wide) * len * 0.72);
    ctx.closePath();
    ctx.fill();
  }
  blob(ctx, c, c, 0, r * 0.24, 0x1a1207, 0.98);
  blob(ctx, c, c, 0, r * 0.12, 0x000000, 1);
}

function paintGlass(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  const spokes = 11;
  const angles: number[] = [];
  for (let i = 0; i < spokes; i++) angles.push((i / spokes) * Math.PI * 2 + rng.spread(0.16));

  ctx.lineCap = 'round';
  for (let ring = 0; ring < 4; ring++) {
    const radius = r * (0.18 + ring * 0.2) * rng.range(0.92, 1.08);
    ctx.strokeStyle = rgba(0xe8f2f4, 0.28 + ring * 0.08);
    ctx.lineWidth = r * 0.016;
    ctx.beginPath();
    for (let i = 0; i <= spokes; i++) {
      const a = angles[i % spokes];
      const d = radius * rng.range(0.9, 1.12);
      const x = c + Math.cos(a) * d;
      const y = c + Math.sin(a) * d;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  for (let i = 0; i < spokes; i++) {
    ctx.strokeStyle = rgba(0xdff0f3, rng.range(0.4, 0.8));
    ctx.lineWidth = r * rng.range(0.012, 0.026);
    ctx.beginPath();
    ctx.moveTo(c, c);
    ctx.lineTo(c + Math.cos(angles[i]) * r * rng.range(0.7, 0.99), c + Math.sin(angles[i]) * r * rng.range(0.7, 0.99));
    ctx.stroke();
  }
  blob(ctx, c, c, 0, r * 0.16, 0xf4fbfc, 0.75);
  blob(ctx, c, c, 0, r * 0.06, 0x0a0d0e, 0.8);
}

function paintRock(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, r * 0.25, r * 0.95, 0xcfc4ae, 0.18);
  // Angular spall: rock does not crater, it flakes off in facets.
  ctx.fillStyle = rgba(0xb6ab98, 0.72);
  ctx.beginPath();
  const facets = 9;
  for (let i = 0; i < facets; i++) {
    const a = (i / facets) * Math.PI * 2;
    const d = r * rng.range(0.24, 0.56);
    const x = c + Math.cos(a) * d;
    const y = c + Math.sin(a) * d;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  for (let i = 0; i < 6; i++) {
    crack(
      ctx,
      c,
      c,
      rng.next() * Math.PI * 2,
      r * rng.range(0.3, 0.7),
      r * 0.038,
      0x4c463b,
      rng.range(0.3, 0.5),
      rng,
    );
  }
  blob(ctx, c, c, 0, r * 0.2, 0x171512, 0.95);
}

function paintGravel(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, r * 0.22, r * 0.9, 0xc4b8a4, 0.22);
  blob(ctx, c, c, 0, r * 0.34, 0x746a5b, 0.6);
  for (let i = 0; i < 26; i++) {
    const a = rng.next() * Math.PI * 2;
    const d = r * rng.range(0.28, 0.92);
    const size = r * rng.range(0.02, 0.062);
    ctx.fillStyle = rgba(rng.chance(0.5) ? 0xb3a894 : 0x8d8271, rng.range(0.35, 0.8));
    ctx.beginPath();
    ctx.ellipse(
      c + Math.cos(a) * d,
      c + Math.sin(a) * d,
      size,
      size * rng.range(0.6, 1),
      rng.next() * Math.PI,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  blob(ctx, c, c, 0, r * 0.15, 0x121110, 0.9);
}

function paintScorch(ctx: Ctx2D, r: number, rng: Rng): void {
  const c = r;
  blob(ctx, c, c, r * 0.1, r * 0.98, 0x1c1814, 0.5);
  blob(ctx, c, c, 0, r * 0.5, 0x0c0a08, 0.75);
  for (let i = 0; i < 18; i++) {
    const a = rng.next() * Math.PI * 2;
    const d = r * rng.range(0.4, 0.98);
    blob(
      ctx,
      c + Math.cos(a) * d,
      c + Math.sin(a) * d,
      0,
      r * rng.range(0.06, 0.19),
      0x191512,
      rng.range(0.15, 0.4),
    );
  }
}

const PAINTERS: Record<DecalStyle, (ctx: Ctx2D, r: number, rng: Rng) => void> = {
  [DecalStyle.Concrete]: paintConcrete,
  [DecalStyle.Metal]: paintMetal,
  [DecalStyle.Sand]: paintSand,
  [DecalStyle.Wood]: paintWood,
  [DecalStyle.Glass]: paintGlass,
  [DecalStyle.Rock]: paintRock,
  [DecalStyle.Gravel]: paintGravel,
  [DecalStyle.Scorch]: paintScorch,
};

/**
 * Paint the whole atlas. Deterministic for a given seed, so two runs of the
 * mission produce identical marks.
 */
function buildAtlas(seed: number): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_SIZE;
  canvas.height = ATLAS_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('fx/decals: 2D canvas context unavailable');

  ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
  const rng = new Rng(seed);
  const styles = Object.keys(PAINTERS).length;
  for (let style = 0; style < styles; style++) {
    for (let variant = 0; variant < VARIANTS; variant++) {
      const index = style * VARIANTS + variant;
      const cx = (index % ATLAS_GRID) * ATLAS_CELL;
      const cy = Math.floor(index / ATLAS_GRID) * ATLAS_CELL;
      ctx.save();
      ctx.translate(cx + ATLAS_INSET, cy + ATLAS_INSET);
      const inner = ATLAS_CELL - ATLAS_INSET * 2;
      ctx.beginPath();
      ctx.rect(0, 0, inner, inner);
      ctx.clip();
      PAINTERS[style as DecalStyle](ctx, inner / 2, rng);
      ctx.restore();
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.name = 'fx.decalAtlas';
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

const _position = new THREE.Vector3();
const _normal = new THREE.Vector3();
const _quaternion = new THREE.Quaternion();
const _roll = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _colour = new THREE.Color();
const _up = new THREE.Vector3(0, 0, 1);

export interface DecalSystemOptions {
  readonly quality: QualitySettings;
  readonly rng: Rng;
  /** Seed for the atlas bake. Defaults to a fixed constant. */
  readonly atlasSeed?: number;
}

/**
 * A fixed-capacity ring of oriented quads sharing one instanced draw call.
 * Oldest is recycled first, so a long firefight erodes the earliest marks and
 * never the ones the player just made.
 */
export class DecalSystem {
  /** Add this to the scene. */
  readonly root = new THREE.Group();

  private readonly rng: Rng;
  private readonly atlas: THREE.CanvasTexture;
  private readonly material: THREE.MeshStandardMaterial;
  private readonly geometry: THREE.PlaneGeometry;

  private mesh!: THREE.InstancedMesh;
  private cell!: THREE.InstancedBufferAttribute;
  private capacity: number;
  private cursor = 0;
  private live = 0;
  private disposed = false;

  constructor(options: DecalSystemOptions) {
    this.rng = options.rng;
    this.capacity = Math.max(8, options.quality.maxDecals | 0);
    this.root.name = 'fx.decals';
    this.root.matrixAutoUpdate = false;

    this.atlas = buildAtlas(options.atlasSeed ?? 0x5ec0de1);
    this.atlas.anisotropy = Math.max(1, options.quality.anisotropy);

    this.geometry = new THREE.PlaneGeometry(1, 1);

    this.material = new THREE.MeshStandardMaterial({
      map: this.atlas,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      alphaTest: 0.012,
      roughness: 0.95,
      metalness: 0,
      side: THREE.FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.material.name = 'fx.decal';

    // Per-instance atlas window. Injected rather than atlased by geometry so a
    // single quad serves every treatment.
    this.material.onBeforeCompile = (shader) => {
      shader.vertexShader = `attribute vec4 aCell;\n${shader.vertexShader}`.replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\n\t#ifdef USE_MAP\n\tvMapUv = vMapUv * aCell.zw + aCell.xy;\n\t#endif',
      );
    };
    this.material.customProgramCacheKey = () => 'fx-decal-atlas';

    this.createMesh();
  }

  // -- pool -----------------------------------------------------------------

  private createMesh(): void {
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, this.capacity);
    mesh.name = 'fx.decals.instances';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = RENDER_ORDER.Decals;
    mesh.layers.set(LAYER.Default);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const colours = new Float32Array(this.capacity * 3);
    colours.fill(1);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(colours, 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);

    const cells = new Float32Array(this.capacity * 4);
    for (let i = 0; i < this.capacity; i++) {
      cells[i * 4 + 2] = 1;
      cells[i * 4 + 3] = 1;
    }
    this.cell = new THREE.InstancedBufferAttribute(cells, 4);
    this.cell.setUsage(THREE.DynamicDrawUsage);
    // InstancedMesh reads its per-instance data straight off the geometry, so
    // the extra attribute rides along with no extra draw call.
    mesh.geometry.setAttribute('aCell', this.cell);

    this.mesh = mesh;
    this.root.add(mesh);
    this.cursor = 0;
    this.live = 0;
  }

  /** Live decals currently drawn. */
  get count(): number {
    return this.live;
  }

  get maxCount(): number {
    return this.capacity;
  }

  /** Rebuild the ring for a new decal budget. Existing marks are discarded. */
  setQuality(quality: QualitySettings): void {
    if (this.disposed) return;
    this.atlas.anisotropy = Math.max(1, quality.anisotropy);
    this.atlas.needsUpdate = true;
    const capacity = Math.max(8, quality.maxDecals | 0);
    if (capacity === this.capacity) return;
    this.capacity = capacity;
    this.root.remove(this.mesh);
    this.mesh.geometry.deleteAttribute('aCell');
    this.mesh.dispose();
    this.createMesh();
  }

  /**
   * Place a mark. `energy` is the impact energy in joules; it scales the mark
   * so a round that has bled most of its speed at 700 m leaves a visibly
   * smaller strike than one at 150 m.
   */
  spawn(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    surface: Surface,
    energyScale: number,
  ): boolean {
    if (this.disposed) return false;
    const style = SURFACE_STYLE[surface];
    if (style === null) return false;
    return this.spawnStyled(point, normal, style, energyScale, SURFACES[surface].debrisColour);
  }

  /** Place a mark of an explicit style — used for scorch and blast marks. */
  spawnStyled(
    point: THREE.Vector3,
    normal: THREE.Vector3,
    style: DecalStyle,
    scale: number,
    tintHex: number,
  ): boolean {
    if (this.disposed) return false;

    _normal.copy(normal);
    if (_normal.lengthSq() < 1e-8) _normal.set(0, 1, 0);
    else _normal.normalize();

    const index = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    if (this.live < this.capacity) this.live++;
    this.mesh.count = this.live;

    // Lift off the surface: enough to clear shadow acne, little enough that
    // the mark never floats when seen edge-on.
    _position.copy(point).addScaledVector(_normal, 0.012);

    _quaternion.setFromUnitVectors(_up, _normal);
    _roll.setFromAxisAngle(_normal, this.rng.next() * Math.PI * 2);
    _quaternion.premultiply(_roll);

    const size = STYLE_SIZE[style] * clamp(0.55 + scale * 0.7, 0.35, 1.65) * this.rng.range(0.88, 1.14);
    _scale.set(size, size, 1);
    _matrix.compose(_position, _quaternion, _scale);
    this.mesh.setMatrixAt(index, _matrix);
    // Never clear the pending ranges here: three drains and clears them itself
    // after the upload, and several decals can land between two frames.
    this.mesh.instanceMatrix.addUpdateRange(index * 16, 16);
    this.mesh.instanceMatrix.needsUpdate = true;

    // Trim the painted treatment toward the surface's own debris colour so a
    // hole in ochre plaster and one in grey concrete do not share a tint.
    _colour.setHex(tintHex, THREE.SRGBColorSpace);
    const mix = 0.45;
    const jitter = this.rng.range(0.86, 1.12);
    const colours = this.mesh.instanceColor;
    if (colours) {
      colours.setXYZ(
        index,
        clamp01((1 - mix + mix * _colour.r) * jitter),
        clamp01((1 - mix + mix * _colour.g) * jitter),
        clamp01((1 - mix + mix * _colour.b) * jitter),
      );
      colours.addUpdateRange(index * 3, 3);
      colours.needsUpdate = true;
    }

    const variant = this.rng.int(0, VARIANTS - 1);
    const cellIndex = style * VARIANTS + variant;
    const u = (cellIndex % ATLAS_GRID) * ATLAS_CELL;
    const v = Math.floor(cellIndex / ATLAS_GRID) * ATLAS_CELL;
    const span = (ATLAS_CELL - ATLAS_INSET * 2) / ATLAS_SIZE;
    // Canvas rows run top-down and texture rows bottom-up, so V is flipped.
    this.cell.setXYZW(
      index,
      (u + ATLAS_INSET) / ATLAS_SIZE,
      1 - (v + ATLAS_INSET) / ATLAS_SIZE - span,
      span,
      span,
    );
    this.cell.addUpdateRange(index * 4, 4);
    this.cell.needsUpdate = true;

    return true;
  }

  /** Wipe every mark instantly. */
  reset(): void {
    this.cursor = 0;
    this.live = 0;
    if (!this.disposed) this.mesh.count = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.clear();
    this.mesh.geometry.deleteAttribute('aCell');
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.atlas.dispose();
  }
}
