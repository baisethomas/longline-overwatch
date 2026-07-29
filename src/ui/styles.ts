/**
 * ============================================================================
 * UI STYLESHEET — one stylesheet, injected once, for every DOM layer.
 * ============================================================================
 *
 * Visual language: a spare instrument panel. Thin 1 px rules, generous negative
 * space, no boxes-inside-boxes, no gradients pretending to be metal. Colour is
 * information, never decoration:
 *
 *   bone   #E8E2D6   everything that is simply true
 *   amber  #D9A441   attention — something changed, or is about to
 *   red    #C05A48   danger — you are being shot, or you are running out of time
 *
 * Those three sit against a near-black translucent panel so the HUD survives
 * both the blinding exterior and the near-black interiors the mission trades on.
 *
 * SYSTEM FONTS ONLY. Numerals are tabular so a readout never reflows while it
 * counts, which is the single most important typographic decision in a HUD.
 *
 * Scaling: everything derives from `--ll-scale`, which mirrors
 * settings.hudScale. `settings.highContrastHud` swaps the palette wholesale via
 * `.ll-hc` on the document element; `settings.reducedMotion` neutralises
 * transitions via `.ll-reduced`. Nothing else in the UI reads those settings.
 */
import type { UserSettings } from '../core/types';

export const UI_STYLE_ELEMENT_ID = 'longline-ui-styles';

/** The palette, exported so canvas/SVG code can stay in step with the CSS. */
export const UI_PALETTE = {
  bone: '#e8e2d6',
  amber: '#d9a441',
  red: '#c05a48',
  ink: '#0d0b09',
  rule: 'rgba(232,226,214,0.20)',
} as const;

/** z-index bands. The canvas is 0; nothing in the UI may collide with a sibling. */
export const UI_LAYER = {
  hud: 20,
  menu: 60,
  loading: 90,
} as const;

// ---------------------------------------------------------------------------
// The stylesheet
// ---------------------------------------------------------------------------

const UI_CSS = `
/* ---------------------------------------------------------------- tokens -- */
:root{
  --ll-scale:1;

  --ll-bone:#e8e2d6;
  --ll-bone-2:rgba(232,226,214,.60);
  --ll-bone-3:rgba(232,226,214,.32);
  --ll-bone-4:rgba(232,226,214,.14);
  --ll-amber:#d9a441;
  --ll-amber-2:rgba(217,164,65,.40);
  --ll-red:#c05a48;
  --ll-red-2:rgba(192,90,72,.38);
  --ll-ink:#0d0b09;

  --ll-panel:rgba(13,11,9,.66);
  --ll-panel-deep:rgba(9,8,7,.90);
  --ll-rule:rgba(232,226,214,.20);
  --ll-rule-2:rgba(232,226,214,.40);
  --ll-halo:0 0 calc(5px * var(--ll-scale)) rgba(6,5,4,.92);

  --ll-mono:ui-monospace,'SF Mono',SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;
  --ll-sans:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;

  --ll-fs-micro:calc(9px * var(--ll-scale));
  --ll-fs-label:calc(10px * var(--ll-scale));
  --ll-fs-body:calc(12px * var(--ll-scale));
  --ll-fs-num:calc(15px * var(--ll-scale));
  --ll-fs-lg:calc(21px * var(--ll-scale));
  --ll-fs-xl:calc(32px * var(--ll-scale));

  --ll-gap:calc(8px * var(--ll-scale));
  --ll-edge:calc(34px * var(--ll-scale));

  --ll-t-fast:110ms;
  --ll-t:220ms;
  --ll-t-slow:420ms;
  --ll-ease:cubic-bezier(.22,.61,.36,1);
}

/* High contrast: brighter ink, opaque panels, harder rules. */
.ll-hc{
  --ll-bone:#ffffff;
  --ll-bone-2:rgba(255,255,255,.82);
  --ll-bone-3:rgba(255,255,255,.55);
  --ll-bone-4:rgba(255,255,255,.30);
  --ll-amber:#ffc73d;
  --ll-amber-2:rgba(255,199,61,.62);
  --ll-red:#ff6a55;
  --ll-red-2:rgba(255,106,85,.60);
  --ll-panel:rgba(4,4,4,.90);
  --ll-panel-deep:rgba(0,0,0,.96);
  --ll-rule:rgba(255,255,255,.46);
  --ll-rule-2:rgba(255,255,255,.72);
  --ll-halo:0 0 calc(3px * var(--ll-scale)) #000,0 0 calc(9px * var(--ll-scale)) rgba(0,0,0,.9);
}

.ll-reduced .ll-layer *,
.ll-reduced .ll-layer *::before,
.ll-reduced .ll-layer *::after{
  animation-duration:1ms!important;
  animation-iteration-count:1!important;
  transition-duration:1ms!important;
}

/* ----------------------------------------------------------------- layer -- */
.ll-layer{
  position:fixed; inset:0;
  font-family:var(--ll-sans);
  font-size:var(--ll-fs-body);
  color:var(--ll-bone);
  -webkit-font-smoothing:antialiased;
  font-variant-numeric:tabular-nums;
  user-select:none;
  -webkit-user-select:none;
}
.ll-layer.is-hidden{ display:none; }

.ll-hud{ z-index:${UI_LAYER.hud}; pointer-events:none; overflow:hidden; }
.ll-menu{ z-index:${UI_LAYER.menu}; pointer-events:auto; overflow-y:auto; }
.ll-loading{ z-index:${UI_LAYER.loading}; pointer-events:auto; background:var(--ll-ink); }

/* ---------------------------------------------------------- shared atoms -- */
.ll-label{
  font-family:var(--ll-sans);
  font-size:var(--ll-fs-label);
  letter-spacing:.18em;
  text-transform:uppercase;
  color:var(--ll-bone-3);
  text-shadow:var(--ll-halo);
  white-space:nowrap;
}
.ll-num{
  font-family:var(--ll-mono);
  font-variant-numeric:tabular-nums;
  font-size:var(--ll-fs-num);
  letter-spacing:.03em;
  color:var(--ll-bone);
  text-shadow:var(--ll-halo);
}
.ll-unit{
  font-family:var(--ll-mono);
  font-size:var(--ll-fs-micro);
  letter-spacing:.10em;
  color:var(--ll-bone-3);
  margin-left:calc(3px * var(--ll-scale));
}
.ll-panel{
  background:var(--ll-panel);
  border:1px solid var(--ll-rule);
  backdrop-filter:blur(calc(2px * var(--ll-scale)));
}
.ll-rule{ height:1px; background:var(--ll-rule); border:0; }

/* ============================================================== H U D ==== */

.ll-hud > *{ position:absolute; }

/* -- damage vignette + impact flash ---------------------------------------- */
.ll-vignette{
  inset:0; opacity:0;
  background:radial-gradient(ellipse at center,
    rgba(120,26,18,0) 34%,
    rgba(120,26,18,.34) 74%,
    rgba(92,16,10,.72) 100%);
  transition:opacity var(--ll-t) linear;
}
.ll-flash{
  inset:0; opacity:0; background:rgba(232,226,214,.55);
  mix-blend-mode:screen;
}

/* -- directional damage arcs ----------------------------------------------- */
.ll-dmg-layer{ inset:0; }
.ll-dmg{
  position:absolute; left:50%; top:50%;
  width:min(58vw,92vh); height:min(58vw,92vh);
  margin-left:calc(min(58vw,92vh) / -2);
  margin-top:calc(min(58vw,92vh) / -2);
  opacity:0;
}
.ll-dmg svg{ width:100%; height:100%; display:block; overflow:visible; }
.ll-dmg path{
  fill:none;
  stroke:var(--ll-red);
  stroke-width:2.4;
  stroke-linecap:butt;
  filter:drop-shadow(0 0 3px rgba(0,0,0,.85));
}

/* -- crosshair furniture: breath arc, hit tick ----------------------------- */
.ll-centre{
  left:50%; top:50%; transform:translate(-50%,-50%);
  width:calc(190px * var(--ll-scale)); height:calc(190px * var(--ll-scale));
  display:grid; place-items:center;
}
.ll-centre svg{ position:absolute; inset:0; width:100%; height:100%; overflow:visible; }
/* Both children are positioned in their own right: .ll-hit is transformed, and
   a transformed element becomes the containing block for its absolutely
   positioned descendants — without this the SVG would collapse on the first
   hit tick. */
.ll-centre > div{ position:absolute; inset:0; }

.ll-breath{ opacity:0; transition:opacity var(--ll-t) var(--ll-ease); }
.ll-breath.is-on{ opacity:1; }
.ll-breath .track{ fill:none; stroke:var(--ll-bone-4); stroke-width:1.4; }
.ll-breath .fill{
  fill:none; stroke:var(--ll-bone-2); stroke-width:2.2; stroke-linecap:butt;
}
.ll-breath.is-low .fill{ stroke:var(--ll-amber); }
.ll-breath.is-exhausted .fill{ stroke:var(--ll-red); animation:ll-blink .34s steps(2,end) infinite; }
@keyframes ll-blink{ 0%{opacity:1} 50%{opacity:.18} 100%{opacity:1} }

.ll-hit{ opacity:0; }
.ll-hit line{ stroke:var(--ll-bone); stroke-width:1.6; stroke-linecap:round; }
.ll-hit.is-head line{ stroke:var(--ll-amber); stroke-width:2.2; }

/* -- contact markers ------------------------------------------------------- */
.ll-markers{ inset:0; }
.ll-mark{
  position:absolute; left:0; top:0;
  display:flex; flex-direction:column; align-items:center;
  gap:calc(2px * var(--ll-scale));
  transform:translate(-50%,-50%);
  will-change:transform,opacity;
}
.ll-mark svg{ display:block; overflow:visible; }
.ll-mark .glyph{
  width:calc(13px * var(--ll-scale)); height:calc(13px * var(--ll-scale));
}
.ll-mark .glyph path{
  fill:none; stroke:var(--ll-bone-2); stroke-width:1.3;
  filter:drop-shadow(0 0 2px rgba(0,0,0,.9));
}
.ll-mark .glyph .core{ fill:var(--ll-bone-2); stroke:none; opacity:0; }
.ll-mark.is-hvt .glyph path{ stroke:var(--ll-amber); stroke-width:1.6; }
.ll-mark.is-hvt .glyph .core{ fill:var(--ll-amber); opacity:1; }
.ll-mark .dist{
  font-family:var(--ll-mono);
  font-size:var(--ll-fs-micro);
  letter-spacing:.08em;
  color:var(--ll-bone-2);
  text-shadow:var(--ll-halo);
}
.ll-mark.is-hvt .dist{ color:var(--ll-amber); }
.ll-mark .arrow{ display:none; width:calc(11px * var(--ll-scale)); height:calc(11px * var(--ll-scale)); }
.ll-mark.is-off .arrow{ display:block; }
.ll-mark.is-off .dist{ opacity:.7; }
.ll-mark .arrow path{ fill:var(--ll-bone-2); }
.ll-mark.is-hvt .arrow path{ fill:var(--ll-amber); }

/* -- objectives (top-left) ------------------------------------------------- */
.ll-objectives{
  left:var(--ll-edge); top:var(--ll-edge);
  min-width:calc(196px * var(--ll-scale));
  max-width:calc(300px * var(--ll-scale));
  list-style:none; margin:0; padding:0;
}
.ll-objectives .head{
  display:flex; align-items:baseline; gap:calc(8px * var(--ll-scale));
  padding-bottom:calc(5px * var(--ll-scale));
  border-bottom:1px solid var(--ll-rule);
  margin-bottom:calc(7px * var(--ll-scale));
}
.ll-obj{
  display:grid;
  grid-template-columns:calc(13px * var(--ll-scale)) 1fr;
  align-items:start;
  column-gap:calc(7px * var(--ll-scale));
  padding:calc(3px * var(--ll-scale)) 0;
  transition:opacity var(--ll-t) var(--ll-ease);
}
.ll-obj .mk{
  width:calc(7px * var(--ll-scale)); height:calc(7px * var(--ll-scale));
  margin-top:calc(4px * var(--ll-scale));
  border:1px solid var(--ll-bone-3);
  transform:rotate(45deg);
  transition:background var(--ll-t) linear,border-color var(--ll-t) linear;
}
.ll-obj .tx{
  font-size:var(--ll-fs-body);
  line-height:1.42;
  color:var(--ll-bone-2);
  text-shadow:var(--ll-halo);
}
.ll-obj .bar{
  grid-column:2; display:none; height:1px; margin-top:calc(4px * var(--ll-scale));
  background:var(--ll-bone-4);
}
.ll-obj .bar b{ display:block; height:100%; width:0; background:var(--ll-amber); transition:width var(--ll-t) linear; }
.ll-obj.has-bar .bar{ display:block; }
.ll-obj.is-locked{ opacity:.34; }
.ll-obj.is-active .mk{ border-color:var(--ll-amber); background:var(--ll-amber); }
.ll-obj.is-active .tx{ color:var(--ll-bone); }
.ll-obj.is-complete .mk{ border-color:var(--ll-bone-3); background:var(--ll-bone-3); }
.ll-obj.is-complete .tx{ color:var(--ll-bone-3); text-decoration:line-through; text-decoration-thickness:1px; }
.ll-obj.is-failed .mk{ border-color:var(--ll-red); background:var(--ll-red); }
.ll-obj.is-failed .tx{ color:var(--ll-red); }
.ll-obj.is-flash{ animation:ll-obj-flash 1.15s var(--ll-ease) 1; }
@keyframes ll-obj-flash{
  0%{ background:rgba(217,164,65,.24); }
  100%{ background:rgba(217,164,65,0); }
}

/* -- compound alert (top-right) -------------------------------------------- */
.ll-alert{
  right:var(--ll-edge); top:var(--ll-edge);
  min-width:calc(148px * var(--ll-scale));
  display:none; flex-direction:column; align-items:flex-end;
  gap:calc(5px * var(--ll-scale));
}
.ll-alert.is-on{ display:flex; animation:ll-fade-in var(--ll-t-slow) var(--ll-ease) 1; }
@keyframes ll-fade-in{ from{opacity:0; transform:translateY(calc(-4px * var(--ll-scale)))} to{opacity:1; transform:none} }
.ll-alert .row{ display:flex; align-items:baseline; gap:calc(9px * var(--ll-scale)); }
.ll-alert .name{
  font-family:var(--ll-mono); font-size:var(--ll-fs-label);
  letter-spacing:.22em; text-transform:uppercase;
  color:var(--ll-amber); text-shadow:var(--ll-halo);
}
.ll-alert.is-hot .name{ color:var(--ll-red); }
.ll-alert .pips{ display:flex; gap:calc(3px * var(--ll-scale)); }
.ll-alert .pips i{
  width:calc(9px * var(--ll-scale)); height:calc(2px * var(--ll-scale));
  background:var(--ll-bone-4);
  transition:background var(--ll-t-fast) linear;
}
.ll-alert .pips i.on{ background:var(--ll-amber); }
.ll-alert.is-hot .pips i.on{ background:var(--ll-red); }
.ll-alert .meter{
  width:calc(148px * var(--ll-scale)); height:1px; background:var(--ll-bone-4);
}
.ll-alert .meter b{
  display:block; height:100%; width:0; background:var(--ll-amber);
  transform-origin:left center;
}
.ll-alert.is-hot .meter b{ background:var(--ll-red); }

/* -- HVT escape countdown -------------------------------------------------- */
.ll-escape{
  right:var(--ll-edge); top:calc(var(--ll-edge) + 58px * var(--ll-scale));
  display:none; flex-direction:column; align-items:flex-end;
  gap:calc(4px * var(--ll-scale));
  padding:calc(9px * var(--ll-scale)) calc(11px * var(--ll-scale));
  background:var(--ll-panel);
  border:1px solid var(--ll-red-2);
  border-left-width:calc(2px * var(--ll-scale));
}
.ll-escape.is-on{ display:flex; }
.ll-escape .cap{ color:var(--ll-red); letter-spacing:.22em; }
.ll-escape .clock{
  font-family:var(--ll-mono); font-size:var(--ll-fs-lg);
  letter-spacing:.06em; color:var(--ll-bone); line-height:1;
}
.ll-escape.is-critical .clock{ color:var(--ll-red); animation:ll-pulse .9s var(--ll-ease) infinite; }
@keyframes ll-pulse{ 0%,100%{opacity:1} 50%{opacity:.42} }
.ll-escape .meter{ width:calc(132px * var(--ll-scale)); height:1px; background:var(--ll-bone-4); }
.ll-escape .meter b{ display:block; height:100%; background:var(--ll-red); transform-origin:right center; }

/* -- wind (top-centre) ----------------------------------------------------- */
.ll-wind{
  left:50%; top:var(--ll-edge); transform:translateX(-50%);
  display:flex; align-items:center; gap:calc(10px * var(--ll-scale));
}
.ll-wind svg{ width:calc(34px * var(--ll-scale)); height:calc(34px * var(--ll-scale)); display:block; }
.ll-wind .ring{ fill:none; stroke:var(--ll-bone-4); stroke-width:1; }
.ll-wind .pip{ stroke:var(--ll-bone-4); stroke-width:1; }
.ll-wind .needle path{ fill:var(--ll-bone-2); }
.ll-wind .read{ display:flex; flex-direction:column; gap:calc(1px * var(--ll-scale)); }
.ll-wind .read .top{ display:flex; align-items:baseline; }

/* -- optics readout (bottom-centre) ---------------------------------------- */
.ll-optics{
  left:50%; bottom:calc(var(--ll-edge) + 46px * var(--ll-scale));
  transform:translateX(-50%);
  display:flex; gap:calc(26px * var(--ll-scale));
  opacity:0; transition:opacity var(--ll-t) var(--ll-ease);
}
.ll-optics.is-on{ opacity:1; }
.ll-optics .cell{ display:flex; flex-direction:column; align-items:center; gap:calc(2px * var(--ll-scale)); }
.ll-optics .cell.is-muted{ opacity:.32; }

/* -- stance + condition (bottom-left) -------------------------------------- */
.ll-stance{
  left:var(--ll-edge); bottom:var(--ll-edge);
  display:flex; align-items:flex-end; gap:calc(11px * var(--ll-scale));
}
.ll-stance svg{ width:calc(30px * var(--ll-scale)); height:calc(30px * var(--ll-scale)); display:block; }
.ll-stance .ground{ stroke:var(--ll-bone-4); stroke-width:1; }
.ll-stance rect{
  fill:var(--ll-bone-3);
  opacity:0;
  transition:opacity var(--ll-t) var(--ll-ease),transform var(--ll-t) var(--ll-ease);
  transform:translateY(2px);
}
.ll-stance rect.is-on{ fill:var(--ll-bone); opacity:1; transform:none; }
.ll-stance .cond{ display:flex; flex-direction:column; gap:calc(4px * var(--ll-scale)); min-width:calc(94px * var(--ll-scale)); }
.ll-stance .hp{ height:1px; background:var(--ll-bone-4); opacity:0; transition:opacity var(--ll-t) linear; }
.ll-stance .hp.is-on{ opacity:1; }
.ll-stance .hp b{ display:block; height:100%; background:var(--ll-red); transform-origin:left center; }
.ll-stance .stam{ height:1px; background:var(--ll-bone-4); opacity:0; transition:opacity var(--ll-t) linear; }
.ll-stance .stam.is-on{ opacity:1; }
.ll-stance .stam b{ display:block; height:100%; background:var(--ll-bone-3); transform-origin:left center; }

/* -- ammunition (bottom-right) --------------------------------------------- */
.ll-ammo{
  right:var(--ll-edge); bottom:var(--ll-edge);
  display:flex; flex-direction:column; align-items:flex-end;
  gap:calc(7px * var(--ll-scale));
}
.ll-ammo .row{ display:flex; align-items:flex-end; }
.ll-ammo .marks{ display:flex; align-items:flex-end; gap:calc(5px * var(--ll-scale)); }
.ll-ammo .marks i{
  display:block;
  width:calc(3px * var(--ll-scale)); height:calc(19px * var(--ll-scale));
  background:var(--ll-bone-4);
  transition:background var(--ll-t-fast) linear,height var(--ll-t-fast) var(--ll-ease);
}
.ll-ammo .marks i.on{ background:var(--ll-bone); }
.ll-ammo.is-low .marks i.on{ background:var(--ll-amber); }
.ll-ammo .sep{ width:1px; height:calc(19px * var(--ll-scale)); background:var(--ll-rule); margin:0 calc(3px * var(--ll-scale)); }
.ll-ammo .chamber{
  width:calc(9px * var(--ll-scale)); height:calc(9px * var(--ll-scale));
  margin-bottom:calc(5px * var(--ll-scale));
  border:1px solid var(--ll-bone-3);
  transform:rotate(45deg);
  transition:background var(--ll-t-fast) linear,border-color var(--ll-t-fast) linear;
}
.ll-ammo .chamber.on{ background:var(--ll-bone); border-color:var(--ll-bone); }
.ll-ammo .chamber.empty{ border-color:var(--ll-red); background:transparent; }
.ll-ammo .foot{ display:flex; align-items:baseline; gap:calc(8px * var(--ll-scale)); }
.ll-ammo .tags{ display:flex; gap:calc(8px * var(--ll-scale)); min-height:calc(11px * var(--ll-scale)); }
.ll-ammo .tag{ letter-spacing:.22em; color:var(--ll-amber); display:none; }
.ll-ammo .tag.is-on{ display:block; }

/* -- radio subtitle (bottom-centre) ---------------------------------------- */
.ll-radio{
  left:50%; bottom:var(--ll-edge); transform:translateX(-50%);
  max-width:min(58vw,calc(720px * var(--ll-scale)));
  display:flex; align-items:baseline; gap:calc(10px * var(--ll-scale));
  opacity:0; transition:opacity var(--ll-t) var(--ll-ease);
  text-align:left;
}
.ll-radio.is-on{ opacity:1; }
.ll-radio .who{
  font-family:var(--ll-mono); font-size:var(--ll-fs-label);
  letter-spacing:.20em; color:var(--ll-amber);
  text-shadow:var(--ll-halo); white-space:nowrap;
}
.ll-radio .said{
  font-size:var(--ll-fs-body); line-height:1.45;
  color:var(--ll-bone); text-shadow:var(--ll-halo);
}

/* -- performance readout --------------------------------------------------- */
.ll-perf{
  right:var(--ll-edge); bottom:calc(var(--ll-edge) + 74px * var(--ll-scale));
  display:none; white-space:pre; text-align:right;
  font-family:var(--ll-mono); font-size:var(--ll-fs-micro);
  line-height:1.6; letter-spacing:.05em;
  color:var(--ll-bone-3); text-shadow:var(--ll-halo);
}
.ll-perf.is-on{ display:block; }

/* ======================================================= M E N U S ======== */

.ll-menu{
  display:flex; align-items:stretch; justify-content:center;
  background:linear-gradient(180deg,rgba(9,8,7,.94) 0%,rgba(9,8,7,.88) 55%,rgba(9,8,7,.96) 100%);
}
.ll-menu.is-overlay{ background:rgba(9,8,7,.82); }
.ll-sheet{
  width:min(1120px,calc(100% - 96px));
  margin:auto;
  padding:calc(40px * var(--ll-scale)) 0;
  display:flex; flex-direction:column; gap:calc(26px * var(--ll-scale));
  animation:ll-sheet-in var(--ll-t-slow) var(--ll-ease) 1;
}
@keyframes ll-sheet-in{ from{opacity:0; transform:translateY(8px)} to{opacity:1; transform:none} }

.ll-mast{ display:flex; align-items:flex-end; justify-content:space-between; gap:24px;
  padding-bottom:calc(14px * var(--ll-scale)); border-bottom:1px solid var(--ll-rule); }
.ll-mast .lockup{ display:flex; flex-direction:column; gap:calc(6px * var(--ll-scale)); }
.ll-title{
  font-family:var(--ll-mono);
  font-size:clamp(28px,calc(46px * var(--ll-scale)),58px);
  letter-spacing:.30em; text-transform:uppercase; line-height:1;
  color:var(--ll-bone); margin:0; font-weight:400;
}
.ll-title .sep{ color:var(--ll-amber); margin:0 .28em; }
.ll-subtitle{ letter-spacing:.30em; }
.ll-premise{
  max-width:56ch; font-size:var(--ll-fs-body); line-height:1.65;
  color:var(--ll-bone-2); margin:0;
}
.ll-desig{ text-align:right; }
.ll-desig div{ letter-spacing:.20em; }

.ll-h2{
  font-family:var(--ll-sans); font-size:var(--ll-fs-label);
  letter-spacing:.26em; text-transform:uppercase;
  color:var(--ll-bone-3); margin:0 0 calc(10px * var(--ll-scale));
  padding-bottom:calc(6px * var(--ll-scale));
  border-bottom:1px solid var(--ll-rule);
}

.ll-cols{ display:grid; grid-template-columns:1fr 1fr; gap:calc(34px * var(--ll-scale)); align-items:start; }
@media (max-width:900px){ .ll-cols{ grid-template-columns:1fr; } }

.ll-actions{ display:flex; flex-direction:column; gap:1px; background:var(--ll-rule); border:1px solid var(--ll-rule); }

/* Buttons: a rule, a label, and a marker that appears on focus or hover. */
.ll-btn{
  appearance:none; -webkit-appearance:none;
  display:flex; align-items:center; gap:calc(12px * var(--ll-scale));
  width:100%; text-align:left;
  padding:calc(13px * var(--ll-scale)) calc(16px * var(--ll-scale));
  background:rgba(13,11,9,.72); border:0; cursor:pointer;
  font-family:var(--ll-sans); font-size:var(--ll-fs-body);
  letter-spacing:.20em; text-transform:uppercase;
  color:var(--ll-bone-2);
  transition:background var(--ll-t-fast) linear,color var(--ll-t-fast) linear;
}
.ll-btn::before{
  content:''; width:calc(6px * var(--ll-scale)); height:calc(6px * var(--ll-scale));
  background:var(--ll-amber); opacity:0; transform:rotate(45deg) scale(.5);
  transition:opacity var(--ll-t-fast) linear,transform var(--ll-t-fast) var(--ll-ease);
}
.ll-btn:hover, .ll-btn:focus-visible{ background:rgba(30,26,21,.92); color:var(--ll-bone); outline:none; }
.ll-btn:hover::before, .ll-btn:focus-visible::before{ opacity:1; transform:rotate(45deg) scale(1); }
.ll-btn:focus-visible{ box-shadow:inset 0 0 0 1px var(--ll-amber); }
.ll-btn.is-primary{ color:var(--ll-bone); }
.ll-btn.is-primary .kbd{ color:var(--ll-amber); }
.ll-btn .kbd{ margin-left:auto; font-family:var(--ll-mono); font-size:var(--ll-fs-micro);
  letter-spacing:.14em; color:var(--ll-bone-3); }
.ll-btn[disabled]{ opacity:.35; cursor:default; }

.ll-btn-row{ display:flex; gap:calc(10px * var(--ll-scale)); flex-wrap:wrap; }
.ll-btn-row .ll-btn{ width:auto; border:1px solid var(--ll-rule); }

/* -- settings rows --------------------------------------------------------- */
.ll-set{ display:flex; flex-direction:column; }
.ll-row{
  display:grid; grid-template-columns:minmax(150px,1fr) minmax(180px,1.2fr) auto;
  align-items:center; gap:calc(16px * var(--ll-scale));
  padding:calc(10px * var(--ll-scale)) 0;
  border-bottom:1px solid var(--ll-rule);
}
.ll-row > .name{ font-size:var(--ll-fs-body); color:var(--ll-bone-2); letter-spacing:.06em; }
.ll-row > .val{
  font-family:var(--ll-mono); font-size:var(--ll-fs-body);
  color:var(--ll-bone); min-width:calc(74px * var(--ll-scale)); text-align:right;
}
.ll-row .note{
  grid-column:1 / -1; font-size:var(--ll-fs-micro); line-height:1.6;
  color:var(--ll-bone-3); max-width:66ch; margin-top:calc(2px * var(--ll-scale));
}

input[type=range].ll-range{
  appearance:none; -webkit-appearance:none;
  width:100%; height:calc(16px * var(--ll-scale)); background:transparent; cursor:pointer; margin:0;
}
input[type=range].ll-range::-webkit-slider-runnable-track{
  height:1px; background:var(--ll-rule-2);
}
input[type=range].ll-range::-webkit-slider-thumb{
  appearance:none; -webkit-appearance:none;
  width:calc(3px * var(--ll-scale)); height:calc(14px * var(--ll-scale));
  background:var(--ll-amber); border:0; border-radius:0;
  margin-top:calc(-7px * var(--ll-scale));
}
input[type=range].ll-range::-moz-range-track{ height:1px; background:var(--ll-rule-2); }
input[type=range].ll-range::-moz-range-thumb{
  width:calc(3px * var(--ll-scale)); height:calc(14px * var(--ll-scale));
  background:var(--ll-amber); border:0; border-radius:0;
}
input[type=range].ll-range:focus-visible{ outline:1px solid var(--ll-amber); outline-offset:calc(3px * var(--ll-scale)); }

.ll-seg{ display:flex; border:1px solid var(--ll-rule); }
.ll-seg button{
  appearance:none; -webkit-appearance:none;
  flex:1 1 0; padding:calc(7px * var(--ll-scale)) calc(10px * var(--ll-scale));
  background:transparent; border:0; cursor:pointer;
  font-family:var(--ll-sans); font-size:var(--ll-fs-label);
  letter-spacing:.18em; text-transform:uppercase; color:var(--ll-bone-3);
  transition:background var(--ll-t-fast) linear,color var(--ll-t-fast) linear;
}
.ll-seg button + button{ border-left:1px solid var(--ll-rule); }
.ll-seg button:hover{ color:var(--ll-bone); }
.ll-seg button[aria-pressed=true]{ background:rgba(217,164,65,.16); color:var(--ll-amber); }
.ll-seg button:focus-visible{ outline:none; box-shadow:inset 0 0 0 1px var(--ll-amber); }

/* -- controls reference ---------------------------------------------------- */
.ll-controls{ display:grid; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); gap:calc(28px * var(--ll-scale)); }
.ll-bind{
  display:grid; grid-template-columns:1fr auto; gap:calc(14px * var(--ll-scale));
  align-items:baseline; padding:calc(7px * var(--ll-scale)) 0;
  border-bottom:1px solid var(--ll-rule);
}
.ll-bind .what{ font-size:var(--ll-fs-body); color:var(--ll-bone-2); }
.ll-bind .keys{ display:flex; gap:calc(5px * var(--ll-scale)); align-items:center; }
.ll-bind .key{
  font-family:var(--ll-mono); font-size:var(--ll-fs-micro);
  letter-spacing:.10em; text-transform:uppercase;
  color:var(--ll-bone); padding:calc(3px * var(--ll-scale)) calc(6px * var(--ll-scale));
  border:1px solid var(--ll-rule-2); white-space:nowrap;
}
.ll-bind .or{ color:var(--ll-bone-3); font-size:var(--ll-fs-micro); }
.ll-bind .hold{ color:var(--ll-amber); font-size:var(--ll-fs-micro); letter-spacing:.14em; }
.ll-bind .why{ grid-column:1 / -1; font-size:var(--ll-fs-micro); line-height:1.6; color:var(--ll-bone-3); }

/* -- briefing schematic ---------------------------------------------------- */
.ll-schematic{ width:100%; height:auto; display:block; border:1px solid var(--ll-rule); background:rgba(6,5,4,.55); }
.ll-schematic .grid{ stroke:rgba(232,226,214,.07); stroke-width:.6; }
.ll-schematic .wall{ fill:none; stroke:var(--ll-bone-3); stroke-width:1.4; }
.ll-schematic .bldg{ fill:rgba(232,226,214,.10); stroke:var(--ll-bone-3); stroke-width:.7; }
.ll-schematic .bldg.key{ fill:rgba(217,164,65,.16); stroke:var(--ll-amber); }
.ll-schematic .tower{ fill:none; stroke:var(--ll-bone-3); stroke-width:.9; }
.ll-schematic .gate{ stroke:var(--ll-ink); stroke-width:2.6; }
.ll-schematic .gate-mark{ stroke:var(--ll-bone-2); stroke-width:1; }
.ll-schematic .nest{ fill:var(--ll-amber); }
.ll-schematic .nest-ring{ fill:none; stroke:var(--ll-amber); stroke-width:.7; }
.ll-schematic .sight{ stroke:var(--ll-amber-2); stroke-width:.7; stroke-dasharray:4 4; fill:none; }
.ll-schematic .exfil{ fill:none; stroke:var(--ll-bone-2); stroke-width:1; }
.ll-schematic .flee{ fill:none; stroke:var(--ll-red-2); stroke-width:1; stroke-dasharray:3 3; }
.ll-schematic text{
  font-family:var(--ll-mono); font-size:9px; letter-spacing:.14em;
  fill:var(--ll-bone-3); text-transform:uppercase;
}
.ll-schematic text.key{ fill:var(--ll-amber); }
.ll-schematic .rose line{ stroke:var(--ll-bone-3); stroke-width:.8; }

.ll-legend{ display:flex; flex-wrap:wrap; gap:calc(6px * var(--ll-scale)) calc(18px * var(--ll-scale)); margin-top:calc(9px * var(--ll-scale)); }
.ll-legend span{ display:flex; align-items:center; gap:calc(6px * var(--ll-scale)); }
.ll-legend i{ width:calc(9px * var(--ll-scale)); height:calc(9px * var(--ll-scale)); border:1px solid var(--ll-bone-3); }
.ll-legend i.key{ background:rgba(217,164,65,.3); border-color:var(--ll-amber); }
.ll-legend i.nest{ background:var(--ll-amber); border-color:var(--ll-amber); transform:rotate(45deg); }

/* -- brief text ------------------------------------------------------------ */
.ll-brief p{ font-size:var(--ll-fs-body); line-height:1.72; color:var(--ll-bone-2); margin:0 0 calc(12px * var(--ll-scale)); max-width:64ch; }
.ll-brief p strong{ color:var(--ll-bone); font-weight:500; }
.ll-brief .stamp{ display:flex; gap:calc(22px * var(--ll-scale)); flex-wrap:wrap; margin-bottom:calc(16px * var(--ll-scale)); }
.ll-brief .stamp div{ display:flex; flex-direction:column; gap:calc(3px * var(--ll-scale)); }

/* -- outcome screens ------------------------------------------------------- */
.ll-outcome .verdict{
  font-family:var(--ll-mono);
  font-size:clamp(22px,calc(34px * var(--ll-scale)),44px);
  letter-spacing:.26em; text-transform:uppercase; margin:0; font-weight:400;
}
.ll-outcome.is-good .verdict{ color:var(--ll-bone); }
.ll-outcome.is-bad .verdict{ color:var(--ll-red); }
.ll-outcome .line{ font-size:var(--ll-fs-body); line-height:1.7; color:var(--ll-bone-2); max-width:60ch; margin:calc(10px * var(--ll-scale)) 0 0; }
.ll-stats{ display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:1px; background:var(--ll-rule); border:1px solid var(--ll-rule); }
.ll-stat{ background:rgba(13,11,9,.72); padding:calc(13px * var(--ll-scale)) calc(15px * var(--ll-scale));
  display:flex; flex-direction:column; gap:calc(5px * var(--ll-scale)); }
.ll-stat .v{ font-family:var(--ll-mono); font-size:var(--ll-fs-lg); color:var(--ll-bone); line-height:1; }
.ll-stat.is-warn .v{ color:var(--ll-amber); }

/* ================================================= L O A D I N G ========= */

.ll-loading{ display:flex; align-items:center; justify-content:center; }
.ll-load-sheet{
  width:min(560px,calc(100% - 80px));
  display:flex; flex-direction:column; gap:calc(30px * var(--ll-scale));
}
.ll-load-sheet .ll-title{ font-size:clamp(22px,calc(34px * var(--ll-scale)),42px); }
.ll-epigraph{
  font-size:var(--ll-fs-body); line-height:1.8; color:var(--ll-bone-3);
  max-width:46ch; margin:0; font-style:normal;
}
.ll-epigraph .attrib{ display:block; margin-top:calc(8px * var(--ll-scale)); letter-spacing:.2em;
  font-size:var(--ll-fs-micro); text-transform:uppercase; color:var(--ll-bone-4); }
.ll-progress{ display:flex; flex-direction:column; gap:calc(9px * var(--ll-scale)); }
.ll-progress .track{ height:1px; background:var(--ll-bone-4); position:relative; overflow:hidden; }
.ll-progress .track b{
  position:absolute; left:0; top:0; height:100%; width:100%;
  background:var(--ll-amber); transform:scaleX(0); transform-origin:left center;
}
.ll-progress .meta{ display:flex; justify-content:space-between; align-items:baseline; gap:16px; }
.ll-tasks{ list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:calc(5px * var(--ll-scale)); }
.ll-tasks li{
  display:grid; grid-template-columns:calc(11px * var(--ll-scale)) 1fr auto;
  align-items:center; gap:calc(9px * var(--ll-scale));
  font-size:var(--ll-fs-label); letter-spacing:.14em; text-transform:uppercase;
  color:var(--ll-bone-4); transition:color var(--ll-t) linear;
}
.ll-tasks li .mk{ width:calc(5px * var(--ll-scale)); height:calc(5px * var(--ll-scale));
  background:var(--ll-bone-4); transform:rotate(45deg); transition:background var(--ll-t) linear; }
.ll-tasks li.is-active{ color:var(--ll-bone); }
.ll-tasks li.is-active .mk{ background:var(--ll-amber); }
.ll-tasks li.is-done{ color:var(--ll-bone-3); }
.ll-tasks li.is-done .mk{ background:var(--ll-bone-3); }

.ll-fault{ display:flex; flex-direction:column; gap:calc(16px * var(--ll-scale)); max-width:54ch; }
.ll-fault .verdict{ font-family:var(--ll-mono); font-size:var(--ll-fs-lg); letter-spacing:.22em;
  text-transform:uppercase; color:var(--ll-red); margin:0; }
.ll-fault p{ font-size:var(--ll-fs-body); line-height:1.7; color:var(--ll-bone-2); margin:0; }
.ll-fault ul{ margin:0; padding-left:1.2em; font-size:var(--ll-fs-body); line-height:1.8; color:var(--ll-bone-3); }

/* ------------------------------------------------------------------ mast -- */
/* The screen head-block used by the title, briefing, pause and outcome
   screens. menus.ts emits .ll-mast > .lockup > h1.ll-title, and these rules
   were missing entirely — the h1 fell back to the browser default, which at a
   wide letter-spacing overflowed the viewport and clipped the wordmark.
   The wordmark is sized against viewport width as well as --ll-scale so it
   cannot outgrow its container at any supported resolution. */
.ll-mast{
  display:flex; align-items:flex-end; justify-content:space-between;
  gap:calc(20px * var(--ll-scale)); width:100%;
  padding-bottom:calc(12px * var(--ll-scale));
  border-bottom:1px solid var(--ll-rule);
}
.ll-mast .lockup{ display:flex; flex-direction:column; gap:calc(6px * var(--ll-scale)); min-width:0; }
.ll-title{
  margin:0; min-width:0;
  font-family:var(--ll-mono); font-weight:500;
  /* Never wider than the container: the middle term is the real constraint. */
  font-size:clamp(calc(18px * var(--ll-scale)), 4.4vw, calc(38px * var(--ll-scale)));
  letter-spacing:.30em;
  text-transform:uppercase;
  color:var(--ll-bone);
  white-space:nowrap; overflow:hidden; text-overflow:clip;
  text-shadow:var(--ll-halo);
}
/* Trailing letter-spacing adds a phantom space after the last glyph; pulling
   it back keeps the lockup optically flush with the rule beneath it. */
.ll-title::after{ content:''; display:inline-block; margin-right:-.30em; }
.ll-title .sep{ color:var(--ll-amber); margin:0 .28em; }
.ll-subtitle{ color:var(--ll-bone-3); }
`;

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

let injected: HTMLStyleElement | null = null;

/** Injects the stylesheet exactly once. Safe to call from every UI module. */
export function injectUiStyles(): HTMLStyleElement {
  const existing = document.getElementById(UI_STYLE_ELEMENT_ID);
  if (existing instanceof HTMLStyleElement) {
    injected = existing;
    return existing;
  }
  const style = document.createElement('style');
  style.id = UI_STYLE_ELEMENT_ID;
  style.textContent = UI_CSS;
  document.head.appendChild(style);
  injected = style;
  return style;
}

/** Removes the stylesheet. Only the last UI layer to dispose should call this. */
export function removeUiStyles(): void {
  injected?.remove();
  injected = null;
}

/**
 * Pushes the three presentation settings onto the document element. Every UI
 * layer reads them through CSS, so this is the only place they are consumed.
 */
export function applyUiSettings(settings: UserSettings): void {
  const root = document.documentElement;
  const scale = Number.isFinite(settings.hudScale)
    ? Math.min(1.6, Math.max(0.7, settings.hudScale))
    : 1;
  root.style.setProperty('--ll-scale', scale.toFixed(3));
  root.classList.toggle('ll-hc', settings.highContrastHud === true);
  root.classList.toggle('ll-reduced', settings.reducedMotion === true);
}

// ---------------------------------------------------------------------------
// Small DOM helpers, shared by hud/menus/loading so none of them re-invents it
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';

/** `el('div', 'll-panel', 'text')` — className and text are both optional. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** SVG element with arbitrary attributes. Values are stringified. */
export function svg(
  tag: string,
  attrs?: Record<string, string | number>,
): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  if (attrs) {
    for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
  }
  return node;
}

/**
 * A text node whose content is only written when it actually changes. Rewriting
 * unchanged textContent every frame forces style recalculation for the whole
 * subtree and is the single most expensive mistake a DOM HUD can make.
 */
export class TextCell {
  private last = ' ';
  constructor(readonly node: HTMLElement | SVGElement) {}

  set(value: string): void {
    if (value === this.last) return;
    this.last = value;
    this.node.textContent = value;
  }

  invalidate(): void {
    this.last = ' ';
  }
}

/** Same idea for a single inline style property. */
export class StyleCell {
  private last = Number.NaN;
  constructor(
    readonly node: HTMLElement | SVGElement,
    private readonly property: string,
    /** Values closer together than this do not warrant a write. */
    private readonly epsilon = 0.004,
    private readonly format: (v: number) => string = (v) => v.toFixed(3),
  ) {}

  set(value: number): void {
    if (Math.abs(value - this.last) < this.epsilon) return;
    this.last = value;
    (this.node as HTMLElement).style.setProperty(this.property, this.format(value));
  }

  invalidate(): void {
    this.last = Number.NaN;
  }
}

/** Toggles a class only on transition. Cheaper than classList.toggle per frame. */
export class ClassCell {
  private last: boolean | null = null;
  constructor(
    readonly node: Element,
    private readonly className: string,
  ) {}

  set(on: boolean): void {
    if (on === this.last) return;
    this.last = on;
    this.node.classList.toggle(this.className, on);
  }

  invalidate(): void {
    this.last = null;
  }
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** `mm:ss`, clamped at zero. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

/** Integer metres with a thin-space thousands separator. */
export function formatMetres(metres: number): string {
  const v = Math.round(metres);
  return v >= 1000 ? `${Math.floor(v / 1000)} ${String(v % 1000).padStart(3, '0')}` : String(v);
}

/** Percent, no decimals, no sign. */
export function formatPercent(fraction: number): string {
  return `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}
