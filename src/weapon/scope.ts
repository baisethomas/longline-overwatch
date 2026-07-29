/**
 * ============================================================================
 * THE OPTIC — reticle, eye box, mirage
 * ============================================================================
 *
 * The scoped view is a NARROWED MAIN CAMERA, never a render-to-texture
 * picture-in-picture. At 16x a PiP would mean a second full pass over a 1.3 M
 * triangle scene for a circle that covers 65 % of the frame; narrowing the FOV
 * costs nothing and is what an optic physically does anyway. The field stop,
 * barrel distortion, chromatic fringing and coating bloom all come from the
 * renderer's scope post pass via ctx.renderer.setScopeState.
 *
 * What lives here is everything that pass cannot know about: the reticle, the
 * eye box, and the shimmer.
 *
 * ---------------------------------------------------------------------------
 * WHY THE RETICLE IS A DOM OVERLAY
 * ---------------------------------------------------------------------------
 * It is text and hairlines. On a 2D canvas composited by the browser it is
 * pixel-crisp at any DPR, costs one composited layer, and is redrawn only when
 * the magnification, the zero or the viewport changes — perhaps a dozen times
 * in a mission. As an ortho quad in the 3D scene it would be a texture upload,
 * a draw call, a filtering compromise on every hairline, and a font problem.
 *
 * ---------------------------------------------------------------------------
 * TRUE SUBTENSION
 * ---------------------------------------------------------------------------
 * A ranging reticle is worthless if its marks are decorative. Every mark here
 * is placed by projecting its true angle through the SAME optical chain the
 * image goes through:
 *
 *   1. perspective:  p = ½·tan(θ) / tan(fov/2)      (fraction of frame height)
 *   2. the post pass's barrel warp, INVERTED: the pass samples the image at
 *      p·(1 + k·|p|²), so content at world-radius r appears on screen at the
 *      s that satisfies s + k·s³ = r. Three Newton steps solve it exactly.
 *
 * Because the scoped FOV is 2·atan(tan(fov/2)/magnification), the whole reticle
 * grows and shrinks with the zoom while its subtensions stay fixed in
 * milliradians. That is first-focal-plane behaviour, and it is the reason
 * mil-ranging and the holdover ladder work at every stop rather than only at
 * the one the artist drew them for.
 *
 * The ladder itself is generated from ballistics.computeDropTable() for the
 * CURRENT zero, so the mark labelled 600 is where a 600 m round actually goes.
 * The marks and the flight model cannot drift apart.
 * ============================================================================
 */
import type { GameContext } from '../core/context';
import { ATMOSPHERE, MAGNIFICATIONS, RIFLE, WIND } from '../core/constants';
import { clamp, clamp01, MRAD, rad, smoothstep } from '../core/units';
import type { RifleSystem } from './rifle';

// ---------------------------------------------------------------------------
// Optical constants — these mirror the scope post pass and must track it.
// ---------------------------------------------------------------------------

/** Field-stop radius as a fraction of frame HEIGHT. Matches SCOPE_FRAGMENT. */
const FIELD_RADIUS = 0.452;
/** Barrel distortion coefficient at full ADS. Matches SCOPE_FRAGMENT's `k`. */
const BARREL_K = 0.13;

/** The overlay fades in over the last of the ADS transition. */
const FADE_IN = 0.52;
const FADE_FULL = 0.94;

/** Reticle geometry, in true milliradians. */
const STADIA_INNER = 0.55;
const STADIA_OUTER = 15;
const STADIA_TOP = 3.2;
const TICK_MINOR = 0.32;
const TICK_MAJOR = 0.78;
/** Holdover marks beyond this are off the useful part of the glass. */
const LADDER_MAX_MRAD = 13;
/** Below this many pixels per mrad the 50 m marks merge; drop them. */
const LADDER_MINOR_PX = 4.5;
/** Below this, the range numerals stop being readable; drop those too. */
const LADDER_LABEL_PX = 7;

/** Eye box. Fraction of the field radius the shadow disc may travel. */
const EYEBOX_TRAVEL = 0.3;
/** How much of the reticle's own displacement the eye takes up. */
const EYEBOX_FOLLOW = 0.46;

/** Mirage. */
const MIRAGE_SIZE = 96;
const MIRAGE_MIN_MAG = 6;

interface Vec2 {
  x: number;
  y: number;
}

const _p: Vec2 = { x: 0, y: 0 };

export class ScopeOverlay {
  private readonly ctx: GameContext;
  private readonly rifle: RifleSystem;

  private readonly root: HTMLDivElement;
  private readonly field: HTMLDivElement;
  private readonly shadow: HTMLDivElement;
  private readonly reticle: HTMLCanvasElement;
  private readonly reticle2d: CanvasRenderingContext2D | null;
  private readonly mirage: HTMLCanvasElement;
  private readonly mirage2d: CanvasRenderingContext2D | null;

  private width = 0;
  private height = 0;
  private radius = 0;
  private dpr = 1;
  private dirty = true;
  private disposed = false;

  private opacityNow = -1;
  private shadowShiftX = 0;
  private shadowShiftY = 0;
  private shadowAlpha = -1;
  private mirageAccum = 0;
  private mirageAlpha = -1;

  constructor(ctx: GameContext, rifle: RifleSystem, host?: HTMLElement) {
    this.ctx = ctx;
    this.rifle = rifle;

    const canvasParent =
      host ?? ctx.renderer?.renderer?.domElement?.parentElement ?? document.body;

    this.root = document.createElement('div');
    this.root.id = 'longline-optic';
    this.root.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:25;opacity:0;' +
      'contain:strict;will-change:opacity';

    this.field = document.createElement('div');
    this.field.style.cssText =
      'position:absolute;left:50%;top:50%;border-radius:50%;overflow:hidden;' +
      'transform:translate(-50%,-50%)';

    this.mirage = document.createElement('canvas');
    this.mirage.width = MIRAGE_SIZE;
    this.mirage.height = MIRAGE_SIZE;
    this.mirage.style.cssText =
      'position:absolute;left:0;top:0;width:100%;height:100%;opacity:0;' +
      'mix-blend-mode:overlay';
    this.mirage2d = this.mirage.getContext('2d');

    this.shadow = document.createElement('div');
    this.shadow.style.cssText =
      'position:absolute;left:50%;top:50%;border-radius:50%;' +
      'background:radial-gradient(circle closest-side,rgba(0,0,0,0) 0%,' +
      'rgba(0,0,0,0) 86%,rgba(5,5,6,0.94) 100%);will-change:transform';

    this.reticle = document.createElement('canvas');
    this.reticle.style.cssText =
      'position:absolute;left:0;top:0;width:100%;height:100%;will-change:transform';
    this.reticle2d = this.reticle.getContext('2d');

    this.field.appendChild(this.mirage);
    this.field.appendChild(this.shadow);
    this.field.appendChild(this.reticle);
    this.root.appendChild(this.field);
    canvasParent.appendChild(this.root);

    this.measure();
  }

  /** Force a redraw. Call on magnification, zero or suppressor change. */
  invalidate(): void {
    this.dirty = true;
  }

  frameUpdate(dt: number, elapsed: number): void {
    if (this.disposed) return;

    const ads = this.rifle.adsProgress;
    const opacity = smoothstep(FADE_IN, FADE_FULL, ads);

    if (opacity <= 0.001) {
      if (this.opacityNow !== 0) {
        this.opacityNow = 0;
        this.root.style.opacity = '0';
        this.root.style.visibility = 'hidden';
      }
      return;
    }

    if (this.measure()) this.dirty = true;
    if (this.dirty) this.drawReticle();

    if (Math.abs(opacity - this.opacityNow) > 0.004) {
      this.opacityNow = opacity;
      this.root.style.opacity = opacity.toFixed(3);
      this.root.style.visibility = 'visible';
    }

    this.updateReticleShift();
    this.updateMirage(dt, elapsed);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.remove();
    // Canvases hold no GPU resources of ours; dropping the elements is enough.
    this.reticle.width = 0;
    this.reticle.height = 0;
    this.mirage.width = 0;
    this.mirage.height = 0;
  }

  // -------------------------------------------------------------------------
  // Layout
  // -------------------------------------------------------------------------

  /** Returns true when the viewport changed and the reticle must be redrawn. */
  private measure(): boolean {
    const canvas = this.ctx.renderer?.renderer?.domElement;
    const w = canvas?.clientWidth || this.ctx.viewportWidth || window.innerWidth || 1280;
    const h = canvas?.clientHeight || this.ctx.viewportHeight || window.innerHeight || 720;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w === this.width && h === this.height && dpr === this.dpr) return false;

    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.radius = FIELD_RADIUS * h;

    const size = this.radius * 2;
    this.field.style.width = `${size}px`;
    this.field.style.height = `${size}px`;

    // The shadow disc is larger than the field, so its dark rim sits just
    // outside the glass until the eye moves off the optical axis.
    const shadowSize = size * 1.24;
    this.shadow.style.width = `${shadowSize}px`;
    this.shadow.style.height = `${shadowSize}px`;
    this.shadow.style.marginLeft = `${-shadowSize * 0.5}px`;
    this.shadow.style.marginTop = `${-shadowSize * 0.5}px`;

    this.reticle.width = Math.max(2, Math.round(size * dpr));
    this.reticle.height = Math.max(2, Math.round(size * dpr));
    return true;
  }

  // -------------------------------------------------------------------------
  // Optical projection
  // -------------------------------------------------------------------------

  /** Half-tangent of the fully scoped vertical field. */
  private tanHalfScoped(): number {
    const base = Math.tan(rad(this.ctx.settings.fieldOfView) * 0.5);
    return base / this.rifle.magnification;
  }

  /**
   * Invert the post pass's barrel warp: find s such that s + k·s³ = r, where
   * both are radii as a fraction of frame height. Newton from s = r converges
   * to float precision in three steps over the whole field.
   */
  private undistort(r: number): number {
    if (r <= 1e-9) return r;
    let s = r;
    for (let i = 0; i < 3; i++) {
      const f = s + BARREL_K * s * s * s - r;
      const d = 1 + 3 * BARREL_K * s * s;
      s -= f / d;
    }
    return s;
  }

  /**
   * Project a true-milliradian offset to a pixel offset from the field centre.
   * +x is right on screen, +y is DOWN, so a positive `my` (hold above) yields a
   * negative pixel y.
   */
  private project(mx: number, my: number, tanHalf: number, out: Vec2): Vec2 {
    const scale = 0.5 / tanHalf;
    // tan is taken per-axis; at the angles an optic subtends the difference
    // from the exact spherical projection is far below a pixel.
    const wx = Math.tan(mx * MRAD) * scale;
    const wy = Math.tan(my * MRAD) * scale;
    const r = Math.hypot(wx, wy);
    if (r <= 1e-9) {
      out.x = 0;
      out.y = 0;
      return out;
    }
    const k = this.undistort(r) / r;
    out.x = wx * k * this.height;
    out.y = -wy * k * this.height;
    return out;
  }

  // -------------------------------------------------------------------------
  // The reticle
  // -------------------------------------------------------------------------

  private drawReticle(): void {
    const g = this.reticle2d;
    if (!g) return;
    this.dirty = false;

    const dpr = this.dpr;
    const size = this.radius * 2;
    const cx = size * 0.5;
    const cy = size * 0.5;
    const tanHalf = this.tanHalfScoped();

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size, size);
    g.translate(cx, cy);

    const settings = this.ctx.settings;
    const hud = clamp(settings.hudScale || 1, 0.7, 1.6);
    const ink = settings.highContrastHud ? 'rgba(8,8,9,0.97)' : 'rgba(10,10,11,0.88)';
    const halo = settings.highContrastHud ? 'rgba(255,246,224,0.5)' : 'rgba(238,230,214,0.26)';
    const hair = Math.max(1, 0.0022 * this.height * hud);
    const thick = hair * 1.9;
    const font = `${Math.max(8, Math.round(0.0125 * this.height * hud))}px ui-monospace, SFMono-Regular, Menlo, monospace`;

    g.lineCap = 'butt';
    g.font = font;
    g.textAlign = 'left';
    g.textBaseline = 'middle';

    // Everything is drawn twice: a soft light halo underneath, then the black
    // line. Near-black hairlines vanish against a shaded doorway; a bare light
    // reticle vanishes against bleached sand. Both together survive either.
    const strokePass = (draw: () => void): void => {
      g.strokeStyle = halo;
      g.fillStyle = halo;
      g.lineWidth = thick + hair * 1.1;
      draw();
      g.strokeStyle = ink;
      g.fillStyle = ink;
      g.lineWidth = thick;
      draw();
    };

    // -- horizontal stadia ---------------------------------------------------
    strokePass(() => {
      g.beginPath();
      for (const sign of [-1, 1]) {
        const a = this.project(sign * STADIA_INNER, 0, tanHalf, _p);
        const ax = a.x;
        const b = this.project(sign * STADIA_OUTER, 0, tanHalf, _p);
        g.moveTo(ax, 0);
        g.lineTo(b.x, 0);
      }
      g.stroke();
    });

    // Mil hashes: every 1 mrad to 10, every 2 beyond, hanging BELOW the stadia
    // so the top half of the glass stays clear for the target.
    g.lineWidth = hair;
    g.strokeStyle = ink;
    g.beginPath();
    for (let m = 1; m <= STADIA_OUTER; m += m < 10 ? 1 : 2) {
      const major = m % 5 === 0;
      const len = major ? TICK_MAJOR : TICK_MINOR;
      for (const sign of [-1, 1]) {
        const p0 = this.project(sign * m, 0, tanHalf, _p);
        const x = p0.x;
        const p1 = this.project(sign * m, -len, tanHalf, _p);
        g.moveTo(x, 0);
        g.lineTo(p1.x, p1.y);
      }
    }
    g.stroke();

    // -- vertical, above centre: a short wind/lead reference ----------------
    strokePass(() => {
      g.beginPath();
      const a = this.project(0, STADIA_INNER, tanHalf, _p);
      const ay = a.y;
      const b = this.project(0, STADIA_TOP, tanHalf, _p);
      g.moveTo(0, ay);
      g.lineTo(0, b.y);
      g.stroke();
    });
    g.lineWidth = hair;
    g.strokeStyle = ink;
    g.beginPath();
    for (let m = 1; m <= 3; m++) {
      const p0 = this.project(0, m, tanHalf, _p);
      const y = p0.y;
      const p1 = this.project(TICK_MINOR, m, tanHalf, _p);
      g.moveTo(-p1.x, y);
      g.lineTo(p1.x, y);
    }
    g.stroke();

    // -- holdover ladder, below centre --------------------------------------
    // How many pixels one milliradian occupies right now. At 4x an FFP reticle
    // really is this small, so the ladder declutters rather than turning into
    // an unreadable smudge: minor marks and then the labels drop out.
    const pxPerMrad = Math.abs(this.project(1, 0, tanHalf, _p).x);
    this.drawLadder(g, tanHalf, hair, ink, halo, hud, pxPerMrad);

    // -- centre dot: floating, unattached, small -----------------------------
    const dot = Math.max(1.05, 0.0016 * this.height * hud);
    g.beginPath();
    g.fillStyle = halo;
    g.arc(0, 0, dot * 1.7, 0, Math.PI * 2);
    g.fill();
    g.beginPath();
    g.fillStyle = ink;
    g.arc(0, 0, dot, 0, Math.PI * 2);
    g.fill();

    g.setTransform(1, 0, 0, 1, 0, 0);
  }

  /**
   * The holdover ladder. One bar per 50 m from just past the zero out to the
   * edge of the useful glass, long and labelled at each 100 m, with the
   * full-value wind hold for the scene's steady wind marked on the long bars.
   */
  private drawLadder(
    g: CanvasRenderingContext2D,
    tanHalf: number,
    hair: number,
    ink: string,
    halo: string,
    hud: number,
    pxPerMrad: number,
  ): void {
    const table = this.rifle.dropTable;
    const zero = this.rifle.zeroDistance;
    const limit = this.radius * 0.94;

    g.lineWidth = hair * 1.4;
    g.textBaseline = 'middle';

    for (const entry of table) {
      if (entry.distance <= zero) continue;
      const hold = entry.holdoverMrad;
      if (hold < 0.18 || hold > LADDER_MAX_MRAD) continue;

      const centre = this.project(0, -hold, tanHalf, _p);
      const y = centre.y;
      if (y > limit) break;

      const hundred = entry.distance % 100 === 0;
      if (!hundred && pxPerMrad < LADDER_MINOR_PX) continue;
      const halfWidth = hundred ? 1.45 : 0.62;
      const edge = this.project(halfWidth, -hold, tanHalf, _p);
      const x = Math.abs(edge.x);

      g.strokeStyle = halo;
      g.lineWidth = hair * 2.4;
      g.beginPath();
      g.moveTo(-x, y);
      g.lineTo(x, y);
      g.stroke();

      g.strokeStyle = ink;
      g.lineWidth = hair * 1.4;
      g.beginPath();
      g.moveTo(-x, y);
      g.lineTo(x, y);
      g.stroke();

      if (!hundred || pxPerMrad < LADDER_LABEL_PX) continue;

      // Range label, outboard on the right.
      const label = String(Math.round(entry.distance / 100));
      g.fillStyle = halo;
      g.textAlign = 'left';
      g.fillText(label, x + hair * 3.5, y);
      g.fillStyle = ink;
      g.fillText(label, x + hair * 3, y - hair * 0.4);

      // Full-value wind hold for the steady wind, both sides. Holding the dot
      // into the wind at that range is the whole windage mechanic.
      const drift = entry.windDriftMradPerMs * WIND.baseSpeed;
      if (drift > 0.12 && drift < halfWidth * 4) {
        const w = this.project(drift, -hold, tanHalf, _p);
        const wx = Math.abs(w.x);
        const r = Math.max(0.9, hair * 1.15);
        for (const sign of [-1, 1]) {
          g.beginPath();
          g.fillStyle = halo;
          g.arc(sign * wx, y, r * 1.8, 0, Math.PI * 2);
          g.fill();
          g.beginPath();
          g.fillStyle = ink;
          g.arc(sign * wx, y, r, 0, Math.PI * 2);
          g.fill();
        }
      }
    }

    // Zero legend, faint, at the bottom of the glass. The ladder is meaningless
    // without knowing which zero generated it.
    g.textAlign = 'center';
    g.font = `${Math.max(7, Math.round(0.0105 * this.height * hud))}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    g.fillStyle = 'rgba(12,12,13,0.42)';
    g.fillText(`${zero}`, 0, this.radius * 0.8);
  }

  // -------------------------------------------------------------------------
  // Per-frame: eye box and mirage
  // -------------------------------------------------------------------------

  private updateReticleShift(): void {
    const tanHalf = this.tanHalfScoped();
    // How far the bore has wandered off the player's raw look axis, in pixels.
    //
    // THE RETICLE IS NO LONGER MOVED BY THIS. It used to be, and that was right
    // when the camera looked along the player's raw axis while the bore drifted
    // away from it. The camera now ADDS aimOffset itself (player/controller.ts),
    // so the optic is bolted to the barrel and the bore projects to exact screen
    // centre — translating the reticle by the same offset applied it twice, and
    // at 8-16x the doubled error is what reads as the sight picture juddering.
    //
    // The wander is still real and still worth showing, but as the eye box
    // below: the rifle moving under a fixed eye, not the crosshair sliding.
    const p = this.project(
      -this.rifle.aimOffsetYaw / MRAD,
      this.rifle.aimOffsetPitch / MRAD,
      tanHalf,
      _p,
    );
    const dx = p.x;
    const dy = p.y;

    // The eye box. As the rifle wanders under the eye, the exit pupil walks off
    // the optical axis and a dark crescent climbs in from one side. Restrained:
    // it should read as pressure, not as a vignette animation.
    const travel = this.radius * EYEBOX_TRAVEL;
    const sx = clamp(-dx * EYEBOX_FOLLOW, -travel, travel);
    const sy = clamp(-dy * EYEBOX_FOLLOW, -travel, travel);
    if (Math.abs(sx - this.shadowShiftX) > 0.12 || Math.abs(sy - this.shadowShiftY) > 0.12) {
      this.shadowShiftX = sx;
      this.shadowShiftY = sy;
      this.shadow.style.transform = `translate3d(${sx.toFixed(2)}px,${sy.toFixed(2)}px,0)`;
    }

    const disturb = clamp01(
      0.45 * clamp01(this.rifle.swayAmplitude / (RIFLE.swayAmplitude * 2)) +
        0.75 * this.rifle.boltDisturbance +
        this.rifle.recoilPunch,
    );
    const alpha = 0.55 + 0.45 * disturb;
    if (Math.abs(alpha - this.shadowAlpha) > 0.02) {
      this.shadowAlpha = alpha;
      this.shadow.style.opacity = alpha.toFixed(2);
    }
  }

  /**
   * Mirage. Rising air over hot ground shreds the image at high power — it is
   * the single strongest cue that you are looking through 600 m of desert.
   * A DOM overlay cannot warp the frame beneath it, so this is a very low
   * contrast rolling band pattern in overlay blend: the same visual signature
   * (horizontal shear, vertical drift, magnification-dependent) at a fraction
   * of the cost, and quiet enough that it reads as air rather than as a filter.
   */
  private updateMirage(dt: number, elapsed: number): void {
    const g = this.mirage2d;
    if (!g) return;

    const quality = this.ctx.renderer?.quality;
    const enabled = quality ? quality.heatHaze : true;
    const magT = smoothstep(MIRAGE_MIN_MAG, MAGNIFICATIONS[MAGNIFICATIONS.length - 1], this.rifle.magnification);
    const target = enabled ? 0.5 * magT * ATMOSPHERE.heatHazeStrength : 0;

    if (Math.abs(target - this.mirageAlpha) > 0.01) {
      this.mirageAlpha = target;
      this.mirage.style.opacity = target.toFixed(3);
    }
    if (target <= 0.004) return;

    // 30 Hz is plenty for something this diffuse and it halves the cost.
    this.mirageAccum += dt;
    if (this.mirageAccum < 1 / 30) return;
    this.mirageAccum = 0;

    const n = MIRAGE_SIZE;
    g.clearRect(0, 0, n, n);
    const drift = elapsed * 0.55;
    for (let y = 0; y < n; y++) {
      const v = y / n;
      const a =
        Math.sin((v * 26 - drift * 7) * Math.PI) * 0.6 +
        Math.sin((v * 11 + drift * 4.3) * Math.PI + 1.7) * 0.4;
      const shade = 0.5 + 0.5 * a;
      const level = Math.round(118 + shade * 30);
      g.fillStyle = `rgb(${level},${level},${level})`;
      g.fillRect(0, y, n, 1);
    }
  }
}
