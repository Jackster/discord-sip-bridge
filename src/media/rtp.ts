/**
 * Minimal RFC 3550 RTP header parse/build plus an RFC 3550 Appendix A
 * style statistics tracker (extended sequence numbers, loss and
 * interarrival jitter).
 */

export interface RtpHeader {
  version: number;
  marker: boolean;
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  csrcCount: number;
  extension: boolean;
}

export function parseRtp(buf: Buffer): { header: RtpHeader; payload: Buffer } | null {
  if (!buf || buf.length < 12) return null;

  const b0 = buf[0] as number;
  const version = (b0 >> 6) & 0x03;
  if (version !== 2) return null;

  const hasPadding = (b0 & 0x20) !== 0;
  const extension = (b0 & 0x10) !== 0;
  const csrcCount = b0 & 0x0f;

  const b1 = buf[1] as number;
  const header: RtpHeader = {
    version,
    marker: (b1 & 0x80) !== 0,
    payloadType: b1 & 0x7f,
    sequenceNumber: buf.readUInt16BE(2),
    timestamp: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    csrcCount,
    extension,
  };

  let offset = 12 + csrcCount * 4;
  if (offset > buf.length) return null;

  if (extension) {
    if (offset + 4 > buf.length) return null;
    const extWords = buf.readUInt16BE(offset + 2);
    offset += 4 + extWords * 4;
    if (offset > buf.length) return null;
  }

  let end = buf.length;
  if (hasPadding && end > offset) {
    const padding = buf[end - 1] as number; // includes the padding-count byte itself
    if (padding > 0 && padding <= end - offset) {
      end -= padding;
    }
  }

  return { header, payload: buf.subarray(offset, end) };
}

export function buildRtp(opts: {
  payloadType: number;
  sequenceNumber: number;
  timestamp: number;
  ssrc: number;
  marker?: boolean;
  payload: Buffer;
}): Buffer {
  const out = Buffer.alloc(12 + opts.payload.length);
  out[0] = 0x80; // version 2, no padding, no extension, no CSRCs
  out[1] = ((opts.marker ? 0x80 : 0x00) | (opts.payloadType & 0x7f)) & 0xff;
  out.writeUInt16BE(opts.sequenceNumber & 0xffff, 2);
  out.writeUInt32BE(opts.timestamp >>> 0, 4);
  out.writeUInt32BE(opts.ssrc >>> 0, 8);
  opts.payload.copy(out, 12);
  return out;
}

export interface RtpStatsSnapshot {
  packetsReceived: number;
  packetsLost: number;
  lossRate: number;
  jitterMs: number;
  extendedMaxSeq: number;
}

/** Signed 32-bit difference b - a, in timestamp units. */
function signed32Diff(b: number, a: number): number {
  const d = (b - a) >>> 0;
  return d >= 0x80000000 ? d - 0x100000000 : d;
}

export class RtpStatsTracker {
  readonly clockRate: number;

  private initialized = false;
  private baseExtended = 0;
  private extendedMax = 0;
  private packetsReceived = 0;
  private jitterMs = 0;
  private prevArrivalMs: number | null = null;
  private prevTimestamp = 0;

  constructor(opts?: { clockRate?: number }) {
    const clockRate = opts?.clockRate ?? 8000;
    this.clockRate = clockRate > 0 ? clockRate : 8000;
  }

  update(sequenceNumber: number, timestamp: number, arrivalMs: number): void {
    const seq16 = sequenceNumber & 0xffff;
    const ts = timestamp >>> 0;
    this.packetsReceived += 1;

    if (!this.initialized) {
      this.initialized = true;
      this.baseExtended = seq16;
      this.extendedMax = seq16;
      this.prevArrivalMs = arrivalMs;
      this.prevTimestamp = ts;
      return;
    }

    // Candidate extended sequence relative to the current maximum,
    // using the signed 16-bit delta (handles wrap 65535 -> 0).
    const low16 = this.extendedMax & 0xffff;
    let delta = (seq16 - low16) & 0xffff;
    if (delta >= 32768) delta -= 65536;
    const candidate = this.extendedMax + delta;

    if (candidate <= this.extendedMax) {
      // Duplicate / late / reordered-behind-max packet: counted in
      // packetsReceived, but does not extend the max or feed jitter.
      return;
    }

    // RFC 3550 A.8 interarrival jitter, expressed in milliseconds:
    // D = (arrival gap) - (timestamp gap), jitter += (|D| - jitter) / 16.
    if (this.prevArrivalMs !== null) {
      const arrivalGapMs = arrivalMs - this.prevArrivalMs;
      const timestampGapMs = (signed32Diff(ts, this.prevTimestamp) * 1000) / this.clockRate;
      const d = arrivalGapMs - timestampGapMs;
      this.jitterMs += (Math.abs(d) - this.jitterMs) / 16;
    }
    this.prevArrivalMs = arrivalMs;
    this.prevTimestamp = ts;
    this.extendedMax = candidate;
  }

  snapshot(): RtpStatsSnapshot {
    const expected = this.initialized ? this.extendedMax - this.baseExtended + 1 : 0;
    const packetsLost = Math.max(0, expected - this.packetsReceived);
    const lossRate = expected > 0 ? Math.min(1, packetsLost / expected) : 0;
    return {
      packetsReceived: this.packetsReceived,
      packetsLost,
      lossRate,
      jitterMs: this.jitterMs,
      extendedMaxSeq: this.initialized ? this.extendedMax : 0,
    };
  }

  reset(): void {
    this.initialized = false;
    this.baseExtended = 0;
    this.extendedMax = 0;
    this.packetsReceived = 0;
    this.jitterMs = 0;
    this.prevArrivalMs = null;
    this.prevTimestamp = 0;
  }
}
