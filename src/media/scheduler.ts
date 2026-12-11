/**
 * Monotonic deadline scheduler for the 20 ms audio tick (M9 B3).
 *
 * Replaces setInterval: each tick is scheduled against an absolute deadline
 * computed from a monotonic clock, lateness is measured, and missed deadlines
 * are SKIPPED (the timeline resyncs) rather than caught up with bursts of
 * backlogged work — bursting RTP after a stall only makes jitter worse.
 */

export interface SchedulerStats {
  ticks: number;
  /** Ticks that fired more than lateThresholdMs after their deadline. */
  lateTicks: number;
  maxLatenessMs: number;
  totalLatenessMs: number;
  /** Deadlines skipped during resync after long stalls. */
  skippedDeadlines: number;
}

export interface DeadlineSchedulerOptions {
  now?: () => number;
  /** Lateness above this (ms) counts as a late tick. Default 2. */
  lateThresholdMs?: number;
  /** Stall longer than this (multiple of interval) resyncs instead of stepping. Default 3× interval. */
  resyncAfterIntervals?: number;
}

export class DeadlineScheduler {
  readonly stats: SchedulerStats = {
    ticks: 0,
    lateTicks: 0,
    maxLatenessMs: 0,
    totalLatenessMs: 0,
    skippedDeadlines: 0,
  };

  private readonly intervalMs: number;
  private readonly onTick: () => void;
  private readonly now: () => number;
  private readonly lateThresholdMs: number;
  private readonly resyncAfterIntervals: number;
  private timer: NodeJS.Timeout | null = null;
  private nextDeadline = 0;
  private running = false;

  constructor(intervalMs: number, onTick: () => void, opts: DeadlineSchedulerOptions = {}) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError('DeadlineScheduler intervalMs must be positive');
    }
    this.intervalMs = intervalMs;
    this.onTick = onTick;
    this.now = opts.now ?? (() => performance.now());
    this.lateThresholdMs = opts.lateThresholdMs ?? 2;
    this.resyncAfterIntervals = opts.resyncAfterIntervals ?? 3;
  }

  get averageLatenessMs(): number {
    return this.stats.ticks > 0 ? this.stats.totalLatenessMs / this.stats.ticks : 0;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextDeadline = this.now() + this.intervalMs;
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  resetStats(): void {
    this.stats.ticks = 0;
    this.stats.lateTicks = 0;
    this.stats.maxLatenessMs = 0;
    this.stats.totalLatenessMs = 0;
    this.stats.skippedDeadlines = 0;
  }

  private scheduleNext(): void {
    if (!this.running) return;
    const delay = Math.max(0, this.nextDeadline - this.now());
    this.timer = setTimeout(() => this.fire(), delay);
    this.timer.unref?.();
  }

  private fire(): void {
    if (!this.running) return;
    const t = this.now();
    const lateness = t - this.nextDeadline;
    if (lateness > this.intervalMs * this.resyncAfterIntervals) {
      // Long stall: skip the missed deadlines wholesale and resync to now.
      // Never burst-fire to "catch up" — audio deadlines already passed are
      // worthless, and bursting only exports the stall as jitter downstream.
      this.stats.skippedDeadlines += Math.floor(lateness / this.intervalMs);
      this.nextDeadline = t + this.intervalMs;
    } else {
      this.nextDeadline += this.intervalMs;
      if (lateness > 0) {
        this.stats.totalLatenessMs += lateness;
        if (lateness > this.stats.maxLatenessMs) this.stats.maxLatenessMs = lateness;
        if (lateness > this.lateThresholdMs) this.stats.lateTicks++;
      }
    }
    this.stats.ticks++;
    try {
      this.onTick();
    } catch {
      // The tick callback (bridge) logs its own errors; never let the
      // scheduler die because one tick threw.
    }
    this.scheduleNext();
  }
}
