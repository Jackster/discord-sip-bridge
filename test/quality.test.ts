import assert from 'node:assert/strict';
import { test } from 'node:test';

import { OpusCodec, OpusDecoderInstance } from '../src/bridge/opus-codec';
import { createSipCodec } from '../src/media/codec';
import { JitterBuffer } from '../src/media/jitter-buffer';
import { AudioMixer } from '../src/media/mixer';

// M9 Phase E quality regressions (fast, in-suite). These complement the
// detailed measurements in scripts/quality-bench.mts / docs/QUALITY.md:
//  - B1 regression: a shared Opus decoder across interleaved speakers
//    collapsed SNR to ~2 dB (scripts/quality-baseline.mjs); per-speaker
//    OpusDecoderInstance instances must track their own-decoder reference.
//  - G.722 through the adaptive jitter buffer with deterministic loss +
//    reorder must still correlate strongly with the lossless decode.
//  - Variable-duration Opus packets (10/20/40/60 ms) must decode to the
//    sum of their durations through the SIP codec.
//  - A 5-speaker mix must stay within the mixer ceiling (getStats().peak).

const SR48 = 48000;
const FRAME48 = 960;

function sine48(length: number, freq: number, amp: number, startSample = 0): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * (startSample + i)) / SR48));
  }
  return out;
}

function toStereo(mono: Int16Array): Buffer {
  const b = Buffer.alloc(mono.length * 4);
  for (let i = 0; i < mono.length; i += 1) {
    b.writeInt16LE(mono[i] as number, i * 4);
    b.writeInt16LE(mono[i] as number, i * 4 + 2);
  }
  return b;
}

function toMono(stereo: Buffer): Int16Array {
  const n = Math.floor(stereo.length / 4);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.round((stereo.readInt16LE(i * 4) + stereo.readInt16LE(i * 4 + 2)) / 2);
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

/** SNR with the baseline script's error floor (err>=1 LSB^2), so an
 *  identical decode reports the finite cap (~122 dB for these signals)
 *  rather than Infinity. */
function snrDb(ref: Int16Array, got: Int16Array): number {
  let sig = 0;
  let err = 0;
  const n = Math.min(ref.length, got.length);
  for (let i = 0; i < n; i += 1) {
    sig += (ref[i] as number) ** 2;
    const e = (ref[i] as number) - (got[i] as number);
    err += e * e;
  }
  return 10 * Math.log10(sig / Math.max(1, err));
}

/** Lag-compensated SNR + correlation (exact lag search over a bounded window). */
function lagStats(
  orig: Int16Array,
  decoded: Int16Array,
  skip: number,
  window: number,
  maxLag: number,
): { snrDb: number; correlation: number; lag: number } {
  let bestLag = 0;
  let bestErr = Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let err = 0;
    for (let i = skip; i < skip + window; i += 1) {
      const d = (orig[i] as number) - (decoded[i + lag] as number);
      err += d * d;
    }
    if (err < bestErr) {
      bestErr = err;
      bestLag = lag;
    }
  }
  let sig = 0;
  let so = 0;
  let sd = 0;
  let sod = 0;
  for (let i = skip; i < skip + window; i += 1) {
    const o = orig[i] as number;
    const d = decoded[i + bestLag] as number;
    sig += o * o;
    so += o * o;
    sd += d * d;
    sod += o * d;
  }
  return {
    snrDb: 10 * Math.log10(sig / Math.max(1, bestErr)),
    correlation: sod / Math.sqrt(so * sd),
    lag: bestLag,
  };
}

// ------------------------------------------------- B1: 5-speaker interleave -

test('quality: 5-speaker interleave with per-speaker Opus decoders (B1 regression)', async (t) => {
  const freqs = [220, 330, 440, 550, 660];
  const framesPerSpeaker = 25; // 0.5 s each
  const encoders: OpusCodec[] = [];
  const packets: Buffer[][] = freqs.map(() => []);
  try {
    for (let s = 0; s < freqs.length; s += 1) {
      const enc = await OpusCodec.create(SR48, 2, 64000);
      encoders.push(enc);
      for (let f = 0; f < framesPerSpeaker; f += 1) {
        packets[s]!.push(
          enc.encodeStereoPcm48(toStereo(sine48(FRAME48, freqs[s]!, 9000, f * FRAME48))),
        );
      }
    }
  } finally {
    for (const e of encoders) e.dispose();
  }

  // Reference: each speaker decoded sequentially by its own fresh decoder.
  const references: Int16Array[] = [];
  for (let s = 0; s < freqs.length; s += 1) {
    const dec = await OpusDecoderInstance.create(SR48, 2);
    try {
      references.push(concat(packets[s]!.map((p) => toMono(dec.decodeToStereoPcm48(p)))));
    } finally {
      dec.dispose();
    }
  }

  // Under test: one decoder instance per speaker, packets interleaved
  // round-robin exactly as live Discord voice arrives.
  const decoders: OpusDecoderInstance[] = [];
  try {
    for (let s = 0; s < freqs.length; s += 1) {
      decoders.push(await OpusDecoderInstance.create(SR48, 2));
    }
    const interleaved: Int16Array[][] = freqs.map(() => []);
    for (let f = 0; f < framesPerSpeaker; f += 1) {
      for (let s = 0; s < freqs.length; s += 1) {
        interleaved[s]!.push(toMono(decoders[s]!.decodeToStereoPcm48(packets[s]![f]!)));
      }
    }
    for (let s = 0; s < freqs.length; s += 1) {
      const got = concat(interleaved[s]!);
      const snr = snrDb(references[s]!, got);
      t.diagnostic(`speaker ${freqs[s]} Hz: interleaved vs own-decoder SNR=${snr.toFixed(1)} dB`);
      // Shared-decoder baseline scored ~2 dB; per-speaker must be >= 30 dB
      // (in practice bit-identical to the reference decode).
      assert.ok(snr >= 30, `${freqs[s]} Hz SNR ${snr.toFixed(1)} dB < 30 dB`);
    }
  } finally {
    for (const d of decoders) d.dispose();
  }
});

// ------------------------------------------------------- jitter chain (G722) -

test('quality: G722 through jitter buffer with 10% loss + reorder correlates > 0.85', async (t) => {
  const frames = 100; // 2 s at 20 ms
  const signal = new Int16Array(frames * 320); // 16 kHz
  for (let i = 0; i < signal.length; i += 1) {
    signal[i] = Math.round(
      7000 * Math.sin((2 * Math.PI * 440 * i) / 16000) +
        4000 * Math.sin((2 * Math.PI * 1100 * i) / 16000),
    );
  }

  const encCodec = await createSipCodec('G722', 9);
  const packets = encCodec.encode(signal);
  encCodec.dispose();
  assert.equal(packets.length, frames);

  // Lossless reference decode (same codec path, no network impairment).
  const refCodec = await createSipCodec('G722', 9);
  const reference = concat(packets.map((p) => refCodec.decode(p)));
  refCodec.dispose();
  assert.equal(reference.length, signal.length);

  // Deterministic impairment schedule: every 10th packet (seq%10==8) is
  // lost; packets with seq%10==5 swap arrival slots with the next packet.
  interface Arrival { seq: number; tick: number; payload: Buffer }
  const arrivals: Arrival[] = [];
  for (let seq = 0; seq < frames; seq += 1) {
    if (seq % 10 === 8) continue; // lost
    let tick = seq;
    if (seq % 10 === 5) tick = seq + 1;
    else if (seq % 10 === 6) tick = seq - 1;
    arrivals.push({ seq, tick, payload: packets[seq]! });
  }
  arrivals.sort((a, b) => a.tick - b.tick || a.seq - b.seq);

  let nowMs = 0;
  const jb = new JitterBuffer({ capacity: 12, clockRate: 8000, now: () => nowMs });
  const decCodec = await createSipCodec('G722', 9);
  const outParts: Int16Array[] = [];
  let plcEmitted = 0;
  let arrived = 0;
  let emitted = 0;
  try {
    // Playout starts 4 ticks (80 ms) after the first arrival and proceeds
    // one frame per 20 ms tick — a fixed-clock simulation of the bridge.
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
        outParts.push(decCodec.decode(payload));
        emitted += 1;
      } else if (jb.stats.plcFrames > plcBefore) {
        // Concealment exactly as audio-bridge.ts does on a jitter null:
        // emit one frame of digital silence and do NOT call decode() —
        // the G.722 decoder state stays frozen across the gap. (Feeding
        // silence codewords via decode(empty) instead drives the
        // backward-adaptive decoder to silence and it then needs ~9
        // frames to resync; scripts/quality-bench.mts measures both.
        // The bridge's zero-PCM concealment resyncs within 1-2 frames.)
        outParts.push(new Int16Array(320));
        plcEmitted += 1;
        emitted += 1;
      }
      // else: nothing due yet this tick; retry next tick without emitting.
    }
  } finally {
    decCodec.dispose();
  }

  const got = concat(outParts);
  assert.equal(got.length, signal.length, `emitted ${got.length} samples, want ${signal.length}`);
  const stats = lagStats(reference, got, 3200, 22400, 320);
  t.diagnostic(
    `jitter chain: corr=${stats.correlation.toFixed(4)} SNR=${stats.snrDb.toFixed(1)} dB lag=${stats.lag} ` +
      `lost=${jb.stats.lost} reordered=${jb.stats.reordered} plcEmitted=${plcEmitted} ` +
      `targetDelayMs=${jb.stats.targetDelayMs.toFixed(1)} maxDepth=${jb.stats.maxDepth}`,
  );
  assert.ok(stats.correlation > 0.85, `correlation ${stats.correlation.toFixed(4)} <= 0.85`);
  assert.ok(plcEmitted > 0, 'expected concealment frames for the injected losses');
  assert.equal(jb.stats.lost, 10, 'deterministic 10% loss of 100 packets');
});

// ---------------------------------------------- variable-duration Opus (SIP) -

test('quality: variable Opus packet durations 10/20/40/60 ms decode to summed samples', async (t) => {
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
  ) => Promise<unknown>;
  const mod = (await dynamicImport('libopus-wasm')) as {
    createEncoder(o: {
      sampleRate: number;
      channels: number;
      bitrate: number;
      frameSize: number;
    }): Promise<{ encode(pcm: Int16Array): Uint8Array; free(): void }>;
  };

  const durationsMs = [10, 20, 40, 60, 20, 10];
  const packets: Buffer[] = [];
  const raws: { free(): void }[] = [];
  try {
    let start = 0;
    for (const ms of durationsMs) {
      const samples = Math.round((ms * SR48) / 1000); // per channel
      const raw = await mod.createEncoder({
        sampleRate: SR48,
        channels: 2,
        bitrate: 32000,
        frameSize: samples,
      });
      raws.push(raw);
      const mono = sine48(samples, 1000, 10000, start);
      start += samples;
      const stereo = new Int16Array(samples * 2);
      for (let i = 0; i < samples; i += 1) {
        stereo[2 * i] = mono[i]!;
        stereo[2 * i + 1] = mono[i]!;
      }
      const packet = Buffer.from(raw.encode(stereo));
      assert.ok(packet.length > 0, `${ms} ms packet empty`);
      packets.push(packet);
    }
  } finally {
    for (const r of raws) {
      try { r.free(); } catch { /* ignore */ }
    }
  }

  const codec = await createSipCodec('OPUS', 96);
  try {
    let total = 0;
    packets.forEach((p, i) => {
      const out = codec.decode(p);
      const expected = Math.round((durationsMs[i]! * SR48) / 1000);
      assert.equal(out.length, expected, `packet ${i} (${durationsMs[i]} ms) decoded to ${out.length}`);
      let rms = 0;
      for (const v of out) rms += v * v;
      rms = Math.sqrt(rms / out.length);
      assert.ok(rms > 1000, `packet ${i} RMS ${rms.toFixed(0)} (expected real audio)`);
      total += out.length;
    });
    const expectedTotal = durationsMs.reduce((s, ms) => s + Math.round((ms * SR48) / 1000), 0);
    t.diagnostic(`variable durations ${durationsMs.join('+')} ms -> ${total} samples (expected ${expectedTotal})`);
    assert.equal(total, expectedTotal);
  } finally {
    codec.dispose();
  }
});

// ------------------------------------------------------------- mixer ceiling -

test('quality: 5-speaker mix peak stays within the mixer ceiling bound (getStats)', (t) => {
  const mixer = new AudioMixer(); // defaults: ceiling 0.85, soft limiter + AGC
  const freqs = [220, 330, 440, 550, 660];
  let actualPeak = 0;
  for (let f = 0; f < 20; f += 1) {
    freqs.forEach((freq, s) => {
      mixer.push(`spk${s}`, sine48(FRAME48, freq, 18000, f * FRAME48));
    });
    const out = mixer.pull();
    for (const v of out) actualPeak = Math.max(actualPeak, Math.abs(v));
  }

  const stats = mixer.getStats();
  const boundSamples = Math.ceil(mixer.ceiling * 32767);
  t.diagnostic(
    `5-speaker mix: peak=${stats.peak.toFixed(4)} FS (ceiling ${mixer.ceiling}) ` +
      `actualPeak=${actualPeak} boundSamples=${boundSamples} rms=${stats.rms.toFixed(4)} ` +
      `clippedSamples=${stats.clippedSamples} clippedFrames=${stats.clippedFrames} ` +
      `limiterGR=${stats.limiterGainReductionDbAvg.toFixed(2)} dB agc=${stats.agcGainDb.toFixed(2)} dB`,
  );
  assert.ok(stats.peak <= mixer.ceiling + 1 / 32767, `peak ${stats.peak} exceeds ceiling ${mixer.ceiling}`);
  assert.ok(actualPeak <= boundSamples, `actual peak ${actualPeak} exceeds ${boundSamples}`);
  assert.ok(stats.peak > 0.7, `peak ${stats.peak} — limiter never approached (signal too quiet?)`);
  assert.equal(mixer.activeSpeakers().length, 5);
});
