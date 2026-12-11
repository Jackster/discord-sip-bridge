/**
 * Multi-input mono mixer at 48 kHz. Frames are 20 ms = 960 samples.
 *
 * Each registered input has its own sample queue. `push` appends samples
 * (excess beyond one frame is queued for later pulls; short pushes are
 * zero-padded logically at pull time rather than stored). `pull` always
 * returns exactly 960 samples.
 *
 * Signal chain per pull:
 *   sum(inputs) * gain  ->  AGC gain  ->  soft limiter  ->  Int16 output
 *
 * Soft limiter transfer curve (per sample, `x` = pre-limiter sample in
 * Int16 units, `C = ceiling * 32767`, knee `K = 0.85 * C`):
 *   |x| <= K :  y = x                                    (linear)
 *   |x| >  K :  y = sign(x) * (K + (C-K) * tanh((|x|-K)/(C-K)))
 * The curve is continuous with continuous slope at the knee, saturates
 * smoothly towards `C` and never exceeds it, preserves sign, and never
 * hard-clips or wraps. With the default ceiling 0.85 the output bound
 * is 27852. With the limiter disabled the legacy hard clip at the Int16
 * range applies instead.
 *
 * Gentle AGC: adapts a gain toward a target RMS of -20 dBFS when signal
 * is present, with 300 ms (gain-down) / 500 ms (gain-up) smoothing time
 * constants, gain clamped to +/-12 dB, and frozen during silence (below
 * -50 dBFS RMS) so pauses do not pump. A 100 ms measurement hang-in
 * (first 5 signal frames) keeps the gain at unity while the level
 * estimate settles, so isolated frames pass through unaltered. Speech
 * already near the target RMS keeps a gain near 0 dB.
 *
 * Queues are bounded to 20 frames (400 ms / 19200 samples) per input;
 * when a push would exceed the cap the oldest queued samples are dropped
 * and counted in `droppedFrames` (counted in whole 960-sample frames,
 * rounding a partial dropped span up to one frame).
 *
 * `getStats()` reports, since the last `resetStats()` (or `reset()`):
 * output peak/RMS normalised to full scale (post-limiter), samples that
 * exceeded 0.98 FS pre-limiter (`clippedSamples`) and frames containing
 * at least one (`clippedFrames`), the mean per-frame limiter gain
 * reduction in dB (pre-/post-limiter RMS ratio), and the current AGC
 * gain in dB.
 */

export const FRAME_SAMPLES_48K = 960;
export const MAX_QUEUE_FRAMES = 20;
const MAX_QUEUE_SAMPLES = FRAME_SAMPLES_48K * MAX_QUEUE_FRAMES;

const FRAME_MS = 20;
const FULL_SCALE = 32767;
const KNEE_RATIO = 0.85;

export interface AgcOptions {
  /** Target RMS in dBFS. Default -20. */
  targetRmsDbFs?: number;
  /** Gain limits in dB. Default -12..+12. */
  minGainDb?: number;
  maxGainDb?: number;
  /** Time constant (ms) for gain reductions (loud signal). Default 300. */
  attackMs?: number;
  /** Time constant (ms) for gain increases (quiet signal). Default 500. */
  releaseMs?: number;
  /** Signal frames to observe at unity gain before adapting. Default 5 (100 ms). */
  hangInFrames?: number;
}

export interface AudioMixerOptions {
  gain?: number;
  /** Limiter ceiling as a fraction of full scale (0..1]. Default 0.85. */
  ceiling?: number;
  /** Soft limiter on/off. Default true. */
  limiter?: boolean;
  /** Gentle AGC: true (defaults), false, or explicit parameters. Default true. */
  agc?: boolean | AgcOptions;
}

export interface MixerStats {
  /** Peak output magnitude since reset, normalised to FS (post-limiter). */
  peak: number;
  /** RMS output since reset, normalised to FS (post-limiter). */
  rms: number;
  /** Samples exceeding 0.98 FS pre-limiter since reset. */
  clippedSamples: number;
  /** Pull frames containing at least one such sample since reset. */
  clippedFrames: number;
  /** Mean limiter gain reduction (pre/post RMS) in dB over signal frames. */
  limiterGainReductionDbAvg: number;
  /** Current AGC gain in dB (0 when AGC is disabled). */
  agcGainDb: number;
}

interface InputQueue {
  /** Queued chunks, oldest first. */
  chunks: Int16Array[];
  /** Offset of the first live sample inside chunks[0]. */
  headOffset: number;
  /** Total live samples across all chunks. */
  total: number;
}

function createQueue(): InputQueue {
  return { chunks: [], headOffset: 0, total: 0 };
}

function queueDropOldest(q: InputQueue, count: number): void {
  let remaining = Math.min(count, q.total);
  while (remaining > 0 && q.chunks.length > 0) {
    const head = q.chunks[0] as Int16Array;
    const available = head.length - q.headOffset;
    if (available <= remaining) {
      remaining -= available;
      q.total -= available;
      q.chunks.shift();
      q.headOffset = 0;
    } else {
      q.headOffset += remaining;
      q.total -= remaining;
      remaining = 0;
    }
  }
}

/** Copy up to `count` samples from the front of the queue without consuming. */
function queuePeek(q: InputQueue, count: number): Int16Array {
  const n = Math.min(count, q.total);
  const out = new Int16Array(n);
  let written = 0;
  let offset = q.headOffset;
  for (const chunk of q.chunks) {
    if (written >= n) break;
    const from = written === 0 ? offset : 0;
    const take = Math.min(chunk.length - from, n - written);
    if (take > 0) {
      out.set(chunk.subarray(from, from + take), written);
      written += take;
    }
    offset = 0;
  }
  return out;
}

export class AudioMixer {
  readonly gain: number;
  readonly ceiling: number;
  readonly limiter: boolean;
  readonly agc: boolean;
  /** Total 960-sample frames dropped because a queue exceeded its cap. */
  droppedFrames = 0;

  private readonly inputs = new Map<string, InputQueue>();
  private lastActive: string[] = [];

  // AGC state
  private readonly agcTargetRms: number; // in Int16 units
  private readonly agcMinGainDb: number;
  private readonly agcMaxGainDb: number;
  private readonly agcAttackMs: number;
  private readonly agcReleaseMs: number;
  private readonly agcHangInFrames: number;
  private agcGainDbState = 0;
  private agcSignalFrames = 0;

  // Stats accumulators (since resetStats)
  private statPeak = 0;
  private statSumSq = 0;
  private statCount = 0;
  private statClippedSamples = 0;
  private statClippedFrames = 0;
  private statGrSumDb = 0;
  private statGrFrames = 0;

  constructor(opts?: AudioMixerOptions) {
    this.gain = opts?.gain ?? 0.9;
    const ceiling = opts?.ceiling;
    this.ceiling =
      ceiling !== undefined && Number.isFinite(ceiling)
        ? Math.min(1, Math.max(0.01, ceiling))
        : 0.85;
    this.limiter = opts?.limiter ?? true;

    const agcOpt = opts?.agc ?? true;
    const agcParams: AgcOptions = typeof agcOpt === 'object' && agcOpt !== null ? agcOpt : {};
    this.agc = agcOpt !== false;
    const targetDb =
      agcParams.targetRmsDbFs !== undefined && Number.isFinite(agcParams.targetRmsDbFs)
        ? agcParams.targetRmsDbFs
        : -20;
    this.agcTargetRms = FULL_SCALE * Math.pow(10, targetDb / 20);
    this.agcMinGainDb = agcParams.minGainDb !== undefined && Number.isFinite(agcParams.minGainDb) ? agcParams.minGainDb : -12;
    this.agcMaxGainDb = agcParams.maxGainDb !== undefined && Number.isFinite(agcParams.maxGainDb) ? agcParams.maxGainDb : 12;
    this.agcAttackMs =
      agcParams.attackMs !== undefined && Number.isFinite(agcParams.attackMs) && agcParams.attackMs > 0
        ? agcParams.attackMs
        : 300;
    this.agcReleaseMs =
      agcParams.releaseMs !== undefined && Number.isFinite(agcParams.releaseMs) && agcParams.releaseMs > 0
        ? agcParams.releaseMs
        : 500;
    this.agcHangInFrames =
      agcParams.hangInFrames !== undefined && Number.isFinite(agcParams.hangInFrames) && agcParams.hangInFrames >= 0
        ? Math.floor(agcParams.hangInFrames)
        : 5;
  }

  addInput(userId: string): void {
    if (!this.inputs.has(userId)) {
      this.inputs.set(userId, createQueue());
    }
  }

  removeInput(userId: string): void {
    this.inputs.delete(userId);
    this.lastActive = this.lastActive.filter((id) => id !== userId);
  }

  hasInput(userId: string): boolean {
    return this.inputs.has(userId);
  }

  /**
   * Append samples for a user (nominally one 960-sample frame). Unknown
   * users are registered automatically. Excess beyond the bounded queue
   * capacity drops the oldest queued samples.
   */
  push(userId: string, samples48kMono: Int16Array): void {
    if (samples48kMono.length === 0) return;
    this.addInput(userId);
    const q = this.inputs.get(userId) as InputQueue;
    q.chunks.push(Int16Array.from(samples48kMono));
    q.total += samples48kMono.length;

    if (q.total > MAX_QUEUE_SAMPLES) {
      const excess = q.total - MAX_QUEUE_SAMPLES;
      queueDropOldest(q, excess);
      this.droppedFrames += Math.max(1, Math.ceil(excess / FRAME_SAMPLES_48K));
    }
  }

  private updateAgc(rmsPreAgc: number): void {
    if (!this.agc) return;
    // Silence freeze: below -50 dBFS RMS the gain does not move.
    const silenceThreshold = FULL_SCALE * Math.pow(10, -50 / 20);
    if (!(rmsPreAgc >= silenceThreshold)) return;
    this.agcSignalFrames += 1;
    if (this.agcSignalFrames <= this.agcHangInFrames) return; // measurement hang-in

    const desiredLinear = this.agcTargetRms / rmsPreAgc;
    let desiredDb = 20 * Math.log10(desiredLinear);
    const lo = Math.min(this.agcMinGainDb, this.agcMaxGainDb);
    const hi = Math.max(this.agcMinGainDb, this.agcMaxGainDb);
    desiredDb = Math.min(hi, Math.max(lo, desiredDb));

    const tauMs = desiredDb < this.agcGainDbState ? this.agcAttackMs : this.agcReleaseMs;
    const alpha = 1 - Math.exp(-FRAME_MS / tauMs);
    this.agcGainDbState += (desiredDb - this.agcGainDbState) * alpha;
  }

  /** Mix the next frame: always exactly 960 samples. */
  pull(): Int16Array {
    const sums = new Float64Array(FRAME_SAMPLES_48K);
    const active: string[] = [];

    for (const [userId, q] of this.inputs) {
      if (q.total === 0) continue;
      const frame = queuePeek(q, FRAME_SAMPLES_48K);
      queueDropOldest(q, frame.length);

      let nonSilent = false;
      for (let i = 0; i < frame.length; i += 1) {
        const s = frame[i] as number;
        if (s !== 0) nonSilent = true;
        sums[i] = (sums[i] as number) + s * this.gain;
      }
      if (nonSilent) active.push(userId);
    }

    // AGC (based on the pre-AGC frame level), then apply.
    let sumSqPreAgc = 0;
    for (let i = 0; i < FRAME_SAMPLES_48K; i += 1) {
      const v = sums[i] as number;
      sumSqPreAgc += v * v;
    }
    const rmsPreAgc = Math.sqrt(sumSqPreAgc / FRAME_SAMPLES_48K);
    this.updateAgc(rmsPreAgc);
    const agcGain = this.agc ? Math.pow(10, this.agcGainDbState / 20) : 1;

    const ceilingAbs = this.ceiling * FULL_SCALE;
    const knee = KNEE_RATIO * ceilingAbs;
    const clipThreshold = 0.98 * FULL_SCALE;

    const out = new Int16Array(FRAME_SAMPLES_48K);
    let frameClipped = 0;
    let sumSqPreLimiter = 0;
    let sumSqPost = 0;

    for (let i = 0; i < FRAME_SAMPLES_48K; i += 1) {
      const pre = (sums[i] as number) * agcGain;
      sumSqPreLimiter += pre * pre;
      if (Math.abs(pre) > clipThreshold) frameClipped += 1;

      let y: number;
      if (this.limiter) {
        const ax = Math.abs(pre);
        if (ax <= knee) {
          y = pre;
        } else {
          const mag = knee + (ceilingAbs - knee) * Math.tanh((ax - knee) / (ceilingAbs - knee));
          y = pre < 0 ? -mag : mag;
        }
      } else {
        y = pre > FULL_SCALE ? FULL_SCALE : pre < -32768 ? -32768 : pre;
      }
      sumSqPost += y * y;

      const q = y > 32767 ? 32767 : y < -32768 ? -32768 : Math.round(y);
      out[i] = q;
      const aq = Math.abs(q) / FULL_SCALE;
      if (aq > this.statPeak) this.statPeak = aq;
      this.statSumSq += q * q;
    }
    this.statCount += FRAME_SAMPLES_48K;
    if (frameClipped > 0) {
      this.statClippedSamples += frameClipped;
      this.statClippedFrames += 1;
    }
    if (this.limiter && sumSqPreLimiter > 0 && sumSqPost > 0) {
      const grDb = 10 * Math.log10(sumSqPreLimiter / sumSqPost); // 20*log10(rms ratio)
      this.statGrSumDb += grDb;
      this.statGrFrames += 1;
    }

    this.lastActive = active;
    return out;
  }

  /** Users that contributed non-silent samples in the most recent pull(). */
  activeSpeakers(): string[] {
    return [...this.lastActive];
  }

  /** Number of queued samples currently buffered for a user (0 if unknown). */
  queuedSamples(userId: string): number {
    return this.inputs.get(userId)?.total ?? 0;
  }

  /** Metrics since the last resetStats()/reset(); see class doc for units. */
  getStats(): MixerStats {
    return {
      peak: this.statPeak,
      rms: this.statCount > 0 ? Math.sqrt(this.statSumSq / this.statCount) / FULL_SCALE : 0,
      clippedSamples: this.statClippedSamples,
      clippedFrames: this.statClippedFrames,
      limiterGainReductionDbAvg:
        this.statGrFrames > 0 ? this.statGrSumDb / this.statGrFrames : 0,
      agcGainDb: this.agc ? this.agcGainDbState : 0,
    };
  }

  /** Zero the peak/RMS/clipping/limiter-reduction accumulators. AGC gain is kept. */
  resetStats(): void {
    this.statPeak = 0;
    this.statSumSq = 0;
    this.statCount = 0;
    this.statClippedSamples = 0;
    this.statClippedFrames = 0;
    this.statGrSumDb = 0;
    this.statGrFrames = 0;
  }

  /**
   * Clear all queued audio, the dropped-frames counter, the last-pull
   * speaker list, the metrics accumulators and the AGC gain (back to
   * unity). Registered inputs are kept.
   */
  reset(): void {
    for (const q of this.inputs.values()) {
      q.chunks = [];
      q.headOffset = 0;
      q.total = 0;
    }
    this.droppedFrames = 0;
    this.lastActive = [];
    this.resetStats();
    this.agcGainDbState = 0;
    this.agcSignalFrames = 0;
  }
}
