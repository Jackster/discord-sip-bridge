/**
 * ITU-T G.722 wideband codec (64 kbit/s mode only), 16 kHz PCM <-> 8 kHz codes.
 *
 * Structure (see docs/G722-NOTES.md): the 16 kHz input is split by a 24-tap
 * QMF bank into a lower band (0-4 kHz, 7 bits/sample-pair... i.e. 6 bits of
 * the 8-bit code) and an upper band (4-8 kHz, 2 bits). Each sub-band runs an
 * adaptive quantizer + backward-adaptive predictor whose state is replicated
 * identically on the encoder and decoder sides from the transmitted codes.
 * The wire octet packs the upper-band code in the top 2 bits and the lower-
 * band code in the low 6 bits: `byte = (ihigh << 6) | ilow`. One octet per
 * pair of 16 kHz samples, so a 20 ms frame is 320 samples <-> 160 bytes at
 * 64 kbit/s. RTP clock for G722 is 8000 Hz (RFC 3551) despite the 16 kHz PCM
 * rate; static payload type is 9.
 *
 * Provenance / licence: this is a TypeScript transliteration of the SpanDSP
 * G.722 encoder/decoder (Steve Underwood, 2005; the copy vendored in
 * Asterisk `codecs/g722/` and WebRTC `modules/third_party/g722/`). Underwood
 * placed his own contributions in the public domain ("for the benefit of all
 * mankind"); the underlying single-channel codec is the CMU 1993 Speech
 * Group program (Lu & Hauptmann) whose use/redistribution is unrestricted.
 * The algorithm itself is the normative integer arithmetic of ITU-T G.722
 * (Appendix III/IV style fixed point), so the output is intended to be
 * bit-exact with the reference implementation. Verified bit-exact against
 * the ITU-T G.191 conformance-corpus prefix excerpts (see test/codecs.test.ts
 * and docs/G722-NOTES.md). No native/WASM dependency: pure TS, works the
 * same on Windows dev and Linux Node 22+.
 *
 * JS arithmetic notes: all C `int` operations here stay within 32 bits for
 * in-range PCM, and JS `>>`/`<<` are int32 arithmetic shifts like the C
 * original (GCC). Multiplications are exact doubles well below 2^53 and are
 * narrowed by the following shift. `saturate()` mirrors the C helper.
 *
 * Frame contract:
 *  - Encoder `encode()` accepts any-length Int16Array, buffers leftover
 *    samples internally (< 320), and returns the concatenation of complete
 *    160-byte packets (length always a multiple of 160; empty Buffer when no
 *    complete frame is available yet). `flush()` zero-pads any buffered
 *    remainder to one final packet (returns empty Buffer if none buffered);
 *    codec state is NOT reset by flush.
 *  - Decoder `decode()` accepts any-length Buffer, buffers leftover bytes
 *    (< 160) internally, and returns 320 samples per complete 160-byte
 *    packet (empty Int16Array when no complete packet is available yet).
 *    Partial packets are buffered, not zero-padded, at this layer; the
 *    codec abstraction in codec.ts pads with silence codewords instead.
 *  - Encoder and decoder state are fully independent; `reset()` restores
 *    the initial state (zero history, det = 32/8) and clears buffers.
 */

export const G722_SAMPLE_RATE = 16000;
export const G722_RTP_CLOCK_RATE = 8000;
export const G722_FRAME_SAMPLES = 320; // 20 ms at 16 kHz
export const G722_FRAME_BYTES = 160; // 20 ms at 64 kbit/s (8000 octets/s)
export const G722_PAYLOAD_TYPE = 9; // static payload type (RFC 3551)

/**
 * Octet produced for (near-)silence in steady state: ihigh=3, ilow=62.
 * Feeding frames of this byte drives the decoder predictor to the same
 * tiny hunting noise the encoder emits for digital silence; the codec
 * layer uses it for PLC padding. It is not an exact zero codeword —
 * G.722 has no exact-zero code (the quantizers have no zero output level).
 */
export const G722_SILENCE_BYTE = 0xfa;

// ------------------------------------------------------------------ tables

const Q6 = [
  0, 35, 72, 110, 150, 190, 233, 276,
  323, 370, 422, 473, 530, 587, 650, 714,
  786, 858, 940, 1023, 1121, 1219, 1339, 1458,
  1612, 1765, 1980, 2195, 2557, 2919, 0, 0,
];
const ILN = [
  0, 63, 62, 31, 30, 29, 28, 27,
  26, 25, 24, 23, 22, 21, 20, 19,
  18, 17, 16, 15, 14, 13, 12, 11,
  10, 9, 8, 7, 6, 5, 4, 0,
];
const ILP = [
  0, 61, 60, 59, 58, 57, 56, 55,
  54, 53, 52, 51, 50, 49, 48, 47,
  46, 45, 44, 43, 42, 41, 40, 39,
  38, 37, 36, 35, 34, 33, 32, 0,
];
const WL = [-60, -30, 58, 172, 334, 538, 1198, 3042];
const RL42 = [0, 7, 6, 5, 4, 3, 2, 1, 7, 6, 5, 4, 3, 2, 1, 0];
const ILB = [
  2048, 2093, 2139, 2186, 2233, 2282, 2332,
  2383, 2435, 2489, 2543, 2599, 2656, 2714,
  2774, 2834, 2896, 2960, 3025, 3091, 3158,
  3228, 3298, 3371, 3444, 3520, 3597, 3676,
  3756, 3838, 3922, 4008,
];
const QM4 = [
  0, -20456, -12896, -8968,
  -6288, -4240, -2584, -1200,
  20456, 12896, 8968, 6288,
  4240, 2584, 1200, 0,
];
const QM2 = [-7408, -1616, 7408, 1616];
const QM6 = [
  -136, -136, -136, -136,
  -24808, -21904, -19008, -16704,
  -14984, -13512, -12280, -11192,
  -10232, -9360, -8576, -7856,
  -7192, -6576, -6000, -5456,
  -4944, -4464, -4008, -3576,
  -3168, -2776, -2400, -2032,
  -1688, -1360, -1040, -728,
  24808, 21904, 19008, 16704,
  14984, 13512, 12280, 11192,
  10232, 9360, 8576, 7856,
  7192, 6576, 6000, 5456,
  4944, 4464, 4008, 3576,
  3168, 2776, 2400, 2032,
  1688, 1360, 1040, 728,
  432, 136, -432, -136,
];
const QMF_COEFFS = [3, -11, 12, 32, -210, 951, 3876, -805, 362, -156, 53, -11];
const IHN = [0, 1, 0];
const IHP = [0, 3, 2];
const WH = [0, -214, 798];
const RH2 = [2, 1, 2, 1];

// ------------------------------------------------------------------- state

interface BandState {
  s: number;
  sp: number;
  sz: number;
  r: number[]; // [3] reconstructed sub-band signal history
  a: number[]; // [3] pole coefficients (a[0] unused, as in the C code)
  ap: number[]; // [3] updated pole coefficients
  p: number[]; // [3] partial reconstruction history
  d: number[]; // [7] dequantized difference history
  b: number[]; // [7] zero-section coefficients
  bp: number[]; // [7] updated zero-section coefficients
  sg: number[]; // [7] sign history scratch
  nb: number; // log scale factor
  det: number; // linear scale factor
}

function makeBand(detInit: number): BandState {
  return {
    s: 0,
    sp: 0,
    sz: 0,
    r: [0, 0, 0],
    a: [0, 0, 0],
    ap: [0, 0, 0],
    p: [0, 0, 0],
    d: [0, 0, 0, 0, 0, 0, 0],
    b: [0, 0, 0, 0, 0, 0, 0],
    bp: [0, 0, 0, 0, 0, 0, 0],
    sg: [0, 0, 0, 0, 0, 0, 0],
    nb: 0,
    det: detInit,
  };
}

function resetBand(band: BandState, detInit: number): void {
  band.s = 0;
  band.sp = 0;
  band.sz = 0;
  band.r.fill(0);
  band.a.fill(0);
  band.ap.fill(0);
  band.p.fill(0);
  band.d.fill(0);
  band.b.fill(0);
  band.bp.fill(0);
  band.sg.fill(0);
  band.nb = 0;
  band.det = detInit;
}

/** C helper: narrow to int16 with saturation (matches SpanDSP `saturate`). */
function saturate(amp: number): number {
  const amp16 = (amp << 16) >> 16;
  if (amp === amp16) return amp16;
  return amp > 32767 ? 32767 : -32768;
}

/**
 * Block 4 (RECONS/PARREC/UPPOL2/UPPOL1/UPZERO/DELAYA/FILTEP/FILTEZ/PREDIC):
 * shared verbatim between encoder and decoder; runs in both after each
 * sub-band dequantization to update the predictor/scale state identically.
 */
function block4(band: BandState, d: number): void {
  let wd1: number;
  let wd2: number;
  let wd3: number;

  // RECONS / PARREC
  band.d[0] = d;
  band.r[0] = saturate(band.s + d);
  band.p[0] = saturate(band.sz + d);

  // UPPOL2
  for (let i = 0; i < 3; i += 1) band.sg[i] = band.p[i]! >> 15;
  wd1 = saturate(band.a[1]! << 2);
  wd2 = band.sg[0] === band.sg[1] ? -wd1 : wd1;
  if (wd2 > 32767) wd2 = 32767;
  wd3 = (wd2 >> 7) + (band.sg[0] === band.sg[2] ? 128 : -128);
  wd3 += (band.a[2]! * 32512) >> 15;
  if (wd3 > 12288) wd3 = 12288;
  else if (wd3 < -12288) wd3 = -12288;
  band.ap[2] = wd3;

  // UPPOL1
  band.sg[0] = band.p[0]! >> 15;
  band.sg[1] = band.p[1]! >> 15;
  wd1 = band.sg[0] === band.sg[1] ? 192 : -192;
  wd2 = (band.a[1]! * 32640) >> 15;
  band.ap[1] = saturate(wd1 + wd2);
  wd3 = saturate(15360 - band.ap[2]!);
  if (band.ap[1]! > wd3) band.ap[1] = wd3;
  else if (band.ap[1]! < -wd3) band.ap[1] = -wd3;

  // UPZERO
  wd1 = d === 0 ? 0 : 128;
  band.sg[0] = d >> 15;
  for (let i = 1; i < 7; i += 1) {
    band.sg[i] = band.d[i]! >> 15;
    wd2 = band.sg[i] === band.sg[0] ? wd1 : -wd1;
    wd3 = (band.b[i]! * 32640) >> 15;
    band.bp[i] = saturate(wd2 + wd3);
  }

  // DELAYA
  for (let i = 6; i > 0; i -= 1) {
    band.d[i] = band.d[i - 1]!;
    band.b[i] = band.bp[i]!;
  }
  for (let i = 2; i > 0; i -= 1) {
    band.r[i] = band.r[i - 1]!;
    band.p[i] = band.p[i - 1]!;
    band.a[i] = band.ap[i]!;
  }

  // FILTEP
  wd1 = saturate(band.r[1]! + band.r[1]!);
  wd1 = (band.a[1]! * wd1) >> 15;
  wd2 = saturate(band.r[2]! + band.r[2]!);
  wd2 = (band.a[2]! * wd2) >> 15;
  band.sp = saturate(wd1 + wd2);

  // FILTEZ
  band.sz = 0;
  for (let i = 6; i > 0; i -= 1) {
    wd1 = saturate(band.d[i]! + band.d[i]!);
    band.sz += (band.b[i]! * wd1) >> 15;
  }
  band.sz = saturate(band.sz);

  // PREDIC
  band.s = saturate(band.sp + band.sz);
}

// ----------------------------------------------------------------- encoder

export class G722Encoder {
  private readonly x: number[] = new Array<number>(24).fill(0);
  private readonly band0: BandState = makeBand(32);
  private readonly band1: BandState = makeBand(8);
  private pending: Int16Array = new Int16Array(0);

  /** Samples currently buffered (< 320) awaiting a complete frame. */
  get bufferedSamples(): number {
    return this.pending.length;
  }

  /** Encode one sample pair (2 x 16 kHz samples) into one G.722 octet. */
  private encodePair(s0: number, s1: number): number {
    // Transmit QMF: shift history, append the new pair, decimate by 2.
    for (let i = 0; i < 22; i += 1) this.x[i] = this.x[i + 2]!;
    this.x[22] = s0;
    this.x[23] = s1;
    let sumeven = 0;
    let sumodd = 0;
    for (let i = 0; i < 12; i += 1) {
      sumodd += this.x[2 * i]! * QMF_COEFFS[i]!;
      sumeven += this.x[2 * i + 1]! * QMF_COEFFS[11 - i]!;
    }
    const xlow = (sumeven + sumodd) >> 14;
    const xhigh = (sumeven - sumodd) >> 14;

    const b0 = this.band0;
    const b1 = this.band1;

    // Block 1L SUBTRA / Block 1L QUANTL
    const el = saturate(xlow - b0.s);
    const wd = el >= 0 ? el : -(el + 1);
    let idx = 30; // C loop exit value when no decision level breaks it
    for (let i = 1; i < 30; i += 1) {
      const wd1 = (Q6[i]! * b0.det) >> 12;
      if (wd < wd1) {
        idx = i;
        break;
      }
    }
    const ilow = el < 0 ? ILN[idx]! : ILP[idx]!;

    // Block 2L INVQAL
    const ril = ilow >> 2;
    const dlow = (b0.det * QM4[ril]!) >> 15;

    // Block 3L LOGSCL / SCALEL
    const il4 = RL42[ril]!;
    b0.nb = ((b0.nb * 127) >> 7) + WL[il4]!;
    if (b0.nb < 0) b0.nb = 0;
    else if (b0.nb > 18432) b0.nb = 18432;
    {
      const wd1 = (b0.nb >> 6) & 31;
      const wd2 = 8 - (b0.nb >> 11);
      const wd3 = wd2 < 0 ? ILB[wd1]! << -wd2 : ILB[wd1]! >> wd2;
      b0.det = wd3 << 2;
    }
    block4(b0, dlow);

    // Block 1H SUBTRA / Block 1H QUANTH
    const eh = saturate(xhigh - b1.s);
    const wdH = eh >= 0 ? eh : -(eh + 1);
    const wd1H = (564 * b1.det) >> 12;
    const mih = wdH >= wd1H ? 2 : 1;
    const ihigh = eh < 0 ? IHN[mih]! : IHP[mih]!;

    // Block 2H INVQAH
    const dhigh = (b1.det * QM2[ihigh]!) >> 15;

    // Block 3H LOGSCH / SCALEH
    const ih2 = RH2[ihigh]!;
    b1.nb = ((b1.nb * 127) >> 7) + WH[ih2]!;
    if (b1.nb < 0) b1.nb = 0;
    else if (b1.nb > 22528) b1.nb = 22528;
    {
      const wd1 = (b1.nb >> 6) & 31;
      const wd2 = 10 - (b1.nb >> 11);
      const wd3 = wd2 < 0 ? ILB[wd1]! << -wd2 : ILB[wd1]! >> wd2;
      b1.det = wd3 << 2;
    }
    block4(b1, dhigh);

    return ((ihigh << 6) | ilow) & 0xff;
  }

  /**
   * Encode samples, buffering any trailing partial frame (< 320 samples).
   * Returns concatenated complete packets (multiple of 160 bytes, possibly
   * an empty Buffer). See file header for the full contract.
   */
  encode(samples: Int16Array): Buffer {
    if (samples.length === 0) return Buffer.alloc(0);
    let combined: Int16Array;
    if (this.pending.length === 0) {
      combined = samples;
    } else {
      combined = new Int16Array(this.pending.length + samples.length);
      combined.set(this.pending, 0);
      combined.set(samples, this.pending.length);
    }
    const frames = Math.floor(combined.length / G722_FRAME_SAMPLES);
    if (frames === 0) {
      this.pending = combined.slice(0);
      return Buffer.alloc(0);
    }
    const out = Buffer.alloc(frames * G722_FRAME_BYTES);
    let o = 0;
    for (let f = 0; f < frames; f += 1) {
      const base = f * G722_FRAME_SAMPLES;
      for (let j = 0; j < G722_FRAME_SAMPLES; j += 2) {
        out[o] = this.encodePair(combined[base + j]!, combined[base + j + 1]!);
        o += 1;
      }
    }
    this.pending = combined.slice(frames * G722_FRAME_SAMPLES);
    return out;
  }

  /**
   * Zero-pad any buffered partial frame to a complete packet and encode it.
   * Returns an empty Buffer when nothing is buffered. Codec state (history
   * and predictor) is advanced by the padded frame but not reset.
   */
  flush(): Buffer {
    if (this.pending.length === 0) return Buffer.alloc(0);
    const padded = new Int16Array(G722_FRAME_SAMPLES);
    padded.set(this.pending, 0);
    this.pending = new Int16Array(0);
    const out = Buffer.alloc(G722_FRAME_BYTES);
    let o = 0;
    for (let j = 0; j < G722_FRAME_SAMPLES; j += 2) {
      out[o] = this.encodePair(padded[j]!, padded[j + 1]!);
      o += 1;
    }
    return out;
  }

  /** Restore initial state and drop buffered samples. */
  reset(): void {
    this.x.fill(0);
    resetBand(this.band0, 32);
    resetBand(this.band1, 8);
    this.pending = new Int16Array(0);
  }
}

// ----------------------------------------------------------------- decoder

export class G722Decoder {
  private readonly x: number[] = new Array<number>(24).fill(0);
  private readonly band0: BandState = makeBand(32);
  private readonly band1: BandState = makeBand(8);
  private pending: Buffer = Buffer.alloc(0);

  /** Bytes currently buffered (< 160) awaiting a complete packet. */
  get bufferedBytes(): number {
    return this.pending.length;
  }

  /** Decode one octet into two 16 kHz samples written at `out[outOff..]`. */
  private decodeOctet(code: number, out: Int16Array, outOff: number): void {
    const b0 = this.band0;
    const b1 = this.band1;

    let wd1 = code & 0x3f;
    const ihigh = (code >> 6) & 0x03;
    let wd2 = QM6[wd1]!;
    wd1 >>= 2;

    // Block 5L INVQBL (low-band inverse quantizer, 6-bit output)
    wd2 = (b0.det * wd2) >> 15;
    // Block 5L RECONS / Block 6L LIMIT
    let rlow = b0.s + wd2;
    if (rlow > 16383) rlow = 16383;
    else if (rlow < -16384) rlow = -16384;

    // Block 2L INVQAL (4-bit truncated code drives predictor adaptation)
    wd2 = QM4[wd1]!;
    const dlowt = (b0.det * wd2) >> 15;

    // Block 3L LOGSCL / SCALEL
    wd2 = RL42[wd1]!;
    wd1 = ((b0.nb * 127) >> 7) + WL[wd2]!;
    if (wd1 < 0) wd1 = 0;
    else if (wd1 > 18432) wd1 = 18432;
    b0.nb = wd1;
    {
      const w1 = (b0.nb >> 6) & 31;
      const w2 = 8 - (b0.nb >> 11);
      const w3 = w2 < 0 ? ILB[w1]! << -w2 : ILB[w1]! >> w2;
      b0.det = w3 << 2;
    }
    block4(b0, dlowt);

    // Block 2H INVQAH
    wd2 = QM2[ihigh]!;
    const dhigh = (b1.det * wd2) >> 15;
    // Block 5H RECONS / Block 6H LIMIT
    let rhigh = dhigh + b1.s;
    if (rhigh > 16383) rhigh = 16383;
    else if (rhigh < -16384) rhigh = -16384;

    // Block 3H LOGSCH / SCALEH
    wd2 = RH2[ihigh]!;
    wd1 = ((b1.nb * 127) >> 7) + WH[wd2]!;
    if (wd1 < 0) wd1 = 0;
    else if (wd1 > 22528) wd1 = 22528;
    b1.nb = wd1;
    {
      const w1 = (b1.nb >> 6) & 31;
      const w2 = 10 - (b1.nb >> 11);
      const w3 = w2 < 0 ? ILB[w1]! << -w2 : ILB[w1]! >> w2;
      b1.det = w3 << 2;
    }
    block4(b1, dhigh);

    // Receive QMF: shift history, insert the sub-band pair, interpolate.
    for (let i = 0; i < 22; i += 1) this.x[i] = this.x[i + 2]!;
    this.x[22] = rlow + rhigh;
    this.x[23] = rlow - rhigh;
    let xout1 = 0;
    let xout2 = 0;
    for (let i = 0; i < 12; i += 1) {
      xout2 += this.x[2 * i]! * QMF_COEFFS[i]!;
      xout1 += this.x[2 * i + 1]! * QMF_COEFFS[11 - i]!;
    }
    // C casts to int16_t here (wrap on overflow); Int16Array store does the
    // same modulo-2^16 conversion, kept explicit for clarity.
    out[outOff] = (xout1 >> 11) << 16 >> 16;
    out[outOff + 1] = (xout2 >> 11) << 16 >> 16;
  }

  /**
   * Decode packets, buffering any trailing partial packet (< 160 bytes).
   * Returns 320 samples per complete packet (possibly empty). See header.
   */
  decode(packet: Buffer): Int16Array {
    if (packet.length === 0) return new Int16Array(0);
    let combined: Buffer;
    if (this.pending.length === 0) {
      combined = packet;
    } else {
      combined = Buffer.concat([this.pending, packet]);
    }
    const packets = Math.floor(combined.length / G722_FRAME_BYTES);
    if (packets === 0) {
      this.pending = Buffer.from(combined);
      return new Int16Array(0);
    }
    const out = new Int16Array(packets * G722_FRAME_SAMPLES);
    let o = 0;
    for (let p = 0; p < packets; p += 1) {
      const base = p * G722_FRAME_BYTES;
      for (let j = 0; j < G722_FRAME_BYTES; j += 1) {
        this.decodeOctet(combined[base + j]!, out, o);
        o += 2;
      }
    }
    this.pending = Buffer.from(combined.subarray(packets * G722_FRAME_BYTES));
    return out;
  }

  /** Restore initial state and drop buffered bytes. */
  reset(): void {
    this.x.fill(0);
    resetBand(this.band0, 32);
    resetBand(this.band1, 8);
    this.pending = Buffer.alloc(0);
  }
}
