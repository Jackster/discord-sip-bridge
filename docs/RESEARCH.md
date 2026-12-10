# Discord SIP Voice Bridge — Research Findings

**Date of research:** 10 December 2026
**Scope:** Public web sources only (official sites, knowledge base, npm registry,
GitHub). No Wispbyte account was available during research, so anything that
depends on the actual container is marked UNKNOWN until `npm run diag` runs
on-service. No credentials are included anywhere in this document.

**Label legend**

- **VERIFIED** — stated by the primary source (vendor/official docs, npm
  registry metadata, GitHub release/issue records), URL + date given.
- **LIKELY** — strongly implied by multiple consistent sources, but not
  stated outright by a primary source.
- **UNKNOWN** — could not be verified from public sources. Do not build on
  these assumptions; the diag tool must settle them.

**Bottom line up front**

1. Wispbyte free limits (512 MB / 1 GB / 35% CPU) are real and documented,
   but **network behaviour is the project's single biggest risk and is
   largely unverifiable from public sources** (Section 1). Wispbyte's own
   community assistant explicitly could not confirm UDP on the allocated
   port. Design outbound-initiated (symmetric RTP, `rport`, keepalives) and
   gate the whole project on a diag test from inside the container.
2. Discord DAVE is mandatory for non-stage voice since 2 March 2026, and
   `@discordjs/voice` 0.19.2 + `@snazzah/davey` is the only supported JS
   stack. Receiving works in principle, but 0.19.2 still contains a
   welcome-at-transition-0 recovery bug reported in October 2026 whose fix
   PR was closed unmerged (Section 2).
3. **There is no maintained, production-grade pure-JS SIP user agent for
   conventional UDP/TCP registrar accounts.** The realistic options are a
   young 2026 fork (`@vexyl.ai/sip`), vendoring the old `kirm/sip` core, or
   a native sidecar — all need a spike before committing (Section 3).
4. Opus: prefer `@discordjs/opus` prebuilds, with the modern WASM
   `libopus-wasm` as a credible fallback. Legacy `opusscript` is last-class
   (Section 4).
5. sipgate (UK) and Andrews & Arnold (UK) both document exactly the plain
   UDP + G.711 registration this project needs, with TLS/WSS variants as
   fallbacks (Section 5).

---

## 1. Wispbyte free Discord-bot hosting

### 1.1 Panel and runtime

- **VERIFIED** — Wispbyte has **moved away from Pterodactyl**. Its blog post
  "Moving Away from Pterodactyl: Manage Everything in the Client Panel"
  (published 2026-10-31) states that `free.wispbyte.com` and
  `pro.wispbyte.com` Pterodactyl panels are disabled for customers and every
  server is now managed in the Wispbyte client panel.
  <https://wispbyte.com/blog/client-panel-only>
- **VERIFIED** — Runtime is still conceptually Pterodactyl-like: each server
  is a container, you pick a Docker image (Node.js, Python, Bun, Java, C#,
  Rust, Lua, or a database image), a startup command, extra packages, and
  environment variables. The KB "Startup Settings" page describes the Docker
  Image picker and Additional Node/Python/Bun Packages fields.
  <https://wispbyte.com/kb/startup-settings>
- **VERIFIED** — The container working directory is `/home/container`
  (Pterodactyl convention, still present). Community posts quote the default
  Node startup script running from `/home/container`, including
  `npm install` when `package.json` exists, then `node ${JS_FILE}`:
  <https://wispbyte.com/community/t/9a1f1ed1-213d-4601-8363-3d6e7feb44b3>
  and a 2026 permissions report referencing `/home/container/.npm`:
  <https://wispbyte.com/community/t/f653c531-91d2-4848-b4d6-74b77da8c2e1>
- **LIKELY** — The backend is containerised in the Pterodactyl/Wings style
  (Docker image + `/home/container` + startup script) with a proprietary
  client panel in front since 2026-10-31. Do not assume any
  Pterodactyl-specific panel features (eggs, SFTP on free, allocations UI)
  still exist in the same form; KB pages now describe the client panel,
  Files, Startup, Console, Logs, and (premium) SFTP.

### 1.2 Free-plan limits

- **VERIFIED** — Official homepage (accessed 2026-12-10): free plan is
  **512 MB RAM and 1 GB disk**, no card/coins/renew button, server doesn't
  sleep, free servers run in **Bacău, Romania**, "full CPU core for the
  first ~90 seconds" after start so installs don't crawl, runtimes include
  Node.js, Python, Bun, Java, C#, Rust, Lua plus databases, "every project
  runs in its own container". <https://wispbyte.com>
- **VERIFIED** — The **35% CPU** figure appears in Wispbyte's own community
  creation-page description quoted by a user ("512 MB RAM 1 GB storage 35%
  CPU", 2026) and in independent 2026 comparisons consistent with the
  official page: <https://wispbyte.com/community/t/6348fcd6-9ed0-4106-b0b2-2ccb948fddb4>,
  <https://bot-hosting.net/blog/best-free-discord-bot-hosting> (accessed
  2026-12-10, tables Wispbyte at 512 MB / 35% core / 1 GB, login every 14
  days, free servers in Bacău).
- **VERIFIED (with a discrepancy to note)** — Keep-alive is a client-panel
  login. The homepage says **once every 14 days**; a KB "Getting Started"
  snippet says "at least once per month"; a third-party roundup that read
  the page on 2026-10-25 also says 14 days
  (<https://space-node.net/blog/best-free-hosting-for-discord-js-bot-2026>).
  Treat 14 days as the operative (stricter) rule and log in at least that
  often. After extended inactivity, running free servers are stopped
  without deletion (per the bot-hosting.net comparison citing Wispbyte).
- **VERIFIED** — One free account per person; multiple free accounts to
  bypass limits are prohibited (<https://wispbyte.com/kb/getting-started>,
  Fair Use). **Minecraft and Hytale game servers are premium-only** on the
  current KB, so Minecraft port-range behaviour does **not** describe the
  free bot container (see 1.5).
- **VERIFIED** — One Discord bot per free/premium bot server unless the
  plan explicitly allows otherwise (KB getting-started / security pages).
  Irrelevant for a single bridge bot, but don't run a second bot alongside.

### 1.3 Node.js versions

- **VERIFIED** — Node version is chosen by **Docker image**, not by plan.
  Wispbyte's community assistant answered exactly this on 2026-10-20 and
  explicitly could not confirm which versions are currently offered:
  <https://wispbyte.com/community/t/c49a07d4-6fbb-4967-b4fb-0bf0203fe09c>
  (note: that reply is from "Byte", Wispbyte's AI community assistant, not
  a named staff member — weight accordingly throughout Section 1.5).
- **LIKELY** — Both Node 22 and Node 24 images exist: a January 2026 blog
  walks through selecting a fixed `nodejs_22` image
  (<https://rendoumi.com/posts/20260101-wispbyte.com_vless_trojan>), and a
  2026 community report states "The server is Node.js 24" with the default
  Wispbyte startup command (link in 1.1). No official version list was
  found. **UNKNOWN:** the exact list, patch versions, architecture
  (x64 expected), and glibc-vs-musl base of each image. Diag must print
  `node -v`, `cat /etc/os-release`, `ldd --version`/`uname -m`.

### 1.4 Native binaries / prebuilds

- **VERIFIED** — `npm install` runs inside the container at startup (1.1),
  so downloading prebuilt `.node` binaries from the npm registry/GitHub
  over HTTPS is part of the normal flow.
- **UNKNOWN** — Whether a downloaded native binary can actually **load and
  execute** (exec permission, correct libc/glibc floor, architecture
  match), and whether a C/C++ toolchain (python3, gcc, make) exists for
  source builds. No official statement was found either way. This is the
  classic Pterodactyl-container risk: prebuild-only packages work if the
  prebuild matches the image; source builds may fail or eat the 1 GB disk
  and the ~90-second full-core burst. Diag must attempt to load
  `davey` (gnu + musl variants) and `@discordjs/opus`, and report
  `which python3 gcc make` — see Section 4 for why matching matters.

### 1.5 Network — ports, inbound UDP, outbound UDP/TCP/TLS

This is the critical section, and the honest summary is:

> **Wispbyte's network behaviour for arbitrary ports and for UDP cannot
> be verified from public sources.** What follows separates the few
> official statements from forum anecdotes and AI-assistant replies.

**VERIFIED (official or panel-documented)**

| Fact | Source |
|---|---|
| Free server has **one allocated port**, shown as the server Address (`IP:PORT`) in Console → Server info; the app must listen on `0.0.0.0` with that exact port. KB static-site guide, example `node.wispbyte.com:1234`. | <https://wispbyte.com/kb/static-web-server> |
| Free servers support **inbound HTTP on the allocated port**; the raw endpoint is HTTP, not auto-HTTPS. (Stated by Byte, Wispbyte's community AI assistant, 2026-11-30 — consistent with the KB guide.) | <https://wispbyte.com/community/t/84a26ceb-637f-4c19-806a-e124155b9dcc> |
| The **free plan does not include extra port allocations**. (Byte AI assistant, 2026-12-02.) | <https://wispbyte.com/community/t/505e3b57-4560-4132-813c-b84d6cc7720e> |
| **Paid** Discord yearly plans advertise "**Up to 10 Free Ports**… Just ask in a ticket to get more ports!" Protocol (TCP/UDP) is not specified on that page. | <https://wispbyte.com/store/discord/yearly> (accessed 2026-12-10) |
| Shared-IP consequences are documented: the KB warns about shared IP blocks on free nodes causing 429 / Cloudflare 1015 errors and bots that cannot log in. | <https://wispbyte.com/kb> (index, accessed 2026-12-10) |

**LIKELY**

- **Only the single allocated port is forwarded from the internet.**
  Adjacent ports are not. Evidence is anecdotal but consistent: a
  Minecraft Bedrock user (2026-11-01) reported their allocated port 9613
  became reachable (server-list ping worked) but joining failed because
  NetherNet needs the range 9613–9623 forwarded
  (<https://wispbyte.com/community/t/43f453c8-8a3d-4d31-ab49-7edde93c85d7>).
  Treat ranges as blocked; treat the single port as the only inbound path.
- **Outbound TCP/TLS to the Discord gateway works** — that is the product
  being sold (24/7 Discord bots), and outbound HTTPS for `npm install` is
  in the normal startup flow (1.1/1.4). **LIKELY** outbound UDP to Discord
  voice servers also works, since every voice bot (e.g. Lavalink/music
  bots, which Wispbyte explicitly markets) needs outbound UDP to an
  ephemeral local port with replies coming back to that same socket. This
  "outbound-initiated UDP with conntrack replies" pattern is exactly what
  a SIP client + symmetric RTP needs — but it has **not** been confirmed
  for arbitrary hosts/ports (e.g. a SIP registrar on 5060, or RTP to a
  provider SBC range), and egress filtering, if any, is undocumented.

**UNKNOWN — the plain truth**

- **Is inbound UDP to the allocated port forwarded on free servers?**
  Byte (AI assistant, 2026-12-02) said verbatim: *"I can't confirm from
  the available port guidance whether your allocation accepts UDP as well
  as TCP"* and advised checking with staff/the Discord before relying on
  it (<https://wispbyte.com/community/t/505e3b57-4560-4132-813c-b84d6cc7720e>).
  No KB page stating UDP support (or non-support) was found. The Bedrock
  anecdote shows UDP *can* reach at least one allocated port on at least
  one (premium Minecraft) server, which proves the node firewall is
  capable of UDP forwarding — but says nothing reliable about free Node
  containers.
- **Are arbitrary outbound UDP/TCP/TLS connections allowed** (SIP
  registrar :5060/:5061, RTP ephemeral ranges, STUN :3478)? No official
  statement found. Port 5060 may be filtered as a spam/VPN countermeasure;
  there is no public evidence either way.
- **Is there hairpin NAT?** A community thread title reports a bot unable
  to connect to a Lavalink node on the same public IP ("possible hairpin
  NAT issue", marked solved) — anecdote only, listed at
  <https://wispbyte.com/community/t/505e3b57-4560-4132-813c-b84d6cc7720e>
  (related discussions). Diag should test connecting to its own public
  `IP:$PORT`.
- **Minecraft port ranges vs bots:** historically Pterodactyl allocates
  IP:port pairs per server (Minecraft typically 25565). On current
  Wispbyte free, there is **one** allocated port total (not a range, and
  not a choice of port). Premium Minecraft is a separate premium-only
  product; a Trustpilot complaint about "only a single port… even on
  Premium Gold" drew a Wispbyte reply that customers get at least one
  extra allocation by default and had been given four more slots — forum
  anecdote, protocol unspecified. **None of this can be assumed to apply
  to the free Node image.**

**Design consequence:** assume the worst case — inbound reaches only
`$PORT`, possibly TCP-only — and design the bridge to be
**outbound-initiated end to end** (Section 6.2). Whether even that works
for SIP/RTP ports is a diag question, not a research question.

---

## 2. Discord voice DAVE compatibility in JS (2026)

### 2.1 DAVE is mandatory; `@snazzah/davey` is native, not WASM

- **VERIFIED** — Since **2 March 2026**, third-party apps/bots must
  implement DAVE to join non-stage voice; clients without DAVE are
  rejected with voice close code **4017**. Discord support page:
  <https://support.discord.com/hc/en-us/articles/38025123604631-Minimum-Client-Version-Requirements-for-Voice-Chat>
  (mirrored in the status incident record,
  <https://isdown.app/status/discord/incidents/545384-a-v-e2ee-enforcement-for-non-stage-voice-calls>).
  A stage-channel exception is reported by downstream projects but was
  not confirmed on Discord's own page during research — treat as
  **LIKELY**, and irrelevant to this bridge (it will join normal channels).
- **VERIFIED** — `@discordjs/voice` **0.19.2** is the latest stable on npm
  (accessed 2026-12-10), requires **Node ≥ 22.12.0**, and depends on
  `@snazzah/davey` (registry `package.json` for 0.19.2: `"@snazzah/davey":
  "^0.1.9"`; the README renders the range as `^0.1.6`). It is a bundled,
  pre-installed dependency — "@snazzah/davey is the only supported DAVE
  protocol library in this package, and comes pre-installed":
  <https://www.npmjs.com/package/@discordjs/voice>,
  <https://registry.npmjs.org/@discordjs/voice/0.19.2>
- **VERIFIED** — `davey` is a **native Rust addon** (OpenMLS over
  NAPI-RS), loading a `.node` binary — not WASM (a `wasm32-wasi` optional
  binding also exists in the 0.2.0 package list, but Node loads the
  platform native build). Latest `davey` is **0.2.0** (published ~Nov
  2026 per npm's "a month ago" at access time). Platform prebuilds in
  0.2.0's optionalDependencies include: linux **x64 gnu + musl**, linux
  **arm64 gnu + musl**, linux armv7 gnueabihf, win32 x64/ia32/arm64,
  darwin x64/arm64, android, freebsd. Example:
  <https://registry.npmjs.org/@snazzah/davey-linux-x64-gnu/0.2.0>
  (glibc build, `main: davey.linux-x64-gnu.node`), and the package page
  <https://www.npmjs.com/package/@snazzah/davey>.
  **Version-skew caution:** voice 0.19.2 pins davey `^0.1.9`. Do not
  casually override to 0.2.0 (0.x major bump) without testing — pin
  voice's resolved 0.1.x line unless diag proves 0.2.0 works with 0.19.2.
- **VERIFIED** — No encryption-library dependency is needed on modern
  Node if `aes-256-gcm` is present in `node:crypto` (voice only asks for
  the sodium-family packages when it isn't). Opus is a separate optional
  dependency (Section 4); FFmpeg is only needed for transcoding files,
  not for a PCM↔Opus bridge. `joinVoiceChannel` options:
  `daveEncryption` (default `true`) and `decryptionFailureTolerance`
  (default 24 consecutive failures before re-initialising the E2EE
  session). <https://discord.js.org/docs/packages/voice/0.19.0/CreateVoiceConnectionOptions:Interface>

### 2.2 Does receiving via `Receiver.subscriptions` work under DAVE?

- **VERIFIED** — The API surface exists and is the documented receive
  path (`connection.receiver.subscribe(userId, …)` /
  `receiver.subscriptions`), with DAVE decryption inside the voice
  library. **But** the package carries an explicit caveat: *"Audio
  receive is not documented by Discord so stable support is not
  guaranteed"* (npm README, link above). Send-side DAVE was reported
  working by a maintainer in Feb 2026 ("I've personally used DAVE fine
  for sending audio") while receive was the flagged problem area
  (<https://github.com/discordjs/discord.js/issues/11419#issuecomment-3896876213>).

### 2.3 Known breakage, with dates — what is actually fixed in 0.19.2?

| Report | Status / evidence | Weight |
|---|---|---|
| **#11419** (Feb–Mar 2026): 0.19.0/0.19.1 reconnect loops, zero receive, `DecryptionFailed(UnencryptedWhenPassthroughDisabled)`. Root cause identified by Snazzah: RTP **padding not stripped** (RFC 3550 §5.1). Fix PR **#11449 merged 2026-03-13** and **released in 0.19.2 on 2026-03-17** (GitHub release notes list it as the sole bug-fix). | **VERIFIED fixed in 0.19.2.** One downstream issue (jarethmt/asmltr#7) claims #11449 "never released to stable" — that claim is **contradicted by the 0.19.2 release notes** and should be disregarded. | <https://github.com/discordjs/discord.js/issues/11419>, <https://github.com/discordjs/discord.js/pull/11449>, <https://api.github.com/repos/discordjs/discord.js/releases/tags/%40discordjs%2Fvoice%400.19.2> |
| **#11445** (Mar 2026): same decrypt error on 0.19.0. Closed **not planned** by a maintainer ("yet-another-ai-slop-issue unless proven otherwise"); a py-cord maintainer also noted py-cord's DAVE was not stable reference at that time. The "#11419 py-cord works" comparison in early reports is therefore **disputed**. | Evidence quality low; subsumed by #11449 for the padding cause. | <https://github.com/discordjs/discord.js/issues/11445> |
| **#11441** (Mar 2026): "~34% silent packet loss during MLS transitions" on 0.19.0, single reporter, quantitative but unverified by maintainers; closed **not planned** 2026-03-05. Loss correlated with MLS commit processing — plausibly the same padding bug manifesting differently, plausibly real transition-window loss. | **UNVERIFIED anecdote.** Cannot confirm or refute for 0.19.2 from public sources. | <https://github.com/discordjs/discord.js/issues/11441> |
| **#11653** (Oct 2026, against **0.19.2** + davey 0.1.12): bot joins a channel where a user is **already present** → MLS **welcome at transition 0** → first packets fail `UnencryptedWhenPassthroughDisabled`, stream destroyed. Cause quoted from source: recovery gated on `if (this.lastTransitionId)` — with `lastTransitionId = 0` (falsy) recovery never runs. Also: `consecutiveFailures` is **one counter per session, not per user**. Fix PR **#11667 was closed unmerged** 2026-11-11 (`merged: false`); the issue was closed "completed" 2026-11-21 with no comments and no merged PR found. | **VERIFIED as a report against 0.19.2; LIKELY still present in the latest stable npm release**, since 0.19.2 (Mar 2026) predates the report and the only fix PR found was not merged. This exact scenario — bot joins, existing speaker talks immediately — is the bridge's normal case. Mitigation: patch `lastTransitionId !== undefined` (downstream projects do exactly this) and/or immediate re-subscribe on stream error. | <https://github.com/discordjs/discord.js/issues/11653>, <https://github.com/discordjs/discord.js/pull/11667> |
| Send-side epoch desync (jarethmt/asmltr#7): claims 0.19.2 TTS is silent/undecryptable for real clients after others join/leave, while bot-to-bot sometimes "works". Detailed but single-project, and contradicts the maintainer's Feb 2026 send-side experience. | **UNVERIFIED anecdote.** Must be tested with a real Discord client in diag/manual testing (join/leave cycling while the bridge sends). | <https://github.com/jarethmt/asmltr/issues/7> |
| **"voice-frames" / MLS participant limits:** searches found **no npm package named `voice-frames`** and **no documented numeric max-participants limit** for davey/voice. VERIFIED protocol behaviour: every join/leave triggers an MLS epoch transition with new per-sender keys (Discord DAVE whitepaper, <https://daveprotocol.com>), so larger/busier channels mean more transitions — i.e. more exposure to the transition-window bugs above — but no hard cap was found. | **UNKNOWN** what "voice-frames" refers to; no cap verified. Design for transition churn, not a participant ceiling. | — |
| Workaround folk-knowledge: `daveEncryption: false` is **not** a workaround (server sends `max_dave_protocol_version: 0`, join dies — multiple downstream reports, consistent with the 4017 enforcement). `decryptionFailureTolerance` tuning only changes **when** recovery triggers; it does not fix decryption. Some projects patch the decrypt path to pass through `UnencryptedWhenPassthroughDisabled` packets (unencrypted-at-transition packets then decode as plain Opus) — effective for them, but a deliberate security/robustness trade-off to make consciously, with logging. | **VERIFIED** that `daveEncryption:false` fails post-enforcement; **LIKELY** the passthrough patch helps transition windows. | #11419 comments (2026-03-11), openclaw#23890/#25861 |

**Receive-path design rules that follow:** attach an `error` handler to
every `receiver.subscribe()` stream and re-subscribe immediately on
error (an unhandled stream error can kill the process); expect the
first packets after a welcome to be lost; run with `debug: true` in
dev to log MLS transitions; budget for a leave/rejoin recovery loop
with backoff when decrypt failures repeat.

---

## 3. Pure-JS/TS SIP user agents for conventional UDP/TCP accounts

**Honest verdict: no maintained, production-grade pure-JS/TS SIP UA
for registering to a conventional UDP/TCP SIM provider account was
found.** Real options, ranked by fitness for this project:

| Candidate | Maintenance (verified) | What it actually is | Fit |
|---|---|---|---|
| **`kirm/sip` (npm `sip` 0.0.6)** | **Published 7 years ago** (~2019), license "none" on npm, 25 dependents. <https://www.npmjs.com/package/sip> | Low-level RFC 3261 stack: message parser, UDP/TCP/TLS transports, transactions, digest auth (`require('sip/digest')`). No UA/dialog layer, no REGISTER client, no RTP — you build the UA state machine yourself. Its modern fork states it "crashes on Node 18+ (`new Buffer`, `util.debug`)". Docs: <https://github.com/kirm/sip.js/blob/master/doc/api.markdown> (TCP-send support was already flaky in a 2012 issue, #16.) | Small enough (~single-digit files) to **vendor and patch** as the basis for a hand-rolled REGISTER/dialog/RTP UA. Unmaintained ≠ unusable, but you own the bugs. |
| **`@vexyl.ai/sip` 1.0.4** | Fork of kirm/sip, published **5 months ago** (~mid-2026, per npm at access time), 189 weekly downloads, 0 dependents, single vendor (VEXYL AI, Indian carrier trunks). <https://www.npmjs.com/package/@vexyl.ai/sip> | Claims: fixed Node ≥18 crashes, `SipStack`/`Dialog` async API, **REGISTER client** (changelog), full RTP layer with G.711 + symmetric NAT + jitter buffer, DTMF, digest auto-retry on 401/407, re-INVITE/REFER, 119 tests, pure JS zero native deps. | **Best pure-JS candidate on paper — and completely unproven.** Vendor marketing, tiny adoption, register flow not demonstrated in its QuickStart. Requires a spike against a real provider (REGISTER → INVITE → G.711 RTP both ways) off-Wispbyte before committing. |
| **`node.js-sip` 1.0.9** | Published **2 years ago**, 31 weekly downloads. <https://www.npmjs.com/package/node.js-sip> | UDP/IPv4-only UAC/UAS toy. Its own README/GitHub state: *"Transport is UDP IPv4 only… TCP, TLS, STUN/TURN, ICE, SRTP… not implemented"*, basic digest, registration retry "may still require more work", RTP/SDP parsers listed as TODO/unfinished. | **Not suitable** as the UA, except as a reference for message shapes. |
| **`sipjs-udp` 0.0.19** | Fork of browser SIP.js 0.0.7 with UDP swapped in; last publish 9 months ago (npm), 32 weekly downloads. Self-described *"young project… P.O.C."* | Full SIP.js UA (register, INVITE dialogs) over UDP only; no TCP/TLS roadmap beyond aspirations; media via custom handler. Upstream SIP.js itself is **WebSocket + WebRTC only** (browser) — not a conventional-account UA. | Possible spike candidate, but stale, tiny community, ages-old SIP.js base. No advantage found over `@vexyl.ai/sip`. |
| **`drachtio-srf` + drachtio-server** | Actively released (srf 4.4.x, server 0.8.x); docs at <https://drachtio.org/docs>. | **Not a UA library**: a C++ (sofia-sip) SIP server process that a Node app controls over a local connection (`createUac`/`createUas`/B2BUA, proxy, registrar). Full UDP/TCP/TLS/WSS. But: you must run and configure a second server process + its ports inside a 512 MB/1 GB container, and "register as a client to an external provider" is not its natural mode (see drachtio-srf issue #17, a user struggling to REGISTER to a SIP server). | **LIKELY unsuitable** for this constrained single-container deployment. Technically the most complete stack; operationally the heaviest. |
| **PJSIP (pjproject) Node bindings** | Upstream C library is maintained (2.15/2.18 docs, 2026; <https://docs.pjsip.org>), RFC 5626 outbound over TCP/TLS, full UA + media + NAT. Node bindings found (`Siperb/node-pjsip`) bundle **Windows vc14** libraries — no Linux prebuild evidence. | A native binding would face the same "prebuild matches image?" problem as Section 1.4, worse (vendored C libs). | **UNKNOWN/no viable maintained Linux npm binding found.** The `pjsua` CLI as a sidecar binary is a theoretical alternative — unresearched here and gated on Wispbyte allowing arbitrary binary exec (Section 1.4). |

**Implication:** budget for either (a) a time-boxed spike of
`@vexyl.ai/sip` against a test trunk, or (b) vendoring `kirm/sip` and
writing the thin UA layer (REGISTER with digest + `rport`, INVITE
dialog, SDP offer/answer with G.711 only, symmetric RTP) yourselves.
Do not plan around `node.js-sip`, browser SIP.js, or drachtio.

---

## 4. Opus encoding on constrained Linux

The bridge needs, per call direction: decode Discord Opus (48 kHz
stereo, 20 ms frames = 960 samples/channel/frame, 50 fps) → resample
to 8 kHz PCM for G.711, and the reverse encode. That is a light,
fixed-rate workload — but at 35% of one core it must not waste CPU.

| Option | Nature | Maintenance / perf evidence | Trade-offs for this project |
|---|---|---|---|
| **`@discordjs/opus` 0.11.0** | Native libopus 1.5 bindings. **Prebuilt binaries** for Node 22/24/26: Linux x64/arm64 **glibc 2.35/2.36/2.39/2.41/2.43 (exact-match)** and musl (Alpine-at-release-time); macOS/Windows too. On mismatch npm falls back to **source build** needing Python + C++ toolchain. Engines ≥22. ~107k weekly downloads, published ~1 month ago. <https://www.npmjs.com/package/@discordjs/opus>, <https://registry.npmjs.org/@discordjs/opus/0.11.0> | The reference implementation other options benchmark against. Synchronous `OpusEncoder(48000, 2)` API (what `@discordjs/voice`/prism-media auto-prefers). | **First choice if the prebuild matches the Wispbyte image** (diag: `ldd` output vs the glibc list above). Risk is purely the image-match lottery of Section 1.4; a failed source-build fallback burns disk/time and may fail outright at 35% CPU. |
| **`opusscript` 0.1.1** (note spelling: npm package is `opusscript`, the code is often called "opusscript") | JS bindings for libopus 1.4 ported with **Emscripten to WASM** (asm.js/JS fallback if no WASM). ~0.95 MB unpacked, zero deps, synchronous API. Published **3 years ago** (~2023), still 602k weekly downloads from legacy installs. <https://www.npmjs.com/package/opusscript> | Discord.js's own guide: native "performs significantly better than opusscript… only recommended for development environments where native is tough to get working" (<https://www.npmjs.com/package/discord.js/v/13.0.0-dev.fdad14099779e61cb84dcd1cb2497e0e573a6144>). No maintained perf numbers found. | Zero install risk (no libc lottery, no toolchain), works anywhere Node does, and a single 50 fps stream is very likely within its capability even if slower per-frame than native. **Last-resort fallback**, not the plan A. New code shouldn't adopt a 2023-frozen libopus 1.4 when a modern WASM exists. |
| **`libopus-wasm`** (openclaw, 2026) | Modern **WASM** build of libopus 1.6.1, single-file ESM, no native toolchain, no `.wasm` fetch. Exposes a `libopus-wasm/discordjs` adapter mirroring `@discordjs/opus`'s method shape. <https://libopus-wasm.dev>, <https://github.com/openclaw/libopus-wasm> | Vendor benchmark (Apple Silicon, Node 26, 20k iters, 48 kHz stereo 20 ms): **WASM encode 15,304 ops/s vs native 15,741; decode 38,416 vs 41,280** — within a few percent, i.e. ~300× a single realtime stream. Single-machine regression check, not portable, but directionally it demolishes the old "WASM = slow" assumption for this codec/frame size. | **Credible plan B** and arguably plan A if prebuild-matching fails. Costs: async initialisation (`await OpusEncoder.create(...)` / `ready`) vs the synchronous constructor, and `@discordjs/voice` won't auto-detect it — but this bridge feeds its own encoder into a raw audio resource / decodes receiver packets itself, so manual wiring is natural. Young package (0.x, 2026) — pin and test. |

**Recommendation:** try `@discordjs/opus` prebuild first in diag
(measure ops/s under the real CPU quota); if the glibc/musl match
fails, switch the bridge's own encode/decode to `libopus-wasm`
rather than `opusscript`. G.711↔PCM itself is a table lookup
(negligible); the 48 kHz↔8 kHz resampling will cost more than G.711
and should be benchmarked with the codec, not separately assumed free.

---

## 5. UK / international VoIP providers (examples only, no credentials)

All three document plain registration + G.711. Verify current
settings in the provider portal before buying — trunking and
per-device accounts often differ (different SIP IDs, different
transport allowances).

### sipgate UK — most completely documented

- **VERIFIED** (official help centre, accessed 2026-12-10):
  - **UDP:** registrar `sipgate.co.uk`, port **5060**, no outbound
    proxy, voice RTP/AVP.
  - **TCP:** outbound proxy `sip.sipgate.co.uk`, port 5060, RTP/AVP
    (device configuration table).
  - **TLS:** proxy `sip.sipgate.co.uk` port **5061** — and for
    **trunking, TLS requires SRTP (mandatory mode); TLS without
    SRTP is rejected** with 488. Asterisk trunk example:
    `allow=alaw allow=ulaw`, `registertimeout=600`.
  - **WebSocket signalling on port 443** is listed for
    `sip.sipgate.co.uk` on the firewall page (relevant as a
    signalling fallback; media would still be RTP/SRTP over UDP).
  - RTP comes from provider SBC ranges (firewall page lists e.g.
    `212.9.44.0/24` ports 15000–30000 for voice) — i.e. expect
    inbound UDP from provider addresses to your advertised RTP port
    unless symmetric latching applies.
  - sipgate explicitly advises **against STUN** (one-way audio /
    failed registrations) and expiry ~600 s in examples.
  <https://teamhelp.sipgate.co.uk/first-steps/configuration-guides/configuration-of-devices>,
  <https://teamhelp.sipgate.co.uk/integrations-and-connections/using-sipgate-trunking/firewall-settings-for-sipgate>,
  <https://teamhelp.sipgate.co.uk/first-steps/quick-start-and-initial-set-up/is-srtptls-voice-encryption-possible-with-sipgate-trunking>
  (note: that help centre also states plain TCP is **not** supported
  for trunking, while its device table lists a TCP+RTP/AVP option —
  confirm which account type you buy.)

### Andrews & Arnold (AAISP, UK)

- **VERIFIED** — Voice Handbook v2025-10-17: port **5060**, codec
  **PCM A-Law (G.711a)**, register expiration **600 s**, keep-alive
  30 s, optional STUN `stun.aa.net.uk` only if NAT problems. SIP
  trunks: any VoIP number works as a trunk; **registration is not
  required** if A&A routes calls directly to your server's
  IP:port (IP-based trunking — attractive only if inbound UDP to a
  known port works, see Section 6.2), and registered-device mode
  uses per-number SIP credentials.
  <https://support.aa.net.uk/images/a/ac/VoIP-Info.pdf>,
  <https://www.aa.net.uk/voice-and-mobile/voip-information/use-cases/sip-trunks>

### Telnyx (international, incl. UK numbers)

- **VERIFIED** — Credential-auth SIP connections on
  `sip.telnyx.com`: UDP/TCP 5060, TLS 5061; codecs G.711 µ-law/
  A-law, G.722, G.729 (Opus for WebRTC profiles); DTMF RFC 2833;
  registration expiry examples ~180 s. Portal-configured voice
  profiles/routing. <https://support.telnyx.com/en/articles/5799830-wildix-sip-trunk-setup>,
  Telnyx Kamailio registration guide (telnyx.com/resources).
  US-anchored network — check UK number availability and media
  anchoring region before choosing; latency to a Romanian free node
  hosting the bridge still applies.

**Pattern to expect from any candidate:** A-law preferred in the UK,
`rport` support is effectively mandatory from behind NAT,
registration lifetime minutes not hours, and the provider SBCs will
send RTP from their own ranges — so "outbound-only" works only if
the provider latches media to your source address/port (symmetric
RTP, Section 6.2) or your ephemeral RTP socket receives return
traffic through the host's NAT conntrack. Both are testable;
neither is guaranteed by the docs above.

---

## 6. Concrete implications for this project

### 6.1 Runtime and dependency pins

- **Node:** use the newest image Wispbyte actually offers that is
  ≥ 22.12 — **Node 24 if offered** (evidence it exists, §1.3), else
  the latest **22.x**. Both satisfy `@discordjs/voice@0.19.2`
  (≥22.12) and `@discordjs/opus@0.11.0` (≥22, prebuilds for both).
  NAPI (`davey`, opus prebuilds are `napi-v3` via node-pre-gyp) makes
  the exact Node minor far less critical than the **libc/glibc**
  match — diag must report both. Pin exact versions in
  `package.json` + lockfile; Wispbyte's startup `npm install` will
  respect the lockfile. If the panel's "Additional Node Packages"
  field is used instead, it installs unpinned ranges — prefer
  uploaded `package.json`+lockfile.
- **Voice/DAVE:** pin `@discordjs/voice` **0.19.2** exactly (last
  stable; contains the #11449 padding fix). Let it resolve
  `@snazzah/davey` within `^0.1.9`; **do not** force davey 0.2.0
  until tested against 0.19.2. Ship a `patch-package`-style patch
  for the #11653 guard (`lastTransitionId !== undefined` recovery)
  and handle subscribe-stream errors with immediate re-subscribe.
  Keep `daveEncryption` at its default (true); exposing
  `decryptionFailureTolerance` as config is fine, heroics are not.
- **Opus:** `@discordjs/opus` **0.11.0** if its prebuild matches the
  image (check `engines`/prebuild table against diag's `ldd`), else
  wire `libopus-wasm` manually. Ignore the stale `^0.4.0` opus range
  in old voice READMEs — 0.10/0.11 are what working 0.19.x installs
  report.
- **SIP UA:** do not write production code against `kirm/sip`
  unpatched, `node.js-sip`, or browser SIP.js. Spike
  `@vexyl.ai/sip` first; fallback is vendoring `kirm/sip` core +
  hand-written UA layer (§3).

### 6.2 The UDP risk and mitigations (in priority order)

1. **Symmetric RTP + `rport` first.** Register from inside the
   container with RFC 3581 `rport` in Via, keep the binding alive
   with OPTIONS/NAT pings every ~20–30 s, advertise the RTP socket
   you actually bound, and **latch**: send RTP to the
   source address:port of the first inbound RTP packet, from the
   same socket. This is the standard "works behind NAT with no
   inbound forwarding" pattern and needs no inbound firewall
   openings at all — *provided* return traffic to ephemeral ports
   isn't dropped by Wispbyte's egress NAT (diag test #7–9 below).
2. **Bind the SIP socket to the panel's allocated `$PORT`**
   (0.0.0.0:$PORT). If free-tier UDP forwarding to `$PORT` works
   (§1.5 UNKNOWN), provider-initiated INVITEs to your registered
   contact land on the one port Wispbyte forwards. SIP and RTP
   cannot share that port; RTP stays ephemeral + symmetric (1).
3. **SIP-over-TCP/TLS fallback for signalling.** A persistent
   TCP (5060) or TLS (5061) connection to the registrar solves
   inbound *signalling* without any UDP forwarding (this is what
   RFC 5626 outbound/flow is for; PJSIP documents it explicitly).
   Caveats: sipgate *trunking* rejects plain TCP and TLS-without-SRTP
   (SRTP adds real implementation cost — SDES keys §crypto), and
   media is still UDP RTP either way. Treat as signalling-plan-B,
   not a media solution.
4. **Provider WSS signalling** (sipgate lists WSS/443): same class
   of fallback as (3) for signalling; doesn't fix media.
5. **Provider IP-trunking** (A&A-style direct routing to your
   IP:port, no registration): only viable if inbound UDP to a
   known port works — the opposite assumption to (1). Test, don't
   assume.
6. **Decision gate:** if diag shows outbound UDP to arbitrary
   hosts/ports is blocked (or return traffic to ephemeral ports is
   dropped), the bridge **cannot run on Wispbyte free** in any
   configuration above. The fallback is paid Wispbyte (advertised
   "up to 10 ports", still UDP-unconfirmed) or a cheap VPS — make
   that call from diag evidence, not hope.

### 6.3 Things only `npm run diag` on-service can settle

Run inside the actual free container; publish none of it with
secrets attached.

1. **Platform fingerprint:** `uname -m`, `cat /etc/os-release`,
   `node -v`, `npm -v`, `ldd --version` (or musl detection),
   `nproc`, cgroup CPU quota (`/sys/fs/cgroup/cpu.max` or v1
   equivalents), memory limit, `df -h` — settles Node version
   availability (§1.3) and which prebuild flavours (§2.1/§4) match.
2. **Native load test:** `require('@snazzah/davey')` (gnu and musl
   variants) and `require('@discordjs/opus')` after a clean
   `npm ci`; report exact loader errors. Presence of
   `python3/gcc/make` for source-build fallback.
3. **Permission test:** can the container create files under
   `/home/container/.npm` and `node_modules` (the EACCES anecdote,
   §1.1), and execute a downloaded binary/.node?
4. **Port inventory:** the panel's allocated `IP:$PORT`; confirm
   `process.env.PORT` is (or isn't) set by the panel.
5. **Inbound TCP:** listen on `$PORT`, hit it from an external
   host — VERIFIED expected to work (§1.5), confirm anyway.
6. **Inbound UDP to `$PORT`:** from an external helper, send a UDP
   datagram to the public `IP:$PORT` while diag listens — settles
   the central UNKNOWN of §1.5.
7. **Outbound UDP, ephemeral:** bind an ephemeral UDP socket, send
   to an external echo (e.g. a STUN server / diag-controlled
   responder on a non-privileged port), verify reply arrives on
   the same socket. Repeat to port 5060-style destinations.
8. **Outbound TCP/TLS:** connect to registrar-style ports
   (5060/5061) and 443/80 on arbitrary hosts; report which
   complete TLS handshakes. Also DNS SRV/A resolution timing.
9. **Outbound UDP to Discord voice endpoint + a real join:**
   join a test voice channel with `@discordjs/voice@0.19.2`,
   speak from a real client (a) with the bot joining first
   (commit path) and (b) with a user already present (welcome
   path, #11653), verify intelligible receive; then test send
   intelligibility with a human listener across join/leave cycles
   (asmltr#7 claim, §2.3).
10. **Hairpin:** connect outbound to the container's own public
    `IP:$PORT` (TCP and UDP) — settles the hairpin anecdote.
11. **Conntrack/NAT timeout:** hold an outbound UDP "call" open
    with periodic pings; measure how long replies keep arriving
    without traffic (sets the keepalive interval in §6.2.1).
12. **Performance under quota:** time 1,000 Opus encode+decode
    cycles (48 kHz stereo 20 ms) for each available backend;
    measure RSS with voice+davey+opus loaded, against the 512 MB
    cap; measure a full G.711↔PCM↔resample loop.
13. **Provider interop (with a test account, off-diag secrets):**
    REGISTER (UDP, `rport`), INVITE in/out, two-way G.711 audio
    check for one-way-audio failure modes, re-REGISTER behaviour
    at the provider's expiry, TLS/SRTP variant if §6.2.3 is needed.

---

## Sources

Accessed 2026-12-10 unless a publication date is given.

- Wispbyte homepage — <https://wispbyte.com>; "Moving Away from
  Pterodactyl" (2026-10-31) — <https://wispbyte.com/blog/client-panel-only>;
  KB: <https://wispbyte.com/kb/static-web-server>,
  <https://wispbyte.com/kb/startup-settings>,
  <https://wispbyte.com/kb/getting-started>,
  <https://wispbyte.com/kb/typescript-nodejs>; store (paid ports) —
  <https://wispbyte.com/store/discord/yearly>; community threads
  cited inline (Byte AI-assistant replies dated 2026-10-20,
  2026-11-30, 2026-12-02).
- Comparisons: <https://bot-hosting.net/blog/best-free-discord-bot-hosting>,
  <https://space-node.net/blog/best-free-hosting-for-discord-js-bot-2026>.
- Discord DAVE: <https://support.discord.com/hc/en-us/articles/38025123604631-Minimum-Client-Version-Requirements-for-Voice-Chat>;
  <https://daveprotocol.com>; discord.js issues #11419, #11441,
  #11445, #11653, PRs #11449, #11667 (GitHub, incl. API records for
  release `@discordjs/voice@0.19.2`, 2026-03-17);
  jarethmt/asmltr#7 (anecdote, flagged).
- npm registry (package.json/version metadata):
  <https://registry.npmjs.org/@discordjs/voice/0.19.2>,
  <https://registry.npmjs.org/@snazzah/davey/0.2.0>,
  <https://registry.npmjs.org/@snazzah/davey-linux-x64-gnu/0.2.0>,
  <https://registry.npmjs.org/@discordjs/opus/0.11.0>,
  <https://registry.npmjs.org/opusscript/0.1.1>,
  <https://www.npmjs.com/package/sip>,
  <https://www.npmjs.com/package/node.js-sip>,
  <https://www.npmjs.com/package/sipjs-udp>,
  <https://www.npmjs.com/package/@vexyl.ai/sip>;
  <https://libopus-wasm.dev/benchmark.html>,
  <https://github.com/openclaw/libopus-wasm>.
- SIP stacks: <https://github.com/kirm/sip.js/blob/master/doc/api.markdown>,
  <https://drachtio.org/docs>, <https://docs.pjsip.org>.
- Providers: sipgate UK help centre (configuration of devices,
  firewall settings, TLS/SRTP trunking articles);
  Andrews & Arnold Voice Handbook (2025-10-17) and SIP-trunk page;
  Telnyx support (Wildix trunk setup) and Kamailio registration guide.
