import * as fs from 'fs';
import * as path from 'path';
import type { EnvConfig, SipTransport } from '../core/types';

/** Tiny .env file parser (no dependency). Real environment variables win over file values. */
export function loadDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return out;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function pick(vars: Record<string, string>, key: string, fallback = ''): string {
  const v = vars[key];
  return v !== undefined && v !== '' ? v : fallback;
}

function pickInt(vars: Record<string, string>, key: string, fallback: number): number {
  const raw = vars[key];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseTransport(raw: string): SipTransport {
  const v = raw.toLowerCase();
  if (v === 'tcp' || v === 'tls') return v;
  return 'udp';
}

/**
 * Resolve environment configuration. Looks for .env next to the working
 * directory (and in cwd), then overlays process.env.
 */
export function loadEnv(cwd: string = process.cwd()): EnvConfig {
  const fromFile = loadDotEnvFile(path.join(cwd, '.env'));
  const vars: Record<string, string> = { ...fromFile };
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) vars[k] = v;
  }

  const sipHost = pick(vars, 'SIP_HOST');
  const sipUsername = pick(vars, 'SIP_USERNAME');

  return {
    discordToken: pick(vars, 'DISCORD_TOKEN'),
    discordClientId: pick(vars, 'DISCORD_CLIENT_ID'),
    discordGuildId: pick(vars, 'DISCORD_GUILD_ID'),
    discordOwnerId: pick(vars, 'DISCORD_OWNER_ID'),
    sipHost,
    sipPort: pickInt(vars, 'SIP_PORT', 5060),
    sipUsername,
    // Spec §10: AUTH_USERNAME defaults to USERNAME; DOMAIN defaults to HOST.
    sipAuthUsername: pick(vars, 'SIP_AUTH_USERNAME', sipUsername),
    sipPassword: pick(vars, 'SIP_PASSWORD'),
    sipDomain: pick(vars, 'SIP_DOMAIN', sipHost),
    sipTransport: parseTransport(pick(vars, 'SIP_TRANSPORT', 'udp')),
    sipOutboundProxy: pick(vars, 'SIP_OUTBOUND_PROXY'),
    sipDisplayName: pick(vars, 'SIP_DISPLAY_NAME', 'Discord Phone'),
    sipRegisterInterval: pickInt(vars, 'SIP_REGISTER_INTERVAL', 300),
    sipKeepAliveInterval: Math.min(300, Math.max(5, pickInt(vars, 'SIP_KEEPALIVE_INTERVAL', 30))),
    codecPreference: parseCodecPreference(vars['SIP_CODEC_PREFERENCE']),
    sipOpusBitrate: Math.min(512000, Math.max(8000, pickInt(vars, 'SIP_OPUS_BITRATE', 32000))),
    discordOpusBitrate: Math.min(512000, Math.max(16000, pickInt(vars, 'DISCORD_OPUS_BITRATE', 96000))),
    discordOpusComplexity: Math.min(10, Math.max(0, pickInt(vars, 'DISCORD_OPUS_COMPLEXITY', 9))),
    discordVoiceMono: ['1', 'true', 'yes'].includes((vars['DISCORD_VOICE_MONO'] ?? '').toLowerCase()),
    sipLocalPort: pickInt(vars, 'SIP_LOCAL_PORT', 5060),
    rtpPortMin: pickInt(vars, 'RTP_PORT_MIN', 10000),
    rtpPortMax: pickInt(vars, 'RTP_PORT_MAX', 10010),
    sipPublicAddress: pick(vars, 'SIP_PUBLIC_ADDRESS'),
    stunServer: pick(vars, 'STUN_SERVER', 'stun.l.google.com:19302'),
    logLevel: pick(vars, 'LOG_LEVEL', 'info'),
    configPath: pick(vars, 'CONFIG_PATH', './data/config.json'),
  };
}

const VALID_CODECS = new Set(['OPUS', 'G722', 'PCMA', 'PCMU']);

/** Parse SIP_CODEC_PREFERENCE ("opus,g722,pcma,pcmu"); invalid/empty → M9 default order. */
export function parseCodecPreference(raw: string | undefined): string[] {
  const fallback = ['OPUS', 'G722', 'PCMA', 'PCMU'];
  if (!raw) return fallback;
  const parsed = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => VALID_CODECS.has(s));
  const unique = [...new Set(parsed)];
  return unique.length > 0 ? unique : fallback;
}

export function sipConfigured(env: EnvConfig): boolean {
  return Boolean(env.sipHost && env.sipUsername && env.sipPassword);
}
