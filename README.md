# Discord SIP Voice Bridge

A lightweight Discord bot that registers with a standard VoIP SIP account and
bridges incoming telephone calls into a Discord voice channel — bidirectional,
real-time audio between the SIP caller and multiple Discord users.

Designed to run within **Wispbyte free-tier limits** (512 MB RAM / 1 GB disk /
35% of one CPU core): pure Node.js + TypeScript, no Asterisk/FreeSWITCH, no
Docker-in-Docker, no external database, no ffmpeg-per-user.

## Status

See [`docs/MILESTONES.md`](docs/MILESTONES.md) for milestone-by-milestone status,
distinguishing *implemented*, *automated-test verified*, *real-world verified*
and *blocked*. Nothing is claimed working live until it has been tested live.

## Quick start (local)

```bash
npm install
cp .env.example .env   # fill in; never commit .env
npm run build
npm run diag           # PASS/FAIL/WARNING/NOT TESTED capability report
npm start
```

Deploying to Wispbyte: see [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the
exact 8-step workflow (minimum config is just `DISCORD_TOKEN`, `SIP_HOST`,
`SIP_USERNAME`, `SIP_PASSWORD`). A ready-to-upload bundle (compiled JS,
production lockfile, no dev deps/tests/Git) is built with:

```bash
npm run package:deploy   # -> discord-sip-bridge-deploy.zip
```

Architecture and dependency rationale: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
SIP RFC review: [`docs/SIP-REVIEW.md`](docs/SIP-REVIEW.md). Opus native-vs-WASM
benchmark: [`docs/OPUS-BENCHMARK.md`](docs/OPUS-BENCHMARK.md).

## Usage

1. Invite the bot with the permissions in `docs/DEPLOYMENT.md`.
2. In Discord run `/sip setup` and follow the wizard (voice channel, text
   channel, authorised roles, answering mode).
3. `/sip status` shows SIP + Discord health; call the SIP number — the bot
   joins the voice channel, posts a notification with **Answer / Reject**
   buttons, and bridges audio once answered.

## Security notes

- Tokens/passwords live only in `.env`; they are redacted from all logs.
- bridging a SIP call into Discord does **not** make the SIP leg
  end-to-end encrypted (media is G.711/RTP on the phone side).
- No call recording; raw audio is never stored.
