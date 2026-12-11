# Opus codec benchmark: native `@discordjs/opus` vs WASM `libopus-wasm`

Date: 2026-12-11 · Scope: evidence for keep-vs-switch behind `src/bridge/opus-codec.ts`
(`OpusCodec`, 48 kHz stereo, 20 ms frames) · Target host: Wispbyte, 512 MB RAM,
35 % of one CPU core, Linux, Node 22.

> **Recommendation (up front): switch to WASM as the primary backend, with the
> native module retained behind `OpusCodec` as a fallback.**
> `libopus-wasm@0.5.1` (via its Buffer-shaped `libopus-wasm/discordjs` adapter)
> matches native decode speed within ~3 % and encode within ~14 % on this
> workload, produces byte-identical-size packets at matched bitrate, and removes
> the entire install-time risk class (60-package pre-gyp/tar chain, 5 audit
> vulnerabilities, libc/prebuild/toolchain variance on unknown Linux images).
> Both codecs have >100× realtime headroom at 50 frames/s, so CPU speed — the
> historical reason to stay native — is not a differentiator here. The fallback
> bounds the one real WASM risk (young package, 0.5.x) at near-zero cost because
> the wrapper already centralises all codec use in one class.

---

## 1. Candidates checked (this environment's npm registry)

Verified individually with `cmd /c "npm view <pkg> version"` from the project
dir; downloads from `api.npmjs.org/downloads/point/last-week/<pkg>`
(week 2026-12-03 → 2026-12-09 as returned). Registry verdicts are specific to
this environment/time.

| Package | Exists here? | Version | Last publish | Downloads/wk | License | Unpacked | Verdict |
|---|---|---|---|---|---|---|---|
| `@discordjs/opus` | ✅ (incumbent) | 0.11.0 | 2026-11-01 | 106,917 | MIT | 3,242,909 B | Native baseline |
| **`libopus-wasm`** | ✅ | **0.5.1** | **2026-12-05** | **293,019** | MIT | 436,894 B | **Best WASM candidate — benchmarked** |
| `opusscript` | ✅ (note spelling) | 0.1.1 | 2023-10-10 | 602,410 | MIT | 947,589 B | ❌ Unmaintained ~3 y; libopus 1.4 emscripten. High downloads are legacy discord.js-chain driven |
| `opus-decoder` | ✅ | 0.7.12 | 2026-08-27 | 908,538 | MIT | 207,510 B | ❌ Decode-only streaming decoder; no encoder — cannot replace both directions |
| `@evan/opus` | ✅ | 1.0.3 | 2024-02-11 | 78,212 | MIT | 3,668,790 B | ❌ Native-first hybrid; platform table tops out at Node 18 era; stale |
| `opus-encdec` | ✅ | 0.1.1 | 2022-05-12 (modified) | 7,357 | MIT | 5,029,305 B | ❌ Stale since 2021/22 |
| `@audio/encode-opus` + `@audio/decode-opus` | ✅ | 1.3.3 | 2026-12-04 / 2026-09-28 | 33,411 (enc) | MIT (+BSD-3 for enc) | 263,378 B (enc) | ❌ Ogg-container encode/decode, not raw Opus packets — incompatible with Discord voice packets |
| `opuscript` (as spelled in the task) | ❌ 404 | — | — | — | — | — | The real package is **`opusscript`** (double-s), which exists (above) |
| `opus-wasm`, `wasm-opus`, `opus-wrapper`, `opus-encoder` | ❌ 404 | — | — | — | — | — | Do not exist in this registry |

`libopus-wasm` notes: created 2026-05-26, iterated 0.0.1 → 0.5.1 by 2026-12-05;
repo `openclaw/libopus-wasm`; published via GitHub Actions OIDC trusted
publishing (provenance signal); `engines: node >=22` (matches target exactly);
**zero dependencies**; ships libopus **1.6.1** (self-reported by
`loadLibopus()`); MIT package license with libopus BSD-3-Clause reproduced in
`THIRD_PARTY_NOTICES.md` (native likewise ships `deps/opus/COPYING`, BSD).

Why `libopus-wasm` over `opusscript` despite `opusscript`'s sync CJS API
(which would avoid an async refactor): it has had no publish since 2023-10,
bundles libopus 1.4 (2022), and predates current Node. Currency and the
raw-packet 48 kHz/stereo/20 ms default path favour `libopus-wasm`.

## 2. Methodology

All work in scratch dirs **outside** the repo
(`…\Temp\opencode\opus-bench`, plus `opus-wasm-only` / `opus-native-only`
for audit isolation). Repo `package.json`/`node_modules`/sources untouched.

- Fresh installs there only: `libopus-wasm@0.5.1`, `@discordjs/opus@0.11.0`
  (native install script had to be approved via `npm install-scripts approve`,
  mirroring the repo's existing `allowScripts` entry).
- Dev host (caveat: shared Windows host, expect variance): AMD Ryzen 9 3950X,
  win32-x64, **Node v26.13.0** (repo targets Node ≥22.12; native is napi-v3
  ABI-stable and WASM needs Node ≥22, so relative results should transfer —
  absolute numbers will differ on Wispbyte).
- Workload = our use: 48 kHz stereo, 20 ms frames, 960 samples/ch =
  1920 int16 = 3840 B PCM. Inputs: silence; and 64 rotating deterministic
  "speech-like" frames (180/700/1800 Hz sine mix + LCG noise, AM envelope).
  Decode cycles packets produced by the same encoder.
- **Bitrates matched at 64 kbps** (`setBitrate(64000)` / `createEncoder({
  bitrate: 64000})`). This matters: measured defaults differ (native 120,000;
  WASM 64,000) — see §6.
- Sustained throughput: each direction looped ≥3.2 s; per-op latency = median
  of batches of 100 timed with `performance.now()`. Each codec run 3× in fresh
  processes; tables show **medians of the 3 runs**.
- Memory: `--expose-gc`, `gc()` before reads; RSS/heap/external after init
  (post-import) vs after warmup (200 ops) + 1000 encode+decode ops.
- Sizes: fixed speech frame ×100 and silence ×100 on a warmed encoder.
- Three variants measured: native; `libopus-wasm` raw API
  (`encode(Int16Array)→Uint8Array`, `decode→Int16Array`); and
  `libopus-wasm/discordjs` adapter (`encode(Buffer)→Buffer`, same shape as
  `@discordjs/opus`) — the realistic drop-in for our Buffer-based wrapper.
- Cross-compat checks: native→WASM decode, WASM→native decode,
  adapter→native decode; malformed-packet behaviour (both return a
  concealment-length frame rather than throwing for `[1,2,3]`).

## 3. Results (medians of 3 runs, 64 kbps both sides)

| Workload | Native `@discordjs/opus` | WASM raw `libopus-wasm` | WASM adapter (`/discordjs`) |
|---|---|---|---|
| Encode speech — ops/s | **7,125** | 6,156 (86 % of native) | 6,219 (87 %) |
| Encode speech — ms/op (batch median) | **0.140** | 0.162 | 0.160 |
| Encode silence — ops/s | **25,094** | 18,094 (72 %) | 19,219 (77 %) |
| Encode silence — ms/op | **0.039** | 0.055 | 0.052 |
| Decode speech — ops/s | **26,156** | 25,469 (97 %) | 25,531 (98 %) |
| Decode speech — ms/op | **0.036** | 0.039 | 0.039 |
| Decode silence — ops/s | 32,750 † | 39,563 | 42,406 |
| Decode silence — ms/op | **0.020** † | 0.025 | 0.023 |
| Speech packet, fixed frame (median of 100) | 161 B (first 146, range 138–161) | 161 B (first 146, range 137–161) | 161 B (identical) |
| Silence packet, steady state | 3 B | 3 B | 3 B |
| RSS Δ after warmup+1000 ops | +4.30 MB | +1.71 MB | +1.96 MB |
| Heap Δ (same) | +0.02 MB | +0.08 MB | +0.11 MB |
| External Δ (same) | +3.86 MB (native allocations) | +0.40 MB | +0.69 MB |
| RSS after init (whole process) | ~65.5 MB | ~63.8 MB | ~63.8 MB |
| Cold start to first encode (3 fresh procs) | ~109 ms | ~17 ms | ~18 ms |

† Native decode-silence run variance on this shared host was large
(32,250 / 32,750 / 53,469 ops/s; batch-median 0.030/0.020/0.019 ms), the other
workloads/codecs were tight (e.g. WASM encode-speech 6,156–6,219 ops/s across
all runs). Treat silence-decode direction as "parity within noise; tens of µs
either way" — immaterial at realtime rates (below).

Reading of the numbers:

- **Encode speech: WASM ~13–14 % slower** (0.160 vs 0.140 ms/op). Encode
  silence ~25 % slower in relative terms but +0.013–0.017 ms absolute.
- **Decode speech: parity within ~3 %** (0.039 vs 0.036 ms/op).
- Adapter ≈ raw WASM (within noise): the Buffer↔Int16 conversion in the
  adapter is not measurable at this frame size. Either API is viable;
  the adapter minimises wrapper changes.
- **Packet sizes are the same** at matched bitrate: 161 B median for the fixed
  speech frame = 161×8/0.020 ≈ **64.4 kbps** ✔ bitrate sanity confirmed for
  both. Steady-state silence = 3 B both (`fcfffe`). First silence frame after
  speech is a ~230–250 B transition packet on both encoders (encoder state/DTX
  settling) — the bridge will see exactly this when a silent tick follows
  speech; both behave alike.
- **Memory is a non-issue for both** vs 512 MB: codec-attributable growth after
  1000 ops is ≤ ~4.3 MB RSS (native external allocations) vs ≤ ~2.0 MB (WASM);
  whole-process RSS ~64–66 MB is dominated by Node itself. Windows RSS is
  coarse-grained, so treat deltas as approximate lower bounds.
- Corroboration: the `libopus-wasm` README's own Apple-Silicon/Node-26 bench
  (20k iters) reports encode 15,304 (WASM) vs 15,741 (native) ops/s and decode
  38,416 vs 41,280 — same ordering (native slightly ahead), different host/
  bitrate/input hence different absolutes.

### Cross-compatibility

All packets cross-decode (native⇄WASM raw⇄adapter⇄native, correct 3840 B /
1920-sample outputs). Opus packets are a standard wire format, so a
backend swap at `OpusCodec` construction cannot produce undecodable audio
for Discord/the far end; worst case is a one-frame encoder-state reset.

## 4. What this means under Wispbyte constraints (35 % of one core)

Realtime need is tiny: 50 encodes/s (one 20 ms tick) + 50 decodes/s for the
single speaker being received, worst case **5 simultaneous speakers → 5
decodes per tick** (the bridge sums all speakers in the mixer; `AudioBridge`
decodes each speaking user's stream on arrival). Silence ticks still encode
(`pushSipAudioToDiscord` emits a silence frame when SIP is idle/muted).

Per-tick codec CPU at **dev-host speed** (encode-speech + N×decode-speech):

| Case | Native | WASM (adapter) |
|---|---|---|
| 1 speaker: 1 enc + 1 dec | 0.175 ms | 0.198 ms |
| 5-speaker burst: 1 enc + 5 dec | 0.318 ms | 0.353 ms |
| Worst tick as % of the 20 ms period | 1.6 % | 1.8 % |

Sustained realtime CPU (dev speed): encode ≈0.8 % of a core, decode
≈0.2 %/speaker → **~1.8 % of one core worst-case** for WASM.

Budget maths: a 35 % cap grants 0.35 × 20 ms = **7.0 ms of CPU per tick**.
Against the dev-measured worst tick, WASM has **~20× headroom** to that budget
(7.0 / 0.353) and ~56× before a tick would even overrun its 20 ms period.
Decode bursts are therefore safe *even if* the effective Wispbyte core is
several× slower than this dev host (slower silicon + 35 % throttle): a full
10× slowdown still lands at ~3.5 ms/tick. Native's ~10 % worst-tick advantage
(0.318 vs 0.353 ms, i.e. 35 µs) buys nothing material under this constraint.
The rest of the bridge (resampling, mixing, G.711, RTP, discord.js) — not
measured here — will dominate CPU long before Opus does.

## 5. Install / runtime risk and footprint

| Aspect | Native `@discordjs/opus@0.11.0` | WASM `libopus-wasm@0.5.1` |
|---|---|---|
| Packages installed (isolated installs in scratch) | ~60 (audited 60) | **1** |
| `node_modules` footprint | pkg alone 8.70 MB / 322 files on win32 bench (incl. 4.67 MB `.ilk` + 1.21 MB `.node`); isolated tree 5.41 MB before prebuild download | **0.42 MB / 13 files total** (22 KB JS + 377 KB single-file inlined-WASM `.mjs`; no `.wasm` fetch, no `locateFile`) |
| Install script | `node-pre-gyp install --fallback-to-build` — must be allowlisted (new npm blocks it by default; repo already has the `allowScripts` entry, scratch needed explicit approval) | **None** (only `test`/`build`/`prepack`; `prepack` runs at publish time, not install) |
| What install does | Downloads a platform/libc-specific prebuild `.tar.gz` from GitHub Releases via `@discordjs/node-pre-gyp` (→ `tar` extraction); on miss, compiles from bundled opus C sources needing python3 + make + g++ | Copies plain JS files. No network beyond npm, no toolchain, no platform variance |
| Linux prebuild coverage (release v0.11.0 assets, verified via GitHub API) | Node 22 (ABI v127, napi-v3): linux-x64 **glibc 2.35/2.36/2.39/2.41/2.43** and **musl 1.2.6** (arm64 same set); 48 assets total | N/A — one artefact for all platforms/libcs/architectures |
| Failure modes on unknown Wispbyte image | glibc <2.35, musl ≠1.2.6, blocked GitHub egress, or missing build tools on a slim image ⇒ install fails (fallback compile impossible) | Essentially only "npm registry unreachable", same as any pure-JS dep |
| `npm audit` (isolated installs) | **5 vulns (2 moderate, 2 high, 1 critical)**, all in the install chain: `@discordjs/node-pre-gyp@0.4.5` → `tar@6.2.1` (critical advisories incl. hardlink/symlink path traversal, PAX linkpath injection → postinstall RCE on Windows, decompression DoS), `rimraf@3.0.2`, `glob` (≤14.0.5). No upstream fix (per project context); `npm audit fix --force` would downgrade `@discordjs/opus` to 0.2.1 | **0 vulnerabilities**, 1 package, 0 deps |
| Runtime attack surface of the vulns | Install-time only: `tar` runs while extracting the prebuild during `npm install`; it is not loaded by the app at runtime. Exploitation needs attacker control of the extracted tarball (compromised release asset/cache/MITM) — low likelihood, but impact is code execution *during install* (where env/secrets may be present), and the audit findings permanently noise CI gates | No installer code at all; nothing executes at install |
| Runtime API shape | Sync CJS `new OpusEncoder(48000,2).encode(Buffer)` | ESM-only, **async init**: `await createEncoder({bitrate:64000})` / `await OpusEncoder.create(48000,2)` (~17 ms). From our CJS/TS wrapper: `await import('libopus-wasm/discordjs')` in an async factory |
| License | MIT (libopus BSD-3 in `deps/opus/COPYING`) | MIT (libopus BSD-3 in `THIRD_PARTY_NOTICES.md`) |
| Maturity | Long-lived discord.js standard; 0.11.0 published 2026-11-01 | First published 2026-05-26; 0.5.1 on 2026-12-05; single maintainer; OIDC trusted publishing; 293k downloads/wk (ecosystem-driven, treat as adoption signal, not battle-testing proof for voice) |

## 6. Integration gotchas (for whoever implements the switch)

1. **Pin the bitrate explicitly — behaviour change otherwise.** Measured
   defaults: native 120 kbps, WASM 64 kbps. Our wrapper currently sets
   neither, so today's outgoing Discord audio goes out at the native
   120 kbps default. A naive swap silently halves it. Decide intentionally
   (64 kbps is the conventional Discord voice rate and is what this bench
   matched; or set 120000 on WASM) and call `setBitrate` in both backends.
2. **Async construction.** `OpusCodec`'s constructor is sync and is created
   in `AudioBridge`'s constructor (`call-controller.ts:375` instantiates the
   bridge) and synchronously in `probeOpus()` for `npm run diag`. WASM needs
   an async factory (`OpusCodec.create()` awaiting `OpusEncoder.create`),
   propagated to bridge creation; `probeOpus` becomes async. The
   `/discordjs` adapter keeps Buffer encode/decode signatures, so call sites
   in `audio-bridge.ts` (encode per tick, decode per packet) stay sync.
3. **ESM-only from CJS.** `libopus-wasm` exports only `import` conditions.
   Node 22 supports `await import()` of it from CommonJS — the bench did
   exactly this — but a static `require()` will not work; keep the dynamic
   import inside the factory. Types are bundled (`dist/*.d.ts`).
4. **Lifecycle.** WASM handles expose `free()`/`Symbol.dispose`; native
   instances are GC-managed. Not using `free()` in a long-running bridge
   that creates one codec pair per call is acceptable (bench created/freed
   cleanly), but call it on teardown if trivial.
5. **Shared decoder instance (pre-existing, unchanged by switch).** The
   bridge uses one decoder for all speakers' streams; both backends behave
   identically here, and cross-decode is verified — no change needed for
   this decision, noted only so it isn't attributed to the WASM swap.
6. Keeping native as fallback keeps its `allowScripts` entry necessary;
   dropping native entirely would let us delete that entry and the whole
   pre-gyp tree.

## 7. Recommendation

**Adopt `libopus-wasm@0.5.1` as the primary Opus backend behind
`OpusCodec`, with `@discordjs/opus` retained as a startup fallback**
(selected by try/catch around backend init and/or an env override such as
`OPUS_BACKEND=wasm|native`). Reasoning, tied to the constraints:

- **CPU (35 % core): decided by headroom, not by the 14 % encode gap.**
  Worst-case 5-speaker tick is 0.35 ms of codec CPU vs a 7 ms/tick budget
  under the cap (§4) — ~20× margin even before considering that both codecs
  are >100× above the 50 ops/s realtime rate. Native's advantage is tens of
  microseconds per frame; it cannot be the reason to keep native.
- **RAM (512 MB): both fine; WASM slightly better** (RSS Δ +1.7–2.0 MB vs
  +4.3 MB; process baseline ~64 MB either way). Not decisive.
- **Install determinism on unknown constrained Linux: the decisive factor.**
  Native install success depends on the Wispbyte image's libc being a
  listed glibc (≥2.35) or musl 1.2.6, on GitHub-Releases egress, and failing
  that on a C++ toolchain being present. WASM install is two files/copies
  with zero scripts and zero platform variance. On a 512 MB free-tier host
  whose image we don't control, eliminating that failure class is worth far
  more than 35 µs/frame.
- **Security posture:** switching primary-to-WASM (and eventually dropping
  native) removes 59 packages and all 5 audit vulnerabilities — including a
  critical, install-time `tar` chain — from every future `npm install`.
  Keeping native *only as fallback* honestly limits this win: its install
  script still runs at install time (though a now-optional native dep that
  fails to install should ideally not block the app — verify npm behaviour
  on the target npm version if adopting optional-dependency fallback).
  If the team wants the audit chain fully gone, drop native after a soak
  period on WASM; the wrapper makes that a one-line removal.
- **Risk bound:** the WASM package is 0.5.x and 7 months old. Mitigations:
  version-pin it (`0.5.1` exact), keep the native fallback path compiled in
  and exercised by `probeOpus`/diag, rely on verified packet cross-compat,
  and re-run this bench on any major bump. `opusscript` was rejected as the
  fallback-of-choice (unmaintained since 2023, libopus 1.4).

If the team prefers zero change now: "keep native" is *defensible* — its
prebuild matrix covers Node 22 linux-x64 glibc≥2.35/musl today and the
vulns are install-time only — but it bets every fresh deploy on the
Wispbyte image matching that matrix and keeps the vulnerable installer in
the supply chain. Given measured parity, that bet buys nothing.

### Suggested implementation sketch (not done in this task)

```ts
// opus-codec.ts — async factory, Buffer-shaped both ways
static async create(sr = 48000, ch = 2, bitrate = 64000): Promise<OpusCodec>
  // 1) try libopus-wasm/discordjs: await import(...); OpusEncoder.create(sr,ch); setBitrate(bitrate)
  // 2) catch -> require('@discordjs/opus'); new OpusEncoder(sr,ch); setBitrate(bitrate)
  // encodeStereoPcm48 / decodeToStereoPcm48 unchanged (sync, Buffer in/out)
```

Propagate `await` to `AudioBridge` construction in `call-controller.ts`,
make `probeOpus()` async, pin `libopus-wasm@0.5.1`, decide the bitrate
(§6.1), and add a cross-decode smoke test (encode with one backend, decode
with the other) to the test suite.

## 8. Caveats

- Dev host ≠ Wispbyte: Windows/Ryzen 3950X/Node 26, shared and variably
  throttled (visible in native run-to-run spread). Relative comparisons are
  the reliable output; absolute Wispbyte numbers need one on-host run
  (the bench harness is ~150 lines and fits in `diag`).
- Synthetic speech-like frames, single-threaded sequential ops (matches the
  bridge's event-loop usage); no jitter buffer, resampling, mixing, or
  network effects measured.
- Registry/download/maturity figures are as observed in this environment
  on 2026-12-11 and will drift; re-verify before acting on them.
- Scratch artefacts (bench harness, raw JSON runs, isolated audit installs)
  live outside the repo under `%TEMP%\opencode\opus-bench*` and were not
  committed; the repo change from this task is this document only.

## Appendix: headline raw runs (medians used above)

Per-run ops/s — native: encSpeech 7125/5969/7219, decSpeech 21625/26156/28063;
WASM raw: encSpeech 6219/6156/6156, decSpeech 25688/25469/25219;
WASM adapter: encSpeech 6188/6219/6219, decSpeech 25656/25531/25469.
Packet sizes were identical across all 9 runs (speech median 161 B,
silence steady-state 3 B, smoke packet 246 B at 64 kbps).
