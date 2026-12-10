/**
 * G.711 mu-law (PCMU) and A-law (PCMA) codecs at 8 kHz mono.
 * 20 ms frames throughout the bridge: one frame is 160 samples / 160 bytes.
 */

export type CodecKind = 'PCMU' | 'PCMA';

/** Byte whose decoded sample is (near-)zero for each codec. */
export const SILENCE_BYTE: Record<CodecKind, number> = {
  PCMU: 0xff,
  PCMA: 0xd5,
};

const ULAW_BIAS = 132; // 0x84
const ULAW_CLIP = 32635;

/**
 * Decode one mu-law byte.
 * Telephony bytes are bit-inverted; after inversion the layout is
 * sign(1) | exponent(3) | mantissa(4).
 */
function decodeUlawByte(encoded: number): number {
  const u = (~encoded) & 0xff;
  const sign = u & 0x80;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  let sample = (((mantissa << 3) + ULAW_BIAS) << exponent) - ULAW_BIAS;
  if (sign) sample = -sample;
  return sample;
}

/** Encode one sample as a mu-law byte (canonical, positive zero -> 0xFF). */
function encodeUlawByte(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0x00;
  let mag = Math.abs(sample);
  if (mag > ULAW_CLIP) mag = ULAW_CLIP;
  const biased = mag + ULAW_BIAS;
  // Segment: number of right shifts until the biased value fits in < 256.
  let exponent = 0;
  let v = biased;
  while (v >= 256) {
    v >>= 1;
    exponent += 1;
  }
  const mantissa = (biased >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

/**
 * Decode one A-law byte.
 * Telephony bytes are xor-ed with 0x55; after that the layout is
 * sign(1) | segment(3) | mantissa(4), sign bit set meaning positive.
 */
function decodeAlawByte(encoded: number): number {
  const a = (encoded ^ 0x55) & 0xff;
  const sign = a & 0x80;
  const segment = (a >> 4) & 0x07;
  const mantissa = a & 0x0f;
  let sample = mantissa << 4;
  if (segment === 0) {
    sample += 8;
  } else {
    sample += 0x108;
    sample <<= segment - 1;
  }
  return sign ? sample : -sample;
}

/** Encode one sample as an A-law byte (0 -> 0xD5, the A-law silence byte). */
function encodeAlawByte(sample: number): number {
  const signBit = sample < 0 ? 0x00 : 0x80;
  let mag = Math.abs(sample);
  if (mag > 32256) mag = 32256;

  let segment: number;
  let mantissa: number;
  if (mag < 256) {
    segment = 0;
    mantissa = (mag >> 4) & 0x0f;
  } else if (mag < 512) {
    segment = 1;
    mantissa = mag <= 264 ? 0 : ((mag - 264) >> 4) & 0x0f;
  } else {
    // Segment e (2..7): range starts at 256 << (e - 1).
    if (mag < 1024) segment = 2;
    else if (mag < 2048) segment = 3;
    else if (mag < 4096) segment = 4;
    else if (mag < 8192) segment = 5;
    else if (mag < 16384) segment = 6;
    else segment = 7;
    const shifted = mag >> (segment - 1);
    mantissa = shifted <= 264 ? 0 : ((shifted - 264) >> 4) & 0x0f;
  }

  const a = signBit | (segment << 4) | mantissa;
  return (a ^ 0x55) & 0xff;
}

export function decodeUlaw(buf: Buffer | Uint8Array): Int16Array {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    out[i] = decodeUlawByte(buf[i] as number);
  }
  return out;
}

export function encodeUlaw(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = encodeUlawByte(samples[i] as number);
  }
  return out;
}

export function decodeAlaw(buf: Buffer | Uint8Array): Int16Array {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i += 1) {
    out[i] = decodeAlawByte(buf[i] as number);
  }
  return out;
}

export function encodeAlaw(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = encodeAlawByte(samples[i] as number);
  }
  return out;
}

export function decodeG711(buf: Buffer | Uint8Array, codec: CodecKind): Int16Array {
  return codec === 'PCMA' ? decodeAlaw(buf) : decodeUlaw(buf);
}

export function encodeG711(samples: Int16Array, codec: CodecKind): Buffer {
  return codec === 'PCMA' ? encodeAlaw(samples) : encodeUlaw(samples);
}

export function generateSilenceG711(codec: CodecKind, samples = 160): Buffer {
  return Buffer.alloc(samples, SILENCE_BYTE[codec]);
}

/** Samples per frame at 8 kHz for both codecs (160 for a 20 ms frame). */
export function samplesPerFrame(codec: CodecKind, frameMs = 20): number {
  void codec; // PCMU and PCMA both run at 8000 Hz.
  if (!(frameMs > 0)) return 0;
  return Math.round((8000 * frameMs) / 1000);
}
