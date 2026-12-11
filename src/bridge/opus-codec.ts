/**
 * Opus codec wrapper (48 kHz stereo, 20 ms frames).
 *
 * Backend selection (M8 benchmark, docs/OPUS-BENCHMARK.md):
 *  1. `libopus-wasm` (WASM, pure files, zero install scripts, 0 audit vulns) —
 *     within ~3% of native decode / ~14% encode at matched bitrate.
 *  2. `@discordjs/opus` (native) — fallback when the WASM backend cannot init.
 *     In the production manifest it is an *optional* dependency, so the
 *     default Wispbyte install (`--omit=optional`) never runs its
 *     node-pre-gyp/tar install chain. Full dev installs still get it.
 * Override with OPUS_BACKEND=wasm|native.
 *
 * Bitrate is pinned explicitly on BOTH backends (64 kbps): the native default
 * is 120 kbps and the WASM default is 64 kbps, so an unpinned swap would
 * silently change outgoing audio quality.
 *
 * Construction is async (WASM init); encode/decode stay synchronous.
 */

export type OpusBackendName = 'wasm' | 'native';

interface CodecImpl {
  encode(buffer: Buffer): Buffer;
  decode(buffer: Buffer): Buffer;
  setBitrate?(bitrate: number): void;
  free?(): void;
}

const DEFAULT_BITRATE = 64000;

export class OpusCodec {
  readonly backend: OpusBackendName;
  private readonly encoder: CodecImpl;
  private readonly decoder: CodecImpl;

  private constructor(encoder: CodecImpl, decoder: CodecImpl, backend: OpusBackendName) {
    this.encoder = encoder;
    this.decoder = decoder;
    this.backend = backend;
  }

  /** Preferred-backend factory (see header). Throws only if no backend works. */
  static async create(sampleRate = 48000, channels = 2, bitrate = DEFAULT_BITRATE): Promise<OpusCodec> {
    const want = (process.env.OPUS_BACKEND ?? '').toLowerCase();
    const errors: string[] = [];
    if (want !== 'native') {
      try {
        return await OpusCodec.createWasm(sampleRate, channels, bitrate);
      } catch (err) {
        errors.push(`wasm: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    if (want !== 'wasm') {
      try {
        return OpusCodec.createNative(sampleRate, channels, bitrate);
      } catch (err) {
        errors.push(`native: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    throw new Error(`No Opus backend available (${errors.join('; ')})`);
  }

  static async createWasm(sampleRate = 48000, channels = 2, bitrate = DEFAULT_BITRATE): Promise<OpusCodec> {
    // ESM-only package. NOTE: tsc (module=commonjs) rewrites a literal
    // `import(spec)` into a require() helper, which cannot load ESM-only
    // exports ("import" condition) — verified in the compiled deploy test.
    // A Function-constructed import performs a genuine dynamic import.
    const dynamicImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<unknown>;
    const mod = (await dynamicImport('libopus-wasm/discordjs')) as {
      OpusEncoder: {
        create(rate: number, channels: number): Promise<CodecImpl>;
      };
    };
    const encoder = await mod.OpusEncoder.create(sampleRate, channels);
    encoder.setBitrate?.(bitrate);
    const decoder = await mod.OpusEncoder.create(sampleRate, channels);
    decoder.setBitrate?.(bitrate);
    return new OpusCodec(encoder, decoder, 'wasm');
  }

  static createNative(sampleRate = 48000, channels = 2, bitrate = DEFAULT_BITRATE): OpusCodec {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const opus = require('@discordjs/opus') as {
      OpusEncoder: new (sampleRate: number, channels: number) => CodecImpl & { setBitrate(b: number): void };
    };
    const encoder = new opus.OpusEncoder(sampleRate, channels);
    encoder.setBitrate(bitrate);
    const decoder = new opus.OpusEncoder(sampleRate, channels);
    decoder.setBitrate(bitrate);
    return new OpusCodec(encoder, decoder, 'native');
  }

  /** PCM16 stereo 48kHz (960 samples/channel = 3840 bytes for 20ms) -> one Opus packet. */
  encodeStereoPcm48(pcm: Buffer): Buffer {
    return this.encoder.encode(pcm);
  }

  /** One Opus packet -> PCM16 stereo 48kHz buffer. */
  decodeToStereoPcm48(packet: Buffer): Buffer {
    return this.decoder.decode(packet);
  }

  /** Release WASM/native handles (best-effort; called on bridge teardown). */
  dispose(): void {
    try {
      this.encoder.free?.();
    } catch {
      /* ignore */
    }
    try {
      this.decoder.free?.();
    } catch {
      /* ignore */
    }
  }
}

export interface OpusProbeResult {
  ok: boolean;
  backend: OpusBackendName | null;
  detail: string;
}

/**
 * Probe used by diagnostics: exercises preferred backend (respecting
 * OPUS_BACKEND) and reports fallback availability. Never throws.
 */
export async function probeOpus(): Promise<OpusProbeResult> {
  const silence = Buffer.alloc(960 * 2 * 2);
  const notes: string[] = [];
  let preferred: OpusCodec | null = null;
  try {
    preferred = await OpusCodec.create(48000, 2);
    const packet = preferred.encodeStereoPcm48(silence);
    const back = preferred.decodeToStereoPcm48(packet);
    if (packet.length === 0 || back.length !== silence.length) {
      notes.push(`${preferred.backend} round-trip length mismatch`);
      preferred.dispose();
      preferred = null;
    }
  } catch (err) {
    notes.push(`preferred backend failed: ${(err as Error).message.split('\n')[0]}`);
  }
  if (!preferred) {
    return { ok: false, backend: null, detail: `no working Opus backend (${notes.join('; ')})` };
  }
  const used = preferred.backend;
  preferred.dispose();
  // Report the OTHER backend's availability as fallback evidence (cheap).
  try {
    const other = used === 'wasm' ? OpusCodec.createNative(48000, 2) : await OpusCodec.createWasm(48000, 2);
    const p = other.encodeStereoPcm48(silence);
    other.dispose();
    notes.push(`${used === 'wasm' ? 'native' : 'wasm'} fallback also loads (${p.length}B silence frame)`);
  } catch (err) {
    notes.push(`${used === 'wasm' ? 'native' : 'wasm'} fallback unavailable (${(err as Error).message.split('\n')[0]})`);
  }
  return { ok: true, backend: used, detail: `${used} backend ok; ${notes.join('; ')}` };
}
