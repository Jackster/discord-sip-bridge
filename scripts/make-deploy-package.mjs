#!/usr/bin/env node
/**
 * Builds the deployment-ready ZIP for Wispbyte (M8 §1).
 *
 * Contents of discord-sip-bridge-deploy.zip:
 *   dist/                  compiled JavaScript (no TypeScript sources)
 *   package.json           PRODUCTION manifest (runtime deps only, pinned)
 *   package-lock.json      lockfile regenerated for the production manifest
 *   .env.example           operator template (minimum required vars listed)
 *   data/.gitkeep          runtime config directory placeholder
 *   start.sh               `exec node dist/index.js`
 *   DEPLOY.txt             minimal exact instructions
 * Explicitly excluded: node_modules (incl. any Windows-native binaries),
 * src/, test/, .git/, docs/, scripts/.
 *
 * Usage: node scripts/make-deploy-package.mjs   (or: npm run package:deploy)
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stagingName = 'discord-sip-bridge';
const staging = path.join(root, 'deploy', stagingName);
const zipPath = path.join(root, 'discord-sip-bridge-deploy.zip');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(cmd, args, opts = {}) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', cwd: opts.cwd ?? root, shell: process.platform === 'win32' });
}

function copyDir(src, dest) {
  fs.cpSync(src, dest, { recursive: true });
}

// 1. Build
run(npmCmd, ['run', 'build']);

// 2. Fresh staging dir
fs.rmSync(staging, { recursive: true, force: true });
fs.mkdirSync(path.join(staging, 'data'), { recursive: true });
copyDir(path.join(root, 'dist'), path.join(staging, 'dist'));

// 3. Production package.json (runtime deps only, exact pins from root manifest)
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const prodPkg = {
  name: rootPkg.name,
  version: rootPkg.version,
  description: rootPkg.description,
  license: rootPkg.license ?? 'MIT',
  private: true,
  main: 'dist/index.js',
  type: 'commonjs',
  engines: { node: '>=22.12.0' },
  scripts: {
    start: 'node dist/index.js',
    diag: 'node dist/diag/diag-cli.js',
    'diag:listen': 'node dist/diag/diag-cli.js --listen 60',
  },
  dependencies: rootPkg.dependencies,
};
fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');

// 4. Production lockfile (regenerate against the pruned manifest; fall back to root lockfile)
try {
  run(npmCmd, ['install', '--package-lock-only', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], { cwd: staging });
  console.log('Generated production package-lock.json');
} catch {
  console.warn('WARNING: could not regenerate lockfile in staging; copying root package-lock.json (npm --omit=dev at install time still skips dev deps).');
  fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(staging, 'package-lock.json'));
}

// 5. Operator files
fs.copyFileSync(path.join(root, '.env.example'), path.join(staging, '.env.example'));
fs.writeFileSync(path.join(staging, 'data', '.gitkeep'), '');
fs.writeFileSync(
  path.join(staging, 'start.sh'),
  [
    '#!/bin/sh',
    '# Self-locating starter: works whether the package was unzipped into the',
    '# server root or into a subfolder (a common panel-extract outcome).',
    'cd "$(dirname "$0")" 2>/dev/null || true',
    'if [ ! -f dist/index.js ]; then',
    '  for d in discord-sip-bridge discord-sip-bridge-deploy; do',
    '    if [ -f "$d/dist/index.js" ]; then',
    '      echo "[start] Found application in subfolder $d/ — starting from there."',
    '      echo "[start] (Tip: move the files to the server root to silence this.)"',
    '      cd "$d"',
    '      break',
    '    fi',
    '  done',
    'fi',
    'if [ ! -f dist/index.js ]; then',
    '  echo "[start] ERROR: dist/index.js not found here. Directory contents:"',
    '  ls -la',
    '  echo "[start] Fix: unzip discord-sip-bridge-deploy.zip so that start.sh, package.json and dist/ are in the SAME folder (server root recommended), then start again."',
    '  exit 1',
    'fi',
    'if [ ! -d node_modules ]; then',
    '  echo "[start] node_modules missing — installing production dependencies..."',
    '  npm install --omit=dev --no-audit --no-fund || exit 1',
    'fi',
    'exec node dist/index.js',
    '',
  ].join('\n'),
);
fs.writeFileSync(
  path.join(staging, 'DEPLOY.txt'),
  [
    'Discord SIP Voice Bridge — Wispbyte deployment (Node >= 22.12)',
    '================================================================',
    '',
    '1. Create a Node.js bot instance on Wispbyte (Node 22 or 24).',
    '2. Upload + unzip this package into the instance root (or use the panel file manager).',
    '3. Set environment variables (panel env editor, or a .env file here):',
    '     DISCORD_TOKEN=...        (required)',
    '     SIP_HOST=...             (required)',
    '     SIP_USERNAME=...         (required)',
    '     SIP_PASSWORD=...         (required)',
    '   Everything else has defaults — see .env.example. Recommended:',
    '     DISCORD_GUILD_ID=<id of the one Discord server allowed to configure the bot>',
    '4. Startup command (panel):  npm install --omit=dev --no-audit --no-fund && sh start.sh',
    '   First install may take a minute on the free tier. Opus uses the pure-WASM',
    '   backend (no native compilation; the native package is not in this',
    '   manifest at all). Do NOT add --omit=optional: that would also skip the',
    '   @snazzah/davey platform package and break Discord voice encryption.',
    '   Native fallback (rarely needed): npm install --no-save @discordjs/opus@0.11.0',
    '   and set OPUS_BACKEND=native if the diag Opus line FAILs.',
    '5. Before dialling, run the diagnostic once:',
    '     npm run diag            (panel: temporarily use it as the startup command, then revert)',
    '   It prints PASS/FAIL/WARNING/NOT TESTED for Node, memory, Opus, DAVE,',
    '   Discord auth, UDP binds, STUN, SIP auth/registration. Copy the report block',
    '   at the end if you need support. Then check inbound reachability:',
    '     npm run diag -- --listen 60     then dial the SIP number during the window.',
    '6. In Discord: /sip setup  →  pick voice + notification channels  →  /sip status.',
    '7. Dial the SIP number. Answer from the notification buttons in Discord.',
    '',
    'Ports: only one port is allocated on the free tier. Use that port for ONE thing:',
    'either SIP_LOCAL_PORT (UDP signalling) or the RTP range — not both. The robust',
    'setup is SIP_TRANSPORT=tcp (or tls) for signalling + RTP_PORT_MIN/MAX bound to',
    'the allocated port for media. See docs/DEPLOYMENT.md in the full repo.',
    'Never commit a filled-in .env anywhere.',
    '',
  ].join('\n'),
);

// 6. Sanity: no forbidden content, no Windows native binaries
const forbidden = ['node_modules', 'src', 'test', '.git', 'docs', 'scripts'];
for (const name of forbidden) {
  const p = path.join(staging, name);
  if (fs.existsSync(p)) throw new Error(`Staging contains forbidden entry: ${name}`);
}
function findNodeBinaries(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...findNodeBinaries(full));
    else if (entry.name.endsWith('.node')) found.push(full);
  }
  return found;
}
const nodeBins = findNodeBinaries(staging);
if (nodeBins.length > 0) {
  throw new Error(`Native .node binaries must not ship in the package (they are platform-specific): ${nodeBins.join(', ')}`);
}

// 7. Zip it
fs.rmSync(zipPath, { force: true });
if (process.platform === 'win32') {
  run('powershell', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${staging}\\*' -DestinationPath '${zipPath}' -Force`,
  ]);
} else {
  run('zip', ['-qr', zipPath, '.'], { cwd: staging });
}
const sizeKb = Math.round(fs.statSync(zipPath).size / 1024);
console.log(`\nDeployment package ready: ${zipPath} (${sizeKb} KiB)`);
console.log('ZIP listing (first 40 entries):');
try {
  const listing = execFileSync(process.platform === 'win32' ? 'tar' : 'unzip', process.platform === 'win32' ? ['-tf', zipPath] : ['-l', zipPath], { encoding: 'utf8' });
  console.log(listing.split('\n').slice(0, 40).join('\n'));
} catch {
  console.log('(could not list ZIP contents automatically — open the archive to verify)');
}
