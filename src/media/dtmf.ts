/**
 * DTMF tones (dual-sine 20 ms G.711 frames) and RFC 4733 telephone-event
 * (RFC 2833) payloads.
 */

import { encodeG711, generateSilenceG711, samplesPerFrame, type CodecKind } from './g711';

/** [rowFrequency, columnFrequency] in Hz for each DTMF digit. */
export const DTMF_FREQUENCIES: Record<string, [number, number]> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  A: [697, 1633],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  B: [770, 1633],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  C: [852, 1633],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
  D: [941, 1633],
};

function normalizeDigit(ch: string): string {
  return ch.length === 1 ? ch.toUpperCase() : ch;
}

export function isDtmfDigit(ch: string): boolean {
  return (
    typeof ch === 'string' &&
    ch.length === 1 &&
    Object.prototype.hasOwnProperty.call(DTMF_FREQUENCIES, normalizeDigit(ch))
  );
}

/** RFC 4733 event code for a digit, or -1 when `digit` is not a DTMF digit. */
export function dtmfDigitToEvent(digit: string): number {
  if (typeof digit !== 'string' || digit.length !== 1) return -1;
  const d = normalizeDigit(digit);
  if (d >= '0' && d <= '9') return d.charCodeAt(0) - 48;
  if (d === '*') return 10;
  if (d === '#') return 11;
  if (d >= 'A' && d <= 'D') return 12 + (d.charCodeAt(0) - 65);
  return -1;
}

const SAMPLE_RATE = 8000;
const FULL_SCALE_PCM = 32767;
const TONE_AMPLITUDE = 8000; // per sine; the pair peaks at 16000, far from clipping

/**
 * G.711 frames for one digit: `toneMs` of dual-sine tone followed by
 * `gapMs` of silence-byte frames, in 20 ms frames (160 samples each).
 * Defaults (100 ms tone + 60 ms gap) yield 5 + 3 = 8 frames. Durations
 * are rounded up to whole frames. Returns [] for an invalid digit.
 */
export function generateDtmfFrames(
  digit: string,
  codec: CodecKind,
  toneMs = 100,
  gapMs = 60,
): Buffer[] {
  if (!isDtmfDigit(digit)) return [];
  const freqs = DTMF_FREQUENCIES[normalizeDigit(digit)] as [number, number];
  const samplesPer = samplesPerFrame(codec, 20);

  const toneFrames = toneMs > 0 ? Math.ceil(toneMs / 20) : 0;
  const gapFrames = gapMs > 0 ? Math.ceil(gapMs / 20) : 0;

  const frames: Buffer[] = [];
  const toneSamples = new Int16Array(toneFrames * samplesPer);
  for (let i = 0; i < toneSamples.length; i += 1) {
    const t = i / SAMPLE_RATE;
    const v =
      TONE_AMPLITUDE * Math.sin(2 * Math.PI * freqs[0] * t) +
      TONE_AMPLITUDE * Math.sin(2 * Math.PI * freqs[1] * t);
    toneSamples[i] = Math.round(v);
  }
  for (let f = 0; f < toneFrames; f += 1) {
    frames.push(encodeG711(toneSamples.subarray(f * samplesPer, (f + 1) * samplesPer), codec));
  }
  for (let f = 0; f < gapFrames; f += 1) {
    frames.push(generateSilenceG711(codec, samplesPer));
  }
  return frames;
}

/** Concatenated frames for a digit string; invalid digits are skipped. */
export function generateDtmfSequence(digits: string, codec: CodecKind): Buffer[] {
  const frames: Buffer[] = [];
  for (const ch of digits) {
    frames.push(...generateDtmfFrames(ch, codec));
  }
  return frames;
}

/**
 * Linear-PCM (Int16) frames for one digit at an arbitrary sample rate:
 * `toneMs` of dual-sine tone followed by `gapMs` of silence, in 20 ms
 * frames (`sampleRate * 0.02` samples each). Each sine is 0.15 FS, so
 * the pair peaks at most 0.3 FS. Phase is continuous across the tone
 * frames. Durations round up to whole frames (defaults: 100 ms tone +
 * 60 ms gap = 8 frames). Returns [] for an invalid digit or sample rate.
 */
export function generateDtmfPcmFrames(
  digit: string,
  sampleRate: number,
  toneMs = 100,
  gapMs = 60,
): Int16Array[] {
  if (!isDtmfDigit(digit)) return [];
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return [];
  const samplesPerFrame = Math.round(sampleRate * 0.02);
  if (samplesPerFrame <= 0) return [];

  const freqs = DTMF_FREQUENCIES[normalizeDigit(digit)] as [number, number];
  const toneFrames = toneMs > 0 ? Math.ceil(toneMs / 20) : 0;
  const gapFrames = gapMs > 0 ? Math.ceil(gapMs / 20) : 0;

  const amplitude = 0.15 * FULL_SCALE_PCM;
  const frames: Int16Array[] = [];
  const toneSamples = new Int16Array(toneFrames * samplesPerFrame);
  for (let i = 0; i < toneSamples.length; i += 1) {
    const t = i / sampleRate;
    const v =
      amplitude * Math.sin(2 * Math.PI * freqs[0] * t) +
      amplitude * Math.sin(2 * Math.PI * freqs[1] * t);
    toneSamples[i] = Math.round(v);
  }
  for (let f = 0; f < toneFrames; f += 1) {
    frames.push(Int16Array.from(toneSamples.subarray(f * samplesPerFrame, (f + 1) * samplesPerFrame)));
  }
  for (let f = 0; f < gapFrames; f += 1) {
    frames.push(new Int16Array(samplesPerFrame));
  }
  return frames;
}

/** Concatenated PCM frames for a digit string; invalid digits are skipped. */
export function generateDtmfPcmSequence(digits: string, sampleRate: number): Int16Array[] {
  const frames: Int16Array[] = [];
  for (const ch of digits) {
    frames.push(...generateDtmfPcmFrames(ch, sampleRate));
  }
  return frames;
}

/**
 * 4-byte RFC 4733 telephone-event payload:
 * byte 0 = event, byte 1 = E bit | R(0) | volume(6 bits),
 * bytes 2-3 = duration in timestamp units (big-endian).
 */
export function buildRfc2833Payload(
  event: number,
  durationUnits: number,
  end: boolean,
  volume = 0,
): Buffer {
  const out = Buffer.alloc(4);
  out[0] = event & 0xff;
  out[1] = (end ? 0x80 : 0x00) | (volume & 0x3f);
  out.writeUInt16BE(durationUnits & 0xffff, 2);
  return out;
}

export function parseRfc2833Payload(
  buf: Buffer,
): { event: number; end: boolean; duration: number; volume: number } | null {
  if (!buf || buf.length < 4) return null;
  return {
    event: buf[0] as number,
    end: ((buf[1] as number) & 0x80) !== 0,
    duration: buf.readUInt16BE(2),
    volume: (buf[1] as number) & 0x3f,
  };
}
