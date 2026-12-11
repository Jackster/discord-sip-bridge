/**
 * Typings for the ESM-only `libopus-wasm/discordjs` adapter.
 * The package ships proper types, but they sit behind an `import` export
 * condition, which this project's classic module resolution cannot follow —
 * hence this local declaration mirroring dist/discordjs.d.ts.
 */
declare module 'libopus-wasm/discordjs' {
  import { Buffer } from 'node:buffer';

  export class OpusEncoder {
    readonly channels: number;
    readonly rate: number;
    readonly ready: Promise<void>;
    constructor(rate?: number, channels?: number);
    static create(rate?: number, channels?: number): Promise<OpusEncoder>;
    encode(buf: Buffer | Uint8Array): Buffer;
    decode(buf: Buffer | Uint8Array): Buffer;
    applyEncoderCTL(ctl: number, value: number): void;
    applyDecoderCTL(ctl: number, value: number): void;
    setBitrate(bitrate: number): void;
    getBitrate(): number;
    setFEC(enabled: boolean): void;
    setPLP(percentage: number): void;
    free(): void;
    [Symbol.dispose](): void;
  }
}
