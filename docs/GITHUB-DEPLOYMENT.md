# Wispbyte deployment: GitHub integration vs. manual upload

Research date: **10 December 2026**. Project in scope: this repo (`discord-sip-bridge`,
TypeScript → `dist/index.js`, `engines.node >=22.12.0`, no `node_modules`, `dist/`,
`data/` or `.env` in git).

Labels used per claim:

- **VERIFIED** — stated in Wispbyte's official KB/blog/homepage, or directly observed in a
  console log quoted on the community forum.
- **LIKELY** — consistent evidence from multiple community/third-party sources, but not
  stated officially.
- **UNKNOWN** — not determinable from public sources; must be checked in the panel at
  deploy time.

Source classes, kept separate throughout: **Official** = `wispbyte.com/kb/*`, official blog,
homepage. **Community** = `wispbyte.com/community/*` — note that most answers there are from
“Byte”, Wispbyte's **AI assistant**, not a human staffer; named humans (vynqis, noone, wolfy,
tirito, …) are more trustworthy but still anecdotal. **Third-party** = external comparisons,
tutorials, and the upstream Yolks Dockerfiles (Wispbyte's Node images appear to be Yolks-based;
see §3).

## TL;DR

| Question | Answer | Confidence |
|---|---|---|
| Panel GitHub connection (clone/pull a repo)? | **Yes** — server sidebar → GitHub page: repo URL + branch, optional username/token auth, Clone and Pull buttons | VERIFIED (official KB) |
| Auto-redeploy **on push** (webhook)? | **Not documented anywhere official.** The only claim is one AI-assistant forum answer. The documented mechanism is *pull at startup* + manual Pull button | UNKNOWN / likely not a push webhook |
| Available on the **free** Node server? | Probably, but official docs hedge (“GitHub-compatible egg”, “where available”, a “GitHub Unavailable” state exists) and never say “free included” | LIKELY, check the sidebar after creating the server |
| `git` inside the container? | Yes in practice: the default startup script runs `git pull`, and logs show it executing (and prompting for GitHub credentials). Upstream Yolks `nodejs_22` image installs `git`, `zip`, `tar`, build tools, global `typescript`/`tsx` | VERIFIED behaviourally / LIKELY image lineage |
| Node ≥ 22.12 on free? | Yes, selectable by Docker image — but the *default* may be Node 19. Logs show v22.23.4, 24.x and 25.9.0 running on free nodes. No official version menu is published | VERIFIED that ≥22.12 exists; exact menu UNKNOWN — verify in panel |
| Custom startup command + env-var editor? | Yes. Startup page: free-text command (≤8000 chars, Ctrl+S, “Reset to Default”), Docker-image picker, additional-packages field, and editable per-variable env fields | VERIFIED (official KB) |
| Files onto a free instance? | Panel **Files** manager on all plans (upload files/archives, unarchive ZIPs). **SFTP is premium-only** (free shows a “Premium only” gate) | VERIFIED (official KB) |
| Upload size limit for our ~0.5 MB ZIP? | No official per-file limit found; the binding limits are the free **1 GB disk / 512 MB RAM**. Our payload is trivially small | UNKNOWN cap; size is a non-issue |
| Does a container rebuild wipe files? | No — `/home/container` is the persistent volume; the image is re-pulled on each start around it. Files are only lost via snapshot-restore, server deletion, or the 30-day archive (which drops `.git`, `dist/`, `node_modules`) | VERIFIED (official KB + logs) |
| Login lapse = redeploy? | No. 14 days without login → server *stopped* (log in and Start again, nothing deleted). 30 days → files move to storage and are restored from the server page | VERIFIED (official KB) |

**Bottom line:** GitHub-connected deployment **can** be verified from official public sources —
as *clone once + Pull button / pull-on-restart*, not as deploy-on-push. Recommended workflow
in §6 uses that, with a ZIP-upload fallback that is nearly as easy for this project's tiny
payload. If the repo must stay private, the ZIP path becomes the safer primary (avoid storing
an expiring PAT in the panel; see §5).

---

## 1. GitHub integration in the panel

### 1.1 What officially exists

Official KB “GitHub Integration” (https://wispbyte.com/kb/github-integration):

- Location: open a server → **GitHub** in the server sidebar (under General). Page title
  “GitHub Integration” — “configure your repository settings and sync code to your server”.
  **[VERIFIED]**
- If the panel shows **“GitHub Unavailable”**, “integration is not available for your type of
  server. The help text says to switch to a GitHub-compatible server egg to use this
  feature.” **[VERIFIED]** — i.e. availability is per-egg, not universal.
- **Repository Settings** (loaded dynamically when available):
  - *Repository:* GitHub URL and branch **[VERIFIED]**
  - *Authentication:* username and token for private repositories **[VERIFIED]**
  - *Options:* **Auto-update on startup**, or **skip install when uploading your own files**
    **[VERIFIED]**
- **Clone** and **Pull** buttons at the top of the page “sync your repository to the server
  after settings are saved”. **[VERIFIED]**
- The KB's own wording for the flow is “connect repositories for deploy workflows **where
  available**” (https://wispbyte.com/kb/server-management). **[VERIFIED]**

### 1.2 Clone at creation (Predefined Projects) — related but different

On Create Server (`/client/create`) there is a **Predefined Projects** mode: pick a ready-made
project from GitHub and “Wispbyte will create the server, configure the repository, and start
the install for you”; afterwards manage it from the same GitHub Integration page
(https://wispbyte.com/kb/predefined-projects). **[VERIFIED]** This is for Wispbyte's template
catalogue, not arbitrary repos — for our own repo use Custom Setup, then §1.1's Clone.

### 1.3 Auto-redeploy on push? — cannot be verified; official mechanism is pull-on-startup

Evidence **against** a documented push webhook:

- The entire official KB corpus contains **zero** occurrences of “webhook”, “on push”, or
  “deploy on…” in the GitHub article or anywhere else. The documented options are literally
  named *Auto-update **on startup***. **[VERIFIED by inspection of the KB text]**
- The official TypeScript guide describes the Node startup script as one that “can pull from
  GitHub (**if enabled**), install npm packages, and then start your app”
  (https://wispbyte.com/kb/typescript-nodejs). **[VERIFIED]**
- Real console logs from free/Node servers show the default startup command verbatim:
  `if [[ -d .git ]] && [[ ${AUTO_UPDATE} == "1" ]]; then git pull; fi; … npm install …; node /home/container/${JS_FILE}`
  (community, 6 Dec 2026: https://wispbyte.com/community/t/815c82d2-e07b-4829-8c5e-13733b581a57).
  So “auto-update” = `git pull` executed **at each start**, gated by the `AUTO_UPDATE=1`
  env var the GitHub option sets. **[VERIFIED]**
- Users describe the update ritual as manual: “Whenever I tried to **Restart Server to pull
  the latest code from Github**…” (community:
  https://wispbyte.com/community/t/aee28922-76f1-4ed0-b5aa-b1a46e8f6d97), and Byte's own
  answer in another thread tells a user to restart so the pull happens (community:
  https://wispbyte.com/community/t/e49b6646-2daf-45e3-b52c-d6b0da22f3b2). **[LIKELY —
  community, partly AI]**

Evidence **for**, and why it's weak:

- One community thread's accepted answer from **Byte (AI assistant)**, 28 Nov 2026, claims:
  “you can connect a GitHub repository and **deploy on each push**; the deploy updates the
  files and restarts the server if it's running”
  (https://wispbyte.com/community/t/fb1e8929-5069-4523-9245-f68df6e09662). **[Community —
  AI assistant, uncorroborated by any official page]**
- A third-party GitHub README (thiagobrucezzi/Discord-Music-Bot) likewise claims
  “`git push` auto-deploy” for Wispbyte — but the same guide falsely states Wispbyte has no
  environment-variable section (contradicted by official KB, §4), so it is copying an
  assumption, not reporting the panel. **[Third-party anecdote, unreliable]**

**Verdict: UNKNOWN, leaning “no push webhook”.** Plan as if updates require a Pull click
and/or a Restart. If deployment happens to also react to pushes, treat it as a bonus.
Empirical test after first deploy (optional): push a trivial commit to the connected branch
*without touching the panel*, wait a few minutes, and check the server's Files/console. Do
not design the workflow around it.

### 1.4 Is it available on a free Node.js server?

- Officially unstated. The third-party comparison that re-read Wispbyte's own pages on
  30 Nov 2026 summarises it as “GitHub clone and pull (**plan not stated**)” and “its pages do
  not say whether the free type has it”
  (https://bot-hosting.net/blog/best-free-discord-bot-hosting). **[Third-party, careful]**
- For: multiple community logs from free nodes (`FREE EU RO …`) show `.git` + `AUTO_UPDATE`
  startup behaviour and GitHub clone attempts on Node servers; a Jan 2026 free-plan tutorial
  walks through the free Node startup command's `git pull` step
  (https://rendoumi.com/posts/20260101-wispbyte.com_vless_trojan). **[LIKELY]**
- Practical rule: create the (single, free) Node server, open the sidebar, and look. If
  General → GitHub shows “GitHub Unavailable”, fall back to §6.2 for that server.

### 1.5 Exact steps (official + community-proven pitfalls)

1. Push the repo to GitHub first (URL + branch needed). For this project that means creating
   the remote and pushing branch `master` — currently there is no remote, the tree is dirty,
   and `dist/`, `node_modules/`, `data/`, `.env` are gitignored, so the repo will contain
   source + `package.json`/`package-lock.json`/`tsconfig.json` only. That is fine for the
   build-on-server workflow in §4.
2. Create the server: Custom Setup → Free Plan → Node.js technology
   (https://wispbyte.com/kb/getting-started). **[VERIFIED]**
3. On the **empty** server (clone requires an empty server — the KB states this for the
   archive-restore case: “A clone needs an empty server, so download data files such as
   databases and `.env` first”, https://wispbyte.com/kb/archived-servers-snapshots):
   sidebar → **GitHub** → Repository Settings: repo URL, branch (`master` here);
   Authentication (username + token) only if private; **enable “Auto-update on startup”**;
   **disable “skip install when uploading your own files” before cloning** — a user-solved
   thread found cloning hangs with that option on (“Solution: disable Skip Install on Upload
   before cloning”, community:
   https://wispbyte.com/community/t/fe9ab3fb-43bb-401f-b5f0-fb2d0e16a332). **[VERIFIED option
   exists; community-proven pitfall]**
4. Save, then click **Clone**. (Private-repo token scope: the same thread used a classic PAT
   with `repo` scope. **[Community]**)
5. Configure Startup (§4), set env vars, then Console → Start.
6. Updates: push to GitHub → GitHub page → **Pull** (and Restart if the bot is running), or
   just **Restart** the server with `AUTO_UPDATE=1` so startup pulls. **[VERIFIED mechanism]**

Known clone failure modes from the forum (anecdotal, **[Community]**): clone modal freezing
part-way; “clone completed, no files”; invisible GitHub username prompt hanging the pull
(https://wispbyte.com/community/t/c70041c0-ef2a-41b8-bcfe-1dcf5e42b85a). If Clone misbehaves
twice, switch to the ZIP path rather than debugging the modal.

---

## 2. Getting files onto a free instance (manual path)

### 2.1 Channels

| Channel | Free plan? | Evidence |
|---|---|---|
| Panel **Files** manager — upload/edit/download/organise, upload archives or individual files | **Yes, all servers** | VERIFIED — https://wispbyte.com/kb/server-management, https://wispbyte.com/kb/sftp-files |
| ZIP upload + **Unarchive/Extract** in Files | Yes (community-proven; KB says “upload archives”) | VERIFIED-ish — KB wording + many community threads, e.g. Byte: “Zip folders on your computer first, then upload and unarchive them” (https://wispbyte.com/community/t/1ef10905-1331-40fe-baf0-670a4f2b5521) |
| **SFTP** (FileZilla/WinSCP/Cyberduck, remote path `/home/container`) | **No — premium only**; free servers show a “Premium only” gate | VERIFIED — https://wispbyte.com/kb/sftp-files |
| GitHub Clone/Pull (§1) | Probably (per-egg) | LIKELY |
| SSH | **Does not exist** — “The panel does not provide SSH. Builds and installs happen through your startup command…” (TypeScript KB) | VERIFIED |

### 2.2 Limits relevant to our ZIP

- **No official per-file/per-upload size limit is published** anywhere in the KB (searched:
  no “file size”, “MB limit”, or upload-cap text). **[UNKNOWN cap]**
- The binding constraints are the free-tier allocations: **512 MB RAM and 1 GB disk**
  (homepage, https://wispbyte.com; debug-console RAM default also stated in Server
  Management KB). **[VERIFIED]** Everything — ZIP, extracted tree, `node_modules` after
  install — lives inside that 1 GB.
- Our payload is far below any plausible cap: measured locally, `src/` ≈ 242 KB,
  `dist/` ≈ 222 KB, `package.json`+lock ≈ 66 KB → a flat deployment ZIP (src + dist +
  configs, no `node_modules`, no `test/`) is **≈0.5 MB uncompressed, smaller zipped**.
  The 1–5 MB range in the tasking is comfortably covered on size; what matters is the
  installed `node_modules` footprint after `npm install` (discord.js + @discordjs/voice +
  @discordjs/opus prebuilds — expect tens of MB, still ≪ 1 GB, but check the panel disk
  meter after first install).
- Anecdotes, for calibration only: one user reports a 2.5 MB ZIP “Upload Failed” with no
  resolution in-thread (https://wispbyte.com/community/t/6eb4a322-434e-43ff-8883-c292b7a721b8);
  Byte answered another user that “A 30 MB [file] should upload through the Files page”
  (https://wispbyte.com/community/t/f327a47b-f434-4081-ba63-4f704015e78a). **[Community —
  conflicting, individually unreliable; no documented limit either way]**
- ZIP quirks (community): prefer `.zip` — a `.tar.gz` failed to decompress while ZIP worked
  (https://wispbyte.com/community/t/69837569-49aa-41d2-9ec0-88d5e34bccbe); extraction can
  mis-handle nested folders in some reports
  (https://wispbyte.com/community/t/480c9af4-64c0-42e1-83ab-0e0dcf3cfab6). Mitigation:
  **zip the contents flat** (files at the archive root, no enclosing project folder), then
  Unarchive in `/home/container`. Existing `docs/DEPLOYMENT.md` §3 already prescribes this.
  **[LIKELY]**
- `.env` in the file manager: one user got **403 opening `.env`** in the panel; Byte's advice
  was to use Startup → environment variables instead (community:
  https://wispbyte.com/community/t/1c30fb2a-8dcc-4ebd-9490-4b931dadf75c). Official security
  guidance agrees: secrets belong in Startup env vars, not uploaded files
  (https://wispbyte.com/kb/security). For this project the panel vars are the primary path;
  the code's own tiny `.env` parser (`src/config/env.ts`, real env wins) makes a blindly
  uploaded `.env` a workable fallback, but prefer panel vars. **[VERIFIED guidance;
  403 is community]**

---

## 3. `git` in the container, and Node versions

### 3.1 Is `git` present? — yes, in practice

- The **default Node startup command runs `git pull`** whenever `.git` exists and
  `AUTO_UPDATE=1` (verbatim in official TS KB examples and in user console logs). Logs show
  git actually executing and emitting `Username for 'https://github.com':` before hanging —
  i.e. the binary exists and runs in the v22.23.4 image at least
  (https://wispbyte.com/community/t/815c82d2-e07b-4829-8c5e-13733b581a57). **[VERIFIED
  behaviourally]**
- Lineage: a free-plan user reports their image as `ghcr.io/parkervcp/yolks:nodejs_19`
  (community: https://wispbyte.com/community/t/cce667f5-dd4a-473d-b332-01186695de28). The
  upstream Yolks `nodejs_22` Dockerfile (which Wispbyte's images follow) explicitly installs
  `git`, `zip`, `tar`, `curl`, `build-essential`, `python3`, and globally `typescript`,
  `ts-node`, `tsx`, on `node:22-trixie-slim`, user `container`, workdir/HOME
  `/home/container` (https://raw.githubusercontent.com/parkervcp/yolks/master/nodejs/22/Dockerfile).
  **[VERIFIED upstream; LIKELY identical-or-close on Wispbyte]**
- Consequence: `git pull` updates from a custom startup command are viable **provided repo
  credentials are configured** (GitHub Integration auth, or a public repo). There is no
  interactive shell and no apt/root to fall back on (§5), so the startup command is the only
  place git can run. Note the failure mode in §5: a pull that needs credentials hangs boot.

### 3.2 Node versions — ≥22.12 exists, but the default may be 19

- Official KB publishes **no version menu**: Startup's Docker Image section “lets you pick the
  runtime image for your server (for example Node.js, Python, or Bun, depending on what you
  chose at creation)” (https://wispbyte.com/kb/startup-settings). Byte (AI), asked directly
  “what Node version does the Free plan offer… My bot needs Node 24”, answered it depends on
  the Docker image, to check under Create Server/Startup, and conceded “I can't confirm which
  versions are currently offered” (community:
  https://wispbyte.com/community/t/c49a07d4-6fbb-4967-b4fb-0bf0203fe09c). **[Menu UNKNOWN]**
- Observed running on free nodes (console banners in community logs): **v19.9.0** (multiple,
  incl. the `nodejs_19` image above), **v21.7.3**, **v22.23.4** (Dec 2026 log — satisfies
  ≥22.12), a **Node.js 24** free server (title of
  https://wispbyte.com/community/t/5c848f85-c28d-4fa4-b2c3-670d25cbecc8), **25.9.0**
  (https://wispbyte.com/community/t/7272640a-0543-41a2-8ed5-d0594587f32a), and one user who
  “tested nodejs 22 and nodejs 23” images on a free node
  (https://wispbyte.com/community/t/eb6a2fbb-9c1f-44f9-98f8-f32cd73c8afb). **[VERIFIED that
  22.x/24.x exist on free; exact current menu UNKNOWN]**
- Trap: a fresh Node server may default to **19.9.0**, which fails this project's engines
  (≥22.12) and modern deps (`EBADENGINE` warnings in
  https://wispbyte.com/community/t/9aba8a13-5b70-4439-a65d-dc8d53d5c4e4). After creation, go
  to **Startup → Docker Image**, select the Node.js 22 image (or newer), save, and confirm
  the console banner prints `v22.x` ≥ 22.12 on first Start before doing anything else.
  A few users report the Docker Image field locked/missing — unresolved in-thread; if yours
  is locked on 19, recreate the server choosing Node 22 at creation instead of fighting it.
  **[LIKELY remedy; community]**

---

## 4. Startup command and environment variables

Official KB “Startup Settings” (https://wispbyte.com/kb/startup-settings) — all **[VERIFIED]**:

- **Startup Command is free-text editable**: “Edit the command that runs when your server
  starts”, character counter up to **8000 characters**, Ctrl+S/Cmd+S to save, **Reset to
  Default** restores the egg's original command. So yes, an operator-set command such as
  `npm install --omit=dev && node dist/index.js` is supported — with the caveats below.
- **Docker Image** picker on the same page (§3.2).
- **Additional Node.js Packages** field (space-separated names installed before start) —
  useful for one-offs, but prefer `package.json` (the KB notes the field is for when you
  “have not uploaded a lockfile”; Server Management KB).
- **Server Configuration = the env-var editor**: “environment variables for your egg appear
  as editable fields. Save each value with its per-field control. Fields marked Read Only
  cannot be changed from the panel.” The blog/Getting-Started flow sets e.g. `BOT_TOKEN`
  exactly there, and the code reads `process.env.*`. **[VERIFIED]** For this project set
  `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `SIP_*`, `SIP_LOCAL_PORT`, `RTP_PORT_MIN/MAX`,
  `LOG_LEVEL`, `CONFIG_PATH` etc. there (full table: `docs/DEPLOYMENT.md` §4).
  Egg variables such as `JS_FILE` (default `index.js`), `NODE_PACKAGES`, `AUTO_UPDATE` also
  live in this section — `AUTO_UPDATE` is what the GitHub page's “Auto-update on startup”
  option toggles.

Caveats for custom commands:

- The panel substitutes `{{VAR}}` placeholders; logs show the expanded form
  (`${AUTO_UPDATE}`, `${JS_FILE}`). **Start from the default command** (Startup → Reset to
  Default, copy it) and change only the tail, keeping the `git pull` guard and the
  `npm install` step. The official TypeScript guide's Option-1 example does exactly this and
  is the pattern to follow for this repo (https://wispbyte.com/kb/typescript-nodejs):
  pull (if enabled) → install `NODE_PACKAGES` → `npm install` if `package.json` present →
  **`npm run build`** → `node /home/container/dist/index.js`. **[VERIFIED pattern]**
- `--omit=dev` (operator's example) is only safe with a **prebuilt** `dist/`, because
  `typescript` is a devDependency here. With build-on-server you need the plain
  `npm install` the default already runs (it installs devDeps too). Yolks images also ship a
  global `tsc`/`tsx`, but don't rely on that (LIKELY, §3.1) — use the project's own build.
- The default command runs **`npm install` on every start** when `package.json` exists
  (“dependencies are installed automatically each time the server starts”, TS KB; “Packages
  install every time the server starts”, Music Bots KB
  https://wispbyte.com/kb/music-bots). Budget boot time/CPU for it; a custom command that
  repeats the install itself is harmless but slower (§6 commands avoid double-install by
  replacing, not appending to, the default).

Recommended commands for this project are given in §6.

---

## 5. Gotchas

**CPU burst and caps [VERIFIED].** Homepage: “Free servers get a **full CPU core for the
first ~90 seconds**, so npm and pip installs don't crawl” (https://wispbyte.com). The
Stopped/Suspended KB adds the steady state: free servers are capped at **35% of one core**
(the most they can ever use), and abuse detection **stops servers whose average CPU stays
above about 15% for a long stretch**; “Short spikes, such as starting up or installing
packages, are fine” (https://wispbyte.com/kb/stopped-or-suspended). A `tsc` build +
`npm install` at boot fits the spike allowance; a crash-looping or busy-polling bot does not.

**Persistence: image re-pull does not wipe `/home/container` [VERIFIED/LIKELY].** Every start
logs “Pulling Docker container image… Finished pulling…” then runs the startup command in
`:/home/container$` (e.g. Bot-issue log above). `/home/container` is the server root/volume
(SFTP KB: remote path “usually the server root (`/home/container` on most eggs)”), and user
data (SQLite DBs, `data/config.json` here) is expected to survive restarts — the forum is
full of users begging staff to *preserve* files while fixing permissions. What actually
destroys/duplicates state:

- **Snapshot Restore replaces ALL current files** with a snapshot that on free is taken
  every 14 days (latest kept; first ~1 day after creation; paused while suspended/in
  storage), losing up to 14 days of changes; Download instead if you need one file
  (https://wispbyte.com/kb/archived-servers-snapshots). **[VERIFIED]**
- **30-day archive** (see below) drops `node_modules`, `.venv`, `.local`, **`dist`/`build`**,
  **`.git`**, logs and temp files, keeping “code, config and data files”. Consequence stated
  by the KB: after restore, “without `.git`, Pull no longer works. Clone the repository again
  from the GitHub page” (into an emptied server), and compiled projects “need building
  again”. **[VERIFIED]**
- **Settings → Reinstall**: the Server Management KB lists Settings as “Rename, reinstall, or
  adjust server-level options” but **nowhere states what reinstall does to files** for app
  eggs. **[UNKNOWN]** Treat reinstall as destructive until proven otherwise: first take a
  Files → select-all → Compress → download backup (KB's own advice, leaving out
  `node_modules`), which also covers `data/` + `.env`.
- Deleting the server is unrecoverable; a deleted file only returns via snapshot. **[VERIFIED]**

**Login lapse does not force redeploy [VERIFIED].** Free servers run 24/7 while you log in at
least once every **2 weeks** (“Any visit to the client panel while you're logged in counts”):
after 2 weeks running servers are *stopped* (warning email a few days before) — log in and
Start again from Console, “Nothing is deleted.” After **30 days**, files move to storage
nodes; restore via the server page's **Restore files** button (usually 1–2 minutes), then
Start. (The June 2026 blog's “once per month” line is stale against KB/homepage; trust 14
days.) Sources: https://wispbyte.com/kb/archived-servers-snapshots,
https://wispbyte.com/kb/stopped-or-suspended, https://wispbyte.com/kb/getting-started.
For this project the archive caveat bites: after a 30-day absence you'd re-Clone (or
re-upload the ZIP) and rebuild `dist/` — `data/config.json` survives in storage.

**`git pull` credential hang can brick every boot [VERIFIED mechanism, community
instances].** With `AUTO_UPDATE=1` and missing/expired credentials, startup stalls at
`Username for 'https://github.com':` and the server times out to offline, on every restart
(Bot-issue log: 14:17:37 running → 14:18:28 stopping at the prompt). Escape hatch: set
`AUTO_UPDATE=0` in Startup → Server Configuration, save, Start. Implications: (a) prefer a
**public** repo for the GitHub path, or accept PAT-expiry maintenance; (b) a private-repo
token stored in the panel is a credential at rest — weigh that for a bot token-bearing host;
(c) test Pull once manually *before* enabling auto-update-on-startup.

**No shell, no root, no apt [VERIFIED].** “The panel does not provide SSH” (TS KB);
“Servers don't have root access, so `apt install ffmpeg` doesn't work and staff can't install
system packages for you” (Music Bots KB). Everything must go through the startup command,
`package.json`, or the packages field. Third-party guides that tell you to run arbitrary
commands “from the Wispbyte console” for deployment are unreliable (see §1.3).

**Node-provisioning rot: `EACCES` on `/home/container` [LIKELY — repeated community
cluster].** From Nov–Dec 2026, many independent threads on node `FREE EU RO 08` report
`/home/container` root-owned/unwritable (`EACCES … mkdir '/home/container/.npm'`,
UID 999/GID 995 vs `root:root`), unfixable from inside; Byte/staff advice is to preserve
files, not reinstall, and escalate on Discord with node name + support tag
(e.g. https://wispbyte.com/community/t/7fd9c04a-e422-48e9-8960-5ee3ccbd4766,
https://wispbyte.com/community/t/f653c531-91d2-4848-b4d6-74b77da8c2e1). If a fresh server
lands on a bad node, expect npm install to fail this way; recreating the server (after
backing up) or a node move is the practical remedy — budget time for it.

**Discord rate-limits from the shared free IP [VERIFIED].** KB
https://wispbyte.com/kb/discord-rate-limits: the panel can show “running” while Discord/
Cloudflare blocks the whole node's IP (HTTP 429 / Cloudflare 1015); limits “usually lift
within a few hours”, Cloudflare 1015 “up to about a day”; **avoid repeated restarts during
an active limit** — every restart retries login and can reset the countdown. The free
Console side-panel shows the node's rate-limit status and clearance time.

**Policy-shaped gotchas [VERIFIED].** One Discord bot per server (extra bots → automatic
stop); one free account per person (alt accounts → deletion); no customer-facing API key for
restarting/deploying from elsewhere (Byte, Api Key thread §1.3 — so no external CI deploy
hook exists; updates are panel-initiated only). 512 MB RAM also means a `tsc` build of a
large tree could OOM — ours is small (~240 KB of TS), and the build-on-server pattern is
the KB's recommended one, but watch the first boot's logs.

---

## 6. Recommended deployment workflow

Choose **one** path before first deploy on a server: Clone needs an empty server (§1.5), so
don't mix paths mid-flight on the same instance (you can always re-create your single free
server and switch).

### 6.1 Primary — GitHub-connected (if the sidebar offers it and the repo can be public)

*Why this first:* one-click Pull (or pull-at-restart) replaces ZIP/unarchive/move steps, and
the code's off-server copy in GitHub is itself a backup. *Why public:* avoids storing a PAT
in the panel and the §5 credential-hang failure mode; make it private only if the code must
be, accepting token rotation duties.

1. Commit locally; create the GitHub repo; push `master`. (Precondition today: no remote is
   configured and the tree is dirty — do this deliberately, reviewing the diff; `.env`,
   `node_modules/`, `dist/`, `data/` stay out via `.gitignore`.)
2. Create server: `/client/create` → Custom Setup → Free Plan → Node.js.
3. Startup → **Docker Image**: select Node.js 22 (≥22.12); save. (If the field is locked on
   19, delete/recreate choosing Node 22 at creation.)
4. Sidebar → General → **GitHub**: Repository = repo URL, Branch = `master`; Auth blank for
   public (username + PAT `repo` scope if private); **Auto-update on startup = on**;
   **Skip-install-on-upload = off**. Save → **Clone**. Wait for files to appear in Files.
   If GitHub shows “Unavailable” or Clone hangs twice → abandon this path, use §6.2.
5. Startup → **Server Configuration**: set all app env vars (`DISCORD_TOKEN`,
   `DISCORD_CLIENT_ID`, `SIP_*`, `SIP_LOCAL_PORT`, `RTP_PORT_MIN/MAX`, `LOG_LEVEL`,
   `CONFIG_PATH=./data/config.json`) per `docs/DEPLOYMENT.md` §4. Leave `JS_FILE` alone —
   the command below names `dist/index.js` explicitly.
6. Startup → **Startup Command**: reset-to-default, then set (official TS-KB pattern,
   `typescript` is a devDependency so the full `npm install` must stay):

   ```
   if [[ -d .git ]] && [[ {{AUTO_UPDATE}} == "1" ]]; then git pull; fi; if [[ ! -z ${NODE_PACKAGES} ]]; then /usr/local/bin/npm install ${NODE_PACKAGES}; fi; if [ -f /home/container/package.json ]; then /usr/local/bin/npm install; fi; /usr/local/bin/npm run build; /usr/local/bin/node /home/container/dist/index.js
   ```

   Ctrl+S to save. (For the first-boot diagnostic instead of the bot, swap the tail to
   `/usr/local/bin/npm run build; /usr/local/bin/npm run diag` — see `docs/DEPLOYMENT.md` §6 —
   then swap back.)
7. Console → **Start**. Verify in order: banner `v22.x` (≥22.12) → git pull (if `.git`) →
   `npm install` clean (watch for `EACCES`/ENOSPC, §5) → `tsc` build → bot logs in.
   Then run the in-Discord checks from `docs/DEPLOYMENT.md` §7.

**Future updates (GitHub path):** commit + `git push` → panel GitHub page → **Pull** →
Restart the server (or just Restart — startup pulls first, installs, rebuilds; boot takes
the ~90 s CPU-burst window plus install time). Untracked `data/config.json` and any uploaded
`.env` are untouched by `git pull`. If a pull ever hangs on a credentials prompt, set
`AUTO_UPDATE=0`, Start, fix auth, re-enable.

### 6.2 Fallback / equal-best manual path — ZIP upload

Use this if GitHub is unavailable on the egg, the repo must be private without a panel PAT,
or Clone misbehaves. Deterministic, no credentials stored anywhere.

1. Create the server and pick Node 22 exactly as in 6.1 steps 2–3.
2. Build locally (`npm run build`) so a fresh `dist/` exists.
3. ZIP **flat at the archive root** (no enclosing folder): `src/` (or ship `dist/` only —
   see command choice), `dist/`, `package.json`, `package-lock.json`, `tsconfig.json`
   (needed only for build-on-server), optionally `.env.example` as a template. **Exclude**
   `node_modules/`, `data/`, `.git/`, real `.env`, `test/`. ≈0.5 MB.
4. Files → Upload → select the ZIP → **Unarchive** in `/home/container`. Confirm
   `package.json` sits at the container root (move `../` if it landed in a subfolder).
5. Startup → env vars as in 6.1 step 5. Startup Command, one of:
   - *Build on server* (source ZIP, no local dist needed):
     `if [ -f /home/container/package.json ]; then /usr/local/bin/npm install; fi; /usr/local/bin/npm run build; /usr/local/bin/node /home/container/dist/index.js`
   - *Prebuilt dist* (faster/cooler boot; the operator's `--omit=dev` form):
     `if [ -f /home/container/package.json ]; then /usr/local/bin/npm install --omit=dev; fi; /usr/local/bin/node /home/container/dist/index.js`
   (Diag variant as in 6.1 step 6.)
6. Console → Start; verify as in 6.1 step 7.

**Future updates (ZIP path):** rebuild locally if shipping `dist/` → re-zip only changed
paths (or the whole flat tree) → Files → Upload → Unarchive **over** the existing tree
(never delete `data/` or `.env`; `node_modules/` in the ZIP must stay excluded) → Restart
(startup reinstalls/rebuilds as configured). Keep the ZIPs versioned locally/Git-side so any
release is reproducible.

### 6.3 Either way — standing checklist

- Log in to the client panel **at least every 14 days** (calendar reminder; 30 days →
  storage/archive rules in §5, after which the GitHub path needs a re-Clone into an empty
  server and every path needs `dist/` rebuilt — `data/` survives).
- Before any Settings → Reinstall or snapshot Restore: Files → select all → Compress →
  download a backup (§5, exact effect of Reinstall is UNKNOWN).
- On Discord 429/1015 from the host IP: stop restarting, wait for the Console countdown
  (§5).
- One bot on this server, one free account — per policy, don't work around either.

---

## Sources

Official (wispbyte.com): [GitHub Integration](https://wispbyte.com/kb/github-integration) ·
[Predefined Projects](https://wispbyte.com/kb/predefined-projects) ·
[TypeScript on Node.js Servers](https://wispbyte.com/kb/typescript-nodejs) ·
[Startup Settings](https://wispbyte.com/kb/startup-settings) ·
[SFTP & Files](https://wispbyte.com/kb/sftp-files) ·
[Server Management](https://wispbyte.com/kb/server-management) ·
[Getting Started](https://wispbyte.com/kb/getting-started) ·
[Stopped or Suspended](https://wispbyte.com/kb/stopped-or-suspended) ·
[Archived Servers & Snapshots](https://wispbyte.com/kb/archived-servers-snapshots) ·
[Security Best Practices](https://wispbyte.com/kb/security) ·
[Discord Rate Limits](https://wispbyte.com/kb/discord-rate-limits) ·
[Music Bots](https://wispbyte.com/kb/music-bots) ·
[Discord bot hosting guide (blog, 3 Jun 2026)](https://wispbyte.com/blog/discord-bot-hosting) ·
[Homepage](https://wispbyte.com/)

Community (wispbyte.com/community; “Byte” = AI assistant): [Bot issue — v22.23.4 log +
git-pull prompt](https://wispbyte.com/community/t/815c82d2-e07b-4829-8c5e-13733b581a57) ·
[Api Key — “deploy on each push” claim](https://wispbyte.com/community/t/fb1e8929-5069-4523-9245-f68df6e09662) ·
[GitHub cloning never completes — Skip Install fix](https://wispbyte.com/community/t/fe9ab3fb-43bb-401f-b5f0-fb2d0e16a332) ·
[Github Clone Completed. No Files](https://wispbyte.com/community/t/68a257ce-e526-49f9-9198-4d62abce9f85) ·
[Github not Cloning — invisible prompt](https://wispbyte.com/community/t/c70041c0-ef2a-41b8-bcfe-1dcf5e42b85a) ·
[Restart to pull latest code](https://wispbyte.com/community/t/aee28922-76f1-4ed0-b5aa-b1a46e8f6d97) ·
[Node Version thread](https://wispbyte.com/community/t/c49a07d4-6fbb-4967-b4fb-0bf0203fe09c) ·
[yolks nodejs_19 image on free node](https://wispbyte.com/community/t/cce667f5-dd4a-473d-b332-01168695de28) ·
[Free Node.js 24 server](https://wispbyte.com/community/t/5c848f85-c28d-4fa4-b2c3-670d25cbecc8) ·
[Node 25.9.0 EACCES](https://wispbyte.com/community/t/7272640a-0543-41a2-8ed5-d0594587f32a) ·
[Node 19 default / EBADENGINE](https://wispbyte.com/community/t/9aba8a13-5b70-4439-a65d-dc8d53d5c4e4) ·
[tested nodejs 22/23 images](https://wispbyte.com/community/t/eb6a2fbb-9c1f-44f9-98f8-f32cd73c8afb) ·
[Upload Failed 2.5 MB](https://wispbyte.com/community/t/6eb4a322-434e-43ff-8883-c292b7a721b8) ·
[zip + unarchive advice](https://wispbyte.com/community/t/1ef10905-1331-40fe-baf0-670a4f2b5521) ·
[tar.gz vs zip](https://wispbyte.com/community/t/69837569-49aa-41d2-9ec0-88d5e34bccbe) ·
[.env 403](https://wispbyte.com/community/t/1c30fb2a-8dcc-4ebd-9490-4b931dadf75c) ·
[EACCES cluster](https://wispbyte.com/community/t/7fd9c04a-e422-48e9-8960-5ee3ccbd4766)

Third-party: [bot-hosting.net free-host comparison (checked 30 Nov 2026)](https://bot-hosting.net/blog/best-free-discord-bot-hosting) ·
[Yolks nodejs/22 Dockerfile (upstream)](https://raw.githubusercontent.com/parkervcp/yolks/master/nodejs/22/Dockerfile) ·
[free-plan walkthrough, Jan 2026](https://rendoumi.com/posts/20260101-wispbyte.com_vless_trojan)

---

## Addendum (2026-12-11, live test)

First live GitHub-clone boot: clone succeeded and `npm install` ran (91 packages incl. optional native Opus from the repo manifest), but the ZIP-oriented startup `sh start.sh` failed with "cannot open start.sh" because start.sh previously existed only inside the deployment ZIP. Fix shipped same day: `start.sh` is now committed at the repo root and is the single source used by both the ZIP and clones; it builds `dist/` from TypeScript when absent (local tsc, else global tsc from the Yolks image, else a full install). The unified startup command for both paths is now:

    npm install --omit=dev --no-audit --no-fund && sh start.sh

Note the clone-path install includes the optional native Opus package (repo manifest) — harmless but slower; the ZIP path (83 KiB, production manifest) remains the leaner install (32 packages, 0 audit vulns).
