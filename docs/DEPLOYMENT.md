# Deployment guide — Wispbyte free tier

Target: Wispbyte free Discord-bot hosting (512 MB RAM / 1 GB disk / ~35% CPU,
Linux container, custom panel, `/home/container`, startup `npm install`).
See `docs/RESEARCH.md` for what is verified about the platform vs. what only
the on-host diagnostic can settle.

## 1. Discord bot account

1. Create the bot at <https://discord.com/developers/applications> → your app →
   **Bot**: reset/copy the token, enable no privileged intents (not needed).
   Copy the **Application ID** (= `DISCORD_CLIENT_ID`).
2. Invite URL (OAuth2 → URL generator): scopes `bot` + `applications.commands`.
   Bot permissions (least-privilege set):
   View Channels, Connect, Speak, Send Messages, Embed Links,
   Use Slash Commands. (Administrator works too but is not required.)
3. Create a voice channel (e.g. `Phone Calls`) and a text channel for call
   notifications in the target server. You will pick them in Discord via
   `/sip setup` — no IDs to copy by hand.

## 2. SIP account

Any conventional SIP trunk/extension that offers **UDP or TCP registration
with G.711** works. Examples documented in RESEARCH.md §5: sipgate UK
(**note**: their *trunking* product mandates SRTP/TLS — use a plain SIP
account or another provider), Andrews & Arnold, Telnyx. Generic setup:

- Enable SIP registration for the account/number; note host, username,
  password, and (if different) auth username / domain.
- Set registration expiry ≥ 300 s if the panel allows.
- No port-forwarding config is possible on the provider side; NAT handling
  (rport + symmetric RTP) is done by this bot.

## 3. Files to upload

Upload the project **without** `node_modules/`, `dist/`, `.env`, `data/`,
`.git/` (the panel's install step rebuilds them). If you zip-upload, keep the
layout flat in the container root.

## 4. Environment variables

Set these in the Wispbyte panel's environment-variable editor (preferred) or
in a `.env` file in the container root (start from `.env.example`):

| Variable | Value |
|---|---|
| `DISCORD_TOKEN` | bot token |
| `DISCORD_CLIENT_ID` | application ID |
| `SIP_HOST` / `SIP_PORT` | provider registrar (default 5060) |
| `SIP_USERNAME` / `SIP_PASSWORD` | account credentials |
| `SIP_AUTH_USERNAME` | only if different from username |
| `SIP_DOMAIN` | only if different from host |
| `SIP_TRANSPORT` | `udp` (try `tcp`, then `tls` if UDP is blocked) |
| `SIP_OUTBOUND_PROXY` | only if your provider requires one |
| `SIP_LOCAL_PORT` | port the panel allocates to this instance (see §5) |
| `RTP_PORT_MIN` / `RTP_PORT_MAX` | media range (see §5) |
| `SIP_PUBLIC_ADDRESS` | leave empty unless the host gives you a fixed public IP |
| `LOG_LEVEL` | `info` |

`npm start` expects the compiled `dist/` — the startup command below builds
it. `CONFIG_PATH` defaults to `./data/config.json` (persists across restarts
as long as the container filesystem persists, which Wispbyte does).

Optional: `DISCORD_GUILD_ID` — if set, slash commands register to that guild
instantly instead of globally (global registration can take up to an hour to
appear in every server).

## 5. Ports & the one-port question (read this)

Wispbyte free instances get **one allocated port**; whether inbound UDP is
forwarded to it is **not documented** and could not be verified from public
sources (RESEARCH.md §1). Practical setup:

1. Set `SIP_LOCAL_PORT` to the panel-allocated port.
2. Leave `RTP_PORT_MIN/MAX` as a small range beginning at that port if the
   panel allows adjacent binds — the diagnostic (`npm run diag`) tests
   whether they bind.
3. Run the diagnostic (next section) **before** judging anything.

How audio reaches us behind NAT: we register with `rport` (the provider
tells us our public endpoint), advertise STUN-learned/public addresses, and
use **symmetric RTP** — replies go to wherever RTP actually arrives from.
If the host blocks *inbound* UDP entirely, no SIP client on it can receive
calls over UDP; the fallbacks, in order, are: `SIP_TRANSPORT=tcp` or `tls`
(TCP connections are outbound-initiated and usually traverse), a provider
offering SIP-over-WebSocket trunks, or moving hosts. `npm run diag` tells
you which situation you are in (outbound checks) but inbound reachability
can only be proven by dialling the number — see MILESTONES.md M0.

## 6. Startup command

Panel startup command:

```
npm install --no-audit --no-fund && npm run build && npm start
```

First run the diagnostic instead of the bot:

```
npm install --no-audit --no-fund && npm run build && npm run diag
```

Expected healthy output includes `OK` for Node ≥ 22.12, Opus, DAVE,
UDP binds, DNS, and (for `tcp`/`tls` modes) the SIP connect check.
The `INBOUND` line will read `UNKN` — that is expected; dial the number to
confirm.

Notes:

- `@discordjs/opus` and `@snazzah/davey` ship prebuilt binaries for
  linux-x64 (glibc + musl) and arm64. If the image's glibc/ABI matches none,
  `npm install` or the diag Opus check will fail loudly — that is a host
  compatibility blocker to report, not something to paper over.
- If the panel runs `npm install` itself before your startup command, the
  double install is harmless but slow; adjust the startup command to just
  `npm run build && npm start` in that case.

## 7. First-run checklist in Discord

1. `/sip setup` — wizard: pick voice channel, text channel, authorised roles,
   manual answering (recommended first), ring timeout. Save.
2. `/sip status` — SIP should read registered; state `IDLE`.
3. `/sip test` — in-Discord view of the same diagnostics.
4. Dial the SIP number from a phone/another account:
   bot joins the voice channel (ringing), notification appears;
   press **Answer**; talk both ways — Discord users and the caller should
   hear each other simultaneously. **Hang up** from either side.

## Local development (outside Wispbyte)

```
npm install
cp .env.example .env   # fill in; never commit .env
npm test               # unit + fake-provider loopback tests (no live accounts needed)
npm run diag           # capability probes on this machine
npm run build && npm start
```
