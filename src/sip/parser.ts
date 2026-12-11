/**
 * Minimal SIP message parser / builder.
 * Header names are normalised to their long lowercase form so callers can
 * use e.g. getHeader(msg, 'call-id') regardless of the wire spelling
 * (compact forms such as `i:` are expanded).
 */

export interface SipMessage {
  isRequest: boolean;
  method: string | null;
  statusCode: number | null;
  reasonPhrase: string | null;
  headers: Map<string, string[]>;
  body: string;
  raw: string;
}

export const COMPACT_FORMS: Record<string, string> = {
  f: 'from',
  t: 'to',
  i: 'call-id',
  v: 'via',
  m: 'contact',
  l: 'content-length',
  c: 'content-type',
  a: 'accept-contact',
  k: 'supported',
  u: 'allow-events',
  e: 'content-encoding',
  s: 'subject',
};

/** Normalise a header name to long lowercase form (expanding compact forms). */
export function normaliseHeaderName(name: string): string {
  const lower = name.trim().toLowerCase();
  return COMPACT_FORMS[lower] ?? lower;
}

export function parseSipMessage(data: string | Buffer): SipMessage {
  const raw = Buffer.isBuffer(data) ? data.toString('utf8') : data;
  const msg: SipMessage = {
    isRequest: false,
    method: null,
    statusCode: null,
    reasonPhrase: null,
    headers: new Map<string, string[]>(),
    body: '',
    raw,
  };
  if (!raw || !raw.trim()) return msg;

  // Tolerate leading CRLF(s) (e.g. RFC 5626 stream keepalives coalesced
  // with a frame); msg.raw keeps the original input.
  const text = raw.replace(/^(?:\r\n|\r|\n)+/, '');
  if (!text.trim()) return msg;

  // Split head / body on the first blank line (\r\n\r\n or \n\n etc.).
  const sep = /\r?\n\r?\n/.exec(text);
  let head: string;
  if (sep) {
    head = text.slice(0, sep.index);
    msg.body = text.slice(sep.index + sep[0].length);
  } else {
    head = text;
    msg.body = '';
  }

  const lines = head.split(/\r\n|\n|\r/);
  const firstLine = (lines.shift() ?? '').trim();

  if (firstLine.length > 0) {
    if (/^SIP\//i.test(firstLine)) {
      msg.isRequest = false;
      const m = /^SIP\/\S+\s+(\d{3})(?:\s+(.*))?$/.exec(firstLine);
      if (m) {
        msg.statusCode = parseInt(m[1], 10);
        msg.reasonPhrase = (m[2] ?? '').trim();
      }
    } else {
      // Request line: METHOD SP Request-URI SP SIP-Version
      const parts = firstLine.split(/\s+/);
      if (parts.length >= 2 && /^[A-Za-z]+$/.test(parts[0])) {
        msg.isRequest = true;
        msg.method = parts[0].toUpperCase();
      } else if (parts.length >= 1 && parts[0]) {
        // Tolerate odd first lines without throwing; treat as request.
        msg.isRequest = true;
        msg.method = parts[0].toUpperCase();
      }
    }
  }

  let lastName: string | null = null;
  for (const rawLine of lines) {
    if (rawLine.length === 0) continue;
    // Folded line: leading SP / HTAB continues the previous header.
    if ((rawLine[0] === ' ' || rawLine[0] === '\t') && lastName !== null) {
      const arr = msg.headers.get(lastName);
      if (arr && arr.length > 0) {
        arr[arr.length - 1] = `${arr[arr.length - 1]} ${rawLine.trim()}`.trim();
      }
      continue;
    }
    const colon = rawLine.indexOf(':');
    if (colon <= 0) {
      lastName = null;
      continue;
    }
    const name = normaliseHeaderName(rawLine.slice(0, colon));
    const value = rawLine.slice(colon + 1).trim();
    const arr = msg.headers.get(name);
    if (arr) arr.push(value);
    else msg.headers.set(name, [value]);
    lastName = name;
  }

  // Honour Content-Length (octets): truncate any surplus body bytes.
  const clRaw = msg.headers.get('content-length')?.[0];
  if (clRaw !== undefined) {
    const cl = parseInt(clRaw, 10);
    if (Number.isFinite(cl) && cl >= 0) {
      const bodyBuf = Buffer.from(msg.body, 'utf8');
      if (bodyBuf.length > cl) msg.body = bodyBuf.subarray(0, cl).toString('utf8');
    }
  }

  return msg;
}

export interface BuildSipMessageOptions {
  firstLine: string;
  headers: Record<string, string | string[]>;
  body?: string;
}

export function buildSipMessage(opts: BuildSipMessageOptions): string {
  const body = opts.body ?? '';
  const lines: string[] = [opts.firstLine];
  let hasContentLength = false;
  for (const [name, value] of Object.entries(opts.headers)) {
    if (normaliseHeaderName(name) === 'content-length') hasContentLength = true;
    if (Array.isArray(value)) {
      for (const v of value) lines.push(`${name}: ${v}`);
    } else {
      lines.push(`${name}: ${value}`);
    }
  }
  if (!hasContentLength) {
    lines.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

export function getHeaders(msg: SipMessage, name: string): string[] {
  const arr = msg.headers.get(normaliseHeaderName(name));
  return arr ? [...arr] : [];
}

export function getHeader(msg: SipMessage, name: string): string | null {
  const arr = msg.headers.get(normaliseHeaderName(name));
  return arr && arr.length > 0 ? arr[0] : null;
}

/** Extract the `;tag=` parameter from a From/To header value, if present. */
export function parseTag(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const m = /;\s*tag\s*=\s*("[^"]+"|[^;\s,>]+)/i.exec(headerValue);
  if (!m) return null;
  return m[1].replace(/^"|"$/g, '');
}

export function parseCallId(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const v = headerValue.trim();
  return v.length > 0 ? v : null;
}

export interface ParsedCSeq {
  number: number;
  method: string;
}

/** Parse a CSeq header value such as `123 INVITE`. */
export function parseCSeq(headerValue: string | null | undefined): ParsedCSeq | null {
  if (!headerValue) return null;
  const m = /^\s*(\d+)\s+([A-Za-z]+)\s*$/.exec(headerValue);
  if (!m) return null;
  return { number: parseInt(m[1], 10), method: m[2].toUpperCase() };
}
