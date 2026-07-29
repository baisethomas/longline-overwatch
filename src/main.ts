/**
 * Composition root.
 *
 * Owns boot order, the frame loop, and nothing else. Systems are constructed in
 * dependency order and registered here; they never reach for one another.
 *
 * Combat, audio, UI and mission systems are still being built. This file boots
 * everything that exists and reports what does not, so the world is playable and
 * inspectable at every stage rather than only at the end.
 */
import * as THREE from 'three';

import { GameContext } from './core/context';
import { BUDGETS } from './core/constants';
import { PLAYER_START, PLAYER_START_YAW } from './core/layout';

import { createRenderer, type Renderer } from './render/renderer';
import { createMaterialLibrary, type ProceduralMaterialLibrary } from './materials/index';
import { World } from './world/index';
import { terrainSelfTest } from './world/terrain';
import { collisionSelfTest } from './world/collision';
import { facadeSelfTest } from './world/compound';
import { InputManager } from './player/input';
import { PlayerController } from './player/controller';
import { ReconSystem } from './player/recon';
import {
  Ballistics,
  createWindReadout,
  describeWind,
  selfTest as ballisticsSelfTest,
} from './weapon/ballistics';
import { RifleSystem } from './weapon/rifle';
import { Enemies } from './ai/enemies';
import { createFigure } from './ai/figure';
import { FxSystem } from './fx/index';
import { AudioEngine } from './audio/engine';
import { Hud } from './ui/hud';
import { Menus } from './ui/menus';
import { MissionDirector } from './mission/director';

/** Systems the frame loop drives, in registration order. */
interface Registered {
  readonly name: string;
  fixedUpdate?(dt: number, elapsed: number): void;
  frameUpdate?(dt: number, alpha: number, elapsed: number): void;
  dispose?(): void;
}

const DEV = import.meta.env?.DEV ?? false;

async function boot(): Promise<void> {
  const ctx = new GameContext();
  const systems: Registered[] = [];

  // Stage timings. Cold load is a budgeted item (BUDGETS.loadSeconds) and the
  // procedural bakes are the only thing in this project big enough to blow it,
  // so it gets measured rather than assumed.
  const bootStart = performance.now();
  const timings: [string, number][] = [];
  let stageStart = bootStart;
  const mark = (name: string): void => {
    const now = performance.now();
    timings.push([name, now - stageStart]);
    stageStart = now;
  };

  const progress = (fraction: number, label: string): void => {
    ctx.bus.emit('loading.progress', { fraction, label });
    setLoadingText(label, fraction);
  };

  // -- renderer: owns the canvas, the sky, the sun and the post chain --------
  progress(0.02, 'Starting renderer');
  const renderer: Renderer = createRenderer(ctx);
  ctx.renderer = renderer;
  mark('renderer');

  // -- input: needs the canvas ----------------------------------------------
  const input = new InputManager(ctx, { target: renderer.renderer.domElement });
  systems.push(input as unknown as Registered);

  // -- materials -------------------------------------------------------------
  progress(0.06, 'Baking materials');
  const materials: ProceduralMaterialLibrary = createMaterialLibrary({
    quality: ctx.settings.quality,
    anisotropy: ctx.quality.anisotropy,
  });
  // Track the slowest single material so a pathological recipe is obvious.
  // Deliberately NOT split into "compute" vs "yield": an earlier version
  // classified any gap over 40 ms as idle time, which files a 140 ms 1024²
  // bake as free and makes the whole stage look cheap when it is not.
  let slowestMaterialMs = 0;
  let slowestMaterial = '';
  let lastTick = performance.now();
  await materials.preload((f, label) => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > slowestMaterialMs) {
      slowestMaterialMs = gap;
      slowestMaterial = label;
    }
    lastTick = now;
    progress(0.06 + f * 0.34, label);
  });
  mark('materials');

  // -- world: terrain, compound, props, vegetation, detail, collision --------
  const world = await World.create(ctx, materials, renderer.sun, {
    onProgress: (f, label) => progress(0.4 + f * 0.4, label),
  });
  ctx.world = world;
  renderer.scene.add(world.root);
  world.setSunDirection(renderer.sky.getSunDirection?.(new THREE.Vector3()) ?? renderer.sun.position);
  renderer.registerMaterials(world.root);
  mark('world');

  // -- player ----------------------------------------------------------------
  progress(0.84, 'Deploying');
  const player = new PlayerController(ctx, input);
  ctx.player = player;
  systems.push(player);
  world.setViewer(player.camera);

  // -- weapon ----------------------------------------------------------------
  // Reads player.eye / .forward / .aimPenalty / .leanLateral for the CURRENT
  // step, so it must step after the player.
  const rifle = new RifleSystem(ctx, input, materials);
  ctx.weapon = rifle;

  // The world scene deliberately runs sky IBL at 0.3 so ambient does not swamp
  // lit-to-shadow contrast across a 400 m vista. The view model is a different
  // problem: it is one object at arm's length with no bounce around it, and at
  // 0.3 its metals have nothing to reflect and read as a black silhouette.
  renderer.viewModelScene.environmentIntensity = 1.15;

  // Recon steps after the weapon so it observes this step's adsProgress.
  const recon = new ReconSystem(ctx, input);
  ctx.recon = recon;

  // -- combatants ------------------------------------------------------------
  // Enemies registers itself as the ballistics hitbox provider on construction
  // and clears it on dispose. Without that, rounds pass through every body.
  //
  // The factory is wrapped here for two reasons: Enemies calls it with only the
  // FigureOptions (it must not know about the material library), and nothing in
  // the AI layer owns a scene graph — so attaching each body is the
  // integrator's job, which is exactly where it belongs.
  const combatants = new THREE.Group();
  combatants.name = 'combatants';
  world.root.add(combatants);

  const enemies = new Enemies(ctx, {
    createFigure: (options) => {
      const figure = createFigure(options, materials);
      combatants.add(figure.root);
      return figure;
    },
  });
  ctx.enemies = enemies;

  // Ballistics subscribes to 'shot.fired' itself — never call fire() as well.
  const ballistics = new Ballistics(ctx);

  // -- effects, audio, interface --------------------------------------------
  const fx = new FxSystem(ctx);
  ctx.fx = fx;
  renderer.scene.add(fx.root);
  // Tracers follow live rounds rather than guessing their flight.
  fx.setProjectilePositionProvider((id, out) => {
    for (const p of ballistics.projectiles) {
      if (p.id !== id || !p.alive) continue;
      out.copy(p.position);
      return true;
    }
    return false;
  });

  const audio = new AudioEngine(ctx);
  ctx.audio = audio;

  // The HUD reads wind from the same function the solver integrates, so the
  // number on screen can never disagree with the round in the air. The HUD's
  // HudWind is a narrower shape than the solver's WindReadout, so this adapter
  // translates rather than widening either type — `toBearingDeg` is the
  // solver's `bearingDeg` under a clearer name.
  const windScratch = createWindReadout();
  const hud = new Hud(ctx, {
    wind: (elapsed, out) => {
      const w = describeWind(elapsed, windScratch);
      out.speed = w.speed;
      out.gust = w.gust;
      out.toBearingDeg = w.bearingDeg;
      out.fromBearingDeg = w.fromBearingDeg;
      out.fromCardinal = w.fromCardinal;
      return out;
    },
  });
  ctx.hud = hud;

  const mission = new MissionDirector(ctx);
  ctx.mission = mission;

  const menus = new Menus(ctx, {
    onStart: () => mission.start(),
    onRestart: () => mission.restart(),
    onQuit: () => mission.setPaused(true),
  });

  // Fixed-step order: world (shade/collision state) -> player -> weapon ->
  // recon -> enemies -> ballistics -> mission. Ballistics runs after the AI so
  // it casts against the combatant capsules this step has already posed;
  // mission runs last so it observes a fully resolved step.
  systems.push(world, rifle, recon, enemies, ballistics, mission, fx, audio, hud, menus);

  player.teleport(
    new THREE.Vector3(PLAYER_START[0], PLAYER_START[1], PLAYER_START[2]),
    PLAYER_START_YAW,
    0,
  );

  progress(0.96, 'Compiling shaders');
  renderer.precompile(player.camera);

  // -- dev assertions --------------------------------------------------------
  if (DEV) runSelfTests(world);

  mark('shaders');
  progress(1, 'Ready');
  hideLoading();

  // Raise the title screen.
  //
  // Menus only ever opens a panel in response to `mission.stateChanged`, and it
  // has no case for the initial Loading state — so on a cold boot no panel was
  // ever shown. That deadlocked the game: the title screen's Begin button is
  // the only caller of mission.start(), so with no title there was no way to
  // leave Loading. The player dropped straight into a live world with a mission
  // that never ran — no briefing, no objectives, no HVT, no extraction — and
  // could still move and shoot, because InputManager.missionActive defaults to
  // true and nothing had corrected it yet.
  menus.showTitle();

  const totalSeconds = (performance.now() - bootStart) / 1000;
  const breakdown = timings.map(([n, ms]) => `${n} ${(ms / 1000).toFixed(2)}s`).join('  ');
  const verdict = totalSeconds <= BUDGETS.loadSeconds ? 'within' : 'OVER';
  console.info(
    `[load] ${totalSeconds.toFixed(2)}s total (${verdict} the ${BUDGETS.loadSeconds}s budget) — ${breakdown}`,
  );
  (window as unknown as Record<string, unknown>).__loadReport = {
    totalSeconds,
    budgetSeconds: BUDGETS.loadSeconds,
    withinBudget: totalSeconds <= BUDGETS.loadSeconds,
    stages: Object.fromEntries(timings.map(([n, ms]) => [n, +(ms / 1000).toFixed(3)])),
    slowestMaterial,
    slowestMaterialMs: +slowestMaterialMs.toFixed(1),
    documentVisible: document.visibilityState === 'visible',
    textureMemoryMb: +materials.textureMemoryMb.toFixed(1),
    textureCount: materials.textureCount,
  };

  // -- frame loop ------------------------------------------------------------
  let raf = 0;
  const loop = (nowMs: number): void => {
    raf = requestAnimationFrame(loop);

    ctx.clock.advance(nowMs, (dt, elapsed) => {
      // Input MUST bracket the fixed step or no action ever reads as pressed.
      input.beginFixedStep();
      for (let i = 0; i < systems.length; i++) systems[i].fixedUpdate?.(dt, elapsed);
      input.endFixedStep();
    });

    const dt = ctx.clock.frameDelta;
    const alpha = ctx.clock.alpha;
    const elapsed = ctx.clock.elapsed;
    for (let i = 0; i < systems.length; i++) systems[i].frameUpdate?.(dt, alpha, elapsed);
    materials.frameUpdate(elapsed);

    renderer.render(player.camera, dt);
    ctx.perf.push(dt);
    updateDebugOverlay(ctx, renderer);
  };
  ctx.clock.reset(performance.now());
  raf = requestAnimationFrame(loop);

  window.addEventListener('resize', () => {
    ctx.viewportWidth = window.innerWidth;
    ctx.viewportHeight = window.innerHeight;
    renderer.resize(window.innerWidth, window.innerHeight);
  });

  // Expose for browser-side inspection and automated verification.
  Object.assign(window as unknown as Record<string, unknown>, {
    __game: { ctx, renderer, world, player, recon, ballistics, materials, systems,
      stop: () => cancelAnimationFrame(raf) },
  });
}

function runSelfTests(world: World): void {
  const results: [string, boolean, string[]][] = [];
  const b = ballisticsSelfTest();
  results.push(['ballistics', b.pass, b.checks.filter((c) => !c.pass).map((c) => c.name)]);
  const t = terrainSelfTest(world.terrain);
  results.push(['terrain', t.passed, t.failures]);
  const c = collisionSelfTest(world.collision);
  results.push(['collision', c.passed, c.failures]);
  // Pure geometry — catches a window drawn across a doorway before anyone has
  // to discover it by watching a man walk into a wall for the whole mission.
  const f = facadeSelfTest();
  results.push(['facade', f.passed, f.failures]);
  const w = world.verify();
  results.push(['world', w.length === 0, w]);

  for (const [name, pass, failures] of results) {
    if (pass) console.info(`[selftest] ${name}: pass`);
    else console.error(`[selftest] ${name}: FAIL`, failures);
  }
}

// ---------------------------------------------------------------------------
// Minimal boot chrome. The real loading screen and HUD are the UI workstream's;
// this is only what is needed to see and measure the world before they land.
// ---------------------------------------------------------------------------

let loadingEl: HTMLElement | null = null;
let debugEl: HTMLElement | null = null;
let debugAccum = 0;

function setLoadingText(label: string, fraction: number): void {
  if (!loadingEl) {
    loadingEl = document.createElement('div');
    loadingEl.id = 'boot-loading';
    loadingEl.style.cssText =
      'position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;' +
      'justify-content:center;gap:14px;background:#0d0b09;color:#e8e2d6;z-index:50;' +
      "font:13px/1.5 ui-monospace,'SF Mono',Menlo,monospace;letter-spacing:.14em;" +
      'text-transform:uppercase';
    loadingEl.innerHTML =
      '<div style="font-size:11px;opacity:.5">LONGLINE &middot; OVERWATCH</div>' +
      '<div id="boot-label"></div>' +
      '<div style="width:260px;height:1px;background:#2c2822"><div id="boot-bar" ' +
      'style="height:100%;width:0;background:#d9a441;transition:width .25s"></div></div>';
    document.body.appendChild(loadingEl);
  }
  const l = document.getElementById('boot-label');
  const bar = document.getElementById('boot-bar');
  if (l) l.textContent = label;
  if (bar) bar.style.width = `${Math.round(fraction * 100)}%`;
}

function hideLoading(): void {
  loadingEl?.remove();
  loadingEl = null;
}

function updateDebugOverlay(ctx: GameContext, renderer: Renderer): void {
  debugAccum += ctx.clock.frameDelta;
  if (debugAccum < 0.25) return;
  debugAccum = 0;
  if (!debugEl) {
    debugEl = document.createElement('div');
    debugEl.style.cssText =
      'position:fixed;top:10px;left:10px;z-index:40;color:#e8e2d6;background:rgba(13,11,9,.72);' +
      "padding:8px 11px;font:11px/1.55 ui-monospace,'SF Mono',Menlo,monospace;" +
      'font-variant-numeric:tabular-nums;white-space:pre;pointer-events:none;border:1px solid #2c2822';
    document.body.appendChild(debugEl);
  }
  const p = ctx.player;
  debugEl.textContent =
    `${ctx.perf.fps.toFixed(0)} fps   ${ctx.perf.averageMs.toFixed(2)} ms   p99 ${ctx.perf.percentileMs(0.99).toFixed(1)} ms\n` +
    `draws ${renderer.drawCalls}   tris ${(renderer.triangles / 1000).toFixed(0)}k   progs ${renderer.programs}\n` +
    (p
      ? `pos ${p.position.x.toFixed(1)} ${p.position.y.toFixed(1)} ${p.position.z.toFixed(1)}   ` +
        `stance ${p.stance}   hp ${p.health.toFixed(0)}`
      : '');
}

function fatal(err: unknown): void {
  console.error('[boot] fatal', err);
  const el = document.createElement('div');
  el.style.cssText =
    'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;' +
    'background:#0d0b09;color:#c05a48;z-index:99;padding:40px;text-align:center;' +
    "font:13px/1.7 ui-monospace,'SF Mono',Menlo,monospace";
  const message = err instanceof Error ? `${err.message}\n\n${err.stack ?? ''}` : String(err);
  el.textContent = `LONGLINE failed to start\n\n${message}`;
  document.body.innerHTML = '';
  document.body.appendChild(el);
}

if (!(document.createElement('canvas').getContext('webgl2'))) {
  fatal(new Error('WebGL2 is required and is not available in this browser.'));
} else {
  document.body.style.cssText = 'margin:0;overflow:hidden;background:#0d0b09';
  boot().catch(fatal);
}
