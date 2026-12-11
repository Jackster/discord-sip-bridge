/**
 * Opus codec wrapper (48 kHz, 20 ms frames) — Discord side.
 *
 * Backend selection (M8 benchmark, docs/OPUS-BENCHMARK.md):
 *  1. `libopus-wasm` (WASM, pure files, zero install scripts, 0 audit vulns) —
 *     within ~3% of native decode / ~14% encode at matched bitrate.
 *  2. `@discordjs/opus` (native) — fallback when the WASM backend cannot init.
 *     In the production manifest it is an *optional* dependency, so the
 *     default Wispbyte install never runs its node-pre-gyp/tar install chain.
 * Override with OPUS_BACKEND=wasm|native.
 *
 * Bitrate is pinned explicitly on BOTH backends (defaults differ: native
 * 120 kbps vs WASM 64 kbps — an unpinned swap would silently change quality).
 * Complexity (0–10, libopus OPUS_SET_COMPLEXITY=4010) is applied best-effort.
 *
 * Construction is async (WASM init); encode/decode stay synchronous.
 * M9: decoders are created PER SPEAKER via createDecoder() — a single shared
 * Opus decoder corrupts interleaved streams from multiple speakers (decoder
 * state is stream-specific; measured SNR collapse to ~2 dB when shared).
 */

export type OpusBackendName = 'wasm' | 'native';

interface CodecImpl {
  encode(buffer: Buffer): Buffer;
  decode(buffer: Buffer): Buffer;
  setBitrate?(bitrate: number): void;
  applyEncoderCTL?(ctl: number, value: number): void;
  free?(): void;
}

/** libopus OPUS_SET_COMPLEXITY request code (see libopus-wasm EncoderCtl). */
const OPUS_SET_COMPLEXITY = 4010;

const DEFAULT_BITRATE = 64000;

function applySettings(impl: CodecImpl, bitrate: number, complexity?: number): void {
  try {
    impl.setBitrate?.(bitrate);
  } catch {
    /* best-effort */
  }
  if (complexity !== undefined) {
    try {
      impl.applyEncoderCTL?.(OPUS_SET_COMPLEXITY, complexity);
    } catch {
      /* best-effort: complexity is an optimisation knob, not correctness */
    }
  }
}

async function buildWasmPair(
  sampleRate: number,
  channels: number,
  bitrate: number,
  complexity?: number,
): Promise<{ enc: CodecImpl; dec: CodecImpl }> {
  // ESM-only package. NOTE: tsc (module=commonjs) rewrites a literal
  // `import(spec)` into a require() helper, which cannot load ESM-only
  // exports ("import" condition). A Function-constructed import performs a
  // genuine dynamic import (verified in compiled deploy output).
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
  ) => Promise<unknown>;
  const mod = (await dynamicImport('libopus-wasm/discordjs')) as {
    OpusEncoder: {
      create(rate: number, channels: number): Promise<CodecImpl>;
    };
  };
  const enc = await mod.OpusEncoder.create(sampleRate, channels);
  applySettings(enc, bitrate, complexity);
  const dec = await mod.OpusEncoder.create(sampleRate, channels);
  return { enc, dec };
}

function buildNativePair(
  sampleRate: number,
  channels: number,
  bitrate: number,
  complexity?: number,
): { enc: CodecImpl; dec: CodecImpl } {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const opus = require('@discordjs/opus') as {
    OpusEncoder: new (sampleRate: number, channels: number) => CodecImpl & { setBitrate(b: number): void };
  };
  const enc = new opus.OpusEncoder(sampleRate, channels);
  applySettings(enc, bitrate, complexity);
  const dec = new opus.OpusEncoder(sampleRate, channels);
  return { enc, dec };
}

async function buildPairForced(
  backend: OpusBackendName,
  sampleRate: number,
  channels: number,
  bitrate: number,
  complexity?: number,
): Promise<{ enc: CodecImpl; dec: CodecImpl }> {
  return backend === 'wasm'
    ? buildWasmPair(sampleRate, channels, bitrate, complexity)
    : buildNativePair(sampleRate, channels, bitrate, complexity);
}

async function buildPair(
  sampleRate: number,
  channels: number,
  bitrate: number,
  complexity?: number,
): Promise<{ enc: CodecImpl; dec: CodecImpl; backend: OpusBackendName }> {
  const want = (process.env.OPUS_BACKEND ?? '').toLowerCase();
  const order: OpusBackendName[] = want === 'native' ? ['native', 'wasm'] : ['wasm', 'native'];
  const errors: string[] = [];
  for (const backend of order) {
    try {
      const pair = await buildPairForced(backend, sampleRate, channels, bitrate, complexity);
      return { ...pair, backend };
    } catch (err) {
      errors.push(`${backend}: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  throw new Error(`No Opus backend available (${errors.join('; ')})`);
}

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
  static async create(
    sampleRate = 48000,
    channels = 2,
    bitrate = DEFAULT_BITRATE,
    complexity?: number,
  ): Promise<OpusCodec> {
    const { enc, dec, backend } = await buildPair(sampleRate, channels, bitrate, complexity);
    return new OpusCodec(enc, dec, backend);
  }

  /** PCM16 (sampleRate, channels) -> one Opus packet. */
  encodeStereoPcm48(pcm: Buffer): Buffer {
    return this.encoder.encode(pcm);
  }

  /** One Opus packet -> PCM16 buffer at the configured rate/channels. */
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

/**
 * Independent, stateful Opus decoder for ONE speaker's stream (M9 B1).
 * Opus decoder state (PLC, postfilter, entropy) is per-stream: sharing one
 * decoder across interleaved speakers destroys intelligibility (measured
 * SNR ~2 dB shared vs ~123 dB separate). Create one per Discord user,
 * dispose on stream end / bridge stop.
 */
export class OpusDecoderInstance {
  readonly backend: OpusBackendName;
  private impl: CodecImpl | null;

  private constructor(impl: CodecImpl, backend: OpusBackendName) {
    this.impl = impl;
    this.backend = backend;
  }

  static async create(sampleRate = 48000, channels = 2): Promise<OpusDecoderInstance> {
    const { dec, backend } = await buildPair(sampleRate, channels, DEFAULT_BITRATE);
    return new OpusDecoderInstance(dec, backend);
  }

  /** One Opus packet -> PCM16 buffer (configured rate/channels). Never throws on malformed input shape beyond decoder errors (caller catches). */
  decodeToStereoPcm48(packet: Buffer): Buffer {
    if (!this.impl) throw new Error('OpusDecoderInstance already disposed');
    return this.impl.decode(packet);
  }

  dispose(): void {
    try {
      this.impl?.free?.();
    } catch {
      /* ignore */
    }
    this.impl = null;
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
  const otherBackend: OpusBackendName = used === 'wasm' ? 'native' : 'wasm';
  try {
    const other = await buildPairForced(otherBackend, 48000, 2, DEFAULT_BITRATE);
    const p = other.enc.encode(silence);
    try {
      other.enc.free?.();
      other.dec.free?.();
    } catch {
      /* ignore */
    }
    notes.push(`${otherBackend} fallback also loads (${p.length}B silence frame)`);
  } catch (err) {
    notes.push(`${otherBackend} fallback unavailable (${(err as Error).message.split('\n')[0]})`);
  }
  return { ok: true, backend: used, detail: `${used} backend ok; ${notes.join('; ')}` };
}
