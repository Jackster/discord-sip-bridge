# Discord SIP Voice Bridge

A lightweight Discord bot that registers with a standard VoIP SIP account and
bridges incoming telephone calls into a Discord voice channel — real-time,
**bidirectional** audio between the SIP caller and multiple Discord users at
once.

Designed to run inside **Wispbyte's free tier** (512 MB RAM / 1 GB disk /
~35% of one CPU core): pure Node.js + TypeScript, no Asterisk/FreeSWITCH, no
Docker-in-Docker, no external database, no per-user ffmpeg processes.

**Status:** implemented and live-verified on Wispbyte (Node 22): boot, install,
GitHub clone/pull deployment, Discord connection + slash commands, SIP
registration over TLS, incoming-call answering, and sustained two-way audio
all confirmed working against a real provider. Resource use in a live call:
~100 MB RSS, ~4% of one CPU core. See [`docs/MILESTONES.md`](docs/MILESTONES.md)
for the full verified-vs-pending accounting.

---

## Table of contents

1. [How it works](#how-it-works)
2. [Requirements](#requirements)
3. [Quick start (any host)](#quick-start-any-host)
4. [Configuration](#configuration)
5. [Deploying on Wispbyte](#deploying-on-wispbyte)
6. [Discord setup](#discord-setup)
7. [Command reference](#command-reference)
8. [Diagnostics](#diagnostics)
9. [Troubleshooting](#troubleshooting)
10. [Security & privacy](#security--privacy)
11. [Development](#development)
12. [Known limitations](#known-limitations)

## How it works

```
Phone/SIP provider                         Discord
      │  SIP over UDP/TCP/TLS (REGISTER, INVITE…)
      │  RTP audio (G.711 A-law/µ-law)
      ▼                                        ▲
┌─────────────────────────────┐   Opus (DAVE-encrypted voice)
│  SIP user agent (built-in)  │◄──────────────────────────────┐
│  G.711 codec · jitter buff. │                               │
│  resampling 8kHz ⇄ 48kHz    │   Discord bot (@discordjs/voice)
│  shared multi-speaker mixer │   per-user Opus receive → mix
└─────────────────────────────┘   Opus send → voice channel
```

- One telephone call at a time; further callers get a SIP `486 Busy` response.
- On an incoming call the bot joins your configured voice channel, plays a
  ringing tone locally, and posts a notification with **Answer / Reject**
  buttons. Answering bridges audio both ways until either side hangs up.
- Discord audio is mixed from *all* speakers into a single RTP stream — the
  caller hears everyone simultaneously, and everyone in the channel hears the
  caller. No auto-answering in empty channels unless you configure it.

> **What's new:** see [`CHANGELOG.md`](CHANGELOG.md) — v0.2.0 adds HD codecs
> (G.722 + SIP Opus negotiation), the rebuilt audio pipeline (per-speaker
> decoders, polyphase resampling, adaptive jitter buffer, soft-limiter mixer),
> `/sip audio-stats`, diagnostics v2, and single-port hosting support.

## Requirements

- **Node.js ≥ 22.12** (22 or 24 recommended)
- A **Discord bot** you control (official bot account + token — never a user token)
- A **standard SIP account** with plain G.711 voice:
  - UDP or TCP registration on port 5060, **or**
  - TLS registration usually on port 5061 — *pair transport and port correctly*
    (`tls`+5061, `tcp`/`udp`+5060); mixing them up looks like connection resets
  - ⚠️ Providers that **mandate SRTP media** (some "trunking" products) are not
    supported yet — see [Known limitations](#known-limitations)

## Quick start (any host)

You only **must** set four variables: `DISCORD_TOKEN`, `SIP_HOST`,
`SIP_USERNAME`, `SIP_PASSWORD` (plus `DISCORD_CLIENT_ID` for automatic command
registration). Everything else has a sensible default.

```bash
git clone https://github.com/Jackster/discord-sip-bridge.git
cd discord-sip-bridge
cp .env.example .env        # fill in your values — never commit .env
npm install                 # see note below for production installs
npm start                   # builds nothing by itself; see scripts
```

Actually, use the managed entrypoints:

```bash
# Development / any host with a build step available:
npm install --no-audit --no-fund && npm run build && npm start

# Production (prebuilt dist/ from the deployment ZIP, or a fresh clone —
# start.sh builds automatically on first boot when needed):
npm install --omit=dev --no-audit --no-fund && sh start.sh
```

Then in Discord run **`/sip setup`** (below), and dial your SIP number.

### Deployment ZIP

A ready-to-upload bundle (compiled JavaScript, production `package.json` +
lockfile, no dev dependencies, no tests, no Git history, no native binaries)
can be built any time:

```bash
npm run package:deploy      # produces discord-sip-bridge-deploy.zip
```

## Configuration

Secrets and connection settings come from environment variables (panel env
editor, real environment, or a `.env` file in the app root — real environment
wins). Non-sensitive per-server settings (channels, roles, behaviour) live in
`data/config.json`, managed through Discord commands — never hand-edit secrets
into it.

### Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DISCORD_TOKEN` | ✅ | — | Bot token (developer portal → Bot) |
| `DISCORD_CLIENT_ID` | ✅* | — | Application ID (*needed for automatic slash-command registration) |
| `DISCORD_GUILD_ID` | recommended | — | Hard-bind the bot to ONE Discord server (see *Guild binding*) |
| `DISCORD_OWNER_ID` | optional | — | Your Discord user ID: may administer/control in the bound guild without Administrator |
| `SIP_HOST` | ✅ | — | Provider registrar host |
| `SIP_PORT` | | `5060` | Provider port (`5061` for TLS at many providers) |
| `SIP_USERNAME` | ✅ | — | Account user (often the phone number) |
| `SIP_AUTH_USERNAME` | | = `SIP_USERNAME` | Only if different from username |
| `SIP_PASSWORD` | ✅ | — | Account password |
| `SIP_DOMAIN` | | = `SIP_HOST` | Only if different from host |
| `SIP_TRANSPORT` | | `udp` | `udp`, `tcp`, or `tls` |
| `SIP_OUTBOUND_PROXY` | | — | Only if your provider requires an outbound proxy |
| `SIP_DISPLAY_NAME` | | `Discord Phone` | Caller-ID name presented on registration |
| `SIP_REGISTER_INTERVAL` | | `300` | Registration expiry requested (seconds) |
| `SIP_KEEPALIVE_INTERVAL` | | `30` | TCP/TLS CRLF ping + OPTIONS keepalive cadence (seconds) |
| `SIP_CODEC_PREFERENCE` | | `opus,g722,pcma,pcmu` | Codec negotiation order (most preferred first). Only codecs the provider actually offers in SDP **and** this bot implements can be selected; the negotiated codec is logged per call |
| `SIP_OPUS_BITRATE` | | `64000` | Bitrate for SIP-bound Opus when an Opus session is negotiated |
| `SIP_LOCAL_PORT` | | `5060` | Local signalling bind port (UDP; source port for TCP/TLS) |
| `RTP_PORT_MIN` / `RTP_PORT_MAX` | | `10000` / `10010` | Media (RTP) bind range — see *Single-port hosts* |
| `SIP_PUBLIC_ADDRESS` | | — | Advertised public `host` or `host:port` for NAT/hosted setups |
| `STUN_SERVER` | | `stun.l.google.com:19302` | Used by diagnostics to learn your NAT mapping |
| `LOG_LEVEL` | | `info` | `error` / `warn` / `info` / `debug` |
| `CONFIG_PATH` | | `./data/config.json` | Persistent Discord-managed config file |
| `OPUS_BACKEND` | | `wasm` | `wasm` (default) or `native` fallback — see architecture doc |
| `DISCORD_OPUS_BITRATE` | | `96000` | Discord-bound Opus encoder bitrate (raise/lower freely; 64k–128k all sane) |
| `DISCORD_OPUS_COMPLEXITY` | | `9` | Discord Opus encoder complexity 0–10 (higher = better quality, more CPU) |
| `DISCORD_VOICE_MONO` | | off | **Experimental:** encode Discord-bound audio as mono instead of stereo. Default (stereo) is the safe choice; only enable if you are testing |

### Single-port hosts (e.g. Wispbyte free tier)

Free instances typically get **one allocated port**. Use it for **media**, and
run signalling over an outbound TCP/TLS connection:

```env
SIP_TRANSPORT=tls            # or tcp — persistent outbound connection
SIP_PORT=5061                # TLS port at most providers
RTP_PORT_MIN=<allocated>     # the one panel-allocated port
RTP_PORT_MAX=<allocated>
SIP_PUBLIC_ADDRESS=<public-ip-or-host>:<allocated>
```

This works because the bot also uses `rport` learning and **symmetric RTP**
(replies go to wherever RTP actually arrives from). Changing signalling to
TCP/TLS alone does not fix media — RTP needs its own reachable path, which is
what the allocated port above provides.

### Guild binding (who may configure the bot)

The bot can only be administered from **one authorised Discord server**:

- If `DISCORD_GUILD_ID` is set, `/sip` and `/call` are ignored everywhere else —
  an administrator of an unrelated server cannot reconfigure your SIP account.
- If unset, the guild where `/sip setup` is first completed becomes the binding.
- `DISCORD_OWNER_ID` additionally lets that one account administer and control
  calls in the bound guild without holding Administrator.

## Deploying on Wispbyte

Full detail: [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). The short version:

1. **Create a Node instance and explicitly select the Node 22 image**
   (Startup → Docker Image). ⚠️ The default image may be Node 19, which this
   bot cannot run on (the voice library requires Node ≥ 22.12). Confirm the
   `v22.x` banner at boot. Note the one allocated port.
2. **Get the files in**, either:
   - **ZIP:** upload `discord-sip-bridge-deploy.zip`, unarchive it, and verify
     `start.sh`, `package.json` **and** `dist/` are in the same folder
     (panel extractors often create a subfolder — `start.sh` auto-detects
     `discord-sip-bridge/` and starts from there, but the root layout is cleaner), or
   - **GitHub:** sidebar → GitHub page → repo URL + branch `master`, **disable
     "Skip install on upload"**, Clone on an empty server. Updates later via
     **Pull** (see `docs/GITHUB-DEPLOYMENT.md`; push-triggered auto-deploy is
     not a verified Wispbyte feature).
3. **Set environment variables** (minimum: `DISCORD_TOKEN`, `SIP_HOST`,
   `SIP_USERNAME`, `SIP_PASSWORD`; recommended: `DISCORD_CLIENT_ID`,
   `DISCORD_GUILD_ID`, `SIP_TRANSPORT=tls` + `SIP_PORT=5061` for TLS providers).
4. **Startup command:**
   ```
   npm install --omit=dev --no-audit --no-fund && sh start.sh
   ```
   ⚠️ Do **not** add `--omit=optional` — it also skips the `@snazzah/davey`
   platform package and breaks Discord voice encryption.
   `start.sh` installs/builds as needed on first boot (fresh clones build from
   TypeScript with the project's pinned compiler; after a Pull it rebuilds
   automatically because sources are newer than `dist/`).
5. **Run the diagnostic once** (temporary startup command
   `node dist/diag/diag-cli.js`), then the inbound test
   (`node dist/diag/diag-cli.js --listen 60` while you dial the number).
6. **In Discord:** `/sip setup` → `/sip status` → dial the number.

Wispbyte operational notes (verified live): install takes ~10 s on the free
tier; RSS in a call ~100 MB (limit ~589 MB); CPU ~4% of a core in a call.
Log in at least every ~14 days or the instance stops (files persist; a longer
lapse can move files to storage — back up `data/config.json` and your env
values somewhere safe).

## Discord setup

### Create the bot (one time)

1. [Discord developer portal](https://discord.com/developers/applications) →
   your application → **Bot**: copy the token (you'll reset it if lost) and the
   Application ID. No privileged gateway intents are needed.
2. Invite URL: scopes `bot` + `applications.commands`, bot permissions:
   **View Channels, Connect, Speak, Send Messages, Embed Links,
   Use Slash Commands** (Administrator also works, but isn't required).
3. Create the destination **voice channel** and **notification text channel**.
   You will select both inside Discord — no IDs to copy by hand.

### First run in Discord

1. `/sip setup` — the wizard checks your SIP credentials and registration,
   then walks you through: voice channel → text channel → authorised roles →
   manual/automatic answering → ring timeout → permission check → save →
   connectivity test. It refuses to bind to a second server once bound.
2. `/sip status` — confirm `SIP registered: Yes`, state `IDLE`.
3. Dial your SIP number: the bot joins the voice channel (ringing tone is
   generated locally), posts a notification, and bridges audio once answered.

Commands registered **globally** can take up to an hour to appear in every
server. Setting `DISCORD_GUILD_ID` and restarting registers them in that guild
instantly.

## Command reference

### Administration (`/sip …`) — Administrator (or bot owner) in the bound guild

| Command | Effect |
|---|---|
| `/sip setup` | Interactive setup wizard (see above) |
| `/sip status` | SIP/Discord status, channels, live metrics (RTP counts, loss, memory, CPU) |
| `/sip audio-stats` | Per-direction audio pipeline statistics: negotiated codec/rate, jitter-buffer loss/late/overflow split, target delay, mixer peak/RMS/clipping, scheduler lateness (no audio content, no identifiers) |
| `/sip register` | Register (or re-register) the SIP account now |
| `/sip unregister` | Disconnect the SIP account |
| `/sip test` | Run the full diagnostic report in Discord (ephemeral) |
| `/sip config` | Show current non-sensitive configuration |
| `/sip enable` / `/sip disable` | Allow / block incoming calls |
| `/sip set-voice-channel` | Set destination voice channel (Discord picker) |
| `/sip set-text-channel` | Set call-notification text channel (Discord picker) |
| `/sip auto-answer` | `true`/`false` — answer automatically (still respects *answer when empty* setting from the wizard) |
| `/sip ring-timeout` | Seconds before an unanswered call is rejected (`480`, provider voicemail/forwarding then applies) |
| `/sip allowed-role` | Add a role whose members may control calls |
| `/sip caller-id` | Show or mask caller numbers in notifications/logs |

### Call control (`/call …` and buttons) — Administrators, owner, or allowed-role members

Authorisation is re-checked on every interaction, including button clicks.

| Command / button | Effect |
|---|---|
| `/call answer` · **Answer** button | Accept the ringing call |
| `/call reject` · **Reject** button | Decline the ringing call (`603`) |
| `/call hangup` · **Hang up** button | End the active call (either side can also hang up) |
| `/call status` | Caller, answered-by, duration, end reason |
| `/call mute side:caller` · **Mute caller** | Silence caller→Discord |
| `/call mute side:discord` · **Mute Discord mic** | Silence Discord→phone |
| `/call unmute side:…` | Undo the above (choose the side in the dropdown) |
| `/call dtmf digits:…` · **Keypad** button → digit buttons | Send telephone keypad tones (RFC 4733 when negotiated, in-band G.711 otherwise) |

Call notifications are embeds with buttons. States: **Ringing** (Answer/Reject)
→ **Active** (Hang up, Mute caller, Mute mic, Keypad; duration timer) →
**Ended/Rejected/Missed/Cancelled** (original message updated, button disabled).
If the caller hangs up before answer, ringing stops and the bot leaves at once;
if nobody answers, the call is rejected after the ring timeout. A second
incoming call during a call receives `486 Busy`.

## Diagnostics

```bash
node dist/diag/diag-cli.js                      # full report
node dist/diag/diag-cli.js --listen 60          # register + wait for a dialled INVITE
node dist/diag/diag-cli.js --voice-check <GUILD_ID> <CHANNEL_ID>   # real Discord voice/DAVE join test
node dist/diag/diag-cli.js --report             # also writes sanitised diag-report.txt
```

In Discord, `/sip test` runs the same checks. Every check reports
**PASS / FAIL / WARNING / NOT TESTED** with an explanation of what was actually
exercised — notably distinguishing *outbound* UDP success (STUN) from proven
*inbound* reachability (only `--listen` + a real dial, or a live call, proves
the latter). Covered: Node version, memory (incl. container limit), event-loop
lag/CPU throttling, Opus backend, DAVE module, Discord auth, Discord voice
join (opt-in), UDP binds, DNS, TCP/TLS connectivity + certificate, STUN mapping,
live SIP authentication + registration probe (through the real SIP stack, then
unregisters), and INVITE/RTP checks that require an external caller.

The report block is sanitised (no tokens or passwords) — copy it wholesale when
asking for help. Caller numbers are masked in listen-mode output.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Cannot find module '…/dist/index.js'` at boot | ZIP unarchived into a subfolder | Move contents to the server root, or just restart — `start.sh` auto-detects `discord-sip-bridge/dist/` and starts there |
| `sh: cannot open start.sh` | Startup command points at the ZIP starter but files came from a bare clone (or vice versa) | Use the unified command: `npm install --omit=dev --no-audit --no-fund && sh start.sh` — `start.sh` is committed at the repo root and builds `dist/` on first boot |
| TS error `Option 'moduleResolution=node10' has been removed` | Build ran with the host image's newer global `tsc` | Fixed in `start.sh` (always uses the pinned local TypeScript). Don't build with a bare global `tsc` |
| Older code keeps running after Pull | Stale `dist/` shadowed updated sources | Fixed in `start.sh` (rebuilds when sources are newer than `dist/`). Manual workaround: delete the `dist` folder and restart |
| `SIP REGISTER timed out` (no response) | Wrong endpoint/transport pairing, or provider dropping this source | Pair correctly (`tls`+5061 / `tcp`+`udp`+5060); run the diagnostic (DNS/TCP/TLS/STUN lines isolate it); pace restarts — some providers throttle rapid re-registrations |
| `read ECONNRESET` on TCP/TLS, then re-registers | Provider closes idle signalling connections | Normal: the bot reconnects and re-registers automatically. Persistent loops → check transport/port pairing |
| Registration OK but dialling never reaches the bot | Inbound signalling path blocked | `node dist/diag/diag-cli.js --listen 60` + dial; if nothing arrives, use TCP/TLS signalling (outbound-initiated) |
| Caller can't hear Discord | Discord→SIP muted, or no speakers | `/call unmute side:discord`; check `rtp.packetsSent` and `audio.activeSpeakers` in `/sip status` |
| Discord can't hear caller, but phone hears Discord | Caller feed muted, or playback/RTP path | `/call unmute side:caller`; watch for `First caller RTP packet`, `Caller audio decoded`, `is now Playing` lines; single-port setups: bind RTP to the allocated port (see *Single-port hosts*) |
| Audio stops ~30–60 s into a call | Was: player resource death on >100 ms stalls | Fixed (output cushion + resource recreation). If seen on current code, paste the log from `Incoming SIP call received` — look for `recreating output resource` |
| Audio garbled/noisy | Encrypted media decoded as plain (SRTP provider), or codec mismatch | Check the `[sip] call media negotiated: … proto=…` line; SRTP providers are a known limitation (below) |
| Audio choppy | Jitter-buffer underrun | Larger jitter buffer is built in; check `rtp.packetsLost` in `/sip status`; avoid CPU saturation (one call at a time is enforced) |
| Bot silent in a *different* server | Guild binding (by design) | Configure from the bound guild, or set `DISCORD_GUILD_ID` |
| Commands don't appear in Discord | Global registration lag (up to ~1 h) | Set `DISCORD_GUILD_ID` and restart for instant guild commands |

## Security & privacy

- Tokens/passwords live **only** in environment variables / `.env`. Never commit
  `.env`; it is git-ignored. Logs redact secrets and SIP `Authorization` values.
- No call recording. Raw audio is never stored. Caller numbers can be masked
  (`/sip caller-id`, wizard) and are masked in diagnostic listen output.
- Configuration commands require Administrator (or the configured bot owner)
  *and* the bound guild; call control requires an authorised role/admin/owner,
  re-validated on every button click.
- Bridging a call into Discord does **not** make the SIP leg end-to-end
  encrypted: the phone side is plain G.711/RTP (or TLS signalling where
  configured), while the Discord side is DAVE-encrypted voice. Tell callers
  they may be heard by everyone in the channel.
- Dependency note: the production install needs no install scripts and audits
  clean (WASM Opus by default; the native Opus package is an optional fallback
  not present in the deploy manifest). See `docs/OPUS-BENCHMARK.md`.

## Development

```bash
npm install               # includes devDependencies (TypeScript, tsx, types)
npm test                  # 100 automated tests: unit + fake-provider SIP loopback + bridge
npm run typecheck
npm run build             # tsc → dist/
npm run dev               # tsx src/index.ts (no build step)
npm run package:deploy    # rebuild discord-sip-bridge-deploy.zip
```

Project layout (details in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)):

```
src/
  index.ts                 wiring + graceful shutdown
  config/                  env loading, persistent JSON config (atomic writes)
  core/                    call state machine, metrics, shared types
  sip/                     SIP UA: parser, digest auth, SDP, REGISTER/INVITE/RTP/DTMF
  media/                   G.711, resampling, mixer, jitter buffer, RTP, DTMF, tones
  bridge/                  bidirectional SIP ⇄ Discord audio bridge + Opus backend
  discord/                 commands, notifications/buttons, setup wizard
  diag/                    diagnostics (npm run diag)
test/                      node:test suites (tsx)
docs/                      architecture, deployment, milestones, SIP review, benchmarks
```

Design principles: SIP and Discord layers only meet in the call controller and
audio bridge (the bridge talks to a small `SipAudioPort` interface, so either
side can be replaced independently); every queue/buffer is bounded; one shared
mixer for all speakers; no `ffmpeg` processes.

Further reading:

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — step-by-step Wispbyte guide
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — design decisions & dependency rationale
- [`docs/MILESTONES.md`](docs/MILESTONES.md) — milestone status (verified vs pending)
- [`docs/SIP-REVIEW.md`](docs/SIP-REVIEW.md) — SIP UA RFC review & residual risks
- [`docs/OPUS-BENCHMARK.md`](docs/OPUS-BENCHMARK.md) — native vs WASM Opus measurements
- [`docs/GITHUB-DEPLOYMENT.md`](docs/GITHUB-DEPLOYMENT.md) — Wispbyte GitHub integration notes
- [`docs/QUALITY.md`](docs/QUALITY.md) — audio quality benchmarks (before/after, WAV samples)
- [`docs/G722-NOTES.md`](docs/G722-NOTES.md) — G.722 research & license trail
- [`docs/RESEARCH.md`](docs/RESEARCH.md) — hosting/library feasibility research

## Known limitations

- **No SRTP:** providers that *mandate* SRTP media (some trunking products)
  will negotiate signalling but media won't be intelligible. Plain-RTP
  accounts/providers work fully. (If a provider offers `RTP/SAVP` but accepts
  a plain `RTP/AVP` answer — as some do — media flows unencrypted as usual;
  the log's `call media negotiated` line shows exactly what was settled.)
- **HD codecs (G.722 / SIP Opus)** are implemented and automated-test verified
  (G.722 is bit-exact against ITU conformance vectors), with preference
  Opus → G.722 → PCMA → PCMU. Whether a given call actually negotiates HD
  depends on the provider *offering* it in SDP for your account/route — check
  the `[sip] call media negotiated` log line. Not yet live-verified against a
  provider offering HD (see `docs/MILESTONES.md` M9).
- **One call at a time** by design; concurrent callers get `486 Busy`.
- **Outbound telephone calls** are not implemented yet (architecture allows adding).
- SIP over TCP/TLS, IPv4 only, no DNS SRV, no UDP client-transaction retransmission.
- Single SIP profile / single Discord server active in v1 (schema allows more later).
- Live verification status is tracked honestly in `docs/MILESTONES.md` — automated
  tests are not a substitute for real calls, and a 60-minute soak + multi-speaker
  test are part of the acceptance checklist there.

---

*Configuration changes made in Discord persist in `data/config.json` across
restarts. Secrets never touch that file. Back it up (and your env values)
before panel snapshot restores or long absences.*
