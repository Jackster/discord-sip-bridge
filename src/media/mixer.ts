/**
 * Multi-input mono mixer at 48 kHz. Frames are 20 ms = 960 samples.
 *
 * Each registered input has its own sample queue. `push` appends samples
 * (excess beyond one frame is queued for later pulls; short pushes are
 * zero-padded logically at pull time rather than stored). `pull` always
 * returns exactly 960 samples: the gain-scaled, hard-clipped sum of the
 * next 960 queued samples per input, or silence when there is no data.
 *
 * Queues are bounded to 20 frames (400 ms / 19200 samples) per input;
 * when a push would exceed the cap the oldest queued samples are dropped
 * and counted in `droppedFrames` (counted in whole 960-sample frames,
 * rounding a partial dropped span up to one frame).
 */

export const FRAME_SAMPLES_48K = 960;
export const MAX_QUEUE_FRAMES = 20;
const MAX_QUEUE_SAMPLES = FRAME_SAMPLES_48K * MAX_QUEUE_FRAMES;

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
  /** Total 960-sample frames dropped because a queue exceeded its cap. */
  droppedFrames = 0;

  private readonly inputs = new Map<string, InputQueue>();
  private lastActive: string[] = [];

  constructor(opts?: { gain?: number }) {
    this.gain = opts?.gain ?? 0.9;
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

    const out = new Int16Array(FRAME_SAMPLES_48K);
    for (let i = 0; i < FRAME_SAMPLES_48K; i += 1) {
      const mixed = sums[i] as number;
      out[i] = mixed > 32767 ? 32767 : mixed < -32768 ? -32768 : Math.round(mixed);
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

  /**
   * Clear all queued audio, the dropped-frames counter and the last-pull
   * speaker list. Registered inputs are kept.
   */
  reset(): void {
    for (const q of this.inputs.values()) {
      q.chunks = [];
      q.headOffset = 0;
      q.total = 0;
    }
    this.droppedFrames = 0;
    this.lastActive = [];
  }
}
