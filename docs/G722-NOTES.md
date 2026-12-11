# G.722 notes (M9)

Research and implementation record for the HD codec work: `src/media/g722.ts`
(standards-compliant G.722 at 64 kbit/s, pure TypeScript) and
`src/media/codec.ts` (unified `AudioCodec` abstraction over PCMA/PCMU/G722/OPUS).
Tests: `test/codecs.test.ts` (18 tests).

## Codec essentials encoded in the implementation

- ITU-T G.722: 7 kHz audio coding within 64 kbit/s (also the 56/48 kbit/s
  modes; we implement **64 kbit/s only** — the mode SIP negotiates by
  default, static payload type 9).
- PCM in/out is **16 kHz** mono. RTP timestamp clock is **8000 Hz** (RFC 3551
  quirk: the clock tracks the 8 kHz sub-band sample rate, not the PCM rate).
  Per 20 ms RTP frame: 320 PCM samples <-> 160 octets (8000 octets/s at
  64 kbit/s, one octet per sample pair).
- Structure: a 24-tap QMF analysis bank splits the 16 kHz stream into a lower
  band (0–4 kHz) and an upper band (4–8 kHz) at 8 kHz each. Each band runs an
  adaptive quantizer + backward-adaptive predictor (2-pole/6-zero) whose
  state is replicated bit-identically on both sides from the transmitted
  codes. The lower band gets a 6-bit code, the upper band 2 bits:
  `octet = (ihigh << 6) | ilow`. Synthesis QMF recombines the bands; output
  is saturated to ±16383/−16384 per band before the synthesis bank.
- Conventions: samples are full-scale signed 16-bit PCM. In the spec's own
  Table 9 format the wire word is sign-extended 15-bit; the freely-chosen
  QMF rescaling freedom (spec §5.2 Note 2) is taken as "keep the extra LSB
  through the accumulations" — analysis `>> 14`, synthesis `>> 11` — which
  is exactly the SpanDSP/Asterisk/WebRTC int16 convention and the one the
  ITU G.191 corpus vectors use (see below).
- Silence has no exact-zero codeword (neither quantizer emits zero): digital
  silence encodes starting at octet `0xFA` and then hunts in a small
  neighbourhood; decoding silence yields ±3 LSB idle noise. The codec layer
  uses `0xFA` frames for PLC/padding (`G722_SILENCE_BYTE`).

## Part 1 research findings

### JS/TS implementations on npm — verdict: none usable; vendored algorithm, written in TS

Checked 2026-12-11 (`npm view` / `npm search g722`):

| Candidate | Verdict |
|---|---|
| `g722` | Does not exist (404). |
| `@audio/g722` | Does not exist (404). |
| `g722-spandsp@1.0.1` (2025-08-15, MIT wrapper) | Node-API **native** addon: `node-gyp rebuild` on install, dynamically links system `libspandsp` (LGPL-2.1), README states **"Windows is not supported"**, requires libspandsp + pkg-config on Linux. Single maintainer, one release. Rejected: breaks the Windows dev machine and adds a native build/system-lib dependency for the Wispbyte deploy. |
| `medooze-media-server-src` | C++ source distribution of a media server, not a consumable codec module. Rejected. |

Other maintained pure implementations found are non-JS: FFmpeg
`libavcodec/g722.c` (LGPL-2.1), the Rust `oxideav-g722` crate (MIT;
bit-exact vs the ITU corpus — used as a cross-check source for vectors,
below), Go ports (LiveKit media-sdk etc.). None can be dropped into a
CommonJS TS project without a native/WASM build chain.

**Decision (implemented):** transliterate the SpanDSP G.722 integer codec
to TypeScript in `src/media/g722.ts`. License trail:

- SpanDSP `g722_encode.c`/`g722_decode.c` (Steve Underwood, 2005), as
  vendored in Asterisk `codecs/g722/` and WebRTC
  `modules/third_party/g722/`: Underwood's own contributions are placed in
  the **public domain** ("for the benefit of all mankind — even the slimy
  ones who might try to proprietize my work").
- The underlying single-channel codec is CMU Computer Science Speech Group
  1993 (Lu & Hauptmann): use/redistribution completely unrestricted, with
  an acknowledgement request — given in the `g722.ts` header.
- Result: the TS file is self-contained (no dependencies, no native build),
  MIT-compatible with this project, and byte-identical in arithmetic to the
  C reference (all `int` ops, shifts, saturating helper replicated), so it
  interoperates with Asterisk/WebRTC/FreeSWITCH/Ffmpeg G.722 peers.

Trade-off vs adding `g722-spandsp` as a dependency (for the orchestrator's
record): a dependency would be less code to own, but it is native-only,
Windows-unsupported, single-maintainer, and pulls LGPL libspandsp into the
deploy. The port is ~450 lines of table-driven integer code whose behaviour
is pinned by ITU reference vectors (next section), which removes the main
risk of hand-porting. No dependency was added.

### Reference test vectors — availability and what we use

- The normative vectors ship with ITU-T G.722 Appendix II ("Digital test
  sequences", T-series files such as `T1C1.XMT`/`T1D3.COD`/…) and the
  ITU-T G.191 Software Tools Library corpus (`inpsp.bin` speech PCM,
  `codspw.cod` reference 64 kbit/s bitstream, `outsp1/2/3.bin` reference
  decoded PCM per mode). Landing page: <https://www.itu.int/rec/T-REC-G.722/>
  (2012 edition; Appendix II zip `T-REC-G.722-198703-I!AppII!ZPF-E.zip`).
  SpanDSP's own test docs note the ITU-supplied material "cannot be
  distributed with this test software", so upstream repos (SpanDSP,
  Asterisk, WebRTC) do **not** commit the vectors — they must be copied in
  manually from the ITU distribution.
- **Obtainable excerpt used:** the `oxideav-g722` project (MIT) commits
  4096-octet *prefix excerpts* of the G.191 corpus under
  `tests/data/{inpsp-prefix.pcm,codspw-prefix.g722,outsp1-prefix.pcm}` and
  asserts its Rust codec reproduces them bit-exactly in both directions
  (and all three modes on decode). From those fixtures we extracted the
  first **800 octets / 1600 samples** (leading silence + speech onset,
  frame-aligned from stream start so fresh-state decoding is valid) and
  embedded them hex-encoded in `test/codecs.test.ts` with provenance
  comments. Encoder and decoder are asserted **bit-exact** against them.
  Additionally verified locally (not committed): the full 4096-octet
  prefix encodes bit-exactly, and its first 8000 decoded samples match
  `outsp1` exactly.
- Caveat carried over from upstream: the corpus also contains a byte-packed
  `codsp.cod` that oxideav-g722 found to be a *different* codeword stream
  from `codspw.cod` (they agree only over the leading silence). We use the
  `codspw` word-container stream, which is the one consistent with the
  reference decoder outputs.

### Measured quality (this implementation, `test/codecs.test.ts`)

Lag-compensated (true G.722 group delay ≈ 22 samples at 16 kHz):

| Signal | SNR | correlation |
|---|---|---|
| 300 Hz sine @16k, amp 12000 | 62.90 dB | 1.0000 |
| 1000 Hz sine | 47.49 dB | 1.0000 |
| 3000 Hz sine | 41.09 dB | 1.0000 |
| 6000 Hz sine | 27.50 dB | 0.9991 |
| 300+2500 Hz two-tone | ≥ 20 dB asserted | > 0.9 asserted |

- Silence in → decoded max |sample| ≤ 3 LSB (asserted ≤ 8), no exact-zero
  codeword exists (see above).
- 10 s continuous 440 Hz stream: last-second RMS drift vs first second
  0.00 dB (asserted < 3 dB) — predictor/scale states are stable.
- ITU vectors: encode **and** decode bit-exact (0 differing octets/samples
  over the embedded excerpt; also over the full 4096-octet prefix locally).

## `src/media/g722.ts` API

```ts
export class G722Encoder {
  encode(samples: Int16Array): Buffer; // any length; buffers remainder (<320 spl)
  flush(): Buffer;                     // zero-pad remainder to one final packet
  reset(): void;
  readonly bufferedSamples: number;
}
export class G722Decoder {
  decode(packet: Buffer): Int16Array;  // any length; buffers remainder (<160 B)
  reset(): void;
  readonly bufferedBytes: number;
}
```

- Encoder emits one 160-byte packet per 320 complete samples; `encode()`
  returns the concatenation of complete packets (length a multiple of 160,
  possibly empty). `flush()` zero-pads any buffered remainder into one final
  packet (empty Buffer if nothing buffered) and does **not** reset state.
- Decoder: 320 samples per complete 160-byte packet; partial packets are
  **buffered** (not zero-padded) at this layer.
- Encoder/decoder state are independent; `reset()` restores initial state
  (zero QMF history, `det` = 32/8 lower/upper) and clears buffers.
- Constants exported: `G722_SAMPLE_RATE` (16000), `G722_RTP_CLOCK_RATE`
  (8000), `G722_FRAME_SAMPLES` (320), `G722_FRAME_BYTES` (160),
  `G722_PAYLOAD_TYPE` (9), `G722_SILENCE_BYTE` (0xFA).

## `src/media/codec.ts` API and deviations

```ts
export type CodecName = 'PCMA' | 'PCMU' | 'G722' | 'OPUS';
export interface AudioCodec { /* name, sampleRate, rtpClockRate, channels,
                                 payloadType, frameMs, encode, decode, reset, dispose */ }
export async function createSipCodec(name, payloadType, opts?): Promise<AudioCodec>;
```

- PCMA/PCMU wrap `src/media/g711.ts`; G722 wraps the classes above; OPUS
  uses the **raw** `libopus-wasm` entry (`createEncoder`/`createDecoder`,
  checked against `node_modules/libopus-wasm@0.5.1/dist/index.d.ts`),
  loaded with the same Function-constructed dynamic-import trick as
  `src/bridge/opus-codec.ts` (tsc CJS rewrites literal `import()` to
  `require()`, which cannot load the ESM-only package). Note this is a
  *different* Opus path from the Discord bridge's `/discordjs` subpath
  wrapper: SIP Opus here defaults to 32 kbit/s, VoIP application
  (`Application.Voip` = 2048; the raw lib otherwise defaults to Audio),
  wire channels from `opts.opusChannels` (default 2).
- OPUS complexity: `opts.opusComplexity` is applied best-effort via the raw
  handle's `setComplexity()` — which is `OPUS_SET_COMPLEXITY_REQUEST`
  (**4010**, libopus `opus_defines.h`; also `EncoderCtl.SetComplexity` in
  libopus-wasm) — falling back to `encoderCtl(4010, v)`, both in try/catch.
  An invalid value (e.g. 99) is ignored and creation still succeeds
  (tested). Unset → libopus-wasm default complexity 10.
- Deviations/choices worth knowing:
  1. Codec-layer `encode()` **zero-pads** a trailing partial frame instead
     of buffering (the low-level G.722 classes buffer). Rationale: the
     `AudioCodec` contract is one 20 ms frame in → one packet out, and the
     bridge always feeds aligned frames. Empty input → no packets.
  2. Codec-layer G722 `decode()` of a non-multiple-of-160 packet pads the
     tail with silence codewords (`0xFA`) so output is always whole 20 ms
     frames (320 samples per 160 bytes, rounding up). A 10 ms (80-byte)
     packet therefore decodes to 320 samples whose second half is the
     silence-codeword tail. The low-level `G722Decoder` remains strictly
     buffering/frame-exact.
  3. PLC on empty packet: G.711 → exact zeros (stateless); G722 → one frame
     of `0xFA` codewords run through the decoder (state advances like a
     silence frame from the peer; output ≤ 8 LSB asserted); OPUS → native
     `decodePacketLoss(960)` concealment, falling back to zeros on error.
     All return exactly one 20 ms frame and never throw (on a live codec).
  4. OPUS `decode()` returns however many samples the packet holds
     (a 40 ms packet → 1920 mono samples; tested using a raw-encoded
     40 ms packet). Downmix of stereo is `(L+R)/2` rounded, clamped.
  5. `dispose()` is idempotent everywhere; for OPUS it frees the WASM
     encoder/decoder handles. Using a disposed codec throws (documented in
     `codec.ts`); the PLC "never throws" guarantee applies to live codecs.
  6. `payloadType` is stored verbatim from the caller for every codec —
     including G722 (static 9 is the caller's to pass; we export the
     constant but do not force it).

Measured OPUS roundtrip through the factory (1 kHz, 48 kHz, 32 kbit/s):
SNR ≈ 35.9 dB stereo-wire / 35.7 dB mono-wire, correlation 0.9999
(lag-compensated; libopus lookahead delay is present as usual).
