/**
 * Fixed-timestep simulation clock.
 *
 * Gameplay runs at a constant 120 Hz regardless of render rate. This is what
 * makes ballistics, AI and movement identical whether the machine renders at
 * 30, 60 or 165 FPS — a hard acceptance requirement.
 *
 * Render code receives `alpha`, the interpolation factor between the previous
 * and current fixed states, so presentation stays smooth at any refresh rate.
 */

export const FIXED_HZ = 120;
export const FIXED_DT = 1 / FIXED_HZ;

/**
 * Cap on catch-up work per frame. If the tab was backgrounded or the machine
 * stalled we discard the backlog rather than spiral — a long freeze must not
 * teleport bullets through walls.
 */
const MAX_STEPS_PER_FRAME = 8;
/** Any frame longer than this is treated as a stall and clamped. */
const MAX_FRAME_SECONDS = 0.25;

export class FixedClock {
  private accumulator = 0;
  private lastTime = 0;
  private started = false;

  /** Total simulated seconds since the mission started. Fixed-step domain. */
  elapsed = 0;
  /** Real seconds of the last rendered frame, clamped. */
  frameDelta = 0;
  /** 0..1 interpolation factor for the current render frame. */
  alpha = 0;
  /** Fixed steps executed on the most recent advance(). */
  stepsLastFrame = 0;
  /** True when steps were dropped because the frame overran the budget. */
  droppedSteps = false;
  /** Simulation rate multiplier. 0 pauses, 1 is real time. */
  timeScale = 1;

  reset(now: number): void {
    this.accumulator = 0;
    this.lastTime = now / 1000;
    this.elapsed = 0;
    this.alpha = 0;
    this.frameDelta = 0;
    this.stepsLastFrame = 0;
    this.droppedSteps = false;
    this.started = true;
  }

  /**
   * Advance the clock. Calls `step(FIXED_DT, elapsed)` zero or more times,
   * then leaves `alpha` set for the render pass.
   */
  advance(nowMs: number, step: (dt: number, elapsed: number) => void): void {
    const now = nowMs / 1000;
    if (!this.started) {
      this.reset(nowMs);
      return;
    }

    let delta = now - this.lastTime;
    this.lastTime = now;
    if (!Number.isFinite(delta) || delta < 0) delta = 0;
    if (delta > MAX_FRAME_SECONDS) delta = MAX_FRAME_SECONDS;
    this.frameDelta = delta;

    if (this.timeScale <= 0) {
      this.alpha = 1;
      this.stepsLastFrame = 0;
      return;
    }

    this.accumulator += delta * this.timeScale;

    let steps = 0;
    this.droppedSteps = false;
    while (this.accumulator >= FIXED_DT) {
      if (steps >= MAX_STEPS_PER_FRAME) {
        // Drop the backlog. Better a hitch than a physics tunnelling bug.
        this.accumulator = 0;
        this.droppedSteps = true;
        break;
      }
      this.accumulator -= FIXED_DT;
      this.elapsed += FIXED_DT;
      step(FIXED_DT, this.elapsed);
      steps++;
    }

    this.stepsLastFrame = steps;
    this.alpha = this.accumulator / FIXED_DT;
  }
}

/**
 * Rolling performance sampler used by the HUD readout and the adaptive
 * quality controller.
 */
export class PerfMonitor {
  private readonly samples: number[] = [];
  private readonly capacity: number;
  private index = 0;
  private sum = 0;
  private filled = false;

  constructor(capacity = 120) {
    this.capacity = capacity;
  }

  push(frameSeconds: number): void {
    const ms = frameSeconds * 1000;
    if (this.filled) {
      this.sum -= this.samples[this.index];
      this.samples[this.index] = ms;
    } else {
      this.samples.push(ms);
      if (this.samples.length === this.capacity) this.filled = true;
    }
    this.sum += ms;
    this.index = (this.index + 1) % this.capacity;
  }

  get count(): number {
    return this.samples.length;
  }

  get averageMs(): number {
    return this.samples.length ? this.sum / this.samples.length : 0;
  }

  get fps(): number {
    const avg = this.averageMs;
    return avg > 0 ? 1000 / avg : 0;
  }

  /** 1st-percentile-worst frame time — the number that actually reads as jank. */
  percentileMs(p: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = this.samples.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
    return sorted[idx];
  }

  reset(): void {
    this.samples.length = 0;
    this.sum = 0;
    this.index = 0;
    this.filled = false;
  }
}
