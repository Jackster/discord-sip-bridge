import * as dns from 'dns';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as tls from 'tls';
import type { EnvConfig } from '../core/types';
import { probeOpus } from '../bridge/opus-codec';
import { redactSecrets } from '../util/logger';

export type DiagStatus = 'PASS' | 'FAIL' | 'WARNING' | 'NOT TESTED';

export interface DiagCheck {
  name: string;
  status: DiagStatus;
  detail: string;
  critical: boolean;
  /** Operator instructions, shown when the check is NOT TESTED/WARNING. */
  how?: string;
}

export interface DiagReport {
  checks: DiagCheck[];
  lines: string[];
  ok: boolean;
  at: string;
}

export interface DiagnosticsOptions {
  /** Include the live SIP REGISTER probe (uses the real SipUa code path). Default true. */
  sipProbe?: boolean;
  /** Include the Discord REST auth probe. Default true. */
  discordAuthProbe?: boolean;
  /** Perform a real Discord voice join+DAVE check. Default false (needs guild/channel IDs). */
  voiceCheck?: { guildId: string; channelId: string } | null;
  /** Extra seconds budget for slow probes in /sip test. */
  timeoutMs?: number;
}

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

/**
 * Capability diagnostics (M8 §3/§6). Every check distinguishes what was
 * actually exercised from what was merely inferred. Outbound UDP success is
 * reported separately from inbound public reachability — the latter can only
 * be proven by an external endpoint contacting us (see --listen mode).
 * Details never contain the Discord token or SIP password.
 */
export async function runDiagnostics(env: EnvConfig, opts: DiagnosticsOptions = {}): Promise<DiagReport> {
  const checks: DiagCheck[] = [];
  const doSipProbe = opts.sipProbe ?? true;
  const doDiscordAuth = opts.discordAuthProbe ?? true;

  // --- Runtime ---------------------------------------------------------------
  const nodeMajor = parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  const nodeMinor = parseInt(process.versions.node.split('.')[1] ?? '0', 10);
  const nodeOk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 12);
  checks.push({
    name: 'Node.js version',
    status: nodeOk ? 'PASS' : 'FAIL',
    detail: `node ${process.version} on ${process.platform}-${process.arch} (@discordjs/voice 0.19.2 requires >= 22.12)${
      nodeOk ? '' : ' — select Node 22.12+ or 24 in the hosting panel'
    }`,
    critical: true,
  });

  checks.push(await probeMemory());
  checks.push(await probeEventLoopLag());

  // --- Codec modules -------------------------------------------------------------
  const opus = await probeOpus();
  checks.push({
    name: 'Opus codec loading (WASM primary, native fallback)',
    status: opus.ok ? 'PASS' : 'FAIL',
    detail: opus.detail + (opus.ok ? '' : ' — no Opus backend could initialise on this host (see docs/OPUS-BENCHMARK.md)'),
    critical: true,
  });

  const davey = probeDavey();
  checks.push({
    name: 'DAVE voice encryption loading (@snazzah/davey)',
    status: davey.ok ? 'PASS' : 'FAIL',
    detail: davey.ok
      ? 'DAVE module loads (Discord voice E2EE available via @discordjs/voice)'
      : `DAVE module failed to load: ${davey.detail} — Discord voice will fail (4017) until the host image matches a davey prebuild`,
    critical: true,
  });

  // --- Discord -----------------------------------------------------------------
  if (doDiscordAuth) checks.push(await probeDiscordAuth(env));
  if (opts.voiceCheck) {
    checks.push(await probeVoiceCheck(env, opts.voiceCheck.guildId, opts.voiceCheck.channelId));
  } else {
    checks.push({
      name: 'Discord voice connection (DAVE join)',
      status: 'NOT TESTED',
      detail: 'No live voice join was attempted by this diagnostic run',
      critical: false,
      how: 'Run `npm run diag -- --voice-check <GUILD_ID> <VOICE_CHANNEL_ID>` on the host (bot must be a member of that guild), or simply dial the SIP number after /sip setup — the bot joins the configured channel per call and logs the result.',
    });
  }

  // --- Local UDP binds -----------------------------------------------------------
  checks.push(await probeUdpBind('UDP socket binding — SIP port', env.sipLocalPort || 5060));
  checks.push(await probeUdpBind('UDP socket binding — RTP range (min)', env.rtpPortMin));
  checks.push(await probeUdpBind('UDP socket binding — RTP range (max)', env.rtpPortMax));

  // --- Provider reachability -----------------------------------------------------
  let stunMapping: string | null = null;
  if (env.sipHost) {
    checks.push(await probeDns(env.sipHost));
    if (env.sipTransport === 'tls') {
      checks.push(await probeTls(env.sipHost, env.sipPort));
    } else {
      checks.push(await probeTcp(`TCP connectivity to SIP provider (${env.sipHost}:${env.sipPort})`, env.sipHost, env.sipPort, env.sipTransport === 'tcp'));
      if (env.sipTransport === 'udp') {
        checks.push({
          name: 'TLS connectivity to SIP provider',
          status: 'NOT TESTED',
          detail: 'SIP_TRANSPORT=udp, so TLS to the provider was not attempted',
          critical: false,
          how: `If UDP is blocked on this host, set SIP_TRANSPORT=tls (provider port usually 5061) and re-run — the TLS check then validates the certificate chain.`,
        });
      }
    }
    const stun = await probeStun(env.stunServer);
    stunMapping = stun.mapping;
    checks.push({
      name: 'Outbound UDP (STUN)',
      status: stun.status,
      detail: stun.detail,
      critical: false,
    });
    checks.push(publicReachabilityCheck(stunMapping));
  } else {
    checks.push({
      name: 'SIP provider reachability',
      status: 'NOT TESTED',
      detail: 'SIP_HOST not configured',
      critical: false,
      how: 'Set SIP_HOST / SIP_USERNAME / SIP_PASSWORD in .env (see .env.example), restart, re-run diagnostics.',
    });
    const stun = await probeStun(env.stunServer);
    stunMapping = stun.mapping;
    checks.push({
      name: 'Outbound UDP (STUN)',
      status: stun.status,
      detail: stun.detail,
      critical: false,
    });
    checks.push(publicReachabilityCheck(stunMapping));
  }

  // --- SIP auth + registration (live probe through the real UA) -------------------
  if (doSipProbe) {
    const sip = await probeSipRegistration(env);
    checks.push(sip.auth);
    checks.push(sip.registration);
  } else {
    checks.push(notTestedSip('SIP authentication'), notTestedSip('SIP registration'));
  }

  // --- INVITE / RTP (need an external caller) -------------------------------------
  checks.push({
    name: 'Incoming SIP INVITE reception',
    status: 'NOT TESTED',
    detail: 'Cannot be proven from inside the container; outbound registration does NOT imply inbound reachability',
    critical: false,
    how: 'Run `npm run diag -- --listen 60` on the host, then dial the SIP number from a phone. The diagnostic reports PASS only if an INVITE actually arrives. Alternative: complete /sip setup, then dial — watch the bot console for "Incoming SIP call received".',
  });
  checks.push({
    name: 'Incoming RTP audio',
    status: 'NOT TESTED',
    detail: 'RTP counters are only meaningful during a live answered call',
    critical: false,
    how: 'During a live call run /sip status: rtp.packetsReceived should climb steadily. If it stays 0 while Discord users hear silence, the provider is sending RTP to the wrong destination (NAT/firewall) — check the bot log for "No RTP packets received" and the SDP private-address warning.',
  });
  checks.push({
    name: 'Outgoing RTP audio',
    status: 'NOT TESTED',
    detail: 'RTP counters are only meaningful during a live answered call',
    critical: false,
    how: 'During a live call run /sip status: rtp.packetsSent should climb steadily (~50/s). If the caller hears silence while packetsSent climbs, check /call mute state and that Discord users are actually speaking (activeSpeakers metric).',
  });

  const ok = checks.every((c) => !c.critical || c.status === 'PASS' || c.status === 'WARNING');
  const lines = checks.map(checkLine);
  return { checks, lines, ok, at: new Date().toISOString() };
}

export function checkLine(c: DiagCheck): string {
  const tag = c.status === 'PASS' ? 'PASS' : c.status === 'FAIL' ? 'FAIL' : c.status === 'WARNING' ? 'WARN' : 'NT  ';
  let line = `[${tag}] ${c.name}: ${c.detail}`;
  if ((c.status === 'NOT TESTED' || c.status === 'WARNING' || c.status === 'FAIL') && c.how) {
    line += `\n       -> ${c.how}`;
  }
  return line;
}

/** Sanitised, copy-pasteable report block for the operator to share (§6). */
export function formatReport(report: DiagReport, env: EnvConfig): string {
  const counts = { PASS: 0, FAIL: 0, WARNING: 0, 'NOT TESTED': 0 } as Record<DiagStatus, number>;
  for (const c of report.checks) counts[c.status]++;
  const secrets = [env.discordToken, env.sipPassword].filter(Boolean);
  const body = redactSecrets(
    [
      '===== discord-sip-bridge diagnostic report =====',
      `Date (UTC): ${report.at}`,
      `Host: ${process.platform}-${process.arch} node ${process.version}`,
      `SIP transport: ${env.sipTransport} ${env.sipHost || '(unset)'}:${env.sipPort} (credentials redacted)`,
      `Summary: ${counts.PASS} PASS, ${counts.FAIL} FAIL, ${counts.WARNING} WARNING, ${counts['NOT TESTED']} NOT TESTED`,
      '',
      ...report.lines,
      '',
      '===== end of report — copy everything between the markers =====',
    ].join('\n'),
    secrets,
  );
  return body;
}

function notTestedSip(name: string): DiagCheck {
  return {
    name,
    status: 'NOT TESTED',
    detail: 'SIP probe skipped in this run',
    critical: false,
    how: 'Run `npm run diag` with SIP_HOST/SIP_USERNAME/SIP_PASSWORD set, or /sip test in Discord.',
  };
}

function publicReachabilityCheck(stunMapping: string | null): DiagCheck {
  if (stunMapping) {
    return {
      name: 'Public UDP reachability (inbound)',
      status: 'NOT TESTED',
      detail: `Outbound UDP works; STUN sees this host as ${stunMapping}. That proves a NAT mapping exists for the STUN flow — it does NOT prove unsolicited inbound UDP (INVITE/RTP) can reach our SIP/RTP ports`,
      critical: false,
      how: 'Prove it with `npm run diag -- --listen 60` + dialling the number, or by completing a live call. If registration works but calls never arrive, the host blocks inbound UDP: switch SIP_TRANSPORT to tcp/tls and/or bind RTP to the allocated port (see docs/DEPLOYMENT.md "Ports").',
    };
  }
  return {
    name: 'Public UDP reachability (inbound)',
    status: 'WARNING',
    detail: 'No STUN mapping obtained, so no public endpoint could be determined; inbound reachability is unknown (and outbound UDP may be blocked)',
    critical: false,
    how: 'Check SIP_TRANSPORT=tcp|tls as a signalling fallback, then prove inbound reachability with `npm run diag -- --listen 60` + a dial test.',
  };
}

// ---------------------------------------------------------------------------
// Individual probes
// ---------------------------------------------------------------------------

async function probeMemory(): Promise<DiagCheck> {
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
  const cgroup = readCgroupMemoryLimitMb();
  const limitText = cgroup !== null ? `, container memory limit ${cgroup} MB` : ', no container memory limit detected';
  const status: DiagStatus = rssMb < 150 ? 'PASS' : rssMb < 300 ? 'WARNING' : 'FAIL';
  return {
    name: 'Available memory',
    status,
    detail: `process RSS ${rssMb} MB (idle target <150 MB), system total ${totalMb} MB / free ${freeMb} MB${limitText}`,
    critical: false,
    how: status === 'PASS' ? undefined : 'If RSS is high at idle, check for a leaked voice connection or another bot sharing the instance; /sip status shows live memory metrics.',
  };
}

function readCgroupMemoryLimitMb(): number | null {
  const candidates = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
  for (const p of candidates) {
    try {
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (raw === 'max') return null;
      const bytes = parseInt(raw, 10);
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 2 ** 62) return Math.round(bytes / (1024 * 1024));
    } catch {
      /* not a cgroup-v1/v2 Linux container path */
    }
  }
  return null;
}

async function probeEventLoopLag(): Promise<DiagCheck> {
  const samples: number[] = [];
  const start = Date.now();
  await new Promise<void>((resolve) => {
    let ticks = 0;
    const step = () => {
      const t0 = Date.now();
      setTimeout(() => {
        samples.push(Date.now() - t0 - 20);
        ticks++;
        if (ticks >= 20 || Date.now() - start > 2500) resolve();
        else step();
      }, 20);
    };
    step();
  });
  const maxLag = Math.max(0, ...samples);
  const avgLag = samples.length ? Math.round(samples.reduce((a, b) => a + b, 0) / samples.length) : 0;
  if (maxLag >= 100) {
    return {
      name: 'Event-loop lag / CPU throttling',
      status: 'WARNING',
      detail: `max lag ${maxLag} ms, avg ${avgLag} ms over ~1s — the core looks saturated or throttled (free tier is ~35% of one core); audio may glitch under load`,
      critical: false,
      how: 'Reduce concurrent load (one call at a time is enforced), avoid other CPU-heavy work in the container, and watch runtime.cpuUserSec in /sip status during a call.',
    };
  }
  return {
    name: 'Event-loop lag / CPU throttling',
    status: 'PASS',
    detail: `max lag ${maxLag} ms, avg ${avgLag} ms over ~1s`,
    critical: false,
  };
}

function probeDavey(): { ok: boolean; detail: string } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('@snazzah/davey');
    return { ok: true, detail: '' };
  } catch (err) {
    return { ok: false, detail: (err as Error).message.split('\n')[0] };
  }
}

async function probeDiscordAuth(env: EnvConfig): Promise<DiagCheck> {
  if (!env.discordToken) {
    return {
      name: 'Discord authentication',
      status: 'NOT TESTED',
      detail: 'DISCORD_TOKEN not set',
      critical: false,
      how: 'Set DISCORD_TOKEN in .env / panel environment variables (never commit it).',
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${env.discordToken}` },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const me = (await res.json().catch(() => null)) as { username?: string; bot?: boolean } | null;
      return {
        name: 'Discord authentication',
        status: 'PASS',
        detail: `authenticated via REST as ${me?.username ?? 'unknown'}${me?.bot ? ' (bot)' : ''}`,
        critical: true,
      };
    }
    if (res.status === 401) {
      return {
        name: 'Discord authentication',
        status: 'FAIL',
        detail: 'Discord rejected DISCORD_TOKEN (401 Unauthorized) — token was reset or copied incorrectly',
        critical: true,
        how: 'In the Discord developer portal open your bot → Bot → Reset Token, copy the new value into DISCORD_TOKEN, restart.',
      };
    }
    return {
      name: 'Discord authentication',
      status: 'FAIL',
      detail: `Discord REST returned HTTP ${res.status}`,
      critical: true,
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      name: 'Discord authentication',
      status: 'FAIL',
      detail: `Discord REST unreachable: ${(err as Error).message}`,
      critical: true,
      how: 'Check outbound TCP 443 to discord.com from this host (firewall/proxy).',
    };
  }
}

async function probeUdpBind(name: string, port: number): Promise<DiagCheck> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    const done = (status: DiagStatus, detail: string, how?: string) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve({ name, status, detail, critical: status === 'FAIL', how });
    };
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        done('WARNING', `UDP port ${port} is already in use (expected while the bot itself is running)`);
      } else {
        done('FAIL', `UDP bind ${port} failed: ${err.message} (${err.code ?? 'unknown'})`, 'Pick a different port in .env (SIP_LOCAL_PORT / RTP_PORT_MIN..MAX) that the panel/host allows.');
      }
    });
    sock.once('listening', () => done('PASS', `UDP port ${port} bindable`));
    try {
      sock.bind(port);
    } catch (err) {
      done('FAIL', `UDP bind ${port} threw: ${(err as Error).message}`);
    }
  });
}

function probeDns(host: string): Promise<DiagCheck> {
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err) {
        resolve({
          name: `DNS resolution (${host})`,
          status: 'FAIL',
          detail: err.message,
          critical: true,
          how: 'Check SIP_HOST spelling and the host DNS resolver.',
        });
        return;
      }
      const list = (addresses as Array<{ address: string }>).map((a) => a.address).join(', ');
      resolve({ name: `DNS resolution (${host})`, status: 'PASS', detail: `resolves to ${list}`, critical: true });
    });
  });
}

function probeTcp(name: string, host: string, port: number, critical: boolean, timeoutMs = 5000): Promise<DiagCheck> {
  return new Promise((resolve) => {
    const finish = (status: DiagStatus, detail: string, how?: string) =>
      resolve({ name, status, detail, critical, how });
    try {
      const sock = net.connect({ host, port, timeout: timeoutMs });
      const cleanup = () => {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
      };
      sock.once('connect', () => {
        cleanup();
        finish('PASS', `TCP connection accepted within ${timeoutMs}ms`);
      });
      sock.once('timeout', () => {
        cleanup();
        finish('FAIL', `timed out after ${timeoutMs}ms (firewall/NAT/host may block egress)`);
      });
      sock.once('error', (err) => {
        cleanup();
        finish('FAIL', `${(err as Error).message} (code ${(err as NodeJS.ErrnoException).code ?? 'unknown'})`);
      });
    } catch (err) {
      finish('FAIL', (err as Error).message);
    }
  });
}

function probeTls(host: string, port: number): Promise<DiagCheck> {
  const name = `TLS connectivity + certificate (${host}:${port})`;
  return new Promise((resolve) => {
    const done = (status: DiagStatus, detail: string, how?: string) =>
      resolve({ name, status, detail, critical: true, how });
    try {
      const sock = tls.connect({ host, port, servername: host, timeout: 5000 });
      let settled = false;
      const onSecure = () => {
        if (settled) return;
        settled = true;
        let detail = 'TLS handshake OK';
        const cert = sock.getCertificate() as unknown as
          | { issuer?: { CN?: string }; valid_to?: string }
          | null;
        const issuer = cert?.issuer?.CN;
        const validTo = cert?.valid_to;
        if (issuer) detail += `; issuer CN=${issuer}`;
        if (validTo) detail += `; cert valid until ${validTo}`;
        if (!sock.authorized) detail += '; WARNING: certificate not authorised by system trust store';
        const status: DiagStatus = sock.authorized ? 'PASS' : 'WARNING';
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
        done(status, detail, sock.authorized ? undefined : 'Provider uses a private/custom CA — SIP over TLS to this provider needs a custom CA configured (not supported in v1).');
      };
      // TLSSocket emits 'secureConnect' after the handshake (not 'connect' —
      // listening only for 'connect' makes every TLS probe time out; found
      // live on Wispbyte when the UA's own TLS REGISTER succeeded in the
      // same run). Accept either event, guarded by `settled`.
      sock.once('secureConnect', onSecure);
      sock.once('connect', onSecure);
      sock.once('timeout', () => {
        sock.destroy();
        done('FAIL', 'timed out after 5000ms');
      });
      sock.once('error', (err) => {
        const msg = (err as Error).message;
        const isCert = /certificate|self.signed|unable to verify|UNABLE_TO|DEPTH_ZERO|CERT/i.test(msg);
        done(
          'FAIL',
          `TLS failed: ${msg}`,
          isCert ? 'Certificate validation failed — the provider certificate is self-signed/custom-CA or for a different hostname. Plain SIP/TLS with system roots cannot validate it (v1 limitation).' : undefined,
        );
      });
    } catch (err) {
      done('FAIL', (err as Error).message);
    }
  });
}

interface StunResult {
  status: DiagStatus;
  detail: string;
  mapping: string | null;
}

function probeStun(server: string): Promise<StunResult> {
  const [host, portStr] = server.split(':');
  const port = parseInt(portStr ?? '3478', 10) || 3478;
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const txId = Buffer.from(Array.from({ length: 12 }, () => Math.floor(Math.random() * 256)));
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0001, 0);
    msg.writeUInt16BE(0, 2);
    msg.writeUInt32BE(0x2112a442, 4);
    txId.copy(msg, 8);
    const finish = (r: StunResult) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(r);
    };
    const timer = setTimeout(
      () =>
        finish({
          status: 'WARNING',
          detail: `no STUN response from ${server} within 5000ms (egress UDP may be blocked, or the STUN server is unreachable — inconclusive on its own)`,
          mapping: null,
        }),
      5000,
    );
    sock.once('message', (buf) => {
      clearTimeout(timer);
      const mapped = parseXorMappedAddress(buf);
      finish({
        status: mapped ? 'PASS' : 'WARNING',
        detail: mapped
          ? `server sees this host as ${mapped} via ${server} — outbound UDP works`
          : `STUN response received from ${server} but XOR-MAPPED-ADDRESS not parsed`,
        mapping: mapped,
      });
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      finish({ status: 'WARNING', detail: `STUN socket error: ${err.message}`, mapping: null });
    });
    sock.send(msg, port, host, (err) => {
      if (err) {
        clearTimeout(timer);
        finish({ status: 'WARNING', detail: `STUN send failed: ${err.message}`, mapping: null });
      }
    });
  });
}

function parseXorMappedAddress(buf: Buffer): string | null {
  if (buf.length < 20 || buf.readUInt16BE(0) !== 0x0101) return null;
  let off = 20;
  while (off + 4 <= buf.length) {
    const type = buf.readUInt16BE(off);
    const len = buf.readUInt16BE(off + 2);
    const valueStart = off + 4;
    if (type === 0x0020 && len >= 8 && valueStart + 8 <= buf.length) {
      const family = buf[valueStart + 1];
      const xport = buf.readUInt16BE(valueStart + 2) ^ 0x2112;
      if (family === 0x01) {
        const bytes = Buffer.alloc(4);
        for (let i = 0; i < 4; i++) bytes[i] = buf[valueStart + 4 + i] ^ buf[i];
        return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}:${xport}`;
      }
    }
    off = valueStart + len + ((4 - (len % 4)) % 4);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Live SIP registration probe (real SipUa code path) + voice check
// ---------------------------------------------------------------------------

async function probeSipRegistration(
  env: EnvConfig,
): Promise<{ auth: DiagCheck; registration: DiagCheck }> {
  const authName = 'SIP authentication';
  const regName = 'SIP registration';
  if (!env.sipHost || !env.sipUsername || !env.sipPassword) {
    const how = 'Set SIP_HOST, SIP_USERNAME and SIP_PASSWORD in .env (see .env.example), restart, re-run diagnostics.';
    return {
      auth: { name: authName, status: 'NOT TESTED', detail: 'SIP credentials not configured', critical: false, how },
      registration: { name: regName, status: 'NOT TESTED', detail: 'SIP credentials not configured', critical: false, how },
    };
  }

  // Dynamically imported so plain `npm run diag` stays light if SIP code changes.
  const { SipUa } = await import('../sip/sip-ua');
  const ua = new SipUa({
    host: env.sipHost,
    port: env.sipPort,
    username: env.sipUsername,
    authUsername: env.sipAuthUsername,
    password: env.sipPassword,
    domain: env.sipDomain,
    displayName: env.sipDisplayName,
    transport: env.sipTransport,
    outboundProxy: env.sipOutboundProxy,
    localPort: env.sipLocalPort,
    publicAddress: env.sipPublicAddress,
    rtpPortMin: env.rtpPortMin,
    rtpPortMax: env.rtpPortMax,
    registerInterval: env.sipRegisterInterval,
    keepAliveIntervalSeconds: env.sipKeepAliveInterval,
    codecPreference: env.codecPreference,
    log: silentLogger,
  });

  const outcome = await new Promise<{ ok: boolean; message: string }>((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, message: 'timeout: no registration response within 12s' }), 12000);
    ua.once('registered', () => {
      clearTimeout(timer);
      resolve({ ok: true, message: 'registered' });
    });
    ua.once('register-failed', (err: Error) => {
      clearTimeout(timer);
      resolve({ ok: false, message: err.message });
    });
    ua.start().catch((err: Error) => {
      clearTimeout(timer);
      resolve({ ok: false, message: err.message });
    });
  });

  // Always clean up (stop() sends Expires: 0 unregister best-effort).
  try {
    await ua.stop();
  } catch {
    /* best effort */
  }

  const secrets = [env.discordToken, env.sipPassword];
  const message = redactSecrets(outcome.message, secrets);

  if (outcome.ok) {
    return {
      auth: {
        name: authName,
        status: 'PASS',
        detail: `provider accepted Digest credentials over ${env.sipTransport.toUpperCase()} (probe then unregistered)`,
        critical: true,
      },
      registration: {
        name: regName,
        status: 'PASS',
        detail: `authenticated REGISTER accepted by ${env.sipHost}; registration is functional (probe unregistered afterwards — the running bot maintains its own registration)`,
        critical: true,
      },
    };
  }

  const isAuthRejection = /\b(401|403|407)\b/.test(message);
  const isBindError = /EADDRINUSE|already in use|bind/i.test(message);
  const authHow = isAuthRejection
    ? 'Check SIP_USERNAME / SIP_AUTH_USERNAME / SIP_PASSWORD / SIP_DOMAIN in .env against the provider portal (auth username often equals the phone number, domain often equals the SIP host).'
    : undefined;
  const regHow = isBindError
    ? 'The diagnostic could not bind SIP_LOCAL_PORT — the bot is probably already running. Use /sip status in Discord instead of a second probe.'
    : isAuthRejection
      ? undefined
      : 'Check SIP_HOST/SIP_PORT reachability and try SIP_TRANSPORT=tcp (then tls) — from this host the provider may only be reachable over TCP/TLS. The TCP/TLS checks above show which paths work.';
  return {
    auth: {
      name: authName,
      status: isBindError ? 'WARNING' : 'FAIL',
      detail: isBindError
        ? 'SIP probe could not bind the local port (bot likely already running): ' + message
        : `Digest authentication not accepted: ${message}`,
      critical: !isBindError,
      how: authHow ?? regHow,
    },
    registration: {
      name: regName,
      status: isBindError ? 'WARNING' : 'FAIL',
      detail: isBindError ? 'skipped (port busy — see above)' : `registration failed: ${message}`,
      critical: !isBindError,
      how: regHow,
    },
  };
}

async function probeVoiceCheck(env: EnvConfig, guildId: string, channelId: string): Promise<DiagCheck> {
  const name = 'Discord voice connection (DAVE join)';
  if (!env.discordToken) {
    return { name, status: 'NOT TESTED', detail: 'DISCORD_TOKEN not set', critical: false, how: 'Set DISCORD_TOKEN first.' };
  }
  let client: { destroy: () => void } | null = null;
  let connection: { destroy: () => void } | null = null;
  try {
    const { Client, GatewayIntentBits, ChannelType } = await import('discord.js');
    const voice = await import('@discordjs/voice');
    const c = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    client = c as unknown as { destroy: () => void };
    await c.login(env.discordToken);
    const guild = c.guilds.cache.get(guildId) ?? (await c.guilds.fetch(guildId).catch(() => null));
    if (!guild) {
      return { name, status: 'FAIL', detail: `bot is not a member of guild ${guildId} (or guild ID wrong)`, critical: false, how: 'Invite the bot to that server first, or pass that server\'s ID.' };
    }
    const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel || channel.type !== ChannelType.GuildVoice) {
      return { name, status: 'FAIL', detail: `channel ${channelId} is not a voice channel in guild ${guildId}`, critical: false };
    }
    const conn = voice.joinVoiceChannel({
      channelId,
      guildId,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    connection = conn as unknown as { destroy: () => void };
    await voice.entersState(conn, voice.VoiceConnectionStatus.Ready, 15000);
    return {
      name,
      status: 'PASS',
      detail: 'joined the voice channel and reached Ready state — signalling and DAVE encryption session established',
      critical: false,
    };
  } catch (err) {
    const raw = (err as Error).message;
    const detail = redactSecrets(raw, [env.discordToken, env.sipPassword]);
    const isDaves = /4017|dave|encrypt|MLS/i.test(detail);
    return {
      name,
      status: 'FAIL',
      detail: `voice join failed: ${detail.split('\n')[0]}`,
      critical: false,
      how: isDaves
        ? 'This looks like a DAVE encryption failure (4017): the DAVE module or voice stack could not establish an encrypted session on this host. Check the DAVE loading check above and Node version (>=22.12).'
        : 'Check the bot has Connect permission in that channel and that the guild/channel IDs are correct.',
    };
  } finally {
    try {
      connection?.destroy();
    } catch {
      /* ignore */
    }
    try {
      client?.destroy();
    } catch {
      /* ignore */
    }
  }
}
