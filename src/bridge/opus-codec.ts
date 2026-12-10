/**
 * Thin wrapper around @discordjs/opus (native, prebuilt where available).
 * Note: @discordjs/opus 0.11 exposes a single OpusEncoder class with both
 * encode() and decode() methods (there is no separate OpusDecoder class) —
 * verified against the installed package typings. We keep two instances so
 * encoder and decoder state stay independent.
 * If the native module cannot load (e.g. a hosting image without build
 * tools), construction throws a clear error and `npm run diag` reports it —
 * see docs/ARCHITECTURE.md for the fallback discussion.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const opus = require('@discordjs/opus') as {
  OpusEncoder: new (sampleRate: number, channels: number) => {
    encode(buffer: Buffer): Buffer;
    decode(buffer: Buffer): Buffer;
  };
};

export class OpusCodec {
  private readonly encoder: InstanceType<typeof opus.OpusEncoder>;
  private readonly decoder: InstanceType<typeof opus.OpusEncoder>;

  constructor(sampleRate = 48000, channels = 2) {
    this.encoder = new opus.OpusEncoder(sampleRate, channels);
    this.decoder = new opus.OpusEncoder(sampleRate, channels);
  }

  /** PCM16 stereo 48kHz (960 samples/channel = 3840 bytes for 20ms) -> one Opus packet. */
  encodeStereoPcm48(pcm: Buffer): Buffer {
    return this.encoder.encode(pcm);
  }

  /** One Opus packet -> PCM16 stereo 48kHz buffer. */
  decodeToStereoPcm48(packet: Buffer): Buffer {
    return this.decoder.decode(packet);
  }
}

/** Probe used by diagnostics: true if the native Opus module loads and encodes silence. */
export function probeOpus(): { ok: boolean; detail: string } {
  try {
    const codec = new OpusCodec();
    const silence = Buffer.alloc(960 * 2 * 2);
    const out = codec.encodeStereoPcm48(silence);
    const back = codec.decodeToStereoPcm48(out);
    return { ok: out.length > 0 && back.length === silence.length, detail: `opus ok (silence frame ${out.length} bytes)` };
  } catch (err) {
    return { ok: false, detail: `opus unavailable: ${(err as Error).message.split('\n')[0]}` };
  }
}
