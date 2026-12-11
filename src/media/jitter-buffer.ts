/**
 * Adaptive timestamp-aware RTP jitter buffer keyed by 16-bit sequence
 * number (wrap-aware).
 *
 * Playout model (arrival-time deadlines):
 * - Every accepted packet records its arrival time (`now()`). Its playout
 *   deadline is `arrivalTime + stats.targetDelayMs`.
 * - `pull()` returns the next in-order packet only once its deadline has
 *   passed, or when the buffer depth exceeds the adaptive target depth
 *   (`ceil(targetDelayMs / estimatedPacketMs)` packets) — the latter
 *   keeps a saturating buffer draining one packet per pull, which is how
 *   the bridge resyncs ("while depth > 10 pull") and bounds latency.
 * - When the expected packet is missing but a later sequence is buffered,
 *   the gap is declared lost (once, returning null — the caller plays
 *   concealment silence) when the missing packet's estimated deadline
 *   has passed (derived from the next packet's arrival minus the
 *   sequence distance times the packet duration) or on excess depth.
 *   The expectation then resynchronises to that next packet.
 * - Before anything due, `pull()` returns null. Callers distinguish
 *   reasons via `stats`: `underruns` (null because nothing was due /
 *   buffer empty while the stream has delivered traffic) and
 *   `plcFrames` (null after the stream started, i.e. a frame the caller
 *   must conceal).
 *
 * Adaptive target delay: arrival-vs-timestamp jitter is estimated from
 * consecutive in-sequence accepted packets as
 * `|arrivalSpacing - timestampSpacing|` (timestamp deltas use int32
 * arithmetic, so 32-bit RTP timestamp wrap is safe). The estimate decays
 * by 0.95 per sample (`max(|D|, estimate*0.95)`), and the target is
 * `clamp(targetMinMs + estimate, targetMinMs, targetMaxMs)` — 40..80 ms
 * by default. Packet duration is estimated from timestamp deltas per
 * sequence step (EWMA), which makes variable-duration streams (e.g.
 * 40 ms packets) work naturally; playout itself is by arrival deadlines.
 *
 * Sequence handling preserves the original behaviour:
 * - The first packet establishes the expected sequence. Packets arriving
 *   slightly *before* that first sequence are still accepted (and move
 *   the expectation backwards) until something has been delivered or a
 *   loss declared, so a reordered start (2, 1, 3) pulls as 1, 2, 3.
 * - Duplicates of buffered packets are dropped and counted. Packets
 *   behind the playout point (already delivered or skipped) are dropped
 *   as late (counted in both `latePackets` and `duplicates`, the latter
 *   for back-compat with the original counter semantics).
 * - Hard capacity cap: when full, the *incoming* packet is dropped
 *   (counted in `overflowDropped`, never evicting buffered audio). Such
 *   a sequence is already counted in `lost` at drop time; when playout
 *   later skips over it, it is not double-counted in `lostNetwork`, so
 *   the invariant `lost == lostNetwork + overflowDropped` always holds.
 *
 * `stats.received` counts accepted (buffered) packets. All timing goes
 * through the injectable `now` clock (default `Date.now`).
 */

export interface RtpPacketLike {
  sequenceNumber: number;
  timestamp: number;
  payload: Buffer;
}

export interface JitterBufferStats {
  received: number;
  /** Total lost: lostNetwork + overflowDropped (back-compat with the original counter). */
  lost: number;
  /** Sequences skipped as missing at playout (excluding overflow drops). */
  lostNetwork: number;
  /** Incoming packets dropped because the buffer was at capacity. */
  overflowDropped: number;
  /** Packets arriving behind the playout point (already delivered/skipped). */
  latePackets: number;
  /** Dropped duplicates (buffered repeats) plus late repeats. */
  duplicates: number;
  reordered: number;
  /** pull() returned null with nothing due (or an empty buffer) after traffic arrived. */
  underruns: number;
  /** pull() returned null after the stream started (caller must conceal). */
  plcFrames: number;
  /** Current adaptive playout target delay in ms. */
  targetDelayMs: number;
  /** Maximum buffer depth observed since reset. */
  maxDepth: number;
}

export interface JitterBufferOptions {
  capacity?: number;
  targetMinMs?: number;
  targetMaxMs?: number;
  /** Clock in milliseconds; defaults to Date.now. Injectable for tests. */
  now?: () => number;
  /** RTP timestamp clock rate in Hz, for timestamp-delta durations. Default 8000 (G.711). */
  clockRate?: number;
}

const SEQ_MOD = 65536;
const DEFAULT_CAPACITY = 5;
const DEFAULT_TARGET_MIN_MS = 40;
const DEFAULT_TARGET_MAX_MS = 80;
const DEFAULT_CLOCK_RATE = 8000;
const DEFAULT_PACKET_MS = 20;
const JITTER_DECAY = 0.95;

/** Unsigned distance from `from` to `to` in 16-bit sequence space (0..65535). */
function forwardDistance(from: number, to: number): number {
  return (to - from) & 0xffff;
}

interface BufferedPacket {
  payload: Buffer;
  timestamp: number;
  arrivalMs: number;
}

export class JitterBuffer {
  readonly capacity: number;
  readonly stats: JitterBufferStats;

  private readonly targetMinMs: number;
  private readonly targetMaxMs: number;
  private readonly nowFn: () => number;
  private readonly clockRate: number;

  private readonly buffer = new Map<number, BufferedPacket>();
  private expected: number | null = null;
  private anchored = false; // true once a packet was delivered or a loss declared
  private hasAccepted = false;
  /** Overflow-dropped sequences already counted in `lost` (avoid double count at gap). */
  private readonly overflowSeqs = new Set<number>();

  private jitterEstMs = 0;
  private packetMsEst = DEFAULT_PACKET_MS;
  private lastArrival: { seq: number; timestamp: number; arrivalMs: number } | null = null;

  constructor(opts?: JitterBufferOptions) {
    const capacity = opts?.capacity ?? DEFAULT_CAPACITY;
    this.capacity =
      Number.isFinite(capacity) && capacity >= 1 ? Math.floor(capacity) : DEFAULT_CAPACITY;

    const targetMin =
      opts?.targetMinMs !== undefined && Number.isFinite(opts.targetMinMs) && opts.targetMinMs >= 0
        ? opts.targetMinMs
        : DEFAULT_TARGET_MIN_MS;
    const targetMax =
      opts?.targetMaxMs !== undefined && Number.isFinite(opts.targetMaxMs) && opts.targetMaxMs >= targetMin
        ? opts.targetMaxMs
        : Math.max(DEFAULT_TARGET_MAX_MS, targetMin);
    this.targetMinMs = targetMin;
    this.targetMaxMs = targetMax;

    this.nowFn = opts?.now ?? Date.now;
    this.clockRate =
      opts?.clockRate !== undefined && Number.isFinite(opts.clockRate) && opts.clockRate > 0
        ? opts.clockRate
        : DEFAULT_CLOCK_RATE;

    this.stats = this.freshStats();
  }

  private freshStats(): JitterBufferStats {
    return {
      received: 0,
      lost: 0,
      lostNetwork: 0,
      overflowDropped: 0,
      latePackets: 0,
      duplicates: 0,
      reordered: 0,
      underruns: 0,
      plcFrames: 0,
      targetDelayMs: this.targetMinMs,
      maxDepth: 0,
    };
  }

  private targetDepthPackets(): number {
    if (!(this.packetMsEst > 0)) return this.capacity;
    const depth = Math.ceil(this.stats.targetDelayMs / this.packetMsEst);
    return Math.min(this.capacity, Math.max(1, depth));
  }

  /**
   * Update jitter/packet-duration estimates from an accepted packet,
   * relative to the previous accepted packet ahead of it in sequence
   * space. Reordered (behind) arrivals do not perturb the estimate.
   */
  private noteArrival(seq: number, timestamp: number, arrivalMs: number): void {
    const last = this.lastArrival;
    if (last !== null) {
      const dist = forwardDistance(last.seq, seq);
      if (dist >= 1 && dist <= 32) {
        // int32 delta: safe across 32-bit RTP timestamp wrap.
        const tsDeltaUnits = (timestamp - last.timestamp) | 0;
        const arrivalSpacingMs = arrivalMs - last.arrivalMs;
        if (tsDeltaUnits > 0 && arrivalSpacingMs >= 0) {
          const tsDeltaMs = (tsDeltaUnits / this.clockRate) * 1000;
          const perPacketMs = tsDeltaMs / dist;
          if (perPacketMs >= 1 && perPacketMs <= 1000) {
            const deviation = Math.abs(arrivalSpacingMs - tsDeltaMs);
            this.jitterEstMs = Math.max(deviation, this.jitterEstMs * JITTER_DECAY);
            this.stats.targetDelayMs = Math.min(
              this.targetMaxMs,
              Math.max(this.targetMinMs, this.targetMinMs + this.jitterEstMs),
            );
            this.packetMsEst += 0.3 * (perPacketMs - this.packetMsEst);
          }
        }
      }
    }
    // Only advance the reference point: a behind-arrival (reordered start)
    // must not replace a later-sequence reference.
    if (last === null || (forwardDistance(last.seq, seq) >= 1 && forwardDistance(last.seq, seq) <= 32768)) {
      this.lastArrival = { seq, timestamp, arrivalMs };
    }
  }

  private acceptPacket(seq: number, pkt: RtpPacketLike, arrivalMs: number): void {
    this.buffer.set(seq, { payload: pkt.payload, timestamp: pkt.timestamp, arrivalMs });
    this.stats.received += 1;
    this.hasAccepted = true;
    if (this.buffer.size > this.stats.maxDepth) this.stats.maxDepth = this.buffer.size;
    this.noteArrival(seq, pkt.timestamp, arrivalMs);
  }

  private dropOverflow(seq: number): void {
    this.stats.overflowDropped += 1;
    this.stats.lost += 1;
    this.overflowSeqs.add(seq);
  }

  push(pkt: RtpPacketLike): void {
    const seq = pkt.sequenceNumber & 0xffff;
    const arrivalMs = this.nowFn();

    if (this.expected === null) {
      this.expected = seq;
    }

    const expected = this.expected as number;
    const ahead = forwardDistance(expected, seq); // 0 = in order, small = ahead
    const behind = forwardDistance(seq, expected); // >0 only when seq is behind
    const isBehind = ahead !== 0 && behind !== 0 && ahead > 32768;

    if (isBehind) {
      // seq is behind the expected sequence.
      if (!this.anchored && behind <= this.capacity && !this.buffer.has(seq)) {
        // Reordered start before anything was delivered: accept and
        // move the expectation back to this earlier sequence.
        if (this.buffer.size >= this.capacity) {
          this.dropOverflow(seq);
          return;
        }
        this.acceptPacket(seq, pkt, arrivalMs);
        this.expected = seq;
        this.stats.reordered += 1;
        return;
      }
      // Already delivered or declared lost: late (counted in duplicates too).
      this.stats.duplicates += 1;
      this.stats.latePackets += 1;
      return;
    }

    if (this.buffer.has(seq)) {
      this.stats.duplicates += 1;
      return;
    }
    if (this.buffer.size >= this.capacity) {
      // Bounded: drop the incoming packet rather than evicting older ones.
      this.dropOverflow(seq);
      return;
    }

    this.acceptPacket(seq, pkt, arrivalMs);
    if (ahead !== 0) this.stats.reordered += 1;
  }

  private countNullPull(gapDeclared: boolean): void {
    if (this.hasAccepted) this.stats.underruns += 1;
    if (this.anchored || gapDeclared) this.stats.plcFrames += 1;
  }

  pull(): Buffer | null {
    if (this.expected === null || this.buffer.size === 0) {
      if (this.buffer.size === 0) this.countNullPull(false);
      return null;
    }

    const nowMs = this.nowFn();
    const targetDelay = this.stats.targetDelayMs;
    const excess = this.buffer.size > this.targetDepthPackets();

    const hit = this.buffer.get(this.expected);
    if (hit !== undefined) {
      if (nowMs >= hit.arrivalMs + targetDelay || excess) {
        this.buffer.delete(this.expected);
        this.expected = (this.expected + 1) & 0xffff;
        this.anchored = true;
        return hit.payload;
      }
      this.countNullPull(false); // nothing due yet
      return null;
    }

    // Gap: find the nearest buffered sequence ahead of the expectation.
    let bestSeq: number | null = null;
    let bestDistance = SEQ_MOD;
    for (const seq of this.buffer.keys()) {
      const d = forwardDistance(this.expected, seq);
      if (d < bestDistance) {
        bestDistance = d;
        bestSeq = seq;
      }
    }
    if (bestSeq === null) return null; // cannot happen (buffer non-empty)

    const bestEntry = this.buffer.get(bestSeq) as BufferedPacket;
    const missingDeadline = bestEntry.arrivalMs - bestDistance * this.packetMsEst + targetDelay;
    if (nowMs < missingDeadline && !excess) {
      this.countNullPull(false); // missing, but not yet past its deadline
      return null;
    }

    // Declare the gap: count skipped sequences (overflow drops were
    // already counted in `lost` when they were dropped).
    let seq = this.expected as number;
    for (let i = 0; i < bestDistance; i += 1) {
      if (this.overflowSeqs.has(seq)) {
        this.overflowSeqs.delete(seq);
      } else {
        this.stats.lostNetwork += 1;
        this.stats.lost += 1;
      }
      seq = (seq + 1) & 0xffff;
    }
    this.expected = bestSeq;
    this.anchored = true;
    this.stats.plcFrames += 1;
    return null;
  }

  depth(): number {
    return this.buffer.size;
  }

  reset(): void {
    this.buffer.clear();
    this.expected = null;
    this.anchored = false;
    this.hasAccepted = false;
    this.overflowSeqs.clear();
    this.jitterEstMs = 0;
    this.packetMsEst = DEFAULT_PACKET_MS;
    this.lastArrival = null;
    const fresh = this.freshStats();
    this.stats.received = fresh.received;
    this.stats.lost = fresh.lost;
    this.stats.lostNetwork = fresh.lostNetwork;
    this.stats.overflowDropped = fresh.overflowDropped;
    this.stats.latePackets = fresh.latePackets;
    this.stats.duplicates = fresh.duplicates;
    this.stats.reordered = fresh.reordered;
    this.stats.underruns = fresh.underruns;
    this.stats.plcFrames = fresh.plcFrames;
    this.stats.targetDelayMs = fresh.targetDelayMs;
    this.stats.maxDepth = fresh.maxDepth;
  }
}
