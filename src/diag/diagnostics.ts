import * as dns from 'dns';
import * as dgram from 'dgram';
import * as net from 'net';
import * as tls from 'tls';
import type { EnvConfig } from '../core/types';
import { probeOpus } from '../bridge/opus-codec';

export interface DiagCheck {
  name: string;
  status: 'ok' | 'fail' | 'warn' | 'unknown';
  detail: string;
  critical: boolean;
}

export interface DiagReport {
  checks: DiagCheck[];
  lines: string[];
  ok: boolean;
  at: string;
}

const TIMEOUT_MS = 5000;

/**
 * Capability probes for the hosting environment (spec §4). Everything here
 * is testable from *inside* the container; inbound reachability from the
 * public internet fundamentally cannot be proven from inside, so that check
 * is reported as UNKNOWN with instructions rather than assumed.
 */
export async function runDiagnostics(env: EnvConfig): Promise<DiagReport> {
  const checks: DiagCheck[] = [];

  // Runtime
  const nodeMajor = parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  checks.push({
    name: 'Node.js runtime',
    status: nodeMajor >= 20 ? 'ok' : 'fail',
    detail: `node ${process.version} on ${process.platform}-${process.arch}`,
    critical: true,
  });

  // Native modules
  const opus = probeOpus();
  checks.push({
    name: 'Opus codec (@discordjs/opus)',
    status: opus.ok ? 'ok' : 'fail',
    detail: opus.detail,
    critical: true,
  });
  checks.push(await probeDavey());

  // Memory baseline (targets: <150MB idle / <300MB in call — spec §2)
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  checks.push({
    name: 'Process memory (idle baseline)',
    status: rssMb < 150 ? 'ok' : 'warn',
    detail: `RSS ${rssMb} MB at diagnostic time (target <150 MB idle)`,
    critical: false,
  });

  // UDP bind: SIP port + RTP range endpoints
  checks.push(await probeUdpBind('SIP_LOCAL_PORT bind', env.sipLocalPort || 5060, true));
  checks.push(await probeUdpBind('RTP_PORT_MIN bind', env.rtpPortMin, true));
  checks.push(await probeUdpBind('RTP_PORT_MAX bind', env.rtpPortMax, true));

  // DNS + transport reachability to the SIP provider
  if (env.sipHost) {
    checks.push(await probeDns(env.sipHost));
    checks.push(await probeTcp(env.sipHost, env.sipPort, env.sipTransport === 'tls' ? 'tls' : 'tcp'));
  } else {
    checks.push({
      name: 'SIP provider reachability',
      status: 'unknown',
      detail: 'SIP_HOST not configured; set it in .env then re-run diagnostics',
      critical: false,
    });
  }

  // STUN: learn apparent public mapping (NAT behaviour signal)
  checks.push(await probeStun(env.stunServer));

  // Discord gateway reachability (HTTPS API/gateway rides TCP 443)
  checks.push(await probeTcp('discord.com', 443, 'tcp', false));

  // Honest unknown: inbound INVITE/RTP from the provider
  checks.push({
    name: 'Inbound SIP INVITE + RTP reachability',
    status: 'unknown',
    detail:
      'Cannot be verified from inside the container. Test: register with your provider, then dial the number. ' +
      'If registration succeeds but calls never arrive, the host blocks inbound UDP — use SIP over TCP/TLS ' +
      '(SIP_TRANSPORT=tcp|tls) or a provider with outbound/SIP-over-WebSocket trunks. See docs/MILESTONES.md M0.',
    critical: false,
  });

  const ok = checks.every((c) => !c.critical || c.status === 'ok');
  const lines = checks.map((c) => checkLine(c));
  return { checks, lines, ok, at: new Date().toISOString() };
}

export function checkLine(c: DiagCheck): string {
  const tag = c.status === 'ok' ? 'OK  ' : c.status === 'fail' ? 'FAIL' : c.status === 'warn' ? 'WARN' : 'UNKN';
  return `[${tag}] ${c.name}: ${c.detail}`;
}

async function probeDavey(): Promise<DiagCheck> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('@snazzah/davey');
    return {
      name: 'Discord DAVE voice encryption (@snazzah/davey)',
      status: 'ok',
      detail: 'DAVE module loads (voice E2EE available via @discordjs/voice)',
      critical: true,
    };
  } catch (err) {
    return {
      name: 'Discord DAVE voice encryption (@snazzah/davey)',
      status: 'fail',
      detail: `DAVE module failed to load: ${(err as Error).message.split('\n')[0]}`,
      critical: true,
    };
  }
}

function probeUdpBind(name: string, port: number, critical: boolean): Promise<DiagCheck> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    const done = (status: DiagCheck['status'], detail: string) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve({ name, status, detail, critical });
    };
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        done('warn', `UDP port ${port} already in use (expected if the bot is currently running)`);
      } else {
        done('fail', `UDP bind ${port} failed: ${err.message} (${err.code ?? 'unknown'})`);
      }
    });
    sock.once('listening', () => done('ok', `UDP port ${port} bindable`));
    try {
      sock.bind(port);
    } catch (err) {
      done('fail', `UDP bind ${port} threw: ${(err as Error).message}`);
    }
  });
}

function probeDns(host: string): Promise<DiagCheck> {
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err) {
        resolve({ name: `DNS ${host}`, status: 'fail', detail: err.message, critical: true });
        return;
      }
      const list = (addresses as Array<{ address: string }>).map((a) => a.address).join(', ');
      resolve({ name: `DNS ${host}`, status: 'ok', detail: `resolves to ${list}`, critical: true });
    });
  });
}

function probeTcp(host: string, port: number, mode: 'tcp' | 'tls', critical = true): Promise<DiagCheck> {
  const name = `${mode.toUpperCase()} connect ${host}:${port}`;
  return new Promise((resolve) => {
    const finish = (status: DiagCheck['status'], detail: string) => {
      resolve({ name, status, detail, critical });
    };
    try {
      const sock =
        mode === 'tls'
          ? tls.connect({ host, port, servername: host, timeout: TIMEOUT_MS })
          : net.connect({ host, port, timeout: TIMEOUT_MS });
      const cleanup = () => {
        try {
          sock.destroy();
        } catch {
          /* ignore */
        }
      };
      sock.once('connect', () => {
        cleanup();
        finish('ok', `${mode.toUpperCase()} connection accepted within ${TIMEOUT_MS}ms`);
      });
      sock.once('timeout', () => {
        cleanup();
        finish('fail', `timed out after ${TIMEOUT_MS}ms (firewall/NAT/host may block egress)`);
      });
      sock.once('error', (err) => {
        cleanup();
        finish('fail', `${(err as Error).message} (code ${(err as NodeJS.ErrnoException).code ?? 'unknown'})`);
      });
    } catch (err) {
      finish('fail', (err as Error).message);
    }
  });
}

/** Minimal RFC 5389 STUN Binding request; reports the server-perceived mapping. */
function probeStun(server: string): Promise<DiagCheck> {
  const name = 'STUN mapping probe';
  const [host, portStr] = server.split(':');
  const port = parseInt(portStr ?? '3478', 10) || 3478;
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const txId = Buffer.from(Array.from({ length: 12 }, () => Math.floor(Math.random() * 256)));
    const msg = Buffer.alloc(20);
    msg.writeUInt16BE(0x0001, 0); // Binding Request
    msg.writeUInt16BE(0, 2); // length
    msg.writeUInt32BE(0x2112a442, 4); // magic cookie
    txId.copy(msg, 8);
    const timer = setTimeout(() => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve({
        name,
        status: 'unknown',
        detail: `no STUN response from ${server} within ${TIMEOUT_MS}ms (egress UDP may be blocked, or server unreachable — not conclusive)`,
        critical: false,
      });
    }, TIMEOUT_MS);
    sock.once('message', (buf) => {
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      const mapped = parseXorMappedAddress(buf, txId);
      resolve({
        name,
        status: 'ok',
        detail: mapped
          ? `server sees this host as ${mapped} via ${server} — outbound UDP works; symmetric RTP + rport handling will cope with NAT`
          : `STUN response received from ${server} but XOR-MAPPED-ADDRESS not parsed`,
        critical: false,
      });
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve({ name, status: 'warn', detail: `STUN socket error: ${err.message}`, critical: false });
    });
    sock.send(msg, port, host, (err) => {
      if (err) {
        clearTimeout(timer);
        try {
          sock.close();
        } catch {
          /* ignore */
        }
        resolve({ name, status: 'warn', detail: `STUN send failed: ${err.message}`, critical: false });
      }
    });
  });
}

function parseXorMappedAddress(buf: Buffer, txId: Buffer): string | null {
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
  void txId;
  return null;
}
