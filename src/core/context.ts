/**
 * GameContext — the composition root's shared object.
 *
 * Systems receive this at construction. Fields marked with `!` are populated
 * during boot in dependency order (see main.ts); a system must not read a port
 * it does not depend on before its own construction completes.
 */
import { EventBus } from './events';
import { FixedClock, PerfMonitor } from './clock';
import { Rng } from './rng';
import { DEFAULT_SETTINGS, QUALITY, SETTINGS_STORAGE_KEY, WORLD_SEED } from './constants';
import { QualityPreset, type QualitySettings, type UserSettings } from './types';
import type {
  IAudio,
  IEnemies,
  IFx,
  IHud,
  IMission,
  IPlayer,
  IRecon,
  IRenderer,
  IWeapon,
  IWorld,
} from './ports';

export class GameContext {
  readonly bus = new EventBus();
  readonly clock = new FixedClock();
  readonly perf = new PerfMonitor(180);
  /** Master deterministic stream for world generation. */
  readonly worldRng = new Rng(WORLD_SEED);
  /** Non-deterministic stream for cosmetic jitter that must not affect gameplay. */
  readonly fxRng = new Rng(0x1f2e3d4c);

  settings: UserSettings = loadSettings();

  // Ports — assigned during boot.
  renderer!: IRenderer;
  world!: IWorld;
  player!: IPlayer;
  weapon!: IWeapon;
  recon!: IRecon;
  enemies!: IEnemies;
  fx!: IFx;
  audio!: IAudio;
  hud!: IHud;
  mission!: IMission;

  /** True once every port is assigned and the mission may start. */
  booted = false;
  /** Set by main.ts; used by systems that need the canvas size. */
  viewportWidth = 1;
  viewportHeight = 1;

  get quality(): QualitySettings {
    return QUALITY[this.settings.quality];
  }

  saveSettings(): void {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      /* private browsing or storage disabled — not fatal */
    }
  }

  updateSettings(patch: Partial<UserSettings>): void {
    const qualityChanged = patch.quality !== undefined && patch.quality !== this.settings.quality;
    Object.assign(this.settings, patch);
    this.saveSettings();
    for (const key of Object.keys(patch)) {
      this.bus.emit('settings.changed', { key });
    }
    if (qualityChanged) {
      this.renderer?.setQuality(this.quality);
      this.bus.emit('settings.qualityChanged', { preset: this.settings.quality });
    }
  }
}

function loadSettings(): UserSettings {
  const base: UserSettings = { ...DEFAULT_SETTINGS };
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<UserSettings>;
    for (const key of Object.keys(base) as (keyof UserSettings)[]) {
      const value = parsed[key];
      if (value !== undefined && typeof value === typeof base[key]) {
        (base as unknown as Record<string, unknown>)[key] = value;
      }
    }
    if (!Object.values(QualityPreset).includes(base.quality)) {
      base.quality = DEFAULT_SETTINGS.quality;
    }
  } catch {
    /* corrupt stored settings — fall back to defaults */
  }
  return base;
}
