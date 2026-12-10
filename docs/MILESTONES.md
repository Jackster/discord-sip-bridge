# Milestone status

Legend: **Impl** = implemented in code · **Auto** = verified by automated tests ·
**Real** = verified against live services/hardware · **Blocked** = cannot proceed
without resources only the project owner has (Wispbyte instance, Discord bot
token, SIP account, phones/Discord clients).

Automated evidence (2026-12-10, this machine): `npm run typecheck` clean;
`npm test` **70/70 pass** (media 33 · SIP unit+loopback 18 · Discord builders 10 ·
core/config/controller 8 · bridge 1). `npm run build` succeeds; `npm run diag`
runs end-to-end (Node 26, Opus + DAVE load, UDP binds OK, STUN returned a public
mapping `…:49798`, Discord TCP 443 OK, idle-diag RSS 69 MB).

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
| TCP/TLS transports | Impl, **not Auto-verified** (UDP loopback only; TCP framing code path untested) |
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

## Known limitations (v1)

1. **No SRTP** — providers mandating SRTP trunking (e.g. sipgate *trunking*)
   are incompatible until SRTP lands; plain G.711 RTP providers work.
2. **Outbound calls not implemented** (architecture allows adding later).
3. One call at a time by design (486 to others).
4. TCP/TLS SIP transports implemented but not yet test-verified.
5. Single SIP profile / single Discord server active in v1 (schema supports more).
6. Wispbyte inbound-UDP behaviour unknown until `npm run diag` + a live dial
   test on the service — if blocked, fallbacks are in DEPLOYMENT.md §5.
