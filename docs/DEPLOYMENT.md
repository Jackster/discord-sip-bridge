# Deployment guide — Wispbyte free tier (exact steps)

Target: Wispbyte free Discord-bot hosting (512 MB RAM / 1 GB disk / ~35% CPU,
Linux container, custom panel, `/home/container`). Runtime requirement:
**Node ≥ 22.12** (22 or 24 image). Platform facts and unknowns:
`docs/RESEARCH.md`. GitHub-based deployment options: `docs/GITHUB-DEPLOYMENT.md`.

## The 8-minute workflow

1. **Create the Wispbyte Node.js instance.** ⚠️ In Startup → Docker Image,
   explicitly select the **Node 22** image (e.g. `nodejs_22`, Node 22.23.x) —
   the default image may be Node 19, which this bot cannot run on
   (`@discordjs/voice` requires Node ≥ 22.12). Confirm the version banner at
   server start. Note the one port the panel allocates — you need it in step 3.
2. **Get the files onto the instance** — pick one (details and gotchas in
   `docs/GITHUB-DEPLOYMENT.md`):
   - **GitHub Clone (best for updates):** server sidebar → GitHub page; on a
     fresh, *empty* server enter your repo URL + branch (token auth for
     private repos), **disable "Skip install on upload"**, then Clone.
     Later updates: GitHub page → Pull (optionally enable "Auto-update on
     startup", which runs `git pull` each boot — know that a credential
     prompt can hang boot; remedy is `AUTO_UPDATE=0`). Push-triggered
     auto-redeploy is **not** verified to exist.
   - **ZIP upload:** upload `discord-sip-bridge-deploy.zip` (built by
     `npm run package:deploy`) via Files → Upload and unarchive it in the
     instance root (~0.5 MB; SFTP is premium-only, the file manager is not).
     After unarchiving, verify `start.sh`, `package.json` **and** `dist/`
     are in the same folder — panel extractors often create a subfolder
     (`discord-sip-bridge/…`). `start.sh` now auto-detects that subfolder
     and starts from there, but the root layout is cleaner.
   - **Manual upload:** repo contents without `node_modules/`, `dist/`, `.git/`.
3. **Enter credentials** in the panel's environment-variable editor (preferred)
   or in a `.env` file in the instance root (start from `.env.example`):
   - `DISCORD_TOKEN` *(required)*
   - `DISCORD_CLIENT_ID` *(required unless you register commands manually)*
   - `SIP_HOST`, `SIP_USERNAME`, `SIP_PASSWORD` *(required for calls)*
   - Recommended: `DISCORD_GUILD_ID=<your server's ID>` — hard-binds the bot to
     that one Discord server (see "Guild binding" below).
   - Single-port setups: see "Ports" below before starting.
4. **Start the bot.** Panel startup command (same for ZIP and GitHub clone —
   `start.sh` is committed at the repo root and builds `dist/` from TypeScript
   on first boot if it is absent, e.g. after a fresh clone):
     `npm install --omit=dev --no-audit --no-fund && sh start.sh`
   - From the deployment ZIP (prebuilt `dist/` included) that is all you need.
     The production manifest deliberately excludes the native Opus package
     (WASM backend is primary; `npm audit` on the deploy lockfile: **0
     vulnerabilities**). ⚠️ Do **not** add `--omit=optional` — that also
     skips the `@snazzah/davey` platform package and breaks Discord voice
     encryption. Native fallback if ever needed: `npm install --no-save
     @discordjs/opus@0.11.0` and set `OPUS_BACKEND=native`.
   - From a repo checkout (needs the `typescript` devDependency):
     `npm install --no-audit --no-fund && npm run build && npm start`
   First boot may take a minute on the free tier (dependency install, plus a
   TypeScript build on fresh clones). If the panel runs `npm install` itself,
   drop the install part of the command.
5. **In Discord, run `/sip setup`** and complete the wizard: pick the voice
   channel, the notification text channel, authorised roles, manual answering,
   ring timeout. Save. (This is also the moment the bot binds itself to that
   server if `DISCORD_GUILD_ID` was not set.)
6. **Run `/sip status`** — SIP should read *registered*, state `IDLE`.
7. **Run diagnostics once** (next section) — especially the inbound test.
8. **Dial the SIP number.** The bot joins the voice channel ringing, posts the
   notification, you press **Answer**, and talk both ways.

## Minimum configuration

Only four variables are truly required to reach a first call:

| Variable | Required | Notes |
|---|---|---|
| `DISCORD_TOKEN` | ✅ | Bot token (developer portal → Bot → Reset if lost) |
| `SIP_HOST` | ✅ | Provider registrar, e.g. `sip.example.com` |
| `SIP_USERNAME` | ✅ | Account user (often the phone number) |
| `SIP_PASSWORD` | ✅ | Account password |

Everything else defaults sensibly (`SIP_PORT=5060`, `SIP_TRANSPORT=udp`,
`SIP_DOMAIN`←host, `SIP_AUTH_USERNAME`←username, `SIP_REGISTER_INTERVAL=300`,
`SIP_KEEPALIVE_INTERVAL=30`, RTP `10000–10010`, `CONFIG_PATH=./data/config.json`).
`DISCORD_CLIENT_ID` is needed for automatic slash-command registration;
`DISCORD_GUILD_ID` is strongly recommended (below). Optional extras are all
documented in `.env.example`. **Never commit a filled `.env`.**

Codec/HD-voice options (M9, all optional with sane defaults):
`SIP_CODEC_PREFERENCE` (default `opus,g722,pcma,pcmu` — only codecs your
provider actually offers are ever selected; check the
`[sip] call media negotiated` log line per call), `SIP_OPUS_BITRATE` (32000),
`DISCORD_OPUS_BITRATE` (96000), `DISCORD_OPUS_COMPLEXITY` (9), `DISCORD_VOICE_MONO`
(off; experimental). `/sip audio-stats` in Discord shows per-direction pipeline
health (jitter loss split, mixer clipping, scheduler lateness).

## Guild binding (who may configure the bot)

The bot must only be administrable from **one authorised Discord server**:

- If `DISCORD_GUILD_ID` is set, the bot ignores `/sip` and `/call` everywhere
  else, no matter who clicks — an administrator of an unrelated server cannot
  reconfigure (or even probe) your SIP account.
- If unset, the guild where `/sip setup` is first completed becomes the
  binding (persisted in `data/config.json`).
- `DISCORD_OWNER_ID` (your user ID, Discord settings → Advanced → Developer
  Mode → copy ID) additionally lets that one account administer/control calls
  in the bound guild without Administrator permission.

To move the bot to a different server: unset `DISCORD_GUILD_ID`, delete
`guildId` from `data/config.json` (or re-run `/sip setup` in the new server
while unbound), restart.

## Ports — operating with a single allocated port

Wispbyte free instances get **one allocated port**, and whether inbound UDP
is forwarded to it is undocumented (RESEARCH.md §1). Signalling and media
therefore need a deliberate split — changing signalling to TCP does **not** by
itself make RTP arrive. Recommended setups, in order:

**Option A — TCP/TLS signalling + RTP on the allocated port (best for 1 port)**
```
SIP_TRANSPORT=tcp            # or tls (usually port 5061) — outbound, persistent,
SIP_LOCAL_PORT=0             #   connection-reused, CRLF keepalives (RFC 5626)
RTP_PORT_MIN=<allocated>     # media binds the one forwarded port
RTP_PORT_MAX=<allocated>
SIP_PUBLIC_ADDRESS=<public-ip-or-host>:<allocated>   # advertised in SDP/Contact
```
The bot advertises that `host:port` in SDP, and symmetric RTP fixes the
destination to wherever RTP actually arrives from. The connection stays open
for REGISTER refresh, INVITE and BYE — no inbound signalling port needed.

**Option B — UDP signalling on the allocated port**
```
SIP_LOCAL_PORT=<allocated>
RTP_PORT_MIN=<allocated>+1 …
```
Only viable if the host forwards a *range* (diag binds endpoints to check).
If RTP can never arrive inbound, Option A (or a host/provider with TCP
trunks) is the way. There is deliberately **no single-socket SIP+RTP
multiplexing** in v1: it is only needed if both must share one UDP port, and
Option A avoids that constraint entirely.

NAT behaviour in all cases: the bot requests `rport` on REGISTER (provider
reveals the public mapping), advertises the learned public host in SDP/Contact,
and uses symmetric RTP. Keepalives: registration refresh at 75% of Expires,
OPTIONS/CRLF every `SIP_KEEPALIVE_INTERVAL` (default 30 s).

## Diagnostics — PASS / FAIL / WARNING / NOT TESTED

Run on the host (temporarily use as startup command) or via `/sip test`:

```
npm run diag                              # full report
npm run diag -- --report                  # + writes diag-report.txt (safe to share)
npm run diag -- --listen 60               # inbound test: dial during the window
npm run diag -- --voice-check <GUILD> <CHANNEL>   # live DAVE voice join test
```

| Check | What PASS actually proves |
|---|---|
| Node.js version | Runtime ≥ 22.12 (voice lib requirement) |
| Available memory | RSS vs container limit (idle target <150 MB) |
| Event-loop lag | Core not saturated/throttled *right now* |
| Opus codec (WASM primary) / DAVE loading | The codec backends and DAVE module load on this image (native Opus fallback status also reported) |
| Discord authentication | REST login with your token works (401 = bad/reset token) |
| Discord voice connection | Only with `--voice-check`: real join + DAVE session reached Ready |
| UDP binds | SIP/RTP ports are bindable on this container |
| Outbound UDP (STUN) | Egress UDP works; shows the NAT mapping the STUN server sees |
| Public UDP reachability | **Always NOT TESTED from inside** — outbound success ≠ inbound. Prove with `--listen` + a dial |
| TCP / TLS connectivity | Provider reachable over TCP; TLS also validates the certificate (issuer/expiry shown) |
| SIP authentication / registration | A real authenticated REGISTER (through the bot's own UA) accepted, then probe-unregistered |
| Incoming INVITE / RTP in / RTP out | NOT TESTED until an external call exists (`--listen`, then `/sip status` counters during a call) |

The report block at the end (`--report` also saves `diag-report.txt`) is
sanitised — copy it wholesale when asking for help; it never contains tokens
or passwords. Callers' numbers are masked in listen-mode output.

## Troubleshooting by symptom

| Symptom in console/Discord | Likely class | First check |
|---|---|---|
| `SIP registration failed: 403/401` | Credentials | `SIP_AUTH_USERNAME`/`SIP_DOMAIN` vs portal; auth user is often the number |
| Registration OK but dialling does nothing; `--listen` sees no INVITE | Inbound UDP blocked | Switch to Option A above; retry `--listen` |
| Call arrives, Discord hears nothing; log: `No RTP packets received…` | RTP destination/NAT | SDP advertised address (private IP warning in log); bind RTP to allocated port; `SIP_PUBLIC_ADDRESS` |
| Caller hears nothing; Discord fine | Discord→SIP path | `/call` mute state; `rtp.packetsSent` in `/sip status`; speakers picking up mic |
| `Codec negotiation` / 488 in log | SDP | Provider offer without G.711; enable PCMA/PCMU on the trunk |
| Voice join fails / `4017` / DAVE | Encryption/module | `npm run diag` DAVE + Node lines; `--voice-check` |
| Audio glitches, event-loop WARNING | CPU throttling | One call at a time (enforced); no other tenants' work in container; check `runtime.cpuUserSec` growth in `/sip status` |
| RSS climbs across calls | Resource leak | Report it with `/sip status` metrics + diag report (should not happen; teardown is idempotent) |
| Bot silent in a *different* server | Guild binding | Working as designed — configure from the bound guild or set `DISCORD_GUILD_ID` |
| `Cannot find module '/home/container/dist/index.js'` at boot | ZIP unarchived into a subfolder | Move the folder's contents (`dist/`, `package.json`, `start.sh`, …) into the server root, **or** just restart — current `start.sh` auto-detects `discord-sip-bridge/dist/` and starts from there (it also runs `npm install` if `node_modules` is missing next to `dist/`) |
| `Option 'moduleResolution=node10' has been removed` (TS error at first clone boot) | Image's global `tsc` is a newer TypeScript than the project's pinned 5.9.3 | Fixed: `start.sh` now always builds with the local pinned compiler (runs a full `npm install` if it's missing). Don't build with a bare global `tsc` |
| `SIP REGISTER timed out` / `read ECONNRESET` on TCP | Transport/port mismatch (e.g. `tcp` to a TLS port like sipgate 5061 → plaintext reset) | Pair correctly: `tls` + 5061, or `tcp`/`udp` + 5060. Diag's TLS check shows cert validity; try each pairing and watch for `SIP registration successful` |

## Discord bot creation (one-time)

Developer portal → application → Bot: copy token + Application ID; no
privileged intents needed. Invite URL scopes: `bot`, `applications.commands`.
Permissions: View Channels, Connect, Speak, Send Messages, Embed Links,
Use Slash Commands. Create the voice + text channels before `/sip setup`.

## SIP account (one-time)

Any provider offering plain UDP/TCP registration with G.711 works (examples
and the sipgate-trunking SRTP caveat: RESEARCH.md §5). Enable registration,
note host/username/password (+auth username/domain if different), set expiry
≥300 s if the panel allows.

## Local development (outside Wispbyte)

```
npm install
cp .env.example .env
npm test                    # 70+ automated tests, no live accounts needed
npm run diag                # capability report on this machine
npm run package:deploy      # build discord-sip-bridge-deploy.zip
npm run build && npm start
```
