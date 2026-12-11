# Audio quality verification (M9 Phase E)

Measured results for the current pipeline on the Node 26 dev host
(`win32/x64`, `node v26.13.0`), compared against the pre-M9 baseline in
`scripts/quality-baseline.mjs`. Every current number below was produced by
`scripts/quality-bench.mts` on this host — where a module-agent claim could
not be reproduced as stated, this document says so and quotes the measured
value instead.

Regenerate everything (48–55 s for the bench, ~50 s for the soak):

```sh
npx tsx scripts/quality-bench.mts          # sweeps, chains, CPU medians, WAVs
npx tsx scripts/quality-bench.mts --soak   # 60-minute soak simulation only
npx tsx scripts/quality-bench.mts --all    # both
```

`--quick` shortens the CPU runs for dev iteration only; do not quote its
numbers. The fast in-suite regressions are in `test/quality.test.ts`
(4 tests, < 1 s): 5-speaker Opus interleave, G.722-through-jitter,
variable-duration Opus packets, 5-speaker mixer ceiling. Full suite at
verification time: **150 tests pass** (`npm test`, ~18 s), including the
4 new quality tests.

## Headline before/after

| Metric | Baseline (pre-M9) | Current (measured) |
| --- | --- | --- |
| Shared Opus decoder, 2 interleaved speakers | SNR 1.9 dB (A) / 1.5 dB (B) vs own-decoder reference | Per-speaker decoders: **119.6–119.9 dB** (≈ bit-identical; value is the 1-LSB² error-floor cap for 25-frame signals). Regression test: `test/quality.test.ts` |
| 8k→48k image rejection (3400 Hz tone, image @4600 Hz) | 5.1 dB (linear interpolator) | **69.9 dB** (79.7 dB at the 11400 Hz image) |
| 48k→8k alias rejection (6500 Hz folds to 1500 Hz) | 0 dB (full fold, box average) | Alias bin power **0.0** in the measurement window, alias RMS **0.00 LSB** — i.e. below the Int16 quantization floor (ratio vs the 3400 Hz passband is floor-capped at 199.1 dB; treat as ≫ 87 dB, not literally 199 dB) |
| Passband @3400 Hz (48k→8k) | −2.7 dB (box droop) | **0.00 dB** up and down (2 d.p.) |
| Resampler sine SNR @440 Hz | — (not measured in baseline) | 8k→48k **76.2 dB**, 48k→8k **81.3 dB** (matches the 76–81 dB module claim at 440 Hz; 69.7/72.9 dB at 3000 Hz) |
| Live jitter-buffer loss | ~27% (depth saturation, live observation) | Not reproducible offline. In simulation (10% deterministic loss + reorder, §3c): all 15/150 losses declared and concealed, adapted target delay 59 ms, output correlation 0.894 vs lossless decode. **Live-call verification still pending operator.** |
| G.722 tone SNR | claim: 62.9 dB @300 Hz … 27.5 dB @6000 Hz | **Verified:** 62.6 dB @300 Hz, 47.4 @1000, 35.5 @3400, 27.4 @6000, 22.4 @7000; gain 0.00 dB throughout |
| Opus SIP tone SNR | claim: ≈ 35.9 dB roundtrip | **Not reproduced as a long-window figure** — see §1. Long-window (0.5 s fixed-lag) SNR is 13.6 dB @1000 Hz; median 100 ms segment SNR 26.7 dB @1000 Hz, 31.0 dB @300 Hz, 31.3 dB @7000 Hz, but only 17.9–19.4 dB @2000–4000 Hz. Tone **gain** is within ±0.4 dB at every frequency |

### Claim-by-claim verification of the module-agent numbers

- **Polyphase FIR (image 69.5 dB, alias > 87 dB, passband 0.00 dB,
  sine SNR 76–81 dB): verified** — 69.9 dB image, alias below the
  quantization floor, passband 0.00 dB, 76.2/81.3 dB @440 Hz.
- **G.722 bit-exact vs ITU G.191, roundtrip 62.9 @300 … 27.5 @6000 Hz:
  verified** (bit-exactness is asserted in `test/codecs.test.ts`; tone
  SNRs above match the claim within 0.3 dB at both endpoints).
- **Opus SIP roundtrip ≈ 35.9 dB: not verified as stated.** The figure
  traces to the existing `test/codecs.test.ts` diagnostic (1000 Hz,
  60 ms window, lag search ±960 samples: SNR 35.90 dB, lag 933) — a
  short-window, per-window-lag measurement. During verification,
  individual 100 ms windows at 1000 Hz measured 24–36 dB depending on
  position, so 35.9 dB is plausible as a short-window figure, but it is
  not the long-window waveform SNR.
  Two mechanisms depress the long-window number and both are waveform
  metrics' fault, not necessarily audible defects: (1) slow
  encoder/decoder pitch-phase drift over 0.5 s on stationary tones
  (decoded tones are spectrally clean — Goertzel showed no harmonics
  above ~31 LSB — with gain within 0.4 dB), and (2) Opus (LPC/CELT)
  does not preserve harmonic phase, so waveform SNR/correlation
  understates perceptual quality. Use the segmental SNR and gain
  columns in §1 rather than the single claimed number.

## 1. Codec sine sweeps (encode→decode, lag-compensated)

`SNR` = long-window (0.5 s) fixed-lag SNR. `segSNR` = median SNR over
100 ms segments, each with its own lag re-search (±10 ms). Pure-tone lag
values in this table are only meaningful modulo the tone period.

### G.711 PCMA @ 8 kHz

| Hz | SNR dB | segSNR dB | gain dB | corr |
| --- | --- | --- | --- | --- |
| 100 | 29.2 | 29.2 | −0.27 | 0.9999 |
| 300 | 29.2 | 29.2 | −0.27 | 0.9999 |
| 1000 | 28.3 | 28.3 | −0.33 | 1.0000 |
| 2000 | 26.8 | 26.8 | −0.41 | 1.0000 |
| 3000 | 28.3 | 28.3 | −0.33 | 1.0000 |
| 3400 | 28.3 | 28.3 | −0.32 | 0.9999 |

(Quantization-limited, as expected for G.711; the −0.3 dB gain is the
A-law mid-rise reconstruction offset.)

### G.722 @ 16 kHz

| Hz | SNR dB | segSNR dB | gain dB | corr |
| --- | --- | --- | --- | --- |
| 100 | 64.0 | 64.1 | 0.00 | 1.0000 |
| 300 | 62.6 | 62.7 | 0.00 | 1.0000 |
| 1000 | 47.4 | 47.4 | 0.00 | 1.0000 |
| 2000 | 50.0 | 50.3 | +0.01 | 1.0000 |
| 3000 | 41.1 | 41.3 | +0.01 | 1.0000 |
| 3400 | 35.5 | 35.9 | −0.01 | 0.9999 |
| 4000 | 39.9 | 40.5 | 0.00 | 0.9999 |
| 6000 | 27.4 | 27.5 | −0.04 | 0.9991 |
| 7000 | 22.4 | 22.9 | +0.02 | 0.9971 |

### Opus SIP @ 48 kHz (32 kbps, stereo wire default)

| Hz | SNR dB | segSNR dB | gain dB | corr |
| --- | --- | --- | --- | --- |
| 100 | 22.5 | 27.7 | −0.40 | 0.9981 |
| 300 | 22.1 | 31.0 | −0.06 | 0.9969 |
| 1000 | 13.6 | 26.7 | −0.03 | 0.9783 |
| 2000 | 5.6 | 18.6 | −0.12 | 0.8602 |
| 3000 | 5.4 | 19.4 | −0.14 | 0.8524 |
| 3400 | 3.3 | 39.5 | −0.04 | 0.7658 |
| 4000 | 3.2 | 17.9 | −0.17 | 0.7585 |
| 6000 | 5.2 | 25.6 | −0.13 | 0.8473 |
| 7000 | 29.7 | 31.3 | +0.11 | 0.9996 |

The wild long-window variation across frequency (3–30 dB) with uniformly
tiny gain error (±0.4 dB) is the signature of pitch-phase drift, not
distortion: a stationary tone has no perceptual phase reference. The
3400 Hz segSNR median (39.5 dB) is an outlier driven by per-segment lag
re-search; treat Opus segSNR medians as ±several-dB summaries, not
guarantees for any single segment.

## 2. Resampler (current PolyphaseResampler, baseline tones replicated)

Goertzel power in a mid-signal window (edge transients excluded), same
tones as `scripts/quality-baseline.mjs`:

- 8k→48k, 3400 Hz: image @4600 Hz rejection **69.9 dB**; @11400 Hz **79.7 dB**
  (baseline 5.1 dB).
- 48k→8k, 6500 Hz: alias @1500 Hz bin power **0.0** (passband bin
  8.1×10⁷), alias RMS **0.00 LSB** in the window — the aliased component
  is below 1 LSB after rounding. Ratio against the 1×10⁻¹² floor used in
  the script is 199.1 dB and is reported only to show the floor was hit.
  (Baseline: 0 dB, full fold.)
- Passband @3400 Hz: **0.00 dB** up, **0.00 dB** down (baseline −2.7 dB down).
- Sine SNR vs ideal: 440 Hz → 76.2 dB up / 81.3 dB down; 1000 Hz →
  84.9 / 92.6 dB; 3000 Hz → 69.7 / 72.9 dB.
- Other rates on the G.722 path: 48k→16k alias rejection **77.4 dB**
  (10000 Hz → @6000 Hz); 16k→48k image rejection **73.5 dB**
  (7000 Hz → @9000 Hz).

## 3. Simulated end-to-end chains (no network)

Fixture: deterministic harmonic-stack "speech-like" signal (varying f0,
syllable AM envelope, breath pauses). Waveform SNR for Opus paths is
depressed by harmonic-phase non-preservation (see §1 note); read
correlation/gain alongside SNR.

### (a) SIP → Discord (vs original 48 kHz fixture, 2 s)

| Path | SNR dB | SNR (gain-comp) dB | segSNR dB | corr | gain dB | lag |
| --- | --- | --- | --- | --- | --- | --- |
| G.711 PCMA roundtrip via 48k | 19.6 | 19.8 | 21.0 | 0.9948 | −0.23 | 0 |
| G.722 roundtrip via 48k | 14.5 | 14.6 | 15.1 | 0.9823 | −0.27 | 68 samples @48k (1.42 ms) |
| Opus SIP direct @48k | 3.9 | 4.3 | 4.6 | 0.7939 | −0.09 | 308 samples @48k (6.42 ms) |

### (b) Discord → SIP, 5 interleaved speakers

Per-speaker Opus encoders (64 kbps stereo) → interleaved packets →
per-speaker `OpusDecoderInstance` → `AudioMixer` → resample → G.711 PCMA
encode/decode → 48 kHz. Reference for the mixer stage is the sum of the
per-speaker decodes × mixer gain 0.9.

- Mixer stage: SNR 4.6 dB raw, **17.3 dB gain-compensated**, corr **0.9907**,
  gain **+3.87 dB** — the raw SNR is dominated by the AGC deliberately
  raising the quiet synthetic mix (+6.30 dB AGC state at end; stats:
  peak 0.5998 FS, RMS 0.0878, clippedSamples 0, limiter GR 0.00 dB).
- End-to-end (…→ G.711 → 48k vs decoded-sum reference): SNR 4.9 dB,
  gain-compensated 13.7 dB, corr **0.9786**, gain +3.59 dB (AGC again).
- G.711 stage alone (mixer out → G.711 roundtrip): SNR 16.0 dB,
  corr 0.9876, gain −0.29 dB.

### (c) Packet-loss recovery (G.722 through JitterBuffer)

150 frames (3 s speech-like @16k), deterministic 10% loss (every
seq%10==8) + adjacent-swap reorder every 10 frames, fake-clock playout
starting at 80 ms. Lossless G.722 baseline vs PCM: SNR 12.7 dB, corr 0.9727.

| Concealment | SNR vs lossless dB | corr | PLC frames | Recovery to per-frame corr > 0.90 |
| --- | --- | --- | --- | --- |
| **Bridge behaviour: zero PCM, decoder not called** | 6.4 | **0.8940** | 15 (RMS 0 LSB) | **avg 1.2 frames, max 2** |
| `codec.decode(empty)` (silence codewords) | −1.4 | 0.7761 | 15 (RMS 1714.7 LSB) | avg 5.5 frames, max 7 |

Jitter stats (both runs): lost = lostNetwork = 15, underruns 0,
plcFrames counter 15, targetDelayMs adapted 40 → 59.0 ms, maxDepth 5.

Finding worth knowing: the bridge's actual concealment (silence PCM,
G.722 decoder state frozen — `audio-bridge.ts`) resyncs within 1–2
frames, whereas feeding silence *codewords* through the decoder drives
its backward adaptation to silence and then rings for ~5–7 frames at up
to ~2× level. The zero-PCM behaviour the bridge already uses is the
better one; `decode(empty)` PLC should not be assumed equivalent for
G.722 mid-stream. (Observation only — Phase E changed no `src/` code.)

### (d) Mixer clipping at high levels

5 inputs, sine amp 24000 each, 50 frames, default mixer (ceiling 0.85):

- peak **0.8500 FS** (never above ceiling), RMS 0.3749 FS
- clippedSamples **3230**, clippedFrames 27 (pre-limiter > 0.98 FS counts)
- limiter gain reduction avg 1.74 dB, AGC −11.40 dB (adapting down)

## 4. CPU (dev host, medians of 3 × ≥2 s runs)

% = share of one core if run continuously at the realtime rate of
50 frames/s for one stream. One "op" is one 20 ms frame.

| Operation | ops/s (median) | ms/op | % of one core @50 fps |
| --- | --- | --- | --- |
| PolyphaseResampler 48k→8k | 6,369 | 0.157 | 0.79% |
| PolyphaseResampler 8k→48k | 5,825 | 0.172 | 0.86% |
| PolyphaseResampler 48k→16k | 6,288 | 0.159 | 0.80% |
| G.722 encode | 25,815 | 0.039 | 0.19% |
| G.722 decode | 33,515 | 0.030 | 0.15% |
| Opus SIP encode (32 kbps stereo) | 6,525 | 0.153 | 0.77% |
| Opus SIP decode | 14,727 | 0.068 | 0.34% |
| Mixer push ×5 + pull (5 inputs) | 45,202 | 0.022 | 0.11% |

A full-duplex G.722 call on this host is therefore on the order of
~3% of one core for the stages above (decode + up-resample one way,
mixer + down-resample + encode the other), plus Discord-side Opus
decode per active speaker (~0.34%/speaker at SIP-Opus decode rates).
The dev host is not Wispbyte: treat the percentages as an order of
magnitude and re-measure on the target host before quoting capacity.

## 5. Latency budget (computed, excludes network/capture/playback)

| Path | Jitter target | Resampler | Codec algorithmic | Packetisation | Total typical / worst |
| --- | --- | --- | --- | --- | --- |
| G.711 (8k↔48k) | 40 / 80 ms | 4.0 ms | 0 ms | 20 ms | **64.0 / 104.0 ms** |
| G.722 (16k↔48k) | 40 / 80 ms | 2.0 ms | 1.4 ms | 20 ms | **63.4 / 103.4 ms** |
| Opus SIP (48k) | 40 / 80 ms | 0 ms | 6.4 ms | 20 ms | **66.4 / 106.4 ms** |

- Jitter: adaptive targetDelayMs, 40 ms clean → 80 ms max (defaults).
- Resampler: availability delay of the centred 64-tap kernel = half its
  time support (32/minRate): 4.0 ms for 8k paths, 2.0 ms for 16k paths.
- Codec algorithmic: G.711 0 (sample-based); G.722 = QMF group delay as
  measured in chain (a) (68 samples @48k = 1.42 ms); Opus = measured
  chain (a) lag (308 samples @48k = 6.42 ms, lookahead only — the 20 ms
  frame accumulation is the separate packetisation column).
- Excludes network transit, capture/playback devices, and Discord's own
  server/jitter buffering.

## 6. Soak simulation (60 minutes, tight loop, fake clock)

180,000 frames through G.722 encode → JitterBuffer → G.722 decode →
16k→48k resample → mixer, no realtime waits (`--soak`):

| Measure | Result |
| --- | --- |
| Input frames | 180,000 (3600 s of audio) |
| Packets decoded | 180,000 (+2 zero-concealment frames at priming; 180,002 frames through the pipeline incl. end-of-stream flush) |
| Wall time | **49.8 s** (3,611 frames/s ≈ 72× realtime; limit was < 120 s) |
| RSS | 71.5 MB → 86.7 MB |
| heapUsed | **11.8 MB → 12.3 MB** (flat — no JS-heap accumulation over 180k frames; the RSS delta is allocator page retention) |
| 1 s window RMS (after s2) | min 3075 / max 3211 LSB, **0 anomalies** (no silence collapse, no blow-up) |
| Mixer stats | peak 0.5578 FS, RMS 0.0978, clippedSamples 0, limiter GR 0.00 dB, AGC +8.65 dB |
| Jitter stats | received 180,000, lost 0, underruns 2 (priming), targetDelayMs 40.0, maxDepth 3 |
| Resampler stats | in 57,600,640 samples, out 172,801,827 samples |

Verdict: **PASS** — levels stable for a simulated hour, mixer peak
within ceiling, no numeric blow-up.

## 7. Listening samples (`quality-samples/`, regenerated by the bench)

All 48 kHz mono 16-bit PCM WAV (G.711/G.722 results upsampled to 48 kHz
for audition; the underlying band-limiting is unchanged). Total
1,632,264 bytes (1.56 MiB).

| File | Content | Bytes | Peak LSB |
| --- | --- | --- | --- |
| `01-original-48k.wav` | 3 s speech-like fixture (original) | 288,044 | 8,578 |
| `02-via-g711-pcma-48k.wav` | via G.711 PCMA path | 288,044 | 8,137 |
| `03-via-g722-48k.wav` | via G.722 path | 288,044 | 8,642 |
| `04-via-sip-opus-48k.wav` | via SIP Opus path | 288,044 | 11,122 |
| `05-discord-to-sip-mix5-via-g711-48k.wav` | 5 Discord speakers → per-user Opus decode → mixer → G.711 → 48k | 288,044 | 22,237 |
| `06-sweep-100-7000hz-48k.wav` | 2 s exponential sweep 100 Hz → 7 kHz | 192,044 | 9,000 |

Regenerate with `npx tsx scripts/quality-bench.mts` (section 6 of the
bench; `--no-wav` skips it).

## Caveats (read before quoting)

- **Synthetic ≠ real speech.** The fixtures are deterministic harmonic
  stacks with syllable AM — no formants, fricatives, room noise, or
  real voice characteristics. Waveform SNR/correlation are engineering
  signals, especially for Opus where harmonic phase is not preserved;
  listen to `quality-samples/` before making perceptual claims.
- **Opus tone SNR** is method-sensitive (see §1 verification note). The
  ≈35.9 dB agent claim could not be reproduced as a long-window
  waveform SNR; segmental numbers are quoted instead.
- **Alias rejection** is below the Int16 measurement floor in our
  window (alias output rounds to zero); "199.1 dB" in the script output
  is a floor-capped ratio, and the honest statement is "below 1 LSB,
  ≫ 87 dB".
- **Dev host ≠ Wispbyte.** CPU percentages are from a Windows x64
  dev machine under Node 26; the target host's CPU will differ.
  Re-run the bench there for capacity numbers.
- **No network was involved.** Jitter/loss results use a fake clock and
  a deterministic loss pattern (every 10th packet), not bursty Internet
  loss. The pre-M9 ~27% live loss figure was a live observation; the
  equivalent live-call check for the new buffer is **still pending
  operator verification**.
- Mixer-stage SNRs in chain (b) are gain-dominated by design (AGC
  raising a quiet synthetic mix); correlation and gain-compensated SNR
  are the meaningful columns there.
