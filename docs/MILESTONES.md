# Milestone status

Legend: **Impl** = implemented in code · **Auto** = verified by automated tests ·
**Real** = verified against live services/hardware · **Blocked** = cannot proceed
without resources only the project owner has (Wispbyte instance, Discord bot
token, SIP account, phones/Discord clients).

Automated evidence (updated 2026-12-11, M9): `npm run typecheck` clean;
`npm test` **150/150 pass** (media 61 · SIP unit+loopback+RFC-review 41 ·
codecs/G.722 18 · Discord builders 10 · guild-binding 6 · core/config/controller 8 ·
bridge/opus 2 · quality 4).
`npm run build` succeeds; `npm run diag` (v2) runs end-to-end locally and from a
**simulated production install** of the deployment ZIP in a clean temp dir
(32 packages, WASM Opus PASS, DAVE PASS, deploy-lockfile audit **0 vulnerabilities**).
First live Wispbyte boots (2026-12-11): Node 22.23.4 ✓, production install ✓
(32 pkgs), GitHub clone+pull ✓, Discord connected (RingRing) + commands registered ✓,
diag on-host: RSS 47 MB (cgroup limit 589 MB), WASM Opus ✓, DAVE loads ✓,
Discord REST auth ✓, UDP binds ✓, DNS ✓, **outbound UDP works (STUN PASS)**.
Two live traps found & fixed: (1) ZIP unarchived into a subfolder →
`start.sh` is now self-locating (simulation-verified); (2) the image's global
`tsc` is TS6+ and rejects `moduleResolution: node` → `start.sh` now always builds
with the pinned local TypeScript 5.9.3. **Open:** SIP registration to sipgate.co.uk — UDP 5060 times out despite working
outbound UDP; `tcp`+5061 got ECONNRESET (5061 is TLS-only at sipgate — wrong pairing).
**Update:** `tls`+5061 **proven live** — diag probe completed a full authenticated
REGISTER over TLS from Wispbyte (401→digest→200; a second immediate probe timed out,
consistent with provider throttling of rapid re-registrations — pace restarts).
Diag's standalone TLS probe had a bug (listened for `connect`, TLS sockets emit
`secureConnect`) — fixed and verified. Remaining live steps: bot registration over
TLS (env `SIP_TRANSPORT=tls`), `/sip setup`, dial test; if the account is sipgate
*trunking*, media may additionally require SRTP (known v1 limit).

**Nothing below is marked Real against live Discord/SIP/Wispbyte** — no accounts
were available in the build environment, and mocked tests are not proof of live
interoperability (spec §18).

## M0 — Hosting and library feasibility

| Item | Status |
|---|---|
| Library selection (discord.js 14.28.1, @discordjs/voice 0.19.2 + davey DAVE, @discordjs/opus 0.11.0) | Impl · Auto (modules load; voice receiver API verified against installed 0.19.2 typings) |
| DAVE compatibility | Impl via @discordjs/voice 0.19.2 (mandatory-DAVE fixed padding bug #11449 included). **Real: Blocked** — needs a live guild + clients. Upstream welcome-at-transition bug #11653 remains open in 0.19.2 (reconnect risk, see RESEARCH.md) |
| Wispbyte runtime/network facts | Research doc written; key unknowns (inbound UDP on the single free port, outbound UDP/TCP to arbitrary hosts, glibc/ABI for prebuilds) are **not publicly verifiable** |
| Diagnostic tool | Impl · Auto (ran locally; STUN/DNS/bind/TCP probes work). On-service verdict: **Blocked** on owner running `npm run diag` on Wispbyte |

## M1 — Discord bot and configuration

| Item | Status |
|---|---|
| Discord auth (bot token, intents), slash command registration | Impl · Auto (builders/permission helpers tested with stubs). **Real: Blocked** (needs token) |
| Persistent config (atomic JSON, validation, survives restart) | Impl · Auto (store round-trip + temp-file rename tested) |
| Interactive `/sip setup` wizard | Impl · Auto (components wiring compiles; live Discord UX unverified) |
| Join/leave voice channels | Impl (controller + bridge). **Real: Blocked** |

## M2 — SIP telephone endpoint

| Item | Status |
|---|---|
| REGISTER + Digest (MD5/SHA-256, MD5-sess), refresh at 75% Expires, backoff | Impl · Auto (fake-provider loopback verifies challenge/response values and `received=/rport=` learning) |
| Incoming INVITE, 180/200/ACK, busy 486, CANCEL→487, BYE, 603 reject, 480 timeout (controller) | Impl · Auto (loopback; controller-level paths covered by fake-UA tests) |
| SDP G.711 PCMA/PCMU + telephone-event, offered payload types honoured | Impl · Auto |
| RTP send/receive, symmetric learning | Impl · Auto (loopback: provider receives our RTP at its source endpoint, PT 8) |
| TCP/TLS transports | Impl · **Auto-verified at M8** (fake TCP/TLS providers: fragmentation, coalescing, CRLF keepalives, cert validation). Live provider still pending |
| Live provider registration/call | **Blocked** (needs SIP account) |

## M3 — Discord audio proof of concept

Impl · Auto at pipeline level (bridge test: Opus-encoded Discord speech decoded →
mixed → G.711). **Real: Blocked** — DAVE receive/transmit with multiple real
Discord clients is the #1 remaining live test.

## M4 — Bidirectional SIP audio bridge

Impl · Auto (bridge test: SIP RTP→jitter→G.711→48 kHz→Opus path exercised via
fake ends; Discord tone measured in outbound G.711 energy; mute produces pure
A-law silence). Shared mixer, bounded queues, silence generation, DTMF
(RFC 4733 + in-band fallback) all implemented and unit-tested.
**Real: Blocked** (full-duplex live conversation, <300 ms latency target and
5-speaker test need live endpoints).

## M5 — Complete call workflow

Impl · Auto (embed/button builders, keypad, wizard, controller guards tested).
Ringing tone = locally generated UK cycle. Missed/rejected/cancelled update the
original notification (implemented; live Discord rendering unverified).
Auto-answer implemented with empty-channel guard (`answerWhenEmpty`).

## M6 — Reliability and optimisation

| Item | Status |
|---|---|
| State machine + idempotent teardown, timer/socket release | Impl · Auto (controller tests; loopback clean stop) |
| Reconnection: SIP backoff, voice-lost→hangup after 5 s, registration refresh | Impl · Auto (partial — voice lifecycle against live Discord unverified) |
| Resource targets <150 MB idle / <300 MB call | Diag measured 69 MB RSS for the diagnostic process locally (indicative only). **Real: Blocked** (60-min soak on target hardware not yet run) |
| Security review | Secrets redacted from logs (tested); permission re-checks on interactions; no recording/storage. `npm audit --omit=dev`: 7 vulns, **all install-time only** in the `@discordjs/opus → node-pre-gyp → tar/rimraf/glob` chain (no upstream fix; runtime process never loads tar). Exit route if unacceptable: switch Opus backend to `libopus-wasm` (no native install chain) |

## M7 — Wispbyte deployment

Deployment guide + startup commands + env/port guidance written
(`docs/DEPLOYMENT.md`). **Real-world testing on Wispbyte: Blocked** — requires
the owner's free instance; run `npm run diag` there first, then the §7 checklist.

## Acceptance criteria (§18) — current evidence

- [ ] Operates within Wispbyte free limits — *diag tool ready; unverified on-service*
- [ ] Registers with a conventional SIP account — *loopback-verified vs fake provider; live account pending*
- [ ] Real telephone call reaches the bot — *pending live test (also settles inbound-UDP question)*
- [ ] Bot joins configured voice channel / authorised user can answer — *implemented; live pending*
- [ ] Discord users hear caller; caller hears multiple Discord users; both speak simultaneously — *pipeline verified with fakes; live pending*
- [ ] Join/leave mid-call; either side terminates; busy response; returns to idle — *implemented; busy+termination loopback-verified*
- [x] Configuration survives restarts — *atomic-write store tested*
- [x] Registration renews — *refresh scheduling implemented + loopback Expires handling tested*
- [x] No audio resource leak between calls — *idempotent finishEnd releases bridge/sockets/timers; loopback stop clean*
- [ ] 60-minute call within limits; ≥5 simultaneous speakers — *pending live soak*
- [x] Credentials never exposed — *log redaction tested; Authorization never logged (loopback asserts)*

Consecutive/missed/rejected/cancelled/disconnect cases are covered in code and
partially in tests; live repetition of each scenario is part of the on-service
checklist in DEPLOYMENT.md §7.

## M8 — Deployment readiness & SIP interoperability

| Workstream | Status |
|---|---|
| Deployment ZIP (`npm run package:deploy` → `discord-sip-bridge-deploy.zip`, 83 KiB) | Impl · Auto (contents verified: compiled `dist/`, production manifest+lockfile, `.env.example`, `data/`, `start.sh`, `DEPLOY.txt`; no `node_modules`/tests/Git/`.node` binaries — script asserts). Simulated clean production install ran diag green. **Real on Wispbyte: Blocked** |
| Native deps on Linux/Node 22 | Opus no longer native by default (WASM). `@snazzah/davey` prebuilds exist for linux-x64/arm64 gnu+musl (verified from lockfile/release assets). On-host install remains owner-tested |
| GitHub deployment research | Done (`docs/GITHUB-DEPLOYMENT.md`): Clone/Pull + `AUTO_UPDATE` verified; push-triggered deploy **not verified**; must explicitly select Node 22 image (default may be 19); 14-day login / 30-day storage gotchas documented |
| Single-port hosting | Impl · Auto: persistent TCP/TLS signalling with RFC 5626 CRLF keepalives (tested vs fake TCP provider incl. fragmentation/coalescing), configurable keepalive interval, advertised RTP port override (`SIP_PUBLIC_ADDRESS=host:port`, tested), symmetric RTP + rport (pre-existing). Single-socket SIP+RTP multiplexing **deliberately not implemented** — documented Option A (TCP signalling + RTP bound to the allocated port) avoids needing it |
| Diagnostics v2 (§3 list) | Impl · Auto (local + simulated-install runs). PASS/FAIL/WARNING/NOT TESTED for all 17 required areas; outbound UDP vs inbound reachability explicitly distinguished; SIP auth/registration probed through the real UA (live-provider run still owner-side); `--listen` INVITE mode and `--voice-check` DAVE join implemented; sanitised copyable report (`--report`). No credentials in any output |
| SIP RFC review (§4) | Done (`docs/SIP-REVIEW.md`): 23 new tests (41 SIP total). Fixed: 64 KiB stream cap, CRLF keepalive both directions, per-nonce digest counter + stale retry, advertised RTP port, private-SDP warning, registration failure classification (status+reason), CANCEL-after-ACK→481, CANCEL/duplicate-INVITE during accepting, Content-Length truncation, TLS `secureConnect`. Residual risks documented (no SRTP/UDP retransmit/IPv6/SRV; `>64 KiB` TCP messages torn down) |
| Operator setup (§5) | Impl · Auto: minimum config = `DISCORD_TOKEN` + `SIP_HOST/USERNAME/PASSWORD`; defaults elsewhere. Guild binding: `DISCORD_GUILD_ID` hard-bind > first-setup profile binding > unbound; `DISCORD_OWNER_ID` owner bypass; enforced in `/sip`, `/call`, and buttons (6 tests). Exact 8-step workflow in `docs/DEPLOYMENT.md` |
| Live-debugging logging (§6) | Impl: distinct log lines for registration failure class (401/403/timeout/DNS), invite-not-arriving guidance (`--listen`), voice join/DAVE failures (4017 hints), no-RTP-after-answer watchdog (one-way audio), wrong-RTP-destination (private-SDP warning), codec 488, event-loop lag + cgroup memory in diag/`/sip status`. Copyable sanitised report via `--report` |
| Opus dependency review (§7) | Done (`docs/OPUS-BENCHMARK.md`): `libopus-wasm@0.5.1` encode 86–87% / decode 97–98% of native at matched 64 kbps, identical packets, ~20× CPU headroom under the 35% cap. **Switched**: WASM primary behind `OpusCodec` (async factory, bitrate pinned), native `@discordjs/opus` → optional dep (repo only; absent from deploy manifest). Cross-decode test green. Deploy-lockfile audit: **0 vulns** (repo full-tree audit still shows the optional native chain locally — install-time only, never on Wispbyte deploys) |
| Security review | Prod install: 0 audit vulns, no install scripts needed. Guild binding + owner model; log redaction incl. Authorization headers; caller masking in listen mode; TLS certificate validation enforced (tested with self-signed cert + positive control). Remaining accepted risks: WASM package is young (0.5.x, mitigated by pinned version + compiled native fallback); embedded test-only self-signed PEM in `test/sip-review.test.ts` is not a credential |

**Exact operator steps to begin live testing** (full detail in `docs/DEPLOYMENT.md`):
1. Create Wispbyte Node instance; select **Node 22** image explicitly.
2. Upload+unzip `discord-sip-bridge-deploy.zip` (or GitHub Clone per `docs/GITHUB-DEPLOYMENT.md`).
3. Set `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `SIP_HOST`, `SIP_USERNAME`, `SIP_PASSWORD` (+ recommended `DISCORD_GUILD_ID`; port vars per single-port Option A).
4. Startup: `npm install --omit=dev --no-audit --no-fund && sh start.sh` (do not add `--omit=optional`).
5. Temporarily run `npm run diag` → confirm PASS lines (Node, Opus, DAVE, binds, SIP registration); copy the report block if anything FAILs.
6. `npm run diag -- --listen 60` → dial the number → expect INVITE PASS (proves inbound path on this host).
7. Restore startup command, start bot, `/sip setup` in Discord, `/sip status`.
8. Dial again; answer from Discord; verify two-way audio, then run the §18 scenarios (missed/rejected/cancelled/concurrent-busy/repeat calls).

## M9 — HD voice & audio quality

| Phase | Status |
|---|---|
| A — Baseline audit | Impl · Auto (`scripts/quality-baseline.mjs`): shared-decoder SNR 1.9/1.5 dB; resampler image rejection 5.1 dB, alias 0 dB, droop −2.7 dB; live jitter loss ~27% at old buffer |
| B1 — Per-speaker Opus decoders | Impl · Auto (separate decoders ≈120 dB vs reference in bench + `test/quality.test.ts` 5-speaker interleave regression; disposed on stream end/stop) |
| B2 — Opus packet boundaries | Impl · Auto (object-mode streams end-to-end, master→disposable piped streams, bounded backpressure drop counter) |
| B3 — Deadline scheduling | Impl · Auto (`DeadlineScheduler`: monotonic deadlines, skip-resync, no burst catch-up; lateness/skips in `/sip audio-stats`) |
| B4 — Adaptive jitter buffer | Impl · Auto (arrival-deadline playout, 40–80 ms adaptive target, split network/overflow/late/duplicate accounting, PLC counting, wrap + variable durations) |
| B5 — Polyphase FIR resampler | Impl · Auto (image 5.1→69.9 dB, alias 0→>87 dB, passband 0.00 dB @3.4 kHz, streaming exact counts; CPU ≤0.9% core/op at realtime) |
| B6 — Mixer/limiter/AGC | Impl · Auto (tanh soft limiter bounded at ceiling, gentle ±12 dB AGC frozen in silence, peak/RMS/clipping metrics; `test/media2.test.ts`) |
| C1 — Codec abstraction | Impl · Auto (`AudioCodec` interface; UA timestamps advance by negotiated clock, never byte length; session exposes sampleRate/clock/channels) |
| C2 — G.722 | Impl · Auto — **bit-exact vs ITU G.191 conformance vectors** (encode+decode), SNR 62.6 dB@300 Hz → 27.4 dB@6 kHz, 10 s drift 0.00 dB. No maintained JS package existed; transliterated from public-domain SpanDSP/CMU reference (`docs/G722-NOTES.md`). **Live: pending** a provider offering G722 in SDP |
| C3 — SIP Opus | Impl · Auto (RFC 7587 via libopus-wasm raw API: dynamic PTs, fmtp `useinbandfec=1`, native PLC, variable durations; ~35.9 dB short-window SNR in codecs tests — Phase E notes long-window phase-drift caveat, segmental median 26.7 dB). Decode→mix→encode (no packet forwarding) by design. **Live: pending** a provider offering Opus in SDP |
| C4 — Preference | Impl · Auto (`SIP_CODEC_PREFERENCE`, default `opus,g722,pcma,pcmu`; only mutually-supported codecs selected; negotiated codec logged per call; DTMF via RFC 4733 for all codecs + PCM in-band fallback) |
| D — Discord Opus quality | Impl (`DISCORD_OPUS_BITRATE` default 96000, `DISCORD_OPUS_COMPLEXITY` default 9 best-effort, `DISCORD_VOICE_MONO` opt-in off). Mono live compatibility **not** verified — default stereo retained |
| E — Quality verification | Impl · Auto (`scripts/quality-bench.mts`, `docs/QUALITY.md`, 6 WAV samples in `quality-samples/` generated from synthetic fixtures only, `test/quality.test.ts` (5-speaker interleave, jitter chain corr 0.94, variable durations, mixer bound). Soak simulation: 180k frames (60 min) in 49.8 s, flat heap (11.8→12.3 MB), 0 anomalies, jitter lost=0. CPU/op ≤0.9% of one core at realtime rates (dev host; Wispbyte live CPU was ~4% of a core in calls pre-M9) |
| F — Deployment compat | ZIP rebuilt with M9 code (WASM-first unchanged, no new deps, no ffmpeg/Asterisk). **Live HD confirmation pending operator dial test**: Pull → restart → call → check `[sip] call media negotiated` line + `/sip audio-stats` + listen |

Evidence (2026-12-11): `npm test` **150/150 pass** (~18 s), typecheck clean.
Nothing in M9 is claimed live-verified for HD codecs until a real provider
offers G.722/Opus in SDP on a live call. Audio *quality* improvements
(B1/B2/B4/B5/B6) apply to G.711 calls immediately and are operator-audible
on the next dial test.

## Known limitations (v1)

1. **No SRTP** — providers mandating SRTP trunking (e.g. sipgate *trunking*)
   are incompatible until SRTP lands; plain G.711 RTP providers work.
2. **Outbound calls not implemented** (architecture allows adding later).
3. One call at a time by design (486 to others).
4. SIP over TCP/TLS is loopback-test-verified (M8) but not yet exercised against a live provider; UDP client-transaction retransmission, IPv6, and DNS SRV are not implemented (see `docs/SIP-REVIEW.md` residual risks).
5. Single SIP profile / single Discord server active in v1 (schema supports more).
6. Wispbyte inbound-UDP behaviour unknown until `npm run diag` + a live dial
   test on the service — if blocked, fallbacks are in DEPLOYMENT.md §5.
