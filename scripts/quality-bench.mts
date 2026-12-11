#!/usr/bin/env node
/**
 * M9 Phase E quality benchmark (dev-only, not shipped in the deploy ZIP).
 *
 * Run from the project root:
 *   npx tsx scripts/quality-bench.mts            full bench (sweeps, chains,
 *                                                CPU medians, WAV samples)
 *   npx tsx scripts/quality-bench.mts --soak     60-minute soak simulation only
 *   npx tsx scripts/quality-bench.mts --all      full bench + soak
 *   npx tsx scripts/quality-bench.mts --quick    shortened CPU runs (dev
 *                                                iteration only; do not quote)
 *   npx tsx scripts/quality-bench.mts --no-wav   skip quality-samples/*.wav
 *
 * Default CPU numbers are medians of 3 runs of >= 2 s per operation.
 * The soak processes 180,000 frames (60 minutes at 20 ms) with no realtime
 * waits and is expected to finish in well under 120 s on the dev host.
 * Numbers printed here are the source for docs/QUALITY.md.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PolyphaseResampler, downsample48to8, resample, upsample8to48 } from '../src/media/resample.ts';
import { JitterBuffer } from '../src/media/jitter-buffer.ts';
import { AudioMixer } from '../src/media/mixer.ts';
import { createSipCodec, type AudioCodec } from '../src/media/codec.ts';
import { G722Decoder, G722Encoder } from '../src/media/g722.ts';
import { OpusCodec, OpusDecoderInstance } from '../src/bridge/opus-codec.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SAMPLES_DIR = path.join(ROOT, 'quality-samples');

const args = new Set(process.argv.slice(2));
const QUICK = args.has('--quick');
const ONLY_SOAK = args.has('--soak') && !args.has('--all');
const WITH_SOAK = args.has('--soak') || args.has('--all');
const SKIP_CPU = args.has('--skip-cpu');
const NO_WAV = args.has('--no-wav');
const CPU_SECONDS = QUICK ? 0.5 : 2;
const CPU_RUNS = QUICK ? 1 : 3;

const failures: string[] = [];

// ------------------------------------------------------------ small helpers -

function fmt(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return String(v);
  return v.toFixed(digits);
}
function pad(s: string | number, w: number): string {
  return String(s).padEnd(w);
}
function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}
function sine(length: number, freq: number, rate: number, amp = 11000, startSample = 0): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * (startSample + i)) / rate));
  }
  return out;
}
function concat(parts: Int16Array[]): Int16Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Int16Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function rmsOf(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += (samples[i] as number) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}
function peakOf(samples: Int16Array): number {
  let m = 0;
  for (const v of samples) m = Math.max(m, Math.abs(v));
  return m;
}
function clamp16(v: number): number {
  return v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v);
}

/** Normalised single-frequency power: a sine of amplitude A gives ~A^2. */
function goertzelPower(samples: Int16Array, rate: number, freq: number, from = 0, to = samples.length): number {
  let re = 0;
  let im = 0;
  const n = to - from;
  for (let i = from; i < to; i += 1) {
    const a = (2 * Math.PI * freq * (i - from)) / rate;
    re += (samples[i] as number) * Math.cos(a);
    im -= (samples[i] as number) * Math.sin(a);
  }
  return (4 * (re * re + im * im)) / (n * n);
}

interface LagResult {
  snrDb: number;
  correlation: number;
  lag: number;
  gainDb: number;
  /** SNR after optimal (least-squares) gain compensation of `got`. */
  snrGainCompDb: number;
  /** Median per-segment SNR (each segment re-searches lag within ±10 ms of
   *  the global lag), or NaN when not computed. This isolates fidelity from
   *  slow phase drift (e.g. Opus pitch tracking on stationary tones) that
   *  destroys a long-window fixed-lag SNR but is perceptually inaudible. */
  segmentalSnrDb: number;
}

/**
 * Lag-compensated SNR/correlation/gain of `got` vs `ref`. The lag is found
 * by an exact search over a `searchWindow`-sample segment starting at
 * `skip`, then metrics are computed over the full `window` at that lag.
 * Positive lag = `got` is delayed by that many samples.
 */
function lagCompare(
  ref: Int16Array,
  got: Int16Array,
  skip: number,
  window: number,
  maxLag: number,
  searchWindow = Math.min(window, 8192),
  segmental = false,
  segmentSamples = 4800,
): LagResult {
  let bestLag = 0;
  let bestErr = Infinity;
  const sLen = Math.min(searchWindow, window);
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let err = 0;
    for (let i = skip; i < skip + sLen; i += 1) {
      const d = (ref[i] as number) - (got[i + lag] as number);
      err += d * d;
    }
    if (err < bestErr) {
      bestErr = err;
      bestLag = lag;
    }
  }
  let sig = 0;
  let err = 0;
  let so = 0;
  let sd = 0;
  let sod = 0;
  for (let i = skip; i < skip + window; i += 1) {
    const o = ref[i] as number;
    const d = got[i + bestLag] as number;
    sig += o * o;
    so += o * o;
    sd += d * d;
    sod += o * d;
    const e = o - d;
    err += e * e;
  }
  const snrDb = 10 * Math.log10(sig / Math.max(1, err));
  // Optimal-gain-compensated error: min_alpha ||ref - alpha*got||^2 = sig - sod^2/sd.
  const errGc = Math.max(1, sig - (sod * sod) / Math.max(1, sd));
  const snrGainCompDb = 10 * Math.log10(sig / errGc);

  let segmentalSnrDb = NaN;
  if (segmental && window >= segmentSamples * 2) {
    const segSpan = Math.max(8, Math.round(segmentSamples * 0.1)); // ±10 ms
    const segSnrs: number[] = [];
    for (let segStart = skip; segStart + segmentSamples <= skip + window; segStart += segmentSamples) {
      let sBestLag = bestLag;
      let sBestErr = Infinity;
      const lo = Math.max(bestLag - segSpan, -segStart);
      const hi = Math.min(bestLag + segSpan, got.length - (segStart + segmentSamples));
      for (let lag = lo; lag <= hi; lag += 1) {
        let e = 0;
        for (let i = segStart; i < segStart + segmentSamples; i += 1) {
          const d = (ref[i] as number) - (got[i + lag] as number);
          e += d * d;
        }
        if (e < sBestErr) {
          sBestErr = e;
          sBestLag = lag;
        }
      }
      let sSig = 0;
      for (let i = segStart; i < segStart + segmentSamples; i += 1) sSig += (ref[i] as number) ** 2;
      segSnrs.push(10 * Math.log10(sSig / Math.max(1, sBestErr)));
      void sBestLag;
    }
    if (segSnrs.length > 0) {
      segSnrs.sort((a, b) => a - b);
      segmentalSnrDb = segSnrs[Math.floor(segSnrs.length / 2)]!;
    }
  }

  return {
    snrDb,
    correlation: sod / Math.sqrt(so * sd || 1),
    lag: bestLag,
    gainDb: 20 * Math.log10(Math.sqrt(sd / Math.max(1, so))),
    snrGainCompDb,
    segmentalSnrDb,
  };
}

function toStereoBuffer(mono: Int16Array): Buffer {
  const b = Buffer.alloc(mono.length * 4);
  for (let i = 0; i < mono.length; i += 1) {
    b.writeInt16LE(mono[i] as number, i * 4);
    b.writeInt16LE(mono[i] as number, i * 4 + 2);
  }
  return b;
}
function stereoBufferToMono(stereo: Buffer): Int16Array {
  const n = Math.floor(stereo.length / 4);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.round((stereo.readInt16LE(i * 4) + stereo.readInt16LE(i * 4 + 2)) / 2);
  }
  return out;
}

// ------------------------------------------- deterministic speech-like signal

/**
 * Harmonic-stack "speech-like" fixture: time-varying f0 (syllable segments
 * of 230 ms), decaying harmonics, syllable AM envelope with periodic
 * breath pauses. Fully deterministic for a given seed. Peak is bounded by
 * `amp` (harmonics are normalised by their amplitude sum and the envelope
 * never exceeds 1).
 */
function speechLike(
  rate: number,
  durationSec: number,
  f0Base: number,
  amp: number,
  seed: number,
): Int16Array {
  const n = Math.round(rate * durationSec);
  const segDur = 0.23;
  const segCount = Math.ceil(durationSec / segDur) + 1;
  let state = seed >>> 0 || 1;
  const rand = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const factors: number[] = [];
  for (let s = 0; s < segCount; s += 1) factors.push(0.82 * Math.exp(rand() * 0.45)); // ~0.82..1.28

  const maxK = Math.min(40, Math.max(4, Math.floor(6000 / (f0Base * 0.85))));
  const harmAmps: number[] = [0];
  let sumAmps = 0;
  for (let k = 1; k <= maxK; k += 1) {
    const a = 1 / Math.pow(k, 0.85);
    harmAmps.push(a);
    sumAmps += a;
  }

  const out = new Int16Array(n);
  let phase = 0;
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const seg = Math.min(segCount - 1, Math.floor(t / segDur));
    const frac = (t - seg * segDur) / segDur;
    const f0 = f0Base * (factors[seg] as number);
    phase += (2 * Math.PI * f0) / rate;
    let env = Math.min(1, frac * 10); // 23 ms attack
    if (frac > 0.75) env *= 1 - 0.45 * ((frac - 0.75) / 0.25);
    if (seg % 5 === 4) env *= 0.12; // breath pause every ~1.15 s
    env *= 0.78 + 0.22 * Math.sin(2 * Math.PI * 3.9 * t + 0.7);
    let v = 0;
    for (let k = 1; k <= maxK; k += 1) {
      v += (harmAmps[k] as number) * Math.sin(k * phase + ((k * 37) % 10) * 0.06);
    }
    out[i] = clamp16((amp * env * v) / sumAmps);
  }
  return out;
}

// --------------------------------------------------------------- WAV writer -

function writeWav16(filePath: string, samples: Int16Array, rate: number): number {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) buf.writeInt16LE(samples[i] as number, 44 + i * 2);
  writeFileSync(filePath, buf);
  return buf.length;
}

// ------------------------------------------------------------ codec paths ---

/** Whole-signal roundtrips at 48 kHz in/out for a 48 kHz source signal. */
async function viaG711(x48: Int16Array): Promise<Int16Array> {
  const down = resample(x48, 48000, 8000);
  const codec = await createSipCodec('PCMA', 8);
  try {
    const packets = codec.encode(down);
    const dec = concat(packets.map((p) => codec.decode(p)));
    return upsample8to48(dec);
  } finally {
    codec.dispose();
  }
}
async function viaG722(x48: Int16Array): Promise<Int16Array> {
  const down = resample(x48, 48000, 16000);
  const codec = await createSipCodec('G722', 9);
  try {
    const packets = codec.encode(down);
    const dec = concat(packets.map((p) => codec.decode(p)));
    return resample(dec, 16000, 48000);
  } finally {
    codec.dispose();
  }
}
async function viaSipOpus(x48: Int16Array): Promise<Int16Array> {
  const codec = await createSipCodec('OPUS', 96);
  try {
    const packets = codec.encode(x48);
    return concat(packets.map((p) => codec.decode(p)));
  } finally {
    codec.dispose();
  }
}

// ------------------------------------------------------- Discord mix (5 spk) -

interface Mix5Result {
  mixerOut: Int16Array;
  mixedRef: Int16Array; // sum of per-speaker Opus decodes * mixer gain 0.9
  stats: ReturnType<AudioMixer['getStats']>;
  frames: number;
}

/**
 * 5 synthetic Discord speakers -> per-speaker Opus encoders -> interleaved
 * packets -> per-speaker OpusDecoderInstance decoders -> AudioMixer.
 */
async function discordMix5(durationSec: number): Promise<Mix5Result> {
  const bases = [95, 120, 147, 175, 210];
  const frames = Math.round(durationSec * 50);
  const speakerSignals = bases.map((f0, s) => speechLike(48000, durationSec, f0, 6500, 777 + s * 131));

  const packets: Buffer[][] = bases.map(() => []);
  const encoders: OpusCodec[] = [];
  try {
    for (let s = 0; s < bases.length; s += 1) {
      const enc = await OpusCodec.create(48000, 2, 64000);
      encoders.push(enc);
      const sig = speakerSignals[s]!;
      for (let f = 0; f < frames; f += 1) {
        packets[s]!.push(enc.encodeStereoPcm48(toStereoBuffer(sig.subarray(f * 960, (f + 1) * 960))));
      }
    }
  } finally {
    for (const e of encoders) e.dispose();
  }

  const mixer = new AudioMixer(); // bridge defaults: gain 0.9, ceiling 0.85, AGC+limiter
  const decodedSpeakers: Int16Array[][] = bases.map(() => []);
  const mixerParts: Int16Array[] = [];
  const decoders: OpusDecoderInstance[] = [];
  try {
    for (let s = 0; s < bases.length; s += 1) decoders.push(await OpusDecoderInstance.create(48000, 2));
    for (let f = 0; f < frames; f += 1) {
      for (let s = 0; s < bases.length; s += 1) {
        const mono = stereoBufferToMono(decoders[s]!.decodeToStereoPcm48(packets[s]![f]!));
        decodedSpeakers[s]!.push(mono);
        mixer.push(`spk${s}`, mono);
      }
      mixerParts.push(mixer.pull());
    }
  } finally {
    for (const d of decoders) d.dispose();
  }

  const perSpeaker = decodedSpeakers.map((parts) => concat(parts));
  const mixedRef = new Int16Array(perSpeaker[0]!.length);
  for (let i = 0; i < mixedRef.length; i += 1) {
    let sum = 0;
    for (const sig of perSpeaker) sum += sig[i] as number;
    mixedRef[i] = clamp16(sum * 0.9);
  }
  return { mixerOut: concat(mixerParts), mixedRef, stats: mixer.getStats(), frames };
}

// ------------------------------------------------------------- jitter chain -

interface JitterRun {
  decoded: Int16Array;
  emittedFrames: number;
  plcFramesList: number[];
  jbStats: {
    received: number; lost: number; lostNetwork: number; overflowDropped: number;
    latePackets: number; duplicates: number; reordered: number; underruns: number;
    plcFrames: number; targetDelayMs: number; maxDepth: number;
  };
}

/**
 * Simulated playout of encoded packets through a JitterBuffer with a fake
 * clock: every 10th packet (seq%10==8) is dropped, every seq%10==5 packet
 * swaps arrival slots with the next. Playout starts at tick 4 (80 ms) and
 * emits one frame per tick. `mode` selects concealment for declared gaps:
 *  - 'bridge-zero': zero PCM frame, decoder not called (audio-bridge.ts)
 *  - 'codec-plc':   codec.decode(empty) concealment frame
 */
async function runJitterChain(
  packets: Buffer[],
  frameSamples: number,
  codecName: 'G722',
  mode: 'bridge-zero' | 'codec-plc',
): Promise<JitterRun> {
  const frames = packets.length;
  interface Arrival { seq: number; tick: number; payload: Buffer }
  const arrivals: Arrival[] = [];
  for (let seq = 0; seq < frames; seq += 1) {
    if (seq % 10 === 8) continue;
    let tick = seq;
    if (seq % 10 === 5) tick = seq + 1;
    else if (seq % 10 === 6) tick = seq - 1;
    arrivals.push({ seq, tick, payload: packets[seq]! });
  }
  arrivals.sort((a, b) => a.tick - b.tick || a.seq - b.seq);

  let nowMs = 0;
  const jb = new JitterBuffer({ capacity: 12, clockRate: 8000, now: () => nowMs });
  const codec = await createSipCodec(codecName, 9);
  const parts: Int16Array[] = [];
  const plcList: number[] = [];
  let arrived = 0;
  let emitted = 0;
  try {
    for (let tick = 0; tick < frames + 60 && emitted < frames; tick += 1) {
      nowMs = tick * 20;
      while (arrived < arrivals.length && arrivals[arrived]!.tick * 20 <= nowMs) {
        const a = arrivals[arrived]!;
        jb.push({ sequenceNumber: a.seq, timestamp: a.seq * 160, payload: a.payload });
        arrived += 1;
      }
      if (tick < 4) continue;
      const plcBefore = jb.stats.plcFrames;
      const payload = jb.pull();
      if (payload !== null) {
        parts.push(codec.decode(payload));
        emitted += 1;
      } else if (jb.stats.plcFrames > plcBefore) {
        parts.push(mode === 'bridge-zero' ? new Int16Array(frameSamples) : codec.decode(Buffer.alloc(0)));
        plcList.push(emitted);
        emitted += 1;
      }
    }
  } finally {
    codec.dispose();
  }
  return {
    decoded: concat(parts),
    emittedFrames: emitted,
    plcFramesList: plcList,
    jbStats: { ...jb.stats },
  };
}

/** Per-frame correlation (lag 0; both sides share the codec's own delay). */
function frameCorrelation(ref: Int16Array, got: Int16Array, frameIdx: number, frameSamples: number): number {
  const base = frameIdx * frameSamples;
  let so = 0;
  let sd = 0;
  let sod = 0;
  for (let i = 0; i < frameSamples; i += 1) {
    const o = ref[base + i] as number;
    const d = got[base + i] as number;
    so += o * o;
    sd += d * d;
    sod += o * d;
  }
  return sod / Math.sqrt(so * sd || 1);
}

// -------------------------------------------------------------------- soak --

async function runSoakSection(quick: boolean): Promise<void> {
  section('7. Soak simulation (60 minutes of frames, tight loop, fake clock)');
  const totalFrames = quick ? 2500 : 60 * 60 * 50; // 20 ms frames
  console.log(`frames: ${totalFrames} (${(totalFrames / 50).toFixed(0)} s of audio${quick ? ', QUICK scaled' : ''})`);

  // 1 s looping source at 16 kHz (frame-aligned so the loop is click-light).
  const source = speechLike(16000, 1, 120, 11000, 4242);
  const frame16 = new Int16Array(320);
  const enc = new G722Encoder();
  const dec = new G722Decoder();
  let nowMs = 0;
  const jb = new JitterBuffer({ capacity: 12, clockRate: 8000, now: () => nowMs });
  const resampler = new PolyphaseResampler(16000, 48000);
  const mixer = new AudioMixer();
  mixer.addInput('sip');

  const memBefore = process.memoryUsage();
  const t0 = performance.now();
  let packetsDecoded = 0;
  let plcZeroFrames = 0;
  let outputSamples = 0;
  let checksum = 0;
  let windowSumSq = 0;
  let windowCount = 0;
  let windowRmsMin = Infinity;
  let windowRmsMax = 0;
  let anomalies = 0;
  let framesDone = 0;

  const processDecoded = (pcm16: Int16Array): void => {
    const pcm48 = resampler.process(pcm16);
    mixer.push('sip', pcm48);
    const out = mixer.pull();
    let sumSq = 0;
    for (let i = 0; i < out.length; i += 1) {
      const v = out[i] as number;
      sumSq += v * v;
      checksum += v;
    }
    outputSamples += out.length;
    windowSumSq += sumSq;
    windowCount += out.length;
    framesDone += 1;
    if (framesDone % 50 === 0) {
      const wrms = Math.sqrt(windowSumSq / Math.max(1, windowCount));
      windowSumSq = 0;
      windowCount = 0;
      if (framesDone >= 100) {
        if (wrms < windowRmsMin) windowRmsMin = wrms;
        if (wrms > windowRmsMax) windowRmsMax = wrms;
        if (!(wrms > 0) || wrms > 32767 || !Number.isFinite(wrms)) anomalies += 1;
      }
    }
  };

  for (let i = 0; i < totalFrames; i += 1) {
    nowMs = i * 20;
    frame16.set(source.subarray((i * 320) % source.length, ((i * 320) % source.length) + 320));
    const coded = enc.encode(frame16);
    jb.push({ sequenceNumber: i & 0xffff, timestamp: (i * 160) >>> 0, payload: coded });
    const payload = jb.pull();
    if (payload !== null) {
      packetsDecoded += 1;
      processDecoded(dec.decode(payload));
    } else {
      plcZeroFrames += 1; // bridge-style zero concealment (initial priming)
      processDecoded(new Int16Array(320));
    }
  }
  // Flush whatever is still buffered at the end of the stream.
  nowMs += 1000;
  let flushGuard = 0;
  while (jb.depth() > 0 && flushGuard < 1000) {
    flushGuard += 1;
    nowMs += 20;
    const payload = jb.pull();
    if (payload !== null) {
      packetsDecoded += 1;
      processDecoded(dec.decode(payload));
    } else {
      break;
    }
  }

  const wallSec = (performance.now() - t0) / 1000;
  const memAfter = process.memoryUsage();
  const mStats = mixer.getStats();
  const framesPerSec = totalFrames / wallSec;
  console.log(pad('input frames (20 ms)', 34), totalFrames);
  console.log(pad('packets decoded', 34), packetsDecoded, ' plc-zero frames', plcZeroFrames);
  console.log(pad('frames through pipeline', 34), framesDone);
  console.log(pad('output samples @48k', 34), outputSamples);
  console.log(pad('wall time', 34), `${fmt(wallSec, 1)} s  (${Math.round(framesPerSec)} frames/s = ${fmt(framesPerSec / 50, 1)}x realtime)`);
  console.log(pad('RSS before/after', 34), `${fmt(memBefore.rss / 1048576, 1)} MB / ${fmt(memAfter.rss / 1048576, 1)} MB`);
  console.log(pad('heapUsed before/after', 34), `${fmt(memBefore.heapUsed / 1048576, 1)} MB / ${fmt(memAfter.heapUsed / 1048576, 1)} MB`);
  console.log(pad('1 s window RMS min/max', 34), `${fmt(windowRmsMin, 0)} / ${fmt(windowRmsMax, 0)} LSB (after s2)`);
  console.log(pad('window anomalies', 34), anomalies);
  console.log(
    pad('mixer stats', 34),
    `peak=${fmt(mStats.peak, 4)} rms=${fmt(mStats.rms, 4)} clipped=${mStats.clippedSamples} ` +
      `limiterGR=${fmt(mStats.limiterGainReductionDbAvg, 2)} dB agc=${fmt(mStats.agcGainDb, 2)} dB`,
  );
  console.log(
    pad('jitter stats', 34),
    `received=${jb.stats.received} lost=${jb.stats.lost} underruns=${jb.stats.underruns} ` +
      `plc=${jb.stats.plcFrames} targetDelayMs=${fmt(jb.stats.targetDelayMs, 1)} maxDepth=${jb.stats.maxDepth}`,
  );
  console.log(pad('resampler stats', 34), `in=${resampler.stats.inputSamples} out=${resampler.stats.outputSamples}`);
  console.log(pad('checksum (sample sum)', 34), checksum);
  if (anomalies > 0) failures.push(`soak anomalies=${anomalies}`);
  if (mStats.peak > mixer.ceiling + 1 / 32767) failures.push(`soak mixer peak ${mStats.peak} > ceiling`);
  console.log(`soak verdict: ${anomalies === 0 ? 'PASS (no numeric blow-up, levels stable)' : 'FAIL (see anomalies)'}`);
}

// --------------------------------------------------------------------- main -

async function main(): Promise<void> {
  const started = performance.now();
  console.log('discord-sip-bridge quality bench (M9 Phase E)');
  console.log(`node ${process.version} ${process.platform}/${process.arch} quick=${QUICK}`);

  if (ONLY_SOAK) {
    await runSoakSection(QUICK);
  } else {
    // -------------------------------------------------- 1. codec sweeps --
    section('1. Codec frequency response + SNR sweeps (encode->decode, lag-compensated)');
    interface SweepRow { freq: number; snr: number; snrGc: number; segSnr: number; corr: number; gainDb: number; lag: number }
    const sweepResults = new Map<string, SweepRow[]>();

    async function sweep(
      label: string,
      name: 'PCMA' | 'G722' | 'OPUS',
      pt: number,
      rate: number,
      total: number,
      skip: number,
      window: number,
      maxLag: number,
      freqs: number[],
    ): Promise<SweepRow[]> {
      const codec: AudioCodec = await createSipCodec(name, pt);
      const rows: SweepRow[] = [];
      try {
        for (const freq of freqs) {
          codec.reset();
          const x = sine(total, freq, rate, 11000);
          const packets = codec.encode(x);
          const back = concat(packets.map((p) => codec.decode(p)));
          const r = lagCompare(x, back, skip, window, maxLag, Math.min(window, 8192), true, Math.round(rate / 10));
          rows.push({ freq, snr: r.snrDb, snrGc: r.snrGainCompDb, segSnr: r.segmentalSnrDb, corr: r.correlation, gainDb: r.gainDb, lag: r.lag });
        }
      } finally {
        codec.dispose();
      }
      sweepResults.set(label, rows);
      console.log(`\n${label} @ ${rate} Hz (lag in samples @${rate}):`);
      console.log(pad('freq Hz', 10) + pad('SNR dB', 10) + pad('SNRgc dB', 11) + pad('segSNR', 10) + pad('corr', 10) + pad('gain dB', 11) + 'lag');
      for (const r of rows) {
        console.log(pad(r.freq, 10) + pad(fmt(r.snr, 1), 10) + pad(fmt(r.snrGc, 1), 11) + pad(fmt(r.segSnr, 1), 10) + pad(fmt(r.corr, 4), 10) + pad(fmt(r.gainDb, 2), 11) + r.lag);
      }
      return rows;
    }

    await sweep('G.711 PCMA', 'PCMA', 8, 8000, 16000, 2000, 8000, 32, [100, 300, 1000, 2000, 3000, 3400]);
    await sweep('G.722', 'G722', 9, 16000, 32000, 4000, 16000, 128, [100, 300, 1000, 2000, 3000, 3400, 4000, 6000, 7000]);
    const opusRows = await sweep('Opus SIP (32 kbps stereo wire)', 'OPUS', 96, 48000, 48000, 8000, 24000, 720,
      [100, 300, 1000, 2000, 3000, 3400, 4000, 6000, 7000]);
    void opusRows;
    console.log('Note: SNR = long-window fixed-lag; segSNR = median 100 ms segment SNR');
    console.log('(per-segment lag re-search); SNRgc = gain-compensated. For Opus tones the');
    console.log('long-window SNR is depressed by slow encoder/decoder pitch-phase drift');
    console.log('over 0.5 s (inaudible on a stationary tone); segSNR + gain show fidelity.');

    // ---------------------------------------------- 2. resampler metrics --
    section('2. Resampler measurements on current PolyphaseResampler (baseline metrics replicated)');
    console.log('Method: Goertzel power in a mid-signal window (edge transients excluded),');
    console.log('same tones as scripts/quality-baseline.mjs. Baseline: image 5.1 dB,');
    console.log('alias 0 dB (full fold), passband -2.7 dB @3400 Hz (box droop).');
    let imageRej4600 = 0;
    let imageRej11400 = 0;
    let aliasRej = 0;
    let passUpDb = 0;
    let passDownDb = 0;
    {
      const up = upsample8to48(sine(8000, 3400, 8000, 9000));
      const pFund = goertzelPower(up, 48000, 3400, 12000, 36000);
      const pImg1 = goertzelPower(up, 48000, 4600, 12000, 36000);
      const pImg2 = goertzelPower(up, 48000, 11400, 12000, 36000);
      imageRej4600 = 10 * Math.log10(pFund / Math.max(pImg1, 1e-12));
      imageRej11400 = 10 * Math.log10(pFund / Math.max(pImg2, 1e-12));
      passUpDb = 20 * Math.log10(Math.sqrt(pFund) / 9000);

      const passDown = downsample48to8(sine(48000, 3400, 48000, 9000));
      const pPass = goertzelPower(passDown, 8000, 3400, 2000, 6000);
      passDownDb = 20 * Math.log10(Math.sqrt(pPass) / 9000);
      const aliasDown = downsample48to8(sine(48000, 6500, 48000, 9000));
      const pAlias = goertzelPower(aliasDown, 8000, 1500, 2000, 6000);
      aliasRej = 10 * Math.log10(pPass / Math.max(pAlias, 1e-12));
      const aliasRelInput = 10 * Math.log10(Math.max(pAlias, 1e-12) / (9000 * 9000));

      console.log(`8k->48k 3400 Hz: image@4600 rejection ${fmt(imageRej4600)} dB, image@11400 rejection ${fmt(imageRej11400)} dB`);
      console.log(`48k->8k 6500 Hz: alias rejection vs 3400 Hz passband ${fmt(aliasRej)} dB (bin power ${pAlias.toExponential(1)} vs pass ${pPass.toExponential(1)}; floor-capped); alias level ${fmt(aliasRelInput)} dB rel. input tone power, alias RMS ${fmt(rmsOf(aliasDown, 2000, 6000), 2)} LSB`);
      console.log(`passband @3400 Hz: up ${fmt(passUpDb, 2)} dB, down ${fmt(passDownDb, 2)} dB`);

      // Sine SNR vs ideal continuous sine (mid window, resampler is centred).
      const snrMid = (got: Int16Array, ideal: (i: number) => number, from: number, to: number): number => {
        let sig = 0;
        let err = 0;
        for (let i = from; i < to; i += 1) {
          const v = ideal(i);
          sig += v * v;
          const e = (got[i] as number) - v;
          err += e * e;
        }
        return 10 * Math.log10(sig / Math.max(1, err));
      };
      for (const f of [440, 1000, 3000]) {
        const upF = upsample8to48(sine(8000, f, 8000, 12000));
        const upSnr = snrMid(upF, (i) => 12000 * Math.sin((2 * Math.PI * f * i) / 48000), 6000, 42000);
        const dnF = downsample48to8(sine(48000, f, 48000, 12000));
        const dnSnr = snrMid(dnF, (i) => 12000 * Math.sin((2 * Math.PI * f * i) / 8000), 1000, 7000);
        console.log(`sine SNR ${f} Hz: 8k->48k ${fmt(upSnr)} dB, 48k->8k ${fmt(dnSnr)} dB`);
      }

      // Extra rates used by the G.722 path.
      const dn16 = resample(sine(48000, 10000, 48000, 9000), 48000, 16000);
      const pAlias16 = goertzelPower(dn16, 16000, 6000, 4000, 12000);
      const pass16 = resample(sine(48000, 3400, 48000, 9000), 48000, 16000);
      const pPass16 = goertzelPower(pass16, 16000, 3400, 4000, 12000);
      console.log(`48k->16k 10000 Hz: alias@6000 rejection ${fmt(10 * Math.log10(pPass16 / Math.max(pAlias16, 1e-12)))} dB`);
      const up48 = resample(sine(16000, 7000, 16000, 9000), 16000, 48000);
      const pFund48 = goertzelPower(up48, 48000, 7000, 12000, 36000);
      const pImg48 = goertzelPower(up48, 48000, 9000, 12000, 36000);
      console.log(`16k->48k 7000 Hz: image@9000 rejection ${fmt(10 * Math.log10(pFund48 / Math.max(pImg48, 1e-12)))} dB`);
    }

    // ------------------------------------------- 3. simulated end-to-end --
    section('3. End-to-end simulated chains (no network)');
    console.log('Signal: deterministic harmonic-stack speech-like fixture (varying f0, AM envelope).');

    // (a) SIP -> Discord per codec.
    const chainA = new Map<string, LagResult>();
    {
      const ref48 = speechLike(48000, 2, 115, 12000, 20240);
      const paths: [string, (x: Int16Array) => Promise<Int16Array>][] = [
        ['G711 PCMA (48->8->PCMA->8->48)', viaG711],
        ['G722 (48->16->G722->16->48)', viaG722],
        ['Opus SIP (48k direct)', viaSipOpus],
      ];
      console.log('\n(a) SIP->Discord chain vs original 48 kHz fixture:');
      for (const [label, fn] of paths) {
        const out = await fn(ref48);
        const r = lagCompare(ref48, out, 9600, 48000, 4800, 4800, true, 4800);
        chainA.set(label, r);
        console.log(`${pad(label, 38)} SNR ${fmt(r.snrDb)} dB SNRgc ${fmt(r.snrGainCompDb)} dB segSNR ${fmt(r.segmentalSnrDb)} dB corr ${fmt(r.correlation, 4)} gain ${fmt(r.gainDb, 2)} dB lag ${r.lag} samples (${fmt(r.lag / 48, 2)} ms)`);
      }
    }

    // (b) Discord -> SIP, 5 speakers.
    {
      const mix = await discordMix5(2);
      const inter = lagCompare(mix.mixedRef, mix.mixerOut, 9600, 48000, 4800, 4800, true, 4800);
      const endOut = await viaG711(mix.mixerOut);
      const endToEnd = lagCompare(mix.mixedRef, endOut, 9600, 48000, 4800, 4800, true, 4800);
      const g711Stage = lagCompare(mix.mixerOut, endOut, 9600, 48000, 4800, 4800);
      console.log('\n(b) Discord->SIP chain, 5 interleaved speakers (per-speaker Opus decoders -> mixer):');
      console.log(`${pad('mixer stage (decodes*0.9 -> mixer out)', 44)} SNR ${fmt(inter.snrDb)} dB SNRgc ${fmt(inter.snrGainCompDb)} dB segSNR ${fmt(inter.segmentalSnrDb)} dB corr ${fmt(inter.correlation, 4)} gain ${fmt(inter.gainDb, 2)} dB lag ${inter.lag}`);
      console.log(`${pad('end-to-end (... -> G711 -> 48k)', 44)} SNR ${fmt(endToEnd.snrDb)} dB SNRgc ${fmt(endToEnd.snrGainCompDb)} dB segSNR ${fmt(endToEnd.segmentalSnrDb)} dB corr ${fmt(endToEnd.correlation, 4)} gain ${fmt(endToEnd.gainDb, 2)} dB lag ${endToEnd.lag}`);
      console.log(`${pad('G711 stage alone (mixer out -> G711 rt)', 44)} SNR ${fmt(g711Stage.snrDb)} dB SNRgc ${fmt(g711Stage.snrGainCompDb)} dB corr ${fmt(g711Stage.correlation, 4)} gain ${fmt(g711Stage.gainDb, 2)} dB`);
      console.log('Mixer-stage raw SNR is gain-dominated: the AGC raises the quiet 5-speaker');
      console.log('mix toward its -20 dBFS target (see gain/SNRgc), which is intended level');
      console.log(`mixer stats: peak=${fmt(mix.stats.peak, 4)} rms=${fmt(mix.stats.rms, 4)} clippedSamples=${mix.stats.clippedSamples} limiterGR=${fmt(mix.stats.limiterGainReductionDbAvg, 2)} dB agc=${fmt(mix.stats.agcGainDb, 2)} dB`);
    }

    // (c) Packet-loss recovery through the jitter buffer (G.722).
    {
      const signal16 = speechLike(16000, 3, 130, 12000, 555);
      const encCodec = await createSipCodec('G722', 9);
      const packets = encCodec.encode(signal16);
      encCodec.dispose();
      const refCodec = await createSipCodec('G722', 9);
      const lossless = concat(packets.map((p) => refCodec.decode(p)));
      refCodec.dispose();
      const losslessCmp = lagCompare(signal16, lossless, 3200, 32000, 320, 9600);
      console.log('\n(c) Packet-loss recovery, G.722 through JitterBuffer (10% loss seq%10==8, adjacent-swap reorder every 10):');
      console.log(`${pad('lossless G.722 baseline vs PCM', 44)} SNR ${fmt(losslessCmp.snrDb)} dB corr ${fmt(losslessCmp.correlation, 4)}`);
      for (const mode of ['bridge-zero', 'codec-plc'] as const) {
        const run = await runJitterChain(packets, 320, 'G722', mode);
        const cmp = lagCompare(lossless, run.decoded, 3200, 32000, 320, 9600);
        // Recovery: frames from first declared gap until per-frame corr > 0.90.
        let recoveryDesc = 'n/a';
        if (run.plcFramesList.length > 0) {
          const recoveries: number[] = [];
          for (const plcIdx of run.plcFramesList) {
            for (let k = plcIdx + 1; k < packets.length; k += 1) {
              if (frameCorrelation(lossless, run.decoded, k, 320) > 0.9) {
                recoveries.push(k - plcIdx);
                break;
              }
            }
          }
          if (recoveries.length > 0) {
            const avg = recoveries.reduce((s, v) => s + v, 0) / recoveries.length;
            recoveryDesc = `avg ${fmt(avg, 1)} frames, max ${Math.max(...recoveries)} (1 = immediate next frame)`;
          } else {
            recoveryDesc = 'never >0.90 before next loss';
          }
        }
        let plcRms = 0;
        if (run.plcFramesList.length > 0) {
          let sum = 0;
          let cnt = 0;
          for (const idx of run.plcFramesList) {
            for (let i = idx * 320; i < idx * 320 + 320; i += 1) {
              sum += (run.decoded[i] as number) ** 2;
              cnt += 1;
            }
          }
          plcRms = Math.sqrt(sum / Math.max(1, cnt));
        }
        console.log(`${pad(mode === 'bridge-zero' ? 'bridge concealment (zero PCM)' : 'codec PLC (silence codewords)', 44)} SNR ${fmt(cmp.snrDb)} dB corr ${fmt(cmp.correlation, 4)} lag ${cmp.lag}`);
        console.log(`  plcFramesEmitted=${run.plcFramesList.length} plcOutputRMS=${fmt(plcRms, 1)} LSB recovery-to-corr>0.90: ${recoveryDesc}`);
        console.log(`  jitter stats: lost=${run.jbStats.lost} lostNetwork=${run.jbStats.lostNetwork} underruns=${run.jbStats.underruns} plcFrames(counter)=${run.jbStats.plcFrames} targetDelayMs=${fmt(run.jbStats.targetDelayMs, 1)} maxDepth=${run.jbStats.maxDepth}`);
      }
    }

    // (d) Clipping at high mixer levels.
    {
      const mixer = new AudioMixer();
      const freqs = [220, 330, 440, 550, 660];
      for (let f = 0; f < 50; f += 1) {
        freqs.forEach((freq, s) => mixer.push(`spk${s}`, sine(960, freq, 48000, 24000, f * 960)));
        mixer.pull();
      }
      const st = mixer.getStats();
      console.log('\n(d) Mixer clipping, 5 inputs at 24000 amp sines (ceiling 0.85):');
      console.log(`peak=${fmt(st.peak, 4)} FS (bound 0.85) rms=${fmt(st.rms, 4)} clippedSamples=${st.clippedSamples} clippedFrames=${st.clippedFrames} limiterGR=${fmt(st.limiterGainReductionDbAvg, 2)} dB agc=${fmt(st.agcGainDb, 2)} dB`);
      if (st.peak > mixer.ceiling + 1 / 32767) failures.push(`chain(d) peak ${st.peak} > ceiling`);
    }

    // -------------------------------------------------- 4. CPU benchmark --
    let cpuRows: { name: string; ops: number; pct: number }[] = [];
    if (!SKIP_CPU) {
      section(`4. CPU benchmark (medians of ${CPU_RUNS} runs x ${CPU_SECONDS}s; % = share of one core at realtime 50 frames/s)`);
      console.log(pad('operation', 38) + pad('ops/s (median)', 18) + pad('ms/op', 10) + '% of one core @50 fps');
      const bench = (
        name: string,
        realtimeFps: number,
        op: (sink: { v: number }) => void,
      ): { name: string; ops: number; pct: number } => {
        const sink = { v: 0 };
        for (let i = 0; i < 100; i += 1) op(sink); // warmup
        const rates: number[] = [];
        for (let r = 0; r < CPU_RUNS; r += 1) {
          let count = 0;
          const t0 = performance.now();
          while (performance.now() - t0 < CPU_SECONDS * 1000) {
            op(sink);
            count += 1;
          }
          const elapsed = (performance.now() - t0) / 1000;
          rates.push(count / elapsed);
        }
        rates.sort((a, b) => a - b);
        const median = rates[Math.floor(rates.length / 2)]!;
        const pct = (100 * realtimeFps) / median;
        console.log(pad(name, 38) + pad(Math.round(median).toLocaleString('en-US'), 18) + pad(fmt(1000 / median, 3), 10) + fmt(pct, 2));
        return { name, ops: median, pct };
      };

      const frame48 = sine(960, 440, 48000, 9000);
      const frame16 = sine(320, 440, 16000, 9000);
      const frame8 = sine(160, 440, 8000, 9000);
      const r48to8 = new PolyphaseResampler(48000, 8000);
      const r8to48 = new PolyphaseResampler(8000, 48000);
      const r48to16 = new PolyphaseResampler(48000, 16000);
      cpuRows.push(bench('PolyphaseResampler 48k->8k (20ms)', 50, (s) => { s.v += r48to8.process(frame48)[0]!; }));
      cpuRows.push(bench('PolyphaseResampler 8k->48k (20ms)', 50, (s) => { s.v += r8to48.process(frame8)[0]!; }));
      cpuRows.push(bench('PolyphaseResampler 48k->16k (20ms)', 50, (s) => { s.v += r48to16.process(frame48)[0]!; }));

      const gEnc = new G722Encoder();
      const gDec = new G722Decoder();
      const gPacket = gEnc.encode(frame16);
      cpuRows.push(bench('G.722 encode (20ms)', 50, (s) => { s.v += gEnc.encode(frame16)[0]!; }));
      cpuRows.push(bench('G.722 decode (20ms)', 50, (s) => { s.v += gDec.decode(gPacket)[0]!; }));

      const opus = await createSipCodec('OPUS', 96);
      try {
        const oPacket = opus.encode(frame48)[0]!;
        cpuRows.push(bench('Opus SIP encode (20ms, 32k stereo)', 50, (s) => { s.v += opus.encode(frame48)[0]![0]!; }));
        cpuRows.push(bench('Opus SIP decode (20ms)', 50, (s) => { s.v += opus.decode(oPacket)[0]!; }));
      } finally {
        opus.dispose();
      }

      const mixer = new AudioMixer();
      const inFrames = freqs5().map((f) => sine(960, f, 48000, 9000));
      cpuRows.push(bench('Mixer push x5 + pull (5 inputs)', 50, (s) => {
        for (let i = 0; i < 5; i += 1) mixer.push(`spk${i}`, inFrames[i]!);
        s.v += mixer.pull()[0]!;
      }));
      function freqs5(): number[] { return [220, 330, 440, 550, 660]; }
    }

    // -------------------------------------------------- 5. latency budget --
    section('5. Latency budget (computed estimates, excludes network/capture/playback)');
    {
      const resamplerMs = (minRate: number): number => (32 / minRate) * 1000; // half of 64-tap support
      const g722CodecMs = chainA.get('G722 (48->16->G722->16->48)')?.lag
        ? Math.max(0, (chainA.get('G722 (48->16->G722->16->48)')!.lag / 48000) * 1000)
        : 1.4;
      const opusCodecMsRaw = chainA.get('Opus SIP (48k direct)')?.lag;
      const opusCodecMs = opusCodecMsRaw && opusCodecMsRaw > 0 ? (opusCodecMsRaw / 48000) * 1000 : 26.5;
      console.log(pad('codec path', 22) + pad('jitter typ/worst', 20) + pad('resampler', 12) + pad('codec alg.', 12) + pad('packetise', 12) + 'total typ / worst');
      const rows: [string, number, number][] = [
        ['G.711 (8k<->48k)', resamplerMs(8000), 0],
        ['G.722 (16k<->48k)', resamplerMs(16000), g722CodecMs],
        ['Opus SIP (48k)', 0, opusCodecMs],
      ];
      for (const [label, resMs, codecMs] of rows) {
        console.log(
          pad(label, 22) + pad('40 / 80 ms', 20) + pad(`${fmt(resMs, 1)} ms`, 12) +
            pad(`${fmt(codecMs, 1)} ms`, 12) + pad('20 ms', 12) +
            `${fmt(40 + resMs + codecMs + 20, 1)} / ${fmt(80 + resMs + codecMs + 20, 1)} ms`,
        );
      }
      console.log('Resampler delay = availability delay of the centred 64-tap kernel (half its time support).');
      console.log('G.711 algorithmic delay 0 (sample-based). G.722 delay = QMF group delay as measured');
      console.log('in chain (a) lag. Opus delay = measured chain (a) lag (lookahead only; the 20 ms');
      console.log('packetisation/frame accumulation is the separate column). Jitter target is');
      console.log('adaptive 40 ms (clean) to 80 ms (max jitter) per JitterBuffer defaults. Totals');
      console.log('exclude network transit, capture/playback devices and Discord server/jitter.');
    }

    // ------------------------------------------------------ 6. WAV samples --
    if (!NO_WAV) {
      section('6. Listening samples -> quality-samples/');
      mkdirSync(SAMPLES_DIR, { recursive: true });
      const original = speechLike(48000, 3, 120, 13500, 31337);
      const files: { name: string; samples: Int16Array; rate: number; desc: string }[] = [];
      files.push({ name: '01-original-48k.wav', samples: original, rate: 48000, desc: 'original fixture' });
      files.push({ name: '02-via-g711-pcma-48k.wav', samples: await viaG711(original), rate: 48000, desc: 'G.711 PCMA path (48->8->encode->decode->48)' });
      files.push({ name: '03-via-g722-48k.wav', samples: await viaG722(original), rate: 48000, desc: 'G.722 path (48->16->encode->decode->48)' });
      files.push({ name: '04-via-sip-opus-48k.wav', samples: await viaSipOpus(original), rate: 48000, desc: 'SIP Opus path (48k encode->decode)' });
      const mix3 = await discordMix5(3);
      files.push({ name: '05-discord-to-sip-mix5-via-g711-48k.wav', samples: await viaG711(mix3.mixerOut), rate: 48000, desc: '5 Discord speakers -> per-user Opus decode -> mixer -> G.711 -> 48k' });
      // 2 s exponential sweep 100 Hz -> 7 kHz.
      const sweep = new Int16Array(96000);
      let sweepPhase = 0;
      for (let i = 0; i < sweep.length; i += 1) {
        const t = i / 48000;
        const f = 100 * Math.pow(70, t / 2);
        sweepPhase += (2 * Math.PI * f) / 48000;
        sweep[i] = clamp16(9000 * Math.sin(sweepPhase));
      }
      files.push({ name: '06-sweep-100-7000hz-48k.wav', samples: sweep, rate: 48000, desc: 'sweep 100 Hz -> 7 kHz, 2 s' });

      let totalBytes = 0;
      for (const f of files) {
        const bytes = writeWav16(path.join(SAMPLES_DIR, f.name), f.samples, f.rate);
        totalBytes += bytes;
        console.log(`${pad(f.name, 42)} ${pad(`${f.rate} Hz`, 9)} ${fmt(f.samples.length / f.rate, 1)} s ${bytes.toLocaleString('en-US')} B peak ${peakOf(f.samples)} (${f.desc})`);
      }
      console.log(`total WAV bytes: ${totalBytes.toLocaleString('en-US')} (${fmt(totalBytes / 1048576, 2)} MiB)`);
      if (totalBytes > 2 * 1048576 + 65536) failures.push(`WAV total ${totalBytes} exceeds ~2 MiB budget`);
    }

    if (WITH_SOAK) {
      await runSoakSection(QUICK);
    }

    // ------------------------------------------------------------ summary --
    section('SUMMARY (headline numbers for docs/QUALITY.md)');
    const g711 = sweepResults.get('G.711 PCMA') ?? [];
    const g722 = sweepResults.get('G.722') ?? [];
    const opus = sweepResults.get('Opus SIP (32 kbps stereo wire)') ?? [];
    const pick = (rows: SweepRow[], f: number): string => {
      const r = rows.find((x) => x.freq === f);
      return r ? `${fmt(r.snr, 1)} dB (seg ${fmt(r.segSnr, 1)} dB) / corr ${fmt(r.corr, 3)} / gain ${fmt(r.gainDb, 2)} dB` : '-';
    };
    console.log(`G.711 sine SNR @300Hz: ${pick(g711, 300)} | @1000Hz: ${pick(g711, 1000)} | @3400Hz: ${pick(g711, 3400)}`);
    console.log(`G.722 sine SNR @300Hz: ${pick(g722, 300)} | @1000Hz: ${pick(g722, 1000)} | @6000Hz: ${pick(g722, 6000)}`);
    console.log(`Opus SIP sine SNR @300Hz: ${pick(opus, 300)} | @1000Hz: ${pick(opus, 1000)} | @3000Hz: ${pick(opus, 3000)} | @7000Hz: ${pick(opus, 7000)}`);
    console.log(`Resampler 8k->48k image rejection @4600Hz: ${fmt(imageRej4600)} dB (baseline 5.1 dB)`);
    console.log(`Resampler 48k->8k alias rejection: ${fmt(aliasRej)} dB (baseline 0 dB full fold)`);
    console.log(`Resampler passband @3400Hz: up ${fmt(passUpDb, 2)} dB down ${fmt(passDownDb, 2)} dB (baseline -2.7 dB down)`);
    for (const r of chainA.values()) void r;
    if (cpuRows.length > 0) {
      console.log('CPU % of one core @50 fps: ' + cpuRows.map((r) => `${r.name}=${fmt(r.pct, 2)}%`).join(', '));
    }
  }

  const wall = (performance.now() - started) / 1000;
  console.log(`\nbench wall time: ${fmt(wall, 1)} s`);
  if (failures.length > 0) {
    console.log(`INVARIANT FAILURES: ${failures.join('; ')}`);
    process.exitCode = 1;
  } else {
    console.log('all invariant checks passed');
  }
}

main().then(
  () => undefined,
  (err) => {
    console.error(err);
    process.exitCode = 1;
  },
);
