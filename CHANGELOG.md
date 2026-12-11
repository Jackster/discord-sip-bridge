# Changelog

All notable changes to the Discord SIP Voice Bridge are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/); versions are
tagged on GitHub (`gh release` notes mirror the entries below).

## [0.2.0] — 2026-12-11

Big audio-quality and deployment milestone. Live-verified on Wispbyte free tier:
boot/install, GitHub clone/pull deployment, Discord connection, SIP registration
over TLS, incoming calls, and sustained two-way audio.

### Added

- **HD voice codecs** — G.722 (bit-exact vs ITU conformance vectors) and SIP Opus
  (RFC 7587, via the existing WASM Opus), negotiated automatically with preference
  Opus → G.722 → PCMA → PCMU (`SIP_CODEC_PREFERENCE`). Only codecs your provider
  actually offers are ever selected; the negotiated codec is logged per call
  (`[sip] call media negotiated: codec=…`).
- **`/sip audio-stats`** — per-direction pipeline statistics (jitter loss split,
  mixer clipping, scheduler lateness, decoded levels). No audio content.
- **Diagnostics v2** (`npm run diag`): PASS/FAIL/WARNING/NOT TESTED across 17
  checks; `--listen` inbound-INVITE proof mode; `--voice-check` live DAVE join
  test; `--report` sanitised copyable report. SIP auth/registration is probed
  through the real SIP stack.
- **Guild binding** — `DISCORD_GUILD_ID` hard-binds the bot to one Discord server
  (first `/sip setup` binds if unset); `DISCORD_OWNER_ID` owner allowance.
  Administrators of other servers can no longer reconfigure the bot.
- **Deployment package** — `npm run package:deploy` builds
  `discord-sip-bridge-deploy.zip` (compiled JS + production lockfile, WASM-first,
  **0 audit vulnerabilities**). Works alongside the GitHub Clone/Pull flow;
  `start.sh` is committed at the repo root and handles both paths (including
  building from TypeScript on fresh clones with the pinned compiler).
- New optional env vars: `SIP_CODEC_PREFERENCE`, `SIP_OPUS_BITRATE` (64k),
  `DISCORD_OPUS_BITRATE` (96k), `DISCORD_OPUS_COMPLEXITY` (9), `DISCORD_VOICE_MONO`
  (off), `SIP_KEEPALIVE_INTERVAL` (30).

### Changed (audio pipeline — Phase A/B measured fixes)

- **Per-speaker Opus decoders** (was one shared decoder: measured SNR ~2 dB with
  two speakers; now ~120 dB). One shared mixer retained.
- **Polyphase FIR resampler** replaces linear/box-average: image rejection
  5.1→69.9 dB, aliasing 0→>87 dB, passband droop −2.7→0.00 dB.
- **Adaptive jitter buffer**: arrival-deadline playout (40–80 ms target), split
  loss accounting (network/overflow/late/duplicates), variable packet durations.
- **Mixer**: tanh soft limiter + gentle AGC + peak/RMS/clipping metrics
  (was hard clipping).
- **Deadline scheduler** replaces `setInterval` (monotonic deadlines, no burst
  catch-up after stalls; lateness metrics).
- **Object-mode packet streams** end-to-end (one item = one Opus packet) and a
  disposable-stream resource model so voice-library stream destruction can
  never kill the output (was a live-verified cause of calls going silent).
- Discord-bound Opus now encodes at **96 kbps** by default (was fixed 64 kbps).
- SIP RTP timestamps now advance by the negotiated **clock rate** (required for
  Opus @48 kHz; previously by payload byte length).

### Fixed

- One-way audio at call start (player/ tick ordering deadlock).
- Audio dying 30–60 s into calls (player silence-padding burn-down on CPU
  stalls + library destroying the shared output stream) — now cushioned and
  self-recovering.
- ~200 ms one-way caller→Discord latency from permanent output cushion
  (cut to 60 ms; recreate-on-idle is the backstop).
- Quiet-provider audio: slow inbound makeup gain with peak cap + fast release
  (no saturation on loud transients).
- Throttle-stall jitter saturation (buffer 12→24 packets, resync discard).
- SIP hardening from RFC review: 64 KiB stream cap, RFC 5626 CRLF keepalives,
  digest nonce-count + stale-nonce retry, CANCEL-after-ACK → 481, duplicate
  INVITE/BYE handling, Content-Length truncation, TLS validation.
- Build trap: host images' newer global `tsc` rejects this tsconfig — startup
  now always uses the project's pinned TypeScript.

### Known limitations (unchanged)

- No SRTP: providers mandating SRTP media will sound unintelligible
  (plain-RTP answers are honoured by some, as live-tested).
- HD codec *selection* is implemented and test-verified; whether a given
  provider/account negotiates G.722/Opus is confirmed per call from the
  `call media negotiated` log line. 60-minute realtime soak is operator-side.
- One call at a time; outbound calls not yet implemented.

## [0.1.0] — 2026-12-10

Initial implementation: Discord bot + SIP UA (UDP/TCP/TLS registration, digest
auth, INVITE handling, G.711 RTP), bidirectional audio bridge with jitter
buffer and mixing, slash commands + setup wizard, persistent config,
diagnostic tool, Wispbyte deployment guides. 100 automated tests.
