import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PolyphaseResampler, downsample48to8, resample, upsample8to48 } from '../src/media/resample';
import { JitterBuffer } from '../src/media/jitter-buffer';
import { AudioMixer } from '../src/media/mixer';
import { generateDtmfPcmFrames, generateDtmfPcmSequence } from '../src/media/dtmf';

// ---------------------------------------------------------------- helpers ---

function makeSine(length: number, freq: number, sampleRate: number, amplitude = 12000): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate));
  }
  return out;
}

function rmsOf(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += (samples[i] as number) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Single-frequency DFT power, normalised so a sine of amplitude A gives ~A^2. */
function goertzelPower(
  samples: Int16Array,
  sampleRate: number,
  freq: number,
  from = 0,
  to = samples.length,
): number {
  let re = 0;
  let im = 0;
  const n = to - from;
  for (let i = from; i < to; i += 1) {
    const a = (2 * Math.PI * freq * (i - from)) / sampleRate;
    re += (samples[i] as number) * Math.cos(a);
    im -= (samples[i] as number) * Math.sin(a);
  }
  return (4 * (re * re + im * im)) / (n * n);
}

function powerRatioDb(a: number, b: number): number {
  return 10 * Math.log10(a / Math.max(b, 1e-12));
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

// --------------------------------------------------------------- resample ---

test('resample FIR: 8k->48k image rejection >= 35 dB (3400 Hz tone, 4600 Hz image)', () => {
  const up = upsample8to48(makeSine(8000, 3400, 8000));
  assert.equal(up.length, 48000);
  // Middle 0.25 s: integer cycles for both 3400 and 4600 Hz.
  const pTone = goertzelPower(up, 48000, 3400, 12000, 24000);
  const pImage = goertzelPower(up, 48000, 4600, 12000, 24000);
  const rejection = powerRatioDb(pTone, pImage);
  assert.ok(rejection >= 35, `image rejection ${rejection.toFixed(1)} dB`);
});

test('resample FIR: 48k->8k alias rejection >= 35 dB (6500 Hz folds to 1500 Hz)', () => {
  const pass = downsample48to8(makeSine(48000, 3400, 48000));
  const pPass = goertzelPower(pass, 8000, 3400, 2000, 4000);
  const aliased = downsample48to8(makeSine(48000, 6500, 48000));
  const pAlias = goertzelPower(aliased, 8000, 1500, 2000, 4000);
  const rejection = powerRatioDb(pPass, pAlias);
  assert.ok(rejection >= 35, `alias rejection ${rejection.toFixed(1)} dB`);
});

test('resample FIR: passband within 1 dB at 3400 Hz in both directions', () => {
  const expectedRms = 12000 / Math.SQRT2;
  const up = upsample8to48(makeSine(8000, 3400, 8000));
  const upDb = 20 * Math.log10(rmsOf(up, 12000, 24000) / expectedRms);
  assert.ok(Math.abs(upDb) < 1, `upsampled 3400 Hz gain ${upDb.toFixed(2)} dB`);

  const down = downsample48to8(makeSine(48000, 3400, 48000));
  const downDb = 20 * Math.log10(rmsOf(down, 2000, 4000) / expectedRms);
  assert.ok(Math.abs(downDb) < 1, `downsampled 3400 Hz gain ${downDb.toFixed(2)} dB`);
});

test('resample FIR: sine SNR vs ideal >= 30 dB', () => {
  const up = upsample8to48(makeSine(8000, 440, 8000));
  let err = 0;
  let sig = 0;
  for (let i = 6000; i < 42000; i += 1) {
    const ideal = 12000 * Math.sin((2 * Math.PI * 440 * i) / 48000);
    err += ((up[i] as number) - ideal) ** 2;
    sig += ideal * ideal;
  }
  const snrUp = 10 * Math.log10(sig / err);
  assert.ok(snrUp >= 30, `upsample SNR ${snrUp.toFixed(1)} dB`);

  const down = downsample48to8(makeSine(48000, 440, 48000));
  err = 0;
  sig = 0;
  for (let i = 1000; i < 7000; i += 1) {
    const ideal = 12000 * Math.sin((2 * Math.PI * 440 * i) / 8000);
    err += ((down[i] as number) - ideal) ** 2;
    sig += ideal * ideal;
  }
  const snrDown = 10 * Math.log10(sig / err);
  assert.ok(snrDown >= 30, `downsample SNR ${snrDown.toFixed(1)} dB`);
});

test('resample FIR streaming: 48k->8k exact 160/frame after priming, error < 1 frame', () => {
  const r = new PolyphaseResampler(48000, 8000);
  const full = makeSine(960 * 100, 440, 48000);
  const counts: number[] = [];
  for (let f = 0; f < 100; f += 1) {
    counts.push(r.process(full.subarray(f * 960, (f + 1) * 960)).length);
  }
  assert.ok((counts[0] as number) <= 160, `first frame ${counts[0]} (priming can only lag)`);
  assert.ok((counts[0] as number) >= 160 - 160, 'priming shortage bounded by one frame');
  assert.ok((counts[0] as number) >= 96, `first frame ${counts[0]} primes too slowly`);
  for (let f = 1; f < 100; f += 1) {
    assert.equal(counts[f], 160, `frame ${f} must be exact in steady state`);
  }
  assert.equal(r.stats.inputSamples, 96000);
  assert.equal(r.stats.outputSamples, counts.reduce((a, b) => a + b, 0));
  // Tail not yet flushed: total within one frame of the ideal 16000.
  assert.ok(Math.abs(16000 - r.stats.outputSamples) <= 160);
});

test('resample FIR streaming: 16k->48k 320 -> 960 per frame after priming', () => {
  const r = new PolyphaseResampler(16000, 48000);
  const full = makeSine(320 * 10, 440, 16000);
  const counts: number[] = [];
  for (let f = 0; f < 10; f += 1) {
    counts.push(r.process(full.subarray(f * 320, (f + 1) * 320)).length);
  }
  assert.ok((counts[0] as number) < 960 && (counts[0] as number) >= 960 - 960);
  assert.ok((counts[0] as number) >= 640, `first frame ${counts[0]}`);
  for (let f = 1; f < 10; f += 1) assert.equal(counts[f], 960, `frame ${f}`);
  assert.equal(r.stats.inputSamples, 3200);
});

test('resample FIR streaming: passthrough copy, reset restores priming behaviour', () => {
  const pass = new PolyphaseResampler(16000, 16000);
  const input = makeSine(320, 440, 16000);
  const out = pass.process(input);
  assert.deepEqual([...out], [...input]);
  assert.notEqual(out, input);
  assert.equal(pass.stats.inputSamples, 320);
  assert.equal(pass.stats.outputSamples, 320);

  const r = new PolyphaseResampler(48000, 8000);
  const frame = makeSine(960, 440, 48000);
  const first = r.process(frame).length;
  r.process(frame);
  r.reset();
  assert.equal(r.stats.inputSamples, 0);
  assert.equal(r.stats.outputSamples, 0);
  assert.equal(r.process(frame).length, first);
});

test('resample FIR streaming: concatenated chunks preserve frequency and continuity', () => {
  const r = new PolyphaseResampler(8000, 48000);
  const full = makeSine(8000, 1000, 8000);
  const parts: Int16Array[] = [];
  for (let f = 0; f < 50; f += 1) {
    parts.push(r.process(full.subarray(f * 160, (f + 1) * 160)));
  }
  parts.push(r.process(new Int16Array(64))); // flush tail
  const streamed = concat(parts).subarray(0, 48000);
  const pTone = goertzelPower(streamed, 48000, 1000, 12000, 24000);
  const pOff = goertzelPower(streamed, 48000, 1400, 12000, 24000);
  assert.ok(powerRatioDb(pTone, pOff) >= 30, 'streamed 1000 Hz tone dominates');
  // Generic helper agrees with the dedicated one on length.
  assert.equal(resample(makeSine(160, 440, 8000), 8000, 48000).length, 960);
});

// ---------------------------------------------------------- jitter buffer ---

function makeClock() {
  let t = 0;
  return {
    now: () => t,
    set: (v: number) => {
      t = v;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

function jpkt(
  seq: number,
  timestamp = seq * 160,
): { sequenceNumber: number; timestamp: number; payload: Buffer } {
  return { sequenceNumber: seq, timestamp, payload: Buffer.from([seq & 0xff]) };
}

test('jitter: packet is not due before arrival + targetDelay (40 ms default)', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  jb.push(jpkt(1));
  assert.equal(jb.stats.targetDelayMs, 40);
  assert.equal(jb.pull(), null); // t=0, deadline at 40
  clock.set(39);
  assert.equal(jb.pull(), null);
  clock.set(40);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.equal(jb.stats.lost, 0);
});

test('jitter: reorder 2,1,3 (before first delivery) pulls as 1,2,3', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  jb.push(jpkt(2));
  jb.push(jpkt(1));
  jb.push(jpkt(3));
  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.deepEqual([...(jb.pull() as Buffer)], [2]);
  assert.deepEqual([...(jb.pull() as Buffer)], [3]);
  assert.ok(jb.stats.reordered > 0);
  assert.equal(jb.stats.lost, 0);
});

test('jitter: gap past deadline returns null, counts lostNetwork, resynchronises', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  jb.push(jpkt(10));
  jb.push(jpkt(12)); // 11 missing
  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [10]);
  assert.equal(jb.pull(), null); // gap at 11 -> concealment
  assert.equal(jb.stats.lostNetwork, 1);
  assert.equal(jb.stats.lost, 1);
  assert.deepEqual([...(jb.pull() as Buffer)], [12]);

  jb.push(jpkt(11)); // late arrival for the skipped sequence
  assert.equal(jb.depth(), 0);
  assert.equal(jb.stats.latePackets, 1);
  assert.ok(jb.stats.duplicates >= 1);
});

test('jitter: duplicates (buffered and delivered) are dropped and counted', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  jb.push(jpkt(5));
  jb.push(jpkt(5));
  assert.equal(jb.depth(), 1);
  assert.equal(jb.stats.duplicates, 1);
  assert.equal(jb.stats.received, 1);
  jb.push(jpkt(6));
  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [5]);
  jb.push(jpkt(5)); // already delivered: late
  assert.equal(jb.stats.duplicates, 2);
  assert.equal(jb.stats.latePackets, 1);
  assert.deepEqual([...(jb.pull() as Buffer)], [6]);
});

test('jitter: 16-bit sequence wrap and 32-bit timestamp wrap', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  const ts0 = 0xfffff000 >>> 0;
  jb.push(jpkt(65535, ts0));
  jb.push(jpkt(0, (ts0 + 160) >>> 0));
  jb.push(jpkt(1, (ts0 + 320) >>> 0));
  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [0xff]);
  assert.deepEqual([...(jb.pull() as Buffer)], [0]);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.equal(jb.stats.lost, 0);
});

test('jitter: variable 40 ms packet durations play out by arrival deadlines', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  // 40 ms packets at an 8 kHz RTP clock: timestamp += 320 per packet.
  jb.push(jpkt(100, 100 * 320));
  clock.advance(40);
  jb.push(jpkt(101, 101 * 320));
  clock.advance(40);
  jb.push(jpkt(102, 102 * 320));
  clock.advance(40); // t=120: deadlines 40 / 80 / 120 all met
  assert.equal(jb.stats.targetDelayMs, 40); // perfectly spaced -> no added delay
  assert.deepEqual([...(jb.pull() as Buffer)], [100]);
  assert.deepEqual([...(jb.pull() as Buffer)], [101]);
  assert.deepEqual([...(jb.pull() as Buffer)], [102]);
  assert.equal(jb.stats.lost, 0);
});

test('jitter: overflow drops incoming packets at capacity and counts them', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ capacity: 3, now: clock.now });
  for (let s = 1; s <= 6; s += 1) jb.push(jpkt(s));
  assert.equal(jb.depth(), 3);
  assert.equal(jb.stats.received, 3);
  assert.equal(jb.stats.overflowDropped, 3); // 4, 5, 6 dropped, buffered audio kept
  assert.equal(jb.stats.lost, 3); // lost == lostNetwork + overflowDropped
  assert.equal(jb.stats.lostNetwork, 0);
  assert.equal(jb.stats.maxDepth, 3);
  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.deepEqual([...(jb.pull() as Buffer)], [2]);
  assert.deepEqual([...(jb.pull() as Buffer)], [3]);
});

test('jitter: targetDelayMs rises under jittered arrivals and clamps to [min,max]', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  jb.push(jpkt(1, 0));
  clock.advance(35); // arrival spacing 35 ms vs timestamp spacing 20 ms -> D=15
  jb.push(jpkt(2, 160));
  assert.ok(Math.abs(jb.stats.targetDelayMs - 55) < 1e-9, `target ${jb.stats.targetDelayMs}`);
  clock.advance(20); // perfect spacing decays the estimate by 0.95
  jb.push(jpkt(3, 320));
  assert.ok(Math.abs(jb.stats.targetDelayMs - 54.25) < 1e-6, `target ${jb.stats.targetDelayMs}`);

  const clock2 = makeClock();
  const jb2 = new JitterBuffer({ now: clock2.now });
  jb2.push(jpkt(1, 0));
  clock2.advance(200); // extreme jitter -> clamp at max 80
  jb2.push(jpkt(2, 160));
  assert.equal(jb2.stats.targetDelayMs, 80);

  const clock3 = makeClock();
  const jb3 = new JitterBuffer({ targetMinMs: 10, targetMaxMs: 30, now: clock3.now });
  assert.equal(jb3.stats.targetDelayMs, 10);
  jb3.push(jpkt(1, 0));
  clock3.advance(100);
  jb3.push(jpkt(2, 160));
  assert.equal(jb3.stats.targetDelayMs, 30); // clamped to custom max
});

test('jitter: underrun and PLC counting', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ now: clock.now });
  assert.equal(jb.pull(), null); // nothing ever received: no underrun, no PLC
  assert.equal(jb.stats.underruns, 0);
  assert.equal(jb.stats.plcFrames, 0);

  jb.push(jpkt(1));
  assert.equal(jb.pull(), null); // not due yet, stream responsive
  assert.equal(jb.stats.underruns, 1);
  assert.equal(jb.stats.plcFrames, 0); // stream not started yet

  clock.set(1000);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.equal(jb.pull(), null); // empty after start: underrun + PLC
  assert.equal(jb.stats.underruns, 2);
  assert.equal(jb.stats.plcFrames, 1);
  assert.equal(jb.pull(), null);
  assert.equal(jb.stats.underruns, 3);
  assert.equal(jb.stats.plcFrames, 2);
});

test('jitter: excess depth drains immediately (bridge resync path)', () => {
  const clock = makeClock();
  const jb = new JitterBuffer({ capacity: 12, now: clock.now });
  for (let s = 1; s <= 11; s += 1) jb.push(jpkt(s));
  // t=0: no deadline has passed, but depth 11 exceeds the ~2-4 packet
  // adaptive target depth, so pulls must make progress (no infinite loop
  // for a caller doing `while (depth > 10) pull()`).
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.deepEqual([...(jb.pull() as Buffer)], [2]);
});

// ------------------------------------------------------------------ mixer ---

function sineFrame(freq: number, amp: number, phaseStart = 0): Int16Array {
  const out = new Int16Array(960);
  for (let i = 0; i < 960; i += 1) {
    out[i] = Math.round(amp * Math.sin(2 * Math.PI * freq * ((phaseStart + i) / 48000)));
  }
  return out;
}

test('mixer: two speakers sum below the limiter knee', () => {
  const mixer = new AudioMixer();
  mixer.push('alice', new Int16Array(960).fill(10000));
  mixer.push('bob', new Int16Array(960).fill(5000));
  const out = mixer.pull();
  assert.ok([...out].every((v) => v === 13500)); // (10000+5000)*0.9, linear region
  assert.deepEqual([...mixer.activeSpeakers()].sort(), ['alice', 'bob']);
});

test('mixer: soft limiter bounds output at ceiling*32767, sign preserved, stats move', () => {
  const bound = Math.ceil(0.85 * 32767);
  const mixer = new AudioMixer({ gain: 1 });
  mixer.push('a', new Int16Array(960).fill(30000));
  mixer.push('b', new Int16Array(960).fill(30000));
  const out = mixer.pull();
  assert.ok([...out].every((v) => v >= 0 && v <= bound), `max ${Math.max(...out)}`);
  assert.ok(Math.max(...out) > 27000, 'limiter saturates near the ceiling, not near zero');

  const stats = mixer.getStats();
  assert.equal(stats.clippedSamples, 960); // 60000 pre-limiter > 0.98 FS
  assert.equal(stats.clippedFrames, 1);
  assert.ok(stats.peak > 0.8 && stats.peak <= bound / 32767, `peak ${stats.peak}`);
  assert.ok(Math.abs(stats.rms - stats.peak) < 1e-9); // constant output
  assert.ok(stats.limiterGainReductionDbAvg > 5, `GR ${stats.limiterGainReductionDbAvg}`);

  const neg = new AudioMixer({ gain: 1 });
  neg.push('a', new Int16Array(960).fill(-30000));
  neg.push('b', new Int16Array(960).fill(-30000));
  const outNeg = neg.pull();
  assert.ok([...outNeg].every((v) => v <= 0 && v >= -bound), `min ${Math.min(...outNeg)}`);
});

test('mixer: limiter disabled restores legacy hard clip', () => {
  const mixer = new AudioMixer({ gain: 1, limiter: false, agc: false });
  mixer.push('a', new Int16Array(960).fill(30000));
  mixer.push('b', new Int16Array(960).fill(30000));
  assert.ok([...mixer.pull()].every((v) => v === 32767));
});

test('mixer: peak/RMS stats for a known sine; resetStats zeroes accumulators', () => {
  const mixer = new AudioMixer({ gain: 1, agc: false });
  mixer.push('a', sineFrame(440, 16384));
  mixer.pull();
  const stats = mixer.getStats();
  assert.ok(Math.abs(stats.peak - 0.5) < 0.02, `peak ${stats.peak}`);
  assert.ok(Math.abs(stats.rms - 16384 / Math.SQRT2 / 32767) < 0.02, `rms ${stats.rms}`);
  assert.equal(stats.clippedSamples, 0);
  assert.equal(stats.clippedFrames, 0);

  mixer.resetStats();
  const cleared = mixer.getStats();
  assert.equal(cleared.peak, 0);
  assert.equal(cleared.rms, 0);
  assert.equal(cleared.clippedSamples, 0);
  assert.equal(cleared.clippedFrames, 0);
  assert.equal(cleared.limiterGainReductionDbAvg, 0);
});

test('mixer AGC: quiet input (-30 dBFS RMS) gains up toward -20 dBFS over ~1 s', () => {
  const mixer = new AudioMixer(); // defaults: gain 0.9, AGC on
  // Sine with RMS = 32767 * 10^(-30/20) / 0.9 (undo the 0.9 mixer gain):
  // post-mixer-gain RMS is -30 dBFS, desired AGC is +10 dB.
  const amp = (32767 * Math.pow(10, -30 / 20) * Math.SQRT2) / 0.9;
  const full = makeSine(960 * 60, 440, 48000, Math.round(amp));
  let firstRms = 0;
  let lastRms = 0;
  for (let f = 0; f < 50; f += 1) {
    mixer.push('a', full.subarray(f * 960, (f + 1) * 960));
    const out = mixer.pull();
    if (f === 0) firstRms = rmsOf(out);
    if (f === 49) lastRms = rmsOf(out);
  }
  const gainDb = mixer.getStats().agcGainDb;
  assert.ok(gainDb > 5, `agcGainDb ${gainDb} after 1 s of quiet signal`);
  assert.ok(lastRms > firstRms * 2, `rms ${firstRms.toFixed(0)} -> ${lastRms.toFixed(0)}`);
  const lastDbFs = 20 * Math.log10(lastRms / 32767);
  assert.ok(lastDbFs > -24, `final RMS ${lastDbFs.toFixed(1)} dBFS approaches -20`);
});

test('mixer AGC: loud input reduces gain gently (not slammed), then adapts', () => {
  const mixer = new AudioMixer({ gain: 1 });
  // Sine RMS at -8 dBFS: 13030, amplitude *sqrt(2).
  const amp = Math.round(32767 * Math.pow(10, -8 / 20) * Math.SQRT2);
  const full = makeSine(960 * 60, 440, 48000, amp);
  for (let f = 0; f < 10; f += 1) {
    mixer.push('a', full.subarray(f * 960, (f + 1) * 960));
    mixer.pull();
  }
  const earlyDb = mixer.getStats().agcGainDb;
  assert.ok(earlyDb < -1 && earlyDb > -4.5, `after ~200 ms agcGainDb ${earlyDb}`);
  for (let f = 10; f < 50; f += 1) {
    mixer.push('a', full.subarray(f * 960, (f + 1) * 960));
    mixer.pull();
  }
  assert.ok(mixer.getStats().agcGainDb < -8, `after 1 s agcGainDb ${mixer.getStats().agcGainDb}`);
});

test('mixer AGC: freezes during silence; silence in gives silence out', () => {
  const mixer = new AudioMixer({ gain: 1 });
  const amp = Math.round(32767 * Math.pow(10, -30 / 20) * Math.SQRT2);
  const full = makeSine(960 * 20, 440, 48000, amp);
  for (let f = 0; f < 15; f += 1) {
    mixer.push('a', full.subarray(f * 960, (f + 1) * 960));
    mixer.pull();
  }
  const adaptedDb = mixer.getStats().agcGainDb;
  assert.ok(adaptedDb > 1, `adapted gain ${adaptedDb} dB`);

  for (let f = 0; f < 20; f += 1) {
    mixer.push('a', new Int16Array(960));
    const out = mixer.pull();
    assert.ok([...out].every((v) => v === 0));
  }
  assert.equal(mixer.getStats().agcGainDb, adaptedDb); // frozen, no pumping on gaps
  assert.deepEqual(mixer.activeSpeakers(), []);
});

test('mixer AGC: signal already at target RMS stays near unity gain', () => {
  const mixer = new AudioMixer({ gain: 1 });
  const amp = Math.round(32767 * Math.pow(10, -20 / 20) * Math.SQRT2); // RMS -20 dBFS
  const full = makeSine(960 * 30, 440, 48000, amp);
  for (let f = 0; f < 25; f += 1) {
    mixer.push('a', full.subarray(f * 960, (f + 1) * 960));
    mixer.pull();
  }
  assert.ok(Math.abs(mixer.getStats().agcGainDb) < 1.5, `gain ${mixer.getStats().agcGainDb} dB`);
});

// ------------------------------------------------------------------- DTMF ---

test('dtmf PCM: frame counts and sizes at 8000/16000/48000, tone+gap shape', () => {
  for (const rate of [8000, 16000, 48000]) {
    const frames = generateDtmfPcmFrames('5', rate);
    assert.equal(frames.length, 8, `rate ${rate}`); // 100 ms tone + 60 ms gap
    const perFrame = Math.round(rate * 0.02);
    for (const f of frames) assert.equal(f.length, perFrame, `rate ${rate}`);
    for (const f of frames.slice(0, 5)) {
      assert.ok(rmsOf(f) > 1000, `tone rms at ${rate}: ${rmsOf(f)}`);
    }
    for (const f of frames.slice(5)) {
      assert.ok([...f].every((v) => v === 0), `gap silence at ${rate}`);
    }
    const tone = concat(frames.slice(0, 5));
    let peak = 0;
    for (const v of tone) peak = Math.max(peak, Math.abs(v));
    assert.ok(peak <= 0.3 * 32767 + 2, `peak ${peak} at ${rate} (0.3 FS bound)`);
    assert.ok(peak > 4000, `peak ${peak} at ${rate}`);
  }
  assert.equal(generateDtmfPcmFrames('1', 48000, 20, 20).length, 2);
  assert.equal(generateDtmfPcmFrames('1', 48000, 100, 0).length, 5);
  assert.deepEqual(generateDtmfPcmFrames('E', 8000), []);
  assert.deepEqual(generateDtmfPcmFrames('1', 0), []);
});

test('dtmf PCM: Goertzel energy at digit frequencies dominates off-frequencies >10x', () => {
  const frames = generateDtmfPcmFrames('5', 48000); // 770 + 1336 Hz
  const tone = concat(frames.slice(0, 5));
  const pRow = goertzelPower(tone, 48000, 770);
  const pCol = goertzelPower(tone, 48000, 1336);
  for (const off of [697, 852, 941, 1209, 1477, 1633]) {
    const pOff = goertzelPower(tone, 48000, off);
    assert.ok(pRow / Math.max(pOff, 1e-12) > 10, `770 vs ${off}: ratio ${pRow / Math.max(pOff, 1e-12)}`);
    assert.ok(pCol / Math.max(pOff, 1e-12) > 10, `1336 vs ${off}: ratio ${pCol / Math.max(pOff, 1e-12)}`);
  }

  const seq = generateDtmfPcmSequence('12', 8000); // 8 frames per digit
  assert.equal(seq.length, 16);
  const digit2Tone = concat(seq.slice(8, 13)); // '2' = 697 + 1336
  const p2Row = goertzelPower(digit2Tone, 8000, 697);
  const p2Col = goertzelPower(digit2Tone, 8000, 1336);
  const p2Off = goertzelPower(digit2Tone, 8000, 770);
  assert.ok(p2Row / Math.max(p2Off, 1e-12) > 10);
  assert.ok(p2Col / Math.max(p2Off, 1e-12) > 10);
  assert.equal(generateDtmfPcmSequence('1E2', 8000).length, 16); // invalid skipped
});
