/**
 * Unified SIP audio codec abstraction (20 ms frames, mono PCM16 interface).
 *
 * Every codec converts between mono Int16 PCM at its own sample rate and
 * RTP payload packets:
 *
 *  | name  | PCM rate | RTP clock | wire ch | frame (20 ms)   | payload type* |
 *  | PCMA  | 8000     | 8000      | 1       | 160 spl / 160 B | caller-given  |
 *  | PCMU  | 8000     | 8000      | 1       | 160 spl / 160 B | caller-given  |
 *  | G722  | 16000    | 8000      | 1       | 320 spl / 160 B | caller-given (static 9) |
 *  | OPUS  | 48000    | 48000     | 1|2     | 960 spl/ch      | caller-given (dyn.)     |
 *
 * *`payloadType` is stored verbatim from `createSipCodec(name, payloadType)`;
 * negotiation (SDP) decides the value, this layer never invents one.
 *
 * Behavioural contract (see also the interface docstrings):
 *  - `encode()` takes mono PCM at `sampleRate`. Input is chunked into 20 ms
 *    frames; a trailing partial frame is zero-padded so every call yields a
 *    whole number of packets (exactly one for the usual 20 ms call). Empty
 *    input yields no packets. (The low-level G722Encoder/G722Decoder buffer
 *    partial frames instead — this layer deliberately pads so the bridge's
 *    one-frame-in/one-packet-out rhythm holds.)
 *  - `decode()` takes one RTP payload and returns mono PCM at `sampleRate`
 *    (stereo Opus is downmixed). Packet sizes other than one 20 ms frame are
 *    handled per codec (documented on each adapter); output length follows
 *    the packet (e.g. a 40 ms Opus packet decodes to 1920 samples).
 *  - PLC: an empty/zero-length packet never throws and returns one 20 ms
 *    frame of concealment/silence: G.711 returns exact zeros, G722 feeds one
 *    frame of silence codewords through the decoder (state advances, output
 *    is the tiny idle hunting noise, max a few LSB), Opus uses the decoder's
 *    native packet-loss concealment (`decode(null)`), falling back to zeros.
 *  - `reset()` restores fresh-codec state. `dispose()` releases WASM handles
 *    (Opus) and is idempotent; using a disposed codec throws.
 */

import { decodeG711, encodeG711, type CodecKind } from './g711';
import {
  G722Decoder,
  G722Encoder,
  G722_FRAME_BYTES,
  G722_FRAME_SAMPLES,
  G722_SILENCE_BYTE,
} from './g722';

export type CodecName = 'PCMA' | 'PCMU' | 'G722' | 'OPUS';

export interface AudioCodec {
  readonly name: CodecName;
  /** PCM sample rate in/out (mono). */
  readonly sampleRate: number;
  /** RTP timestamp clock rate (differs from sampleRate only for G722). */
  readonly rtpClockRate: number;
  /** Channels on the wire (1 or 2; 2 only for stereo Opus). */
  readonly channels: number;
  readonly payloadType: number;
  readonly frameMs: number;
  /** PCM (mono, sampleRate; 20 ms = sampleRate*0.02 samples) -> [packet]. */
  encode(pcm: Int16Array): Buffer[];
  /** Packet -> mono PCM at sampleRate (downmix if wire stereo); empty packet -> PLC silence frame, never throws. */
  decode(packet: Buffer): Int16Array;
  reset(): void;
  dispose(): void;
}

export interface CodecOptions {
  /** SIP Opus bitrate in bit/s. Default 32000. (The Discord path pins 64k in src/bridge/opus-codec.ts; telephony Opus defaults lower.) */
  opusBitrate?: number;
  /**
   * Opus encoder complexity 0-10, best effort: applied via the raw adapter's
   * `setComplexity` (OPUS_SET_COMPLEXITY ctl, request 4010) with an
   * `encoderCtl(4010, v)` fallback, both guarded — an out-of-range or
   * unsupported value is ignored rather than failing codec creation.
   * When unset, libopus-wasm's default (10) applies.
   */
  opusComplexity?: number;
  /**
   * Wire channels for OPUS (default 2, the usual SDP negotiation result for
   * telephony Opus here). Encode duplicates mono PCM to stereo when 2;
   * decode downmixes stereo to mono. Must be 1 or 2.
   */
  opusChannels?: number;
}

// ------------------------------------------------------------ G.711 adapter

class G711Codec implements AudioCodec {
  readonly name: CodecName;
  readonly sampleRate = 8000;
  readonly rtpClockRate = 8000;
  readonly channels = 1;
  readonly payloadType: number;
  readonly frameMs = 20;
  private readonly kind: CodecKind;
  private disposed = false;

  constructor(kind: CodecKind, payloadType: number) {
    this.name = kind;
    this.kind = kind;
    this.payloadType = payloadType;
  }

  private assertLive(): void {
    if (this.disposed) throw new Error(`${this.name} codec disposed`);
  }

  encode(pcm: Int16Array): Buffer[] {
    this.assertLive();
    if (pcm.length === 0) return [];
    const packets: Buffer[] = [];
    for (let off = 0; off < pcm.length; off += 160) {
      const chunk = pcm.subarray(off, off + 160);
      if (chunk.length === 160) {
        packets.push(encodeG711(chunk, this.kind));
      } else {
        const padded = new Int16Array(160);
        padded.set(chunk, 0);
        packets.push(encodeG711(padded, this.kind));
      }
    }
    return packets;
  }

  decode(packet: Buffer): Int16Array {
    this.assertLive();
    if (packet.length === 0) return new Int16Array(160); // PLC mute frame
    return decodeG711(packet, this.kind);
  }

  reset(): void {
    /* G.711 is stateless; nothing to reset. */
  }

  dispose(): void {
    this.disposed = true;
  }
}

// ------------------------------------------------------------- G.722 adapter

class G722Codec implements AudioCodec {
  readonly name: CodecName = 'G722';
  readonly sampleRate = 16000;
  readonly rtpClockRate = 8000; // RFC 3551 quirk: clock is half the PCM rate
  readonly channels = 1;
  readonly payloadType: number;
  readonly frameMs = 20;
  private readonly encoder = new G722Encoder();
  private readonly decoder = new G722Decoder();
  private disposed = false;

  constructor(payloadType: number) {
    this.payloadType = payloadType;
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('G722 codec disposed');
  }

  encode(pcm: Int16Array): Buffer[] {
    this.assertLive();
    if (pcm.length === 0) return [];
    const frames = Math.ceil(pcm.length / G722_FRAME_SAMPLES);
    let input = pcm;
    if (frames * G722_FRAME_SAMPLES !== pcm.length) {
      input = new Int16Array(frames * G722_FRAME_SAMPLES);
      input.set(pcm, 0);
    }
    const coded = this.encoder.encode(input);
    const packets: Buffer[] = [];
    for (let off = 0; off < coded.length; off += G722_FRAME_BYTES) {
      packets.push(Buffer.from(coded.subarray(off, off + G722_FRAME_BYTES)));
    }
    return packets;
  }

  decode(packet: Buffer): Int16Array {
    this.assertLive();
    if (packet.length === 0) {
      // PLC: advance the decoder with one frame of silence codewords.
      return this.decoder.decode(Buffer.alloc(G722_FRAME_BYTES, G722_SILENCE_BYTE));
    }
    let input: Buffer = packet;
    if (packet.length % G722_FRAME_BYTES !== 0) {
      // Pad the trailing partial packet with silence codewords so the
      // output is always a whole number of 20 ms frames.
      const paddedLength = Math.ceil(packet.length / G722_FRAME_BYTES) * G722_FRAME_BYTES;
      input = Buffer.alloc(paddedLength, G722_SILENCE_BYTE);
      packet.copy(input, 0);
    }
    return this.decoder.decode(input);
  }

  reset(): void {
    this.encoder.reset();
    this.decoder.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
  }
}

// -------------------------------------------------------------- Opus adapter
//
// Raw `libopus-wasm` entry point (NOT the /discordjs subpath used by the
// Discord bridge path in src/bridge/opus-codec.ts). Verified against
// node_modules/libopus-wasm@0.5.1/dist/index.d.ts:
//   createEncoder({sampleRate, channels, bitrate, complexity, application})
//     -> { encode(Int16Array|Uint8Array): Uint8Array, setComplexity(n),
//          encoderCtl(request, value), reset(), free() }
//   createDecoder({sampleRate, channels, maxFrameSize?})
//     -> { decode(Uint8Array|null, {frameSize?}): Int16Array,
//          decodePacketLoss(frameSize?), reset(), free() }
//   EncoderCtl.SetComplexity = 4010 (OPUS_SET_COMPLEXITY_REQUEST);
//   Application.Voip = 2048. No loadLibopus() call is needed: createEncoder/
//   createDecoder lazily initialise the shared WASM module.

interface RawOpusEncoderHandle {
  encode(pcm: Int16Array | Uint8Array): Uint8Array;
  setComplexity?(complexity: number): void;
  encoderCtl?(request: number, value: number): void;
  reset(): void;
  free(): void;
}

interface RawOpusDecoderHandle {
  decode(packet: Uint8Array | null, options?: { frameSize?: number }): Int16Array;
  decodePacketLoss?(frameSize?: number): Int16Array;
  reset(): void;
  free(): void;
}

interface RawLibopusModule {
  createEncoder(options?: {
    sampleRate?: number;
    channels?: number;
    bitrate?: number;
    application?: number;
    complexity?: number;
  }): Promise<RawOpusEncoderHandle>;
  createDecoder(options?: {
    sampleRate?: number;
    channels?: number;
    maxFrameSize?: number;
  }): Promise<RawOpusDecoderHandle>;
  Application?: { Voip: number };
  EncoderCtl?: { SetComplexity: number };
}

const OPUS_FRAME_SAMPLES = 960; // per channel, 20 ms at 48 kHz
const OPUS_SET_COMPLEXITY_REQUEST = 4010;

async function loadRawLibopus(): Promise<RawLibopusModule> {
  // ESM-only package. tsc (module=commonjs) rewrites a literal
  // `import(spec)` into a require() helper, which cannot load ESM-only
  // exports — a Function-constructed import performs a genuine dynamic
  // import (same pattern as src/bridge/opus-codec.ts).
  const dynamicImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
  ) => Promise<unknown>;
  return (await dynamicImport('libopus-wasm')) as RawLibopusModule;
}

class OpusSipCodec implements AudioCodec {
  readonly name: CodecName = 'OPUS';
  readonly sampleRate = 48000;
  readonly rtpClockRate = 48000;
  readonly channels: number;
  readonly payloadType: number;
  readonly frameMs = 20;
  private readonly encoder: RawOpusEncoderHandle;
  private readonly decoder: RawOpusDecoderHandle;
  private disposed = false;

  constructor(
    payloadType: number,
    channels: number,
    encoder: RawOpusEncoderHandle,
    decoder: RawOpusDecoderHandle,
  ) {
    this.payloadType = payloadType;
    this.channels = channels;
    this.encoder = encoder;
    this.decoder = decoder;
  }

  private assertLive(): void {
    if (this.disposed) throw new Error('OPUS codec disposed');
  }

  /** Mono -> wire-layout (duplicate to stereo when channels=2). */
  private toWireFrame(mono: Int16Array): Int16Array {
    if (this.channels === 1) return mono;
    const stereo = new Int16Array(mono.length * 2);
    for (let i = 0; i < mono.length; i += 1) {
      stereo[2 * i] = mono[i]!;
      stereo[2 * i + 1] = mono[i]!;
    }
    return stereo;
  }

  /** Interleaved wire PCM -> mono (downmix when channels=2). */
  private toMono(wire: Int16Array): Int16Array {
    if (this.channels === 1) return wire;
    const frames = Math.floor(wire.length / 2);
    const mono = new Int16Array(frames);
    for (let i = 0; i < frames; i += 1) {
      const sum = wire[2 * i]! + wire[2 * i + 1]!;
      const v = Math.round(sum / 2);
      mono[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
    return mono;
  }

  encode(pcm: Int16Array): Buffer[] {
    this.assertLive();
    if (pcm.length === 0) return [];
    const packets: Buffer[] = [];
    for (let off = 0; off < pcm.length; off += OPUS_FRAME_SAMPLES) {
      let chunk = pcm.subarray(off, off + OPUS_FRAME_SAMPLES);
      if (chunk.length !== OPUS_FRAME_SAMPLES) {
        const padded = new Int16Array(OPUS_FRAME_SAMPLES);
        padded.set(chunk, 0);
        chunk = padded;
      }
      const packet = this.encoder.encode(this.toWireFrame(chunk));
      packets.push(Buffer.from(packet));
    }
    return packets;
  }

  decode(packet: Buffer): Int16Array {
    this.assertLive();
    if (packet.length === 0) {
      // PLC: native concealment (advances decoder state); zeros fallback.
      try {
        const concealed = this.decoder.decodePacketLoss
          ? this.decoder.decodePacketLoss(OPUS_FRAME_SAMPLES)
          : this.decoder.decode(null, { frameSize: OPUS_FRAME_SAMPLES });
        return this.toMono(concealed);
      } catch {
        return new Int16Array(OPUS_FRAME_SAMPLES);
      }
    }
    return this.toMono(this.decoder.decode(packet));
  }

  reset(): void {
    try {
      this.encoder.reset();
    } catch {
      /* best effort */
    }
    try {
      this.decoder.reset();
    } catch {
      /* best effort */
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.encoder.free();
    } catch {
      /* ignore */
    }
    try {
      this.decoder.free();
    } catch {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------------- factory

/**
 * Create a SIP codec instance. Async because the Opus (WASM) backend
 * initialises asynchronously; the other codecs resolve immediately.
 * Each call owns independent encoder/decoder state.
 */
export async function createSipCodec(
  name: CodecName,
  payloadType: number,
  opts?: CodecOptions,
): Promise<AudioCodec> {
  switch (name) {
    case 'PCMA':
    case 'PCMU':
      return new G711Codec(name, payloadType);
    case 'G722':
      return new G722Codec(payloadType);
    case 'OPUS': {
      const channels = opts?.opusChannels ?? 2;
      if (channels !== 1 && channels !== 2) {
        throw new RangeError(`opusChannels must be 1 or 2, got ${channels}`);
      }
      const bitrate = opts?.opusBitrate ?? 32000;
      const mod = await loadRawLibopus();
      const application = mod.Application?.Voip ?? 2048;
      const encoder = await mod.createEncoder({
        sampleRate: 48000,
        channels,
        bitrate,
        application,
      });
      try {
        if (opts?.opusComplexity !== undefined) {
          const complexity = opts.opusComplexity;
          try {
            if (typeof encoder.setComplexity === 'function') {
              encoder.setComplexity(complexity);
            } else {
              throw new Error('setComplexity unavailable');
            }
          } catch {
            // OPUS_SET_COMPLEXITY_REQUEST = 4010 (libopus opus_defines.h).
            const ctl = mod.EncoderCtl?.SetComplexity ?? OPUS_SET_COMPLEXITY_REQUEST;
            try {
              encoder.encoderCtl?.(ctl, complexity);
            } catch {
              /* best effort: keep libopus default complexity */
            }
          }
        }
        const decoder = await mod.createDecoder({ sampleRate: 48000, channels });
        return new OpusSipCodec(payloadType, channels, encoder, decoder);
      } catch (err) {
        try {
          encoder.free();
        } catch {
          /* ignore */
        }
        throw err;
      }
    }
    default:
      throw new RangeError(`unknown codec name: ${String(name)}`);
  }
}
