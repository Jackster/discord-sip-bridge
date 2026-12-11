/** HTTP Digest authentication (RFC 2617 / RFC 7616 subset) for SIP. */
import { createHash } from 'crypto';

export interface DigestChallenge {
  realm: string;
  nonce: string;
  qop?: string;
  algorithm?: string;
  opaque?: string;
  stale?: boolean;
}

export function md5hex(s: string): string {
  return createHash('md5').update(s, 'utf8').digest('hex');
}

function sha256hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * Parse a Digest challenge header value.
 * Handles quoted and unquoted values and case-insensitive keys.
 */
export function parseDigestChallenge(headerValue: string): DigestChallenge | null {
  if (!headerValue) return null;
  // Only consider a Digest challenge; tolerate leading whitespace / other schemes.
  const digestIdx = headerValue.toLowerCase().indexOf('digest');
  if (digestIdx < 0) return null;
  const rest = headerValue.slice(digestIdx + 'digest'.length);

  const params = new Map<string, string>();
  const re = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^,;\s]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
    if (val !== undefined && !params.has(key)) params.set(key, val);
  }

  const realm = params.get('realm');
  const nonce = params.get('nonce');
  if (realm === undefined || nonce === undefined) return null;

  const challenge: DigestChallenge = { realm, nonce };
  const qop = params.get('qop');
  if (qop !== undefined) challenge.qop = qop;
  const algorithm = params.get('algorithm');
  if (algorithm !== undefined) challenge.algorithm = algorithm;
  const opaque = params.get('opaque');
  if (opaque !== undefined) challenge.opaque = opaque;
  const stale = params.get('stale');
  if (stale !== undefined) challenge.stale = stale.trim().toLowerCase() === 'true' || stale.trim() === '1';
  return challenge;
}

export interface ComputeResponseParams {
  username: string;
  password: string;
  realm: string;
  nonce: string;
  method: string;
  uri: string;
  qop?: string;
  nc?: string;
  cnonce?: string;
  algorithm?: string;
}

export function computeResponse(p: ComputeResponseParams): string {
  const algorithm = (p.algorithm ?? 'MD5').trim();
  const lower = algorithm.toLowerCase();
  const hash = lower.includes('sha-256') || lower.includes('sha256') ? sha256hex : md5hex;
  const sess = lower.endsWith('-sess') || lower.includes('-sess');

  let ha1 = hash(`${p.username}:${p.realm}:${p.password}`);
  if (sess) {
    ha1 = hash(`${ha1}:${p.nonce}:${p.cnonce ?? ''}`);
  }
  // qop=auth-int would hash the body too; we have no entity body here and
  // SIP Digest in practice is offered as qop=auth. Treat anything else as auth.
  const ha2 = hash(`${p.method.toUpperCase()}:${p.uri}`);

  if (p.qop) {
    const nc = p.nc ?? '00000001';
    const cnonce = p.cnonce ?? '';
    return hash(`${ha1}:${p.nonce}:${nc}:${cnonce}:${p.qop}:${ha2}`);
  }
  return hash(`${ha1}:${p.nonce}:${ha2}`);
}

function quote(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export interface BuildAuthorizationParams {
  username: string;
  realm: string;
  nonce: string;
  uri: string;
  response: string;
  qop?: string;
  nc?: string;
  cnonce?: string;
  opaque?: string;
  algorithm?: string;
}

export function buildAuthorizationHeader(p: BuildAuthorizationParams): string {
  const parts: string[] = [
    `username=${quote(p.username)}`,
    `realm=${quote(p.realm)}`,
    `nonce=${quote(p.nonce)}`,
    `uri=${quote(p.uri)}`,
    `response=${quote(p.response)}`,
  ];
  if (p.qop) {
    parts.push(`qop=${p.qop}`);
    if (p.nc !== undefined) parts.push(`nc=${p.nc}`);
    if (p.cnonce !== undefined) parts.push(`cnonce=${quote(p.cnonce)}`);
  }
  if (p.opaque !== undefined) parts.push(`opaque=${quote(p.opaque)}`);
  if (p.algorithm !== undefined) parts.push(`algorithm=${p.algorithm}`);
  return `Digest ${parts.join(', ')}`;
}

/**
 * Pick a usable qop from a possibly-list challenge value such as
 * "auth,auth-int". Returns undefined when no qop was offered.
 */
export function selectQop(qop: string | undefined): string | undefined {
  if (!qop) return undefined;
  const offered = qop.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (offered.includes('auth')) return 'auth';
  return offered[0];
}
