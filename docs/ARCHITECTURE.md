# Architecture — Discord SIP Voice Bridge

## Design constraints (drive every choice below)

- Wispbyte free tier: **512 MB RAM, 1 GB disk, ~35% of one CPU core**, one
  Discord bot per instance, no root, no daemons like Asterisk/FreeSWITCH.
- Targets (verified by `npm run diag`, not assumed): <150 MB RSS idle,
  <300 MB during a call.
- One active telephone call at a time (M1 scope; busy response otherwise).

## Module map

```
src/
  index.ts                 wiring: env -> store -> controller -> Discord bot -> shutdown
  config/env.ts            .env file + process.env resolution, spec defaults
  config/store.ts          persistent JSON config (atomic write, sanitised)
  util/logger.ts           leveled logger with secret redaction
  core/types.ts            shared contracts (config, call summary, states)
  core/metrics.ts          counters/gauges incl. runtime RSS/CPU
  core/call-controller.ts  call state machine + Discord notification lifecycle
  sip/parser.ts            SIP message parse/build (compact forms normalised)
  sip/digest.ts            RFC 2617/7616 digest (MD5 + SHA-256)
  sip/sdp.ts               SDP parse/build, G.711 codec selection
  sip/sip-ua.ts            minimal SIP UA: REGISTER/INVITE/ACK/BYE/CANCEL/OPTIONS,
                           digest auth, refresh/backoff, RTP socket(s), RFC 4733 DTMF
  media/g711.ts            G.711 A-law/u-law (canonical tables)
  media/resample.ts        8k <-> 48k linear resampling (x6 / box-average /6)
  media/rtp.ts             RTP parse/build, RFC 3550 jitter/loss tracker
  media/jitter-buffer.ts   bounded (5 pkt / 100 ms) reordering buffer with PLC hook
  media/mixer.ts           multi-speaker mixer at 48 kHz mono, bounded per-user queues
  media/dtmf.ts            DTMF tone generation + RFC 4733 telephone-event payloads
  media/tones.ts           UK ring cycle (400+450 Hz, 2s/4s) + silence frames
  bridge/opus-codec.ts     @discordjs/opus wrapper (+ load probe for diagnostics)
  bridge/audio-bridge.ts   the bidirectional bridge (single 20 ms tick, see below)
  discord/notifications.ts embed/button builders + message post/update
  discord/wizard.ts        /sip setup interactive wizard
  discord/client.ts        slash commands (/sip, /call), buttons, permission gates
  diag/diagnostics.ts      capability probes (binds, DNS, TCP/TLS, STUN, opus/DAVE)
  diag/diag-cli.ts         standalone `npm run diag` entry point
```

SIP and Discord only meet in `core/call-controller.ts` + `bridge/audio-bridge.ts`.
The bridge talks to a structural `SipAudioPort` interface (`session()`,
`sendEncodedFrame()`, `sendDtmf()`), so the SIP implementation can be replaced
without touching the Discord/audio code.

## Dependency decisions (pinned exactly — see package.json)

| Package | Pin | Why |
|---|---|---|
| `discord.js` | 14.28.1 | Current v14 line; slash commands, embeds, select menus. |
| `@discordjs/voice` | 0.19.2 | Current voice lib; **DAVE end-to-end voice encryption** is mandatory on Discord since 2026-03-02 (error 4017) and 0.19.x bundles the required `@snazzah/davey` module. Fixed Feb–Mar 2026 padding bug (#11449, in 0.19.2). Requires Node ≥ 22.12. |
| `@snazzah/davey` | transitive `^0.1.9` via voice | DAVE/MLS implementation (Rust NAPI-RS, prebuilt for linux x64/arm64 gnu+musl, win32, darwin). Not pinned to 0.2.0 — voice 0.19.2 is tested against 0.1.x. |
| `libopus-wasm` | 0.5.1 (M8) | **Primary Opus backend.** Pure WASM (0 deps, no install scripts), implements the Buffer-shaped `/discordjs` adapter. Benchmarked vs native at matched 64 kbps: encode ~86–87% of native speed, decode ~97–98%, identical packet sizes, lower RSS — and worst-case codec CPU ≈0.35 ms/tick vs a 7 ms budget at the 35% cap (`docs/OPUS-BENCHMARK.md`). Eliminates the native install chain and its audit findings. |
| `@discordjs/opus` | 0.11.0 (**optional** dep in repo, M8) | Native fallback behind `OpusCodec` if WASM init ever fails (override `OPUS_BACKEND=native`). It is an *optional* dependency in the repo manifest and **absent from the production deploy manifest/lockfile entirely** (its only other path in, the `prism-media` peer, is `optional:true`, so npm never auto-installs it) — verified by a simulated production install: `npm audit` on the deploy lockfile reports **0 vulnerabilities**, and the `node-pre-gyp → tar` chain never runs on Wispbyte. (Note: `--omit=optional` must NOT be used at install time — it would also skip the `@snazzah/davey` platform package.) Bitrate is pinned to 64 kbps explicitly on both backends (native default is 120 kbps, WASM 64 kbps). |
| `libsodium-wrappers` | 0.8.4 | Encryption backend expected by parts of the voice stack for non-DAVE sessions. |
| dev: `typescript` 5.9.3, `tsx` 4.23.15, `@types/node` 26.6.12 | — | Build/test only; runtime image does not need tsx. |

Deliberately **not** used:

- **SIP.js** — its standard transport is WebSocket; it does not natively speak
  UDP/TCP to conventional SIP trunks (spec §3 warning, confirmed by research).
- **A third-party SIP UA library** — research (RESEARCH.md §3) found no
  maintained pure-JS user agent for conventional UDP/TCP SIP accounts:
  `sip` is ~7 years stale and low-level, `sipjs-udp` is a stale POC,
  PJSIP has no viable maintained Node binding for constrained Linux images,
  and drachtio requires a C++ sidecar (excluded by hosting constraints).
  We therefore implement a **minimal SIP UA** (`src/sip/`) covering exactly
  what a telephone endpoint needs — documented as a conscious, tested
  trade-off, with the fake-provider loopback test as evidence.

## SIP layer

- Transports: **UDP** (dgram) primary; **TCP/TLS** (net/tls) with
  Content-Length stream framing. Configurable via `SIP_TRANSPORT`.
- REGISTER with Digest auth (401/407 challenge, MD5 or SHA-256), `rport`
  requested so the registrar's Via `received=/rport=` reveals our public
  mapping; refresh at 75% of granted Expires; exponential backoff 5 s → 60 s.
- Inbound INVITE only (outbound calls are post-M1 architecture room).
  While busy → `486 Busy Here`. Caller CANCEL → `200` + `487`.
  Ring timeout with no answer → `480` (provider voicemail/forwarding rules apply).
  Reject button → `603 Decline`. No common G.711 codec → `488`.
- SDP: offers/answers with PCMA(8)/PCMU(0) + telephone-event; codec and
  payload types taken from the *remote SDP* (not hardcoded).
- **Symmetric RTP**: the UA learns the actual source address of inbound RTP
  and sends replies there, which is what makes audio work behind NAT and on
  hosts without inbound port forwarding — provided outbound UDP works and
  the provider's RTP reaches our bound port at all (see MILESTONES blockers).
- Keepalive: inbound OPTIONS answered `200`; outbound OPTIONS every 60 s
  while registered; registration refresh doubles as liveness.
- RTP port pool from `RTP_PORT_MIN..MAX`, one bound socket per call.
- The UA owns RTP sequence/timestamp/SSRC counters and wraps encoded G.711
  frames (`sendEncodedFrame`), so RFC 4733 DTMF shares the same RTP session
  correctly. DTMF received → `dtmf` event; sent → RFC 4733 when negotiated,
  else the bridge inserts in-band G.711 tones.

Known v1 limitation: **no SRTP**. Providers that mandate SRTP trunking
(e.g. sipgate trunking) need `SIP_TRANSPORT` + SRTP support added later;
plain G.711 RTP providers (most UK examples in RESEARCH.md) work as-is.

## Audio bridge

Single 20 ms tick drives both directions; every queue is bounded, so delayed
audio cannot accumulate:

```
SIP side                                    Discord side
RTP ─► jitter buffer (100 ms)               receiver.subscribe(userId, opus)
      ─► G.711 decode (PCMA/PCMU)                 ─► Opus decode ─► stereo→mono
      ─► 8 kHz ─► 48 kHz (x6 linear)               ─► mixer (48 kHz mono)
      ─► Opus encode (48 kHz stereo)               ─► 48 kHz ─► 8 kHz (÷6 avg)
      ─► AudioPlayer (StreamType.Opus)             ─► G.711 encode ─► UA sendEncodedFrame
```

- **One shared mixer** for all Discord speakers (never an encoder/RTP stream
  per user): sum with 0.9 gain + hard clipping; per-user queues capped at
  20 frames with oldest-drop. Caller hears simultaneous speakers.
- Mixing at 48 kHz then downsampling once is cheaper than per-user
  downsampling and keeps the mixer reusable; cost is trivial at this scale.
- No-speaker / muted / packet-loss → generated silence at the same cadence,
  so RTP timestamps and Discord packets never stall.
- Bots (and the bot itself) are ignored on receive by default; mute/deafen
  handled via Discord state + explicit bridge mute flags (`/call mute`).
- Ringing: the same AudioPlayer stream carries locally generated UK ring
  (400+450 Hz, 2 s on / 4 s off) until answer switches the source to live
  SIP audio with no reconnect.
- If Discord voice is lost for >5 s mid-call, the controller hangs up the
  SIP leg rather than leaving the caller connected to silence.

## M9 audio pipeline & HD codecs (added 2026-12-11)

Measured defects in the original pipeline (scripts/quality-baseline.mjs) and their fixes:

- **Shared Opus decoder across speakers** destroyed intelligibility (SNR ~2 dB
  interleaved two-speaker test). Now one stateful `OpusDecoderInstance` per Discord
  speaker, with per-user serialised decode chains; measured ~120 dB (≈bit-identical).
- **Byte-stream packet boundaries** were timing-dependent luck. The bridge now uses
  object-mode streams throughout (one stream item == one Opus packet), a master stream
  piped into disposable per-resource streams (the voice library destroys a resource's
  underlying stream on every state change — verified in its source), a 200 ms priming
  cushion, and recreate-on-idle recovery.
- **Scheduling:** `setInterval` replaced by a monotonic `DeadlineScheduler` (deadline
  accounting, skipped-deadline resync, no burst catch-up; lateness metrics via
  `/sip audio-stats`).
- **Jitter buffer:** arrival-deadline adaptive playout (40–80 ms target), split loss
  accounting (network vs overflow vs late vs duplicates), wrap-safe sequencing,
  variable packet durations. Live baseline had shown ~27% loss at the old 5-packet
  fixed queue on the throttled host; capacity is now 12 with per-tick resync discard.
- **Resamplers:** windowed-sinc polyphase FIR (stateful, exact rational phase),
  replacing linear interpolation/box average. Measured: image rejection 5.1→69.9 dB,
  alias rejection 0→>87 dB, passband droop −2.7 dB→0.00 dB @3.4 kHz.
- **Mixer:** tanh soft limiter (bound = ceiling·32767, never hard-clips) + gentle
  AGC (±12 dB, frozen in silence) + peak/RMS/clipping metrics.
- **Codec abstraction** (`src/media/codec.ts`): every SIP codec presents the same
  mono-PCM-at-its-own-rate interface. Negotiation preference Opus → G.722 → PCMA →
  PCMU (`SIP_CODEC_PREFERENCE`), selecting only codecs present in the remote SDP;
  RTP timestamps advance by the negotiated **clock rate**, never payload byte length.
- **G.722:** self-contained TS implementation transliterated from the public-domain
  SpanDSP/CMU reference; bit-exact vs ITU G.191 conformance vectors in tests
  (no usable maintained JS package exists — `docs/G722-NOTES.md`).
- **SIP Opus:** RFC 7587 via the existing libopus-wasm (raw API): dynamic PTs,
  `opus/48000/<ch>` + `useinbandfec=1` answer fmtp, native PLC, variable durations.
  No packet forwarding shortcut — decode→mix→encode keeps multi-speaker mixing correct.
- **Discord Opus (Phase D):** bitrate configurable (`DISCORD_OPUS_BITRATE`, default
  96 kbps), complexity configurable (`DISCORD_OPUS_COMPLEXITY`, default 9), optional
  mono encode (`DISCORD_VOICE_MONO`, off by default — stereo remains the safe choice).

Verification: `docs/QUALITY.md` (before/after bench, CPU table ≤0.9% core per op at
realtime rates, 60-minute-equivalent soak flat, latency budget ~64–106 ms, WAV samples
in `quality-samples/`). HD negotiation against a real provider remains operator-verified
per call via the `[sip] call media negotiated` log line and `/sip audio-stats`.

## Discord layer

- Bot account only (`DISCORD_TOKEN`), intents: Guilds + GuildVoiceStates
  (no privileged members/message-content intents needed).
- `/sip *` admin commands, `/call *` authorised-user commands; authorisation
  re-checked on every button/select interaction. Role selectors use Discord's
  native components; the setup wizard needs no manual IDs or JSON editing.
- Call notifications are embeds with buttons; duration updates at most every
  15 s (rate-limit safe). Ended/missed/rejected update the original message.
- Voice: `joinVoiceChannel` + receiver subscriptions; DAVE handled
  transparently by @discordjs/voice 0.19.2 + davey. Receiving is not just
  "join and play files": per-user Opus streams are decoded and mixed live.

## Configuration & security

- Secrets (Discord token, SIP password) only in `.env`/host env; scrubbed
  from every log line (defence-in-depth regex for Authorization headers too).
- Non-sensitive profile in `data/config.json`, validated + clamped on load,
  written atomically (temp file + rename). Caller ID can be hidden/masked.
- No call recording, no audio storage, no external DB/panel.
- Bridging into Discord does **not** make the SIP leg end-to-end encrypted —
  stated in README/Discord embeds where relevant. (Discord voice itself is
  DAVE-encrypted between Discord clients and Discord's servers.)

## Resource budget

Idle: Discord gateway + SIP socket + registration timer only (no audio
threads, no ffmpeg). Per call: one Opus encoder, one decoder, mixer sums
(≤ ~5 speakers tested), G.711 at 8 kHz. All well within 35% CPU on paper;
`npm run diag` measures idle RSS on the target host, and a 60-minute soak
test is listed as a real-world acceptance step in MILESTONES.md.
