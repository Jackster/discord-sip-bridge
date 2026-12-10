/**
 * Bounded RTP jitter buffer keyed by 16-bit sequence number (wrap-aware).
 *
 * The first packet establishes the expected sequence. Packets arriving
 * slightly *before* that first sequence are still accepted (and move the
 * expectation backwards) until something has actually been delivered or
 * a loss has been declared, so a reordered start (2, 1, 3) pulls as
 * 1, 2, 3. After that point, anything behind the expected sequence is
 * late and dropped.
 *
 * pull() returns the next in-order payload. On a gap it returns null,
 * adds the number of skipped sequence numbers to stats.lost, and
 * resynchronises the expectation to the next buffered packet (the
 * following pull returns it). Pulling an empty buffer returns null
 * without advancing the expectation.
 *
 * stats.received counts accepted (buffered) packets; duplicates counts
 * dropped duplicates/late packets; reordered counts accepted packets
 * that arrived out of order relative to the expectation at arrival.
 */

export interface RtpPacketLike {
  sequenceNumber: number;
  timestamp: number;
  payload: Buffer;
}

export interface JitterBufferStats {
  received: number;
  lost: number;
  reordered: number;
  duplicates: number;
}

const SEQ_MOD = 65536;

/** Unsigned distance from `from` to `to` in 16-bit sequence space (0..65535). */
function forwardDistance(from: number, to: number): number {
  return (to - from) & 0xffff;
}

export class JitterBuffer {
  readonly capacity: number;
  readonly stats: JitterBufferStats = { received: 0, lost: 0, reordered: 0, duplicates: 0 };

  private readonly buffer = new Map<number, Buffer>();
  private expected: number | null = null;
  private anchored = false; // true once a packet was delivered or a loss declared

  constructor(opts?: { capacity?: number }) {
    const capacity = opts?.capacity ?? 5;
    this.capacity = Number.isFinite(capacity) && capacity >= 1 ? Math.floor(capacity) : 5;
  }

  push(pkt: RtpPacketLike): void {
    const seq = pkt.sequenceNumber & 0xffff;

    if (this.expected === null) {
      this.expected = seq;
    }

    const expected = this.expected as number;
    const ahead = forwardDistance(expected, seq); // 0 = in order, small = ahead
    const behind = forwardDistance(seq, expected); // >0 only when seq is behind

    if (ahead !== 0 && behind !== 0 && ahead > 32768) {
      // seq is behind the expected sequence.
      if (!this.anchored && behind <= this.capacity && !this.buffer.has(seq)) {
        // Reordered start before anything was delivered: accept and
        // move the expectation back to this earlier sequence.
        if (this.buffer.size >= this.capacity) return;
        this.buffer.set(seq, pkt.payload);
        this.expected = seq;
        this.stats.received += 1;
        this.stats.reordered += 1;
        return;
      }
      this.stats.duplicates += 1; // late packet
      return;
    }

    if (this.buffer.has(seq)) {
      this.stats.duplicates += 1;
      return;
    }
    if (this.buffer.size >= this.capacity) {
      // Bounded: drop the incoming packet rather than evicting older ones.
      return;
    }

    this.buffer.set(seq, pkt.payload);
    this.stats.received += 1;
    if (ahead !== 0) this.stats.reordered += 1;
  }

  pull(): Buffer | null {
    if (this.expected === null || this.buffer.size === 0) return null;

    const hit = this.buffer.get(this.expected);
    if (hit !== undefined) {
      this.buffer.delete(this.expected);
      this.expected = (this.expected + 1) & 0xffff;
      this.anchored = true;
      return hit;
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

    this.stats.lost += bestDistance;
    this.expected = bestSeq;
    this.anchored = true;
    return null;
  }

  depth(): number {
    return this.buffer.size;
  }

  reset(): void {
    this.buffer.clear();
    this.expected = null;
    this.anchored = false;
    this.stats.received = 0;
    this.stats.lost = 0;
    this.stats.reordered = 0;
    this.stats.duplicates = 0;
  }
}
