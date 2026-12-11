#!/usr/bin/env node
/**
 * M9 Phase A baseline measurements (dev-only, not shipped in the deploy ZIP).
 * Measures three suspected quality defects in the CURRENT pipeline:
 *  1. Shared Opus decoder across speakers (interleaved streams corrupt decoder state)
 *  2. Linear/box-average resampler image & alias levels
 *  3. Byte-stream packet boundaries (PassThrough read() chunking)
 * Run: node scripts/quality-baseline.mjs
 */
import { OpusEncoder } from 'libopus-wasm/discordjs';

const SR = 48000;
const FRAME = 960; // 20ms mono samples

function sine(freq, n = FRAME, amp = 9000, phase = 0) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amp * Math.sin(phase + (2 * Math.PI * freq * i) / SR));
  return out;
}
const toStereo = (mono) => {
  const b = Buffer.alloc(mono.length * 4);
  for (let i = 0; i < mono.length; i++) { b.writeInt16LE(mono[i], i * 4); b.writeInt16LE(mono[i], i * 4 + 2); }
  return b;
};
const toMono = (stereoBuf) => {
  const n = stereoBuf.length / 4;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round((stereoBuf.readInt16LE(i * 4) + stereoBuf.readInt16LE(i * 4 + 2)) / 2);
  return out;
};
function snrDb(ref, got) {
  let sig = 0, err = 0;
  const n = Math.min(ref.length, got.length);
  for (let i = 0; i < n; i++) { sig += ref[i] * ref[i]; const e = ref[i] - got[i]; err += e * e; }
  return 10 * Math.log10(sig / Math.max(1, err));
}
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));

// --- 1. Shared vs separate Opus decoders, interleaved speakers ----------------
const encA = await OpusEncoder.create(SR, 2); encA.setBitrate(64000);
const encB = await OpusEncoder.create(SR, 2); encB.setBitrate(64000);
const packetsA = [], packetsB = [];
{
  let ph = 0;
  for (let f = 0; f < 50; f++) { packetsA.push(encA.encode(toStereo(sine(440, FRAME, 9000, ph)))); ph += (2 * Math.PI * 440 * FRAME) / SR; }
  ph = 0;
  for (let f = 0; f < 50; f++) { packetsB.push(encB.encode(toStereo(sine(880, FRAME, 9000, ph)))); ph += (2 * Math.PI * 880 * FRAME) / SR; }
}
async function decodeStream(packets, decoder) {
  const out = [];
  for (const p of packets) out.push(toMono(decoder.decode(p)));
  return out;
}
const refA = await decodeStream(packetsA, await OpusEncoder.create(SR, 2));
const refB = await decodeStream(packetsB, await OpusEncoder.create(SR, 2));

// Shared single decoder, interleaved A,B,A,B...
const shared = await OpusEncoder.create(SR, 2);
const sharedA = [], sharedB = [];
for (let i = 0; i < 50; i++) {
  sharedA.push(toMono(shared.decode(packetsA[i])));
  sharedB.push(toMono(shared.decode(packetsB[i])));
}
// Separate decoders (the fix)
const decA = await OpusEncoder.create(SR, 2), decB = await OpusEncoder.create(SR, 2);
const sepA = [], sepB = [];
for (let i = 0; i < 50; i++) {
  sepA.push(toMono(decA.decode(packetsA[i])));
  sepB.push(toMono(decB.decode(packetsB[i])));
}
const cat = (arrs) => { const o = new Int16Array(arrs.reduce((s, a) => s + a.length, 0)); let o2 = 0; for (const a of arrs) { o.set(a, o2); o2 += a.length; } return o; };
console.log('=== 1. Shared vs per-speaker Opus decoders (interleaved 440Hz/880Hz) ===');
console.log(`shared decoder  speakerA SNR vs own-decoder reference: ${snrDb(cat(refA), cat(sharedA)).toFixed(1)} dB`);
console.log(`shared decoder  speakerB SNR vs own-decoder reference: ${snrDb(cat(refB), cat(sharedB)).toFixed(1)} dB`);
console.log(`separate decod. speakerA SNR vs own-decoder reference: ${snrDb(cat(refA), cat(sepA)).toFixed(1)} dB`);
console.log(`separate decod. speakerB SNR vs own-decoder reference: ${snrDb(cat(refB), cat(sepB)).toFixed(1)} dB`);

// --- 2. Resampler aliasing (current linear/box implementations, inlined) ------
function upsample8to48(input) { // current linear interpolation
  const out = new Int16Array(input.length * 6);
  for (let i = 0; i < input.length; i++) {
    const a = input[i], b = input[Math.min(i + 1, input.length - 1)];
    for (let j = 0; j < 6; j++) out[i * 6 + j] = Math.round(a + ((b - a) * j) / 6);
  }
  return out;
}
function downsample48to8(input) { // current box average
  const n = Math.floor(input.length / 6);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < 6; j++) s += input[i * 6 + j]; out[i] = Math.round(s / 6); }
  return out;
}
function goertzelEnergy(samples, rate, freq) {
  const k = (2 * Math.PI * freq) / rate;
  let re = 0, im = 0;
  for (let i = 0; i < samples.length; i++) { re += samples[i] * Math.cos(k * i); im -= samples[i] * Math.sin(k * i); }
  return (re * re + im * im) / (samples.length * samples.length);
}
console.log('=== 2. Resampler imaging/aliasing (current implementations) ===');
{ // upsample a 3400 Hz tone at 8k: images appear at 8000-3400=4600, 8000+3400, ...
  const src = new Int16Array(1600);
  for (let i = 0; i < src.length; i++) src[i] = Math.round(9000 * Math.sin((2 * Math.PI * 3400 * i) / 8000));
  const up = upsample8to48(src);
  const fund = goertzelEnergy(up, 48000, 3400);
  const img1 = goertzelEnergy(up, 48000, 8000 - 3400);
  const img2 = goertzelEnergy(up, 48000, 8000 + 3400);
  console.log(`8k->48k 3400Hz: image@4600Hz rejection ${(10 * Math.log10(fund / Math.max(img1, 1e-9))).toFixed(1)} dB, image@11400Hz rejection ${(10 * Math.log10(fund / Math.max(img2, 1e-9))).toFixed(1)} dB`);
}
{ // downsample 6500 Hz at 48k (above 8k Nyquist): must be rejected, not aliased to 1500 Hz
  const src = new Int16Array(9600);
  for (let i = 0; i < src.length; i++) src[i] = Math.round(9000 * Math.sin((2 * Math.PI * 6500 * i) / 48000));
  const dn = downsample48to8(src);
  const alias = goertzelEnergy(dn, 8000, 8000 - 6500);
  const total = rms(dn) ** 2 / 2;
  console.log(`48k->8k 6500Hz: aliased@1500Hz level ${(10 * Math.log10(Math.max(alias, 1e-12) / Math.max(total, 1e-9))).toFixed(1)} dBFS rel. output power (want <<0)`);
}
{ // passband attenuation at 3400 Hz (box avg droop)
  const src = new Int16Array(9600);
  for (let i = 0; i < src.length; i++) src[i] = Math.round(9000 * Math.sin((2 * Math.PI * 3400 * i) / 48000));
  const dn = downsample48to8(src);
  const e = goertzelEnergy(dn, 8000, 3400);
  console.log(`48k->8k 3400Hz passband: amplitude ratio ${(4 * e) ** 0.5 / 9000 > 0 ? Math.sqrt(4 * e) / 9000 : 0}`.replace('amplitude ratio', 'amplitude ratio (1.0 = flat)'));
}

// --- 3. Byte-stream packet boundaries -----------------------------------------
console.log('=== 3. PassThrough (byte mode) read() chunking ===');
{
  const { PassThrough } = await import('node:stream');
  const pt = new PassThrough();
  const sizes = [150, 42, 300, 88, 150];
  for (const s of sizes) pt.write(Buffer.alloc(s, 7));
  const chunks = [];
  let c;
  while ((c = pt.read()) !== null) chunks.push(c.length);
  console.log(`wrote packets ${JSON.stringify(sizes)} -> read() chunks ${JSON.stringify(chunks)} (merged/split = boundary loss)`);
}
console.log('Baseline complete.');
