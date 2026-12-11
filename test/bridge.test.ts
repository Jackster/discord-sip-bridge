import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { VoiceConnection } from '@discordjs/voice';
import { AudioBridge, InboundGain, SipAudioPort } from '../src/bridge/audio-bridge';
import { OpusCodec } from '../src/bridge/opus-codec';
import { CodecKind, decodeAlaw, encodeAlaw, SILENCE_BYTE } from '../src/media/g711';
import { buildRtp } from '../src/media/rtp';
import { Metrics } from '../src/core/metrics';
import { createLogger } from '../src/util/logger';

class FakeSip implements SipAudioPort {
  frames: Buffer[] = [];
  session() {
    return {
      codecName: 'PCMA' as const,
      payloadType: 8,
      telephoneEventPt: 101,
      sampleRate: 8000,
      rtpClockRate: 8000,
      channels: 1,
    };
  }
  sendEncodedFrame(payload: Buffer): void {
    this.frames.push(Buffer.from(payload));
  }
  async sendDtmf(): Promise<boolean> {
    return true;
  }
}

function fakeConnection() {
  const speaking = new EventEmitter();
  const streams = new Map<string, PassThrough>();
  const conn = {
    receiver: {
      speaking,
      subscribe: (userId: string) => {
        const s = new PassThrough();
        streams.set(userId, s);
        return s;
      },
    },
    subscribe: () => ({ unsubscribe: () => undefined }),
    on: () => conn,
  } as unknown as VoiceConnection;
  return { conn, speaking, streams };
}

function sinePcm16(samples: number, rate: number, freq: number, amp = 8000): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate));
  }
  return out;
}

function rms(samples: Int16Array): number {
  let sum = 0;
  for (const s of samples) sum += s * s;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('bridge: SIP RTP in, Discord Opus in -> G.711 frames out; mute silences Discord->SIP', async (t) => {
  const { conn, speaking, streams } = fakeConnection();
  const sip = new FakeSip();
  const metrics = new Metrics();
  let voiceLost = false;
  const bridge = new AudioBridge({
    connection: conn,
    sip,
    logger: createLogger('error', []),
    metrics,
    isIgnoredUser: () => false,
    onVoiceLost: () => {
      voiceLost = true;
    },
  });
  // Always stop the bridge (scheduler/player handles) even on assertion
  // failure — otherwise the test process hangs on exit and stalls the suite.
  t.after(async () => {
    await bridge.stop();
  });

  await bridge.startRinging(); // ringing mode: player attaches, tick starts
  await bridge.goLive();

  // SIP -> bridge: 10 frames of 440 Hz A-law RTP, in order.
  let seq = 1000;
  let ts = 0;
  const sipPcm = sinePcm16(160, 8000, 440);
  const sipFrame = encodeAlaw(sipPcm);
  for (let i = 0; i < 10; i++) {
    bridge.handleSipRtp(
      buildRtp({ payloadType: 8, sequenceNumber: seq++, timestamp: ts, ssrc: 42, payload: sipFrame }),
    );
    ts += 160;
  }

  // Discord -> bridge: user1 speaks a 440 Hz tone at 48 kHz stereo, Opus-encoded.
  speaking.emit('start', 'user1');
  const userStream = streams.get('user1');
  assert.ok(userStream, 'bridge subscribed to user1 stream');
  const opus = await OpusCodec.create(48000, 2);
  const mono48 = sinePcm16(960, 48000, 440);
  const stereo = Buffer.alloc(960 * 2 * 2);
  for (let i = 0; i < 960; i++) {
    stereo.writeInt16LE(mono48[i], i * 4);
    stereo.writeInt16LE(mono48[i], i * 4 + 2);
  }
  const packet = opus.encodeStereoPcm48(stereo);
  opus.dispose();
  for (let i = 0; i < 12; i++) userStream!.write(packet);

  // Poll instead of a fixed wait: decoder init + resampler priming + scheduler
  // cadence are load-dependent (the fixed 450ms wait flaked under parallel load).
  {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const tail = sip.frames.slice(-6);
      if (sip.frames.length >= 10 && tail.length >= 6 && tail.some((f) => rms(decodeAlaw(f)) > 200)) break;
      await wait(50);
    }
  }

  assert.ok(metrics.get('rtp.packetsReceived') >= 10, `rtp received counter=${metrics.get('rtp.packetsReceived')}`);
  assert.ok(sip.frames.length >= 10, `expected >=10 outbound G.711 frames, got ${sip.frames.length}`);
  for (const f of sip.frames.slice(-5)) assert.equal(f.length, 160, '20ms A-law frame is 160 bytes');

  // The Discord tone should now be present in the outbound G.711 frames (energy check).
  const lastFrames = sip.frames.slice(-6);
  const energies = lastFrames.map((f) => rms(decodeAlaw(f)));
  assert.ok(
    energies.some((e) => e > 200),
    `expected tone energy in outbound frames, energies=${energies.map((e) => Math.round(e)).join(',')}`,
  );

  // Muting the Discord side must produce pure A-law silence toward the SIP caller.
  bridge.mutedDiscord = true;
  sip.frames = [];
  {
    const deadline = Date.now() + 3000;
    while (sip.frames.length < 12 && Date.now() < deadline) await wait(50);
  }
  assert.ok(sip.frames.length >= 12);
  // Steady-state must be pure A-law silence. The first frame or two may carry
  // resampler filter tail from the pre-mute tone (group delay), which is
  // legitimate DSP behaviour, so assert on the settled tail.
  for (const f of sip.frames.slice(-5)) {
    assert.ok(f.every((b) => b === SILENCE_BYTE.PCMA), 'muted Discord feed must be A-law silence');
  }
  assert.equal(voiceLost, false);

  await bridge.stop();
});

test('inbound gain: consistently quiet caller audio is boosted toward −20 dBFS, silence does not pump', () => {
  const g = new InboundGain();
  const quiet = sinePcm16(160, 8000, 440, 300); // peaks ≈ −41 dBFS
  let last = quiet;
  for (let f = 0; f < 400; f++) last = g.process(quiet); // 8s of frames
  assert.ok(g.currentGainDb > 12, `expected substantial makeup gain, got ${g.currentGainDb.toFixed(1)} dB`);
  assert.ok(rms(last) > rms(quiet) * 3, `expected boosted output, in=${rms(quiet).toFixed(0)} out=${rms(last).toFixed(0)}`);
  const gainBeforeSilence = g.currentGainDb;
  const silenceOut = g.process(new Int16Array(160));
  assert.ok(silenceOut.every((s) => s === 0), 'silence stays silence');
  assert.ok(Math.abs(g.currentGainDb - gainBeforeSilence) < 0.01, 'gain frozen during silence');
  // Loud signal: gain must not go negative (never cuts, only boosts quiet).
  const loud = new InboundGain();
  const loudFrame = sinePcm16(160, 8000, 440, 20000);
  for (let f = 0; f < 50; f++) loud.process(loudFrame);
  assert.ok(loud.currentGainDb >= 0 && loud.currentGainDb < 1, `loud input stays near unity, got ${loud.currentGainDb}`);
  // Quiet-then-loud: peak cap prevents the wound-up gain from saturating a
  // loud transient (live-measured distortion cause at +16.4 dB).
  const g2 = new InboundGain();
  for (let f = 0; f < 400; f++) g2.process(quiet);
  assert.ok(g2.currentGainDb > 12, `precondition: gain wound up, got ${g2.currentGainDb.toFixed(1)}`);
  const loudOut = g2.process(sinePcm16(160, 8000, 440, 20000));
  const peakOut = Math.max(...Array.from(loudOut, (s) => Math.abs(s)));
  assert.ok(peakOut <= 0.98 * 32767, `loud transient must stay under FS after gain, peak=${peakOut}`);
  // And gain releases quickly toward the loud target instead of staying wound up.
  for (let f = 0; f < 30; f++) g2.process(loudFrame);
  assert.ok(g2.currentGainDb < 6, `gain should release fast on loud input, got ${g2.currentGainDb.toFixed(1)}`);
});

test('opus: wasm and native backends cross-decode each other', async () => {
  const mono48 = sinePcm16(960, 48000, 330);
  const stereo = Buffer.alloc(960 * 2 * 2);
  for (let i = 0; i < 960; i++) {
    stereo.writeInt16LE(mono48[i], i * 4);
    stereo.writeInt16LE(mono48[i], i * 4 + 2);
  }
  const savedBackend = process.env.OPUS_BACKEND;
  try {
    process.env.OPUS_BACKEND = 'wasm';
    const wasm = await OpusCodec.create(48000, 2);
    assert.equal(wasm.backend, 'wasm');
    const wasmPacket = wasm.encodeStereoPcm48(stereo);

    process.env.OPUS_BACKEND = 'native';
    let native: OpusCodec | null = null;
    try {
      native = await OpusCodec.create(48000, 2);
    } catch {
      native = null; // native is an optional dependency; absence is acceptable in minimal installs
    }
    if (native) {
      assert.equal(native.backend, 'native');
      const nativePacket = native.encodeStereoPcm48(stereo);
      // Cross-decode both directions; correct frame length + audible energy.
      const fromWasm = native.decodeToStereoPcm48(wasmPacket);
      const fromNative = wasm.decodeToStereoPcm48(nativePacket);
      assert.equal(fromWasm.length, stereo.length);
      assert.equal(fromNative.length, stereo.length);
      const energy = (buf: Buffer) => {
        let s = 0;
        for (let i = 0; i + 1 < buf.length; i += 2) { const v = buf.readInt16LE(i); s += v * v; }
        return Math.sqrt(s / (buf.length / 2));
      };
      assert.ok(energy(fromWasm) > 500, 'native decodes wasm packet with tone energy');
      assert.ok(energy(fromNative) > 500, 'wasm decodes native packet with tone energy');
      native.dispose();
    } else {
      // WASM-only install: at least verify self round-trip.
      const back = wasm.decodeToStereoPcm48(wasmPacket);
      assert.equal(back.length, stereo.length);
    }
    wasm.dispose();
  } finally {
    if (savedBackend === undefined) delete process.env.OPUS_BACKEND;
    else process.env.OPUS_BACKEND = savedBackend;
  }
});
