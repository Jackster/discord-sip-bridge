import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SILENCE_BYTE,
  decodeAlaw,
  decodeG711,
  decodeUlaw,
  encodeAlaw,
  encodeG711,
  encodeUlaw,
  generateSilenceG711,
  samplesPerFrame,
} from '../src/media/g711';
import { downsample48to8, resample, upsample8to48 } from '../src/media/resample';
import { AudioMixer } from '../src/media/mixer';
import { JitterBuffer } from '../src/media/jitter-buffer';
import { buildRtp, parseRtp, RtpStatsTracker } from '../src/media/rtp';
import {
  DTMF_FREQUENCIES,
  buildRfc2833Payload,
  dtmfDigitToEvent,
  generateDtmfFrames,
  generateDtmfSequence,
  isDtmfDigit,
  parseRfc2833Payload,
} from '../src/media/dtmf';
import { dialTone48, pcm16ToStereoBuffer, silenceFrame48, ukRingTone48 } from '../src/media/tones';

function rms(samples: Int16Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += (samples[i] as number) ** 2;
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Rough frequency estimate by counting positive-going zero crossings. */
function estimateFrequency(samples: Int16Array, sampleRate: number): number {
  let crossings = 0;
  for (let i = 1; i < samples.length; i += 1) {
    if ((samples[i - 1] as number) < 0 && (samples[i] as number) >= 0) crossings += 1;
  }
  return (crossings * sampleRate) / samples.length;
}

function makeSine(length: number, freq: number, sampleRate: number, amplitude = 12000): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate));
  }
  return out;
}

// ---------------------------------------------------------------- G.711 ---

test('g711: silence bytes and frame sizes', () => {
  assert.equal(SILENCE_BYTE.PCMU, 0xff);
  assert.equal(SILENCE_BYTE.PCMA, 0xd5);
  assert.equal(samplesPerFrame('PCMU'), 160);
  assert.equal(samplesPerFrame('PCMA'), 160);
  assert.equal(samplesPerFrame('PCMU', 10), 80);
  assert.equal(samplesPerFrame('PCMA', 30), 240);

  const ulawSilence = generateSilenceG711('PCMU');
  assert.equal(ulawSilence.length, 160);
  assert.ok(ulawSilence.every((b) => b === 0xff));
  const alawSilence = generateSilenceG711('PCMA', 80);
  assert.equal(alawSilence.length, 80);
  assert.ok(alawSilence.every((b) => b === 0xd5));
});

test('g711: known decode vectors', () => {
  // mu-law: 0xFF / 0x7F are +/- zero, 0x80 is max positive, 0x00 max negative.
  assert.deepEqual([...decodeUlaw(Buffer.from([0xff]))], [0]);
  assert.deepEqual([...decodeUlaw(Buffer.from([0x7f]))], [0]);
  assert.deepEqual([...decodeUlaw(Buffer.from([0x80]))], [32124]);
  assert.deepEqual([...decodeUlaw(Buffer.from([0x00]))], [-32124]);
  // A-law: 0xD5 is the smallest positive level, 0xAA / 0x2A are full scale.
  assert.deepEqual([...decodeAlaw(Buffer.from([0xd5]))], [8]);
  assert.deepEqual([...decodeAlaw(Buffer.from([0x55]))], [-8]);
  assert.deepEqual([...decodeAlaw(Buffer.from([0xaa]))], [32256]);
  assert.deepEqual([...decodeAlaw(Buffer.from([0x2a]))], [-32256]);

  // Codec dispatch agrees with the specific codecs.
  const buf = Buffer.from([0xff, 0x80, 0x00, 0xd5]);
  assert.deepEqual([...decodeG711(buf, 'PCMU')], [...decodeUlaw(buf)]);
  assert.deepEqual([...decodeG711(buf, 'PCMA')], [...decodeAlaw(buf)]);
});

test('g711: known encode vectors', () => {
  assert.deepEqual([...encodeUlaw(new Int16Array([0]))], [0xff]);
  assert.deepEqual([...encodeUlaw(new Int16Array([32124]))], [0x80]);
  assert.deepEqual([...encodeUlaw(new Int16Array([-32124]))], [0x00]);
  assert.deepEqual([...encodeUlaw(new Int16Array([32767]))], [0x80]);
  assert.deepEqual([...encodeUlaw(new Int16Array([-32768]))], [0x00]);

  assert.deepEqual([...encodeAlaw(new Int16Array([0]))], [0xd5]);
  assert.deepEqual([...encodeAlaw(new Int16Array([8]))], [0xd5]);
  assert.deepEqual([...encodeAlaw(new Int16Array([-8]))], [0x55]);
  assert.deepEqual([...encodeAlaw(new Int16Array([32256]))], [0xaa]);
  assert.deepEqual([...encodeAlaw(new Int16Array([-32256]))], [0x2a]);

  const samples = new Int16Array([0, 1000, -1000, 20000, -20000]);
  assert.deepEqual([...encodeG711(samples, 'PCMU')], [...encodeUlaw(samples)]);
  assert.deepEqual([...encodeG711(samples, 'PCMA')], [...encodeAlaw(samples)]);
});

test('g711: decode -> encode round-trip is stable for all 256 bytes', () => {
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

  const ulawDecoded = decodeUlaw(allBytes);
  const ulawEncoded = encodeUlaw(ulawDecoded);
  // PCM stability for every byte...
  assert.deepEqual([...decodeUlaw(ulawEncoded)], [...ulawDecoded]);
  // ...and byte stability except the negative-zero alias 0x7F, which
  // canonically encodes back as positive zero 0xFF.
  for (let i = 0; i < 256; i += 1) {
    if (i === 0x7f) assert.equal(ulawEncoded[i], 0xff);
    else assert.equal(ulawEncoded[i], i, `mu-law byte 0x${i.toString(16)}`);
  }

  const alawDecoded = decodeAlaw(allBytes);
  const alawEncoded = encodeAlaw(alawDecoded);
  assert.deepEqual([...decodeAlaw(alawEncoded)], [...alawDecoded]);
  assert.deepEqual([...alawEncoded], [...allBytes]);
});

test('g711: encode -> decode -> encode is stable across the full range', () => {
  const samples = new Int16Array(1025);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.round(-32768 + (i * 65535) / (samples.length - 1));
  }
  for (const codec of ['PCMU', 'PCMA'] as const) {
    const once = encodeG711(samples, codec);
    const twice = encodeG711(decodeG711(once, codec), codec);
    assert.deepEqual([...twice], [...once], codec);
  }
});

// ------------------------------------------------------------- Resample ---

test('resample: exact lengths for 8k <-> 48k helpers', () => {
  assert.equal(upsample8to48(new Int16Array(160)).length, 960);
  assert.equal(upsample8to48(new Int16Array(0)).length, 0);
  assert.equal(downsample48to8(new Int16Array(960)).length, 160);
  assert.equal(downsample48to8(new Int16Array(1000)).length, 166); // floor(1000/6)
  assert.equal(downsample48to8(new Int16Array(5)).length, 0);
});

test('resample: FIR downsample/upsample (windowed-sinc, not box average / linear)', () => {
  // A single output from a 6-sample ramp: the FIR kernel is centred on
  // input position 0, so this is a sinc-weighted average dominated by
  // the early samples (74), not the box average (150).
  const single = downsample48to8(new Int16Array([0, 60, 120, 180, 240, 300]));
  assert.equal(single.length, 1);
  assert.ok(Math.abs((single[0] as number) - 74) <= 30, `single ${single[0]}`);
  // Constant signal preserved in the interior; only the first output
  // shows the zero-extension edge transient.
  const constant = downsample48to8(new Int16Array(60).fill(-700));
  assert.ok(
    [...constant.subarray(1)].every((v) => Math.abs(v + 700) <= 60),
    `constant interior ${[...constant]}`,
  );

  // Bandlimited interpolation of a zero-extended 3-sample ramp: approx.
  // the linear values mid-ramp (with sinc ringing), decaying into the
  // zero extension at the tail instead of clamping to the last sample.
  const ramp = upsample8to48(new Int16Array([0, 600, 1200]));
  assert.equal(ramp.length, 18);
  assert.ok(Math.abs(ramp[0] as number) <= 60, `ramp[0] ${ramp[0]}`); // ringing around 0
  assert.ok(Math.abs((ramp[3] as number) - 143) <= 60, `ramp[3] ${ramp[3]}`); // ~halfway 0 -> 600
  assert.ok(Math.abs((ramp[6] as number) - 647) <= 60, `ramp[6] ${ramp[6]}`); // at sample 600
  assert.ok(Math.abs((ramp[17] as number) - 220) <= 60, `ramp[17] ${ramp[17]}`); // zero-extension tail
});

test('resample: sine frequency is preserved (roughly)', () => {
  const sine8k = makeSine(8000, 440, 8000);
  const up = upsample8to48(sine8k);
  assert.equal(up.length, 48000);
  const upFreq = estimateFrequency(up, 48000);
  assert.ok(Math.abs(upFreq - 440) < 10, `upsampled freq ${upFreq}`);

  const sine48k = makeSine(48000, 440, 48000);
  const down = downsample48to8(sine48k);
  assert.equal(down.length, 8000);
  const downFreq = estimateFrequency(down, 8000);
  assert.ok(Math.abs(downFreq - 440) < 10, `downsampled freq ${downFreq}`);
});

test('resample: generic linear resample', () => {
  const input = makeSine(160, 440, 8000);
  assert.equal(resample(input, 8000, 48000).length, 960);
  assert.equal(resample(new Int16Array(960), 48000, 8000).length, 160);

  const copy = resample(input, 8000, 8000);
  assert.deepEqual([...copy], [...input]);
  assert.notEqual(copy, input); // a copy, not an alias

  assert.equal(resample(new Int16Array(0), 8000, 48000).length, 0);
  assert.throws(() => resample(input, 0, 48000), RangeError);
  assert.throws(() => resample(input, 8000, -1), RangeError);
});

// ---------------------------------------------------------------- Mixer ---

test('mixer: silence-only returns 960 zeros and no active speakers', () => {
  const mixer = new AudioMixer();
  assert.equal(mixer.gain, 0.9);
  const out = mixer.pull();
  assert.equal(out.length, 960);
  assert.ok([...out].every((v) => v === 0));
  assert.deepEqual(mixer.activeSpeakers(), []);

  mixer.addInput('quiet');
  mixer.push('quiet', new Int16Array(960));
  assert.ok([...mixer.pull()].every((v) => v === 0));
  assert.deepEqual(mixer.activeSpeakers(), []);
});

test('mixer: sums two speakers with gain and reports active speakers', () => {
  const mixer = new AudioMixer();
  mixer.addInput('alice');
  mixer.addInput('bob');
  assert.equal(mixer.hasInput('alice'), true);
  assert.equal(mixer.hasInput('nobody'), false);

  mixer.push('alice', new Int16Array(960).fill(10000));
  mixer.push('bob', new Int16Array(960).fill(5000));
  const out = mixer.pull();
  assert.equal(out.length, 960);
  // (10000 + 5000) * 0.9 = 13500
  assert.ok([...out].every((v) => v === 13500));
  assert.deepEqual([...mixer.activeSpeakers()].sort(), ['alice', 'bob']);

  // Next pull: queues drained -> silence, nobody active.
  assert.ok([...mixer.pull()].every((v) => v === 0));
  assert.deepEqual(mixer.activeSpeakers(), []);
});

test('mixer: soft limiter bounds output at ceiling, no hard clip or wrap', () => {
  // Default ceiling 0.85: the tanh limiter saturates towards
  // 0.85*32767 = 27852 and never reaches the Int16 rails / flips sign.
  const bound = Math.ceil(0.85 * 32767);
  const mixer = new AudioMixer({ gain: 1 });
  mixer.push('a', new Int16Array(960).fill(30000));
  mixer.push('b', new Int16Array(960).fill(30000));
  const loud = mixer.pull();
  assert.ok([...loud].every((v) => v >= 0 && v <= bound), `max ${Math.max(...loud)}`);
  assert.ok(Math.max(...loud) > 27000);

  const neg = new AudioMixer({ gain: 1 });
  neg.push('a', new Int16Array(960).fill(-30000));
  neg.push('b', new Int16Array(960).fill(-30000));
  const loudNeg = neg.pull();
  assert.ok([...loudNeg].every((v) => v <= 0 && v >= -bound), `min ${Math.min(...loudNeg)}`);
  assert.ok(Math.min(...loudNeg) < -27000);
});

test('mixer: long pushes queue excess, short pushes pad at pull', () => {
  const mixer = new AudioMixer({ gain: 1 });
  const twoFrames = new Int16Array(1920);
  twoFrames.fill(1000, 0, 960);
  twoFrames.fill(-2000, 960);
  mixer.push('a', twoFrames);
  assert.ok([...mixer.pull()].every((v) => v === 1000));
  assert.ok([...mixer.pull()].every((v) => v === -2000));
  assert.ok([...mixer.pull()].every((v) => v === 0));

  const short = new AudioMixer({ gain: 1 });
  short.push('a', new Int16Array(480).fill(700));
  const out = short.pull();
  assert.equal(out.length, 960);
  assert.ok([...out.subarray(0, 480)].every((v) => v === 700));
  assert.ok([...out.subarray(480)].every((v) => v === 0));
  assert.deepEqual(short.activeSpeakers(), ['a']);
});

test('mixer: queues are bounded and droppedFrames is counted', () => {
  const mixer = new AudioMixer({ gain: 1 });
  for (let f = 0; f < 25; f += 1) {
    mixer.push('a', new Int16Array(960).fill(1000));
  }
  // Cap is 20 frames: 5 frames of the oldest data were dropped.
  assert.equal(mixer.droppedFrames, 5);
  assert.equal(mixer.queuedSamples('a'), 20 * 960);
  const out = mixer.pull();
  assert.ok([...out].every((v) => v === 1000));
  assert.equal(mixer.queuedSamples('a'), 19 * 960);

  mixer.removeInput('a');
  assert.equal(mixer.hasInput('a'), false);

  mixer.addInput('b');
  mixer.push('b', new Int16Array(960).fill(500));
  mixer.reset();
  assert.equal(mixer.droppedFrames, 0);
  assert.equal(mixer.queuedSamples('b'), 0);
  assert.deepEqual(mixer.activeSpeakers(), []);
});

// ---------------------------------------------------------- Jitter buffer ---

function pkt(seq: number): { sequenceNumber: number; timestamp: number; payload: Buffer } {
  return { sequenceNumber: seq, timestamp: seq * 160, payload: Buffer.from([seq & 0xff]) };
}

test('jitter buffer: reorders 2,1,3 into 1,2,3', () => {
  let now = 0;
  const jb = new JitterBuffer({ now: () => now });
  jb.push(pkt(2));
  jb.push(pkt(1));
  jb.push(pkt(3));
  assert.equal(jb.depth(), 3);
  now = 1000; // past the adaptive playout deadlines
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.deepEqual([...(jb.pull() as Buffer)], [2]);
  assert.deepEqual([...(jb.pull() as Buffer)], [3]);
  assert.equal(jb.pull(), null);
  assert.ok(jb.stats.reordered > 0);
  assert.equal(jb.stats.lost, 0);
});

test('jitter buffer: gap returns null, counts lost and resynchronises', () => {
  let now = 0;
  const jb = new JitterBuffer({ now: () => now });
  jb.push(pkt(10));
  jb.push(pkt(12)); // 11 missing
  now = 1000; // past the gap deadline
  assert.deepEqual([...(jb.pull() as Buffer)], [10]);
  assert.equal(jb.pull(), null); // gap at 11
  assert.equal(jb.stats.lost, 1);
  assert.deepEqual([...(jb.pull() as Buffer)], [12]);

  // A late arrival for the skipped sequence is dropped as a duplicate/late.
  jb.push(pkt(11));
  assert.equal(jb.depth(), 0);
  assert.ok(jb.stats.duplicates >= 1);
});

test('jitter buffer: 16-bit sequence wrap 65535 -> 0', () => {
  let now = 0;
  const jb = new JitterBuffer({ now: () => now });
  jb.push(pkt(65535));
  jb.push(pkt(0));
  jb.push(pkt(1));
  now = 1000;
  assert.deepEqual([...(jb.pull() as Buffer)], [0xff]);
  assert.deepEqual([...(jb.pull() as Buffer)], [0]);
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.equal(jb.stats.lost, 0);
});

test('jitter buffer: duplicates are dropped and counted', () => {
  let now = 0;
  const jb = new JitterBuffer({ now: () => now });
  jb.push(pkt(5));
  jb.push(pkt(5));
  assert.equal(jb.depth(), 1);
  assert.equal(jb.stats.duplicates, 1);
  assert.equal(jb.stats.received, 1);
  jb.push(pkt(6));
  now = 1000;
  assert.deepEqual([...(jb.pull() as Buffer)], [5]);
  jb.push(pkt(5)); // already delivered: late
  assert.equal(jb.stats.duplicates, 2);
  assert.deepEqual([...(jb.pull() as Buffer)], [6]);
});

test('jitter buffer: bounded by capacity, and reset clears state', () => {
  let now = 0;
  const jb = new JitterBuffer({ capacity: 3, now: () => now });
  for (let s = 1; s <= 6; s += 1) jb.push(pkt(s));
  assert.equal(jb.depth(), 3);
  now = 1000; // past the adaptive playout deadlines
  assert.deepEqual([...(jb.pull() as Buffer)], [1]);
  assert.deepEqual([...(jb.pull() as Buffer)], [2]);
  assert.deepEqual([...(jb.pull() as Buffer)], [3]);
  assert.equal(jb.pull(), null);

  jb.push(pkt(100));
  jb.reset();
  assert.equal(jb.depth(), 0);
  assert.deepEqual(
    { ...jb.stats },
    {
      received: 0,
      lost: 0,
      lostNetwork: 0,
      overflowDropped: 0,
      latePackets: 0,
      duplicates: 0,
      reordered: 0,
      underruns: 0,
      plcFrames: 0,
      targetDelayMs: 40,
      maxDepth: 0,
    },
  );
  // After reset the next packet establishes a fresh expectation.
  jb.push(pkt(42));
  now = 2000;
  assert.deepEqual([...(jb.pull() as Buffer)], [42]);
});

// ------------------------------------------------------------------- RTP ---

test('rtp: build/parse round-trip', () => {
  const payload = Buffer.from([1, 2, 3, 4, 160]);
  const wire = buildRtp({
    payloadType: 0,
    sequenceNumber: 1234,
    timestamp: 160000,
    ssrc: 0x12345678,
    marker: true,
    payload,
  });
  assert.equal(wire.length, 12 + payload.length);

  const parsed = parseRtp(wire);
  assert.ok(parsed);
  assert.equal(parsed.header.version, 2);
  assert.equal(parsed.header.marker, true);
  assert.equal(parsed.header.payloadType, 0);
  assert.equal(parsed.header.sequenceNumber, 1234);
  assert.equal(parsed.header.timestamp, 160000);
  assert.equal(parsed.header.ssrc, 0x12345678);
  assert.equal(parsed.header.csrcCount, 0);
  assert.equal(parsed.header.extension, false);
  assert.deepEqual([...parsed.payload], [...payload]);

  const unmarked = parseRtp(
    buildRtp({ payloadType: 8, sequenceNumber: 0, timestamp: 0, ssrc: 0, payload: Buffer.alloc(0) }),
  );
  assert.ok(unmarked);
  assert.equal(unmarked.header.marker, false);
  assert.equal(unmarked.header.payloadType, 8);
  assert.equal(unmarked.payload.length, 0);
});

test('rtp: rejects bad version and truncated packets', () => {
  const wire = buildRtp({
    payloadType: 0,
    sequenceNumber: 1,
    timestamp: 0,
    ssrc: 42,
    payload: Buffer.from([9]),
  });
  const badVersion = Buffer.from(wire);
  badVersion[0] = 0x00; // version 0
  assert.equal(parseRtp(badVersion), null);
  const v1 = Buffer.from(wire);
  v1[0] = 0x40; // version 1
  assert.equal(parseRtp(v1), null);

  assert.equal(parseRtp(Buffer.alloc(0)), null);
  assert.equal(parseRtp(Buffer.alloc(11)), null);
  assert.equal(parseRtp(wire.subarray(0, 8)), null);
});

test('rtp: parses CSRC list', () => {
  const header = Buffer.alloc(12 + 2 * 4);
  header[0] = 0x82; // V=2, CC=2
  header[1] = 0;
  header.writeUInt16BE(77, 2);
  header.writeUInt32BE(800, 4);
  header.writeUInt32BE(0xdeadbeef, 8);
  header.writeUInt32BE(111, 12);
  header.writeUInt32BE(222, 16);
  const wire = Buffer.concat([header, Buffer.from([7, 8, 9])]);

  const parsed = parseRtp(wire);
  assert.ok(parsed);
  assert.equal(parsed.header.csrcCount, 2);
  assert.equal(parsed.header.sequenceNumber, 77);
  assert.deepEqual([...parsed.payload], [7, 8, 9]);
});

test('rtp: parses extension header and rejects truncated extensions', () => {
  const ext = Buffer.alloc(4 + 2 * 4); // profile + length(2 words) + 8 data bytes
  ext.writeUInt16BE(0xbede, 0);
  ext.writeUInt16BE(2, 2);
  ext.fill(0xab, 4);
  const header = Buffer.alloc(12);
  header[0] = 0x90; // V=2, X=1
  header[1] = 8;
  header.writeUInt16BE(9, 2);
  const wire = Buffer.concat([header, ext, Buffer.from([5, 6])]);

  const parsed = parseRtp(wire);
  assert.ok(parsed);
  assert.equal(parsed.header.extension, true);
  assert.deepEqual([...parsed.payload], [5, 6]);

  const truncated = Buffer.concat([header, ext.subarray(0, 6), Buffer.from([5])]);
  assert.equal(parseRtp(truncated), null);
});

test('rtp stats: steady stream has no loss and ~zero jitter', () => {
  const tracker = new RtpStatsTracker();
  for (let i = 0; i < 10; i += 1) {
    tracker.update(100 + i, i * 160, i * 20);
  }
  const snap = tracker.snapshot();
  assert.equal(snap.packetsReceived, 10);
  assert.equal(snap.packetsLost, 0);
  assert.equal(snap.lossRate, 0);
  assert.ok(Math.abs(snap.jitterMs) < 1e-9, `jitter ${snap.jitterMs}`);
  assert.equal(snap.extendedMaxSeq, 109);
});

test('rtp stats: a skipped sequence counts as lost', () => {
  const tracker = new RtpStatsTracker();
  tracker.update(10, 0, 0);
  tracker.update(11, 160, 20);
  tracker.update(13, 480, 60);
  const snap = tracker.snapshot();
  assert.equal(snap.packetsReceived, 3);
  assert.equal(snap.packetsLost, 1);
  assert.ok(Math.abs(snap.lossRate - 0.25) < 1e-12);
  assert.equal(snap.extendedMaxSeq, 13);
});

test('rtp stats: interarrival jitter in ms (RFC 3550 A.8)', () => {
  const tracker = new RtpStatsTracker({ clockRate: 8000 });
  tracker.update(1, 0, 0);
  tracker.update(2, 160, 20); // perfect 20 ms spacing -> D = 0
  assert.ok(Math.abs(tracker.snapshot().jitterMs) < 1e-9);
  tracker.update(3, 320, 60); // 40 ms arrival gap vs 20 ms timestamp gap -> D = 20
  assert.ok(Math.abs(tracker.snapshot().jitterMs - 20 / 16) < 1e-9);
});

test('rtp stats: extended sequence wraps past 65535', () => {
  const tracker = new RtpStatsTracker();
  tracker.update(65534, 0, 0);
  tracker.update(65535, 160, 20);
  tracker.update(0, 320, 40);
  tracker.update(1, 480, 60);
  const snap = tracker.snapshot();
  assert.equal(snap.extendedMaxSeq, 65537);
  assert.equal(snap.packetsLost, 0);
  assert.equal(snap.packetsReceived, 4);
});

// ------------------------------------------------------------------ DTMF ---

test('dtmf: frequency table, digit checks and event codes', () => {
  assert.deepEqual(DTMF_FREQUENCIES['1'], [697, 1209]);
  assert.deepEqual(DTMF_FREQUENCIES['5'], [770, 1336]);
  assert.deepEqual(DTMF_FREQUENCIES['0'], [941, 1336]);
  assert.deepEqual(DTMF_FREQUENCIES['#'], [941, 1477]);
  assert.deepEqual(DTMF_FREQUENCIES.A, [697, 1633]);
  assert.deepEqual(DTMF_FREQUENCIES.D, [941, 1633]);
  assert.equal(Object.keys(DTMF_FREQUENCIES).length, 16);

  for (const ok of ['0', '9', '*', '#', 'A', 'D', 'b']) assert.equal(isDtmfDigit(ok), true, ok);
  for (const bad of ['E', 'x', '', '12', ' ']) assert.equal(isDtmfDigit(bad), false, bad);

  assert.equal(dtmfDigitToEvent('0'), 0);
  assert.equal(dtmfDigitToEvent('9'), 9);
  assert.equal(dtmfDigitToEvent('*'), 10);
  assert.equal(dtmfDigitToEvent('#'), 11);
  assert.equal(dtmfDigitToEvent('A'), 12);
  assert.equal(dtmfDigitToEvent('D'), 15);
  assert.equal(dtmfDigitToEvent('c'), 14);
  assert.equal(dtmfDigitToEvent('E'), -1);
});

test('dtmf: default frames are 100 ms tone + 60 ms gap = 8 frames', () => {
  const frames = generateDtmfFrames('1', 'PCMU');
  assert.equal(frames.length, 8);
  for (const f of frames) assert.equal(f.length, 160);
  // First 5 frames are tone (not all silence bytes), last 3 are silence.
  for (const f of frames.slice(0, 5)) {
    assert.ok(f.some((b) => b !== 0xff));
  }
  for (const f of frames.slice(5)) {
    assert.ok(f.every((b) => b === SILENCE_BYTE.PCMU));
  }

  const alawFrames = generateDtmfFrames('5', 'PCMA');
  assert.equal(alawFrames.length, 8);
  for (const f of alawFrames.slice(5)) {
    assert.ok(f.every((b) => b === SILENCE_BYTE.PCMA));
  }

  // Custom durations round up to whole 20 ms frames.
  assert.equal(generateDtmfFrames('1', 'PCMU', 20, 20).length, 2);
  assert.equal(generateDtmfFrames('1', 'PCMU', 100, 0).length, 5);
  assert.equal(generateDtmfFrames('1', 'PCMU', 0, 40).length, 2);

  // Tone frames decode to audible energy; PCMA silence decodes near zero.
  const decodedTone = decodeUlaw(frames[1] as Buffer);
  assert.ok(rms(decodedTone) > 1000, `tone rms ${rms(decodedTone)}`);
  const decodedSilence = decodeAlaw(alawFrames[7] as Buffer);
  assert.ok([...decodedSilence].every((v) => Math.abs(v) <= 8));

  assert.deepEqual(generateDtmfFrames('E', 'PCMU'), []);
});

test('dtmf: sequences concatenate per-digit frames and skip invalid digits', () => {
  assert.equal(generateDtmfSequence('12', 'PCMU').length, 16);
  assert.equal(generateDtmfSequence('1E2', 'PCMU').length, 16);
  assert.equal(generateDtmfSequence('', 'PCMA').length, 0);
  assert.equal(generateDtmfSequence('*#', 'PCMA').length, 16);
});

test('dtmf: RFC 2833 telephone-event build/parse round-trip', () => {
  const payload = buildRfc2833Payload(5, 160, false, 10);
  assert.deepEqual([...payload], [5, 10, 0, 160]);
  assert.deepEqual(parseRfc2833Payload(payload), {
    event: 5,
    end: false,
    duration: 160,
    volume: 10,
  });

  const endPayload = buildRfc2833Payload(11, 480, true);
  assert.deepEqual([...endPayload], [11, 0x80, 0x01, 0xe0]);
  assert.deepEqual(parseRfc2833Payload(endPayload), {
    event: 11,
    end: true,
    duration: 480,
    volume: 0,
  });

  // Volume is masked to 6 bits.
  assert.equal((buildRfc2833Payload(0, 0, false, 0xff)[1] as number) & 0x3f, 0x3f);

  assert.equal(parseRfc2833Payload(Buffer.alloc(3)), null);
  assert.equal(parseRfc2833Payload(Buffer.alloc(0)), null);
});

// ----------------------------------------------------------------- Tones ---

test('tones: silence frame, UK ring cycle and dial tone shapes', () => {
  const silence = silenceFrame48();
  assert.equal(silence.length, 960);
  assert.ok([...silence].every((v) => v === 0));
  // Each call returns a fresh array.
  silence[0] = 1234;
  assert.equal(silenceFrame48()[0], 0);

  const ring = ukRingTone48();
  assert.equal(ring.length, 288000); // 6 s at 48 kHz
  const firstHalfRms = rms(ring, 0, ring.length / 2);
  const secondHalfRms = rms(ring, ring.length / 2);
  assert.ok(firstHalfRms > 500, `ring first-half RMS ${firstHalfRms}`);
  assert.ok(secondHalfRms < 1, `ring second-half RMS ${secondHalfRms}`);
  // 2 s on / 4 s off exactly: everything from sample 96000 is silent.
  assert.ok(rms(ring, 96000) < 1);
  // Amplitude ~0.3 full scale summed: peaks stay well below clipping.
  let peak = 0;
  for (const v of ring) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 1000 && peak <= 0.35 * 32767, `ring peak ${peak}`);

  const dial = dialTone48();
  assert.equal(dial.length, 48000); // 1 s at 48 kHz
  assert.ok(rms(dial) > 500, `dial RMS ${rms(dial)}`);
  let dialPeak = 0;
  for (const v of dial) dialPeak = Math.max(dialPeak, Math.abs(v));
  assert.ok(dialPeak > 1000 && dialPeak <= 0.35 * 32767, `dial peak ${dialPeak}`);
});

test('tones: mono to stereo duplicates channels, little-endian', () => {
  const buf = pcm16ToStereoBuffer(new Int16Array([0, 1000, -1000, 32767, -32768]));
  assert.equal(buf.length, 5 * 4);
  const expected = [0, 1000, -1000, 32767, -32768];
  for (let i = 0; i < expected.length; i += 1) {
    assert.equal(buf.readInt16LE(i * 4), expected[i]);
    assert.equal(buf.readInt16LE(i * 4 + 2), expected[i]);
  }
  assert.equal(pcm16ToStereoBuffer(new Int16Array(0)).length, 0);
});
