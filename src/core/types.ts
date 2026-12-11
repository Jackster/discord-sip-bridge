/**
 * Shared types for discord-sip-bridge.
 * This file is the inter-module contract: SIP, media, Discord and bridge
 * layers communicate through these shapes only.
 */

export type SipTransport = 'udp' | 'tcp' | 'tls';

export type CallState =
  | 'DISABLED'
  | 'REGISTERING'
  | 'IDLE'
  | 'RINGING'
  | 'CONNECTING'
  | 'ACTIVE'
  | 'ENDING'
  | 'ERROR';

/** Persistent, non-sensitive configuration (data/config.json). Secrets never live here. */
export interface SipProfileConfig {
  id: string;
  enabled: boolean;
  guildId: string;
  voiceChannelId: string;
  notificationChannelId: string;
  autoAnswer: boolean;
  answerWhenEmpty: boolean;
  ringTimeoutSeconds: number;
  disconnectDelaySeconds: number;
  allowedRoleIds: string[];
  showCallerId: boolean;
  maskCallerId: boolean;
}

export interface AppConfig {
  version: 1;
  sipProfiles: SipProfileConfig[];
}

export const DEFAULT_PROFILE: SipProfileConfig = {
  id: 'default',
  enabled: true,
  guildId: '',
  voiceChannelId: '',
  notificationChannelId: '',
  autoAnswer: false,
  answerWhenEmpty: false,
  ringTimeoutSeconds: 30,
  disconnectDelaySeconds: 3,
  allowedRoleIds: [],
  showCallerId: true,
  maskCallerId: false,
};

/** Resolved environment configuration (includes secrets; never log wholesale). */
export interface EnvConfig {
  discordToken: string;
  discordClientId: string;
  /** Optional hard binding: if set, the bot only operates in this Discord guild. */
  discordGuildId: string;
  /** Optional owner user ID: may administer/control calls in the bound guild. */
  discordOwnerId: string;

  sipHost: string;
  sipPort: number;
  sipUsername: string;
  sipAuthUsername: string;
  sipPassword: string;
  sipDomain: string;
  sipTransport: SipTransport;
  sipOutboundProxy: string;
  sipDisplayName: string;
  sipRegisterInterval: number;
  /** Keepalive seconds: TCP/TLS CRLF ping (RFC 5626) and UDP OPTIONS cadence. */
  sipKeepAliveInterval: number;
  /** Codec negotiation preference, most preferred first (M9). */
  codecPreference: string[];
  /** Bitrate for SIP-bound Opus when an Opus session is negotiated. */
  sipOpusBitrate: number;
  /** Discord-bound Opus encoder bitrate (M9 Phase D; default 96000). */
  discordOpusBitrate: number;
  /** Discord-bound Opus encoder complexity 0–10 (default 9). */
  discordOpusComplexity: number;
  /** Encode Discord-bound audio as mono instead of stereo (default false). */
  discordVoiceMono: boolean;

  sipLocalPort: number;
  rtpPortMin: number;
  rtpPortMax: number;
  sipPublicAddress: string;
  stunServer: string;

  logLevel: string;
  configPath: string;
}

export interface CallerInfo {
  /** Raw caller number/address as presented (may be masked before display). */
  number: string;
  displayName: string;
}

export interface CallSummary {
  caller: CallerInfo;
  startedAt: number;
  answeredAt: number | null;
  answeredBy: string | null;
  endedAt: number | null;
  endReason: string | null;
}

export type EndReason =
  | 'remote-hangup'
  | 'local-hangup'
  | 'rejected'
  | 'missed'
  | 'cancelled'
  | 'discord-disconnect'
  | 'sip-error'
  | 'shutdown';

/** Mask a phone number for display/logging, keeping only the last 3 digits visible. */
export function maskCallerId(number: string): string {
  const digits = number.replace(/[^\d+]/g, '');
  if (digits.length <= 3) return '***';
  return `***${digits.slice(-3)}`;
}

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  const h = Math.floor(m / 60);
  const mm = h > 0 ? m % 60 : m;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(mm)}:${pad(s)}` : `${pad(mm)}:${pad(s)}`;
}
