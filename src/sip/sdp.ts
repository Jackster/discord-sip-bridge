/** Minimal SDP parsing / generation for G.711 audio sessions. */
import { randomBytes } from 'crypto';

export interface SdpCodec {
  payloadType: number;
  name: string;
  clockRate: number;
  channels: number;
}

export interface SdpSession {
  connectionAddress: string | null;
  audioPort: number | null;
  audioProto: string | null;
  codecs: SdpCodec[];
  telephoneEventPt: number | null;
  sendDirection: string;
}

/** Well-known static payload types (RFC 3551). */
const STATIC_CODECS: Record<number, { name: string; clockRate: number; channels: number }> = {
  0: { name: 'PCMU', clockRate: 8000, channels: 1 },
  3: { name: 'GSM', clockRate: 8000, channels: 1 },
  4: { name: 'G723', clockRate: 8000, channels: 1 },
  8: { name: 'PCMA', clockRate: 8000, channels: 1 },
  9: { name: 'G722', clockRate: 8000, channels: 1 },
  18: { name: 'G729', clockRate: 8000, channels: 1 },
};

export function parseSdp(body: string): SdpSession {
  const session: SdpSession = {
    connectionAddress: null,
    audioPort: null,
    audioProto: null,
    codecs: [],
    telephoneEventPt: null,
    sendDirection: 'sendrecv',
  };
  if (!body) return session;

  let inAudio = false;
  let audioConnection: string | null = null;
  const byPt = new Map<number, SdpCodec>();

  const ensureCodec = (pt: number): SdpCodec => {
    let codec = byPt.get(pt);
    if (!codec) {
      const stat = STATIC_CODECS[pt];
      codec = {
        payloadType: pt,
        name: stat ? stat.name : '',
        clockRate: stat ? stat.clockRate : 0,
        channels: stat ? stat.channels : 1,
      };
      byPt.set(pt, codec);
      session.codecs.push(codec);
    }
    return codec;
  };

  for (const rawLine of body.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const type = line.slice(0, eq);
    const value = line.slice(eq + 1).trim();

    if (type === 'm') {
      const parts = value.split(/\s+/);
      const media = (parts[0] ?? '').toLowerCase();
      inAudio = media === 'audio';
      audioConnection = null;
      if (inAudio) {
        const portPart = parts[1] ?? '';
        const portNum = parseInt(portPart.split('/')[0], 10);
        session.audioPort = Number.isFinite(portNum) ? portNum : null;
        session.audioProto = parts[2] ?? null;
        for (const ptStr of parts.slice(3)) {
          const pt = parseInt(ptStr, 10);
          if (Number.isFinite(pt)) ensureCodec(pt);
        }
      }
      continue;
    }

    if (type === 'c') {
      // c=IN IP4 <addr>
      const parts = value.split(/\s+/);
      const addr = parts[parts.length - 1] ?? null;
      if (addr) {
        if (inAudio) audioConnection = addr;
        else if (session.connectionAddress === null) session.connectionAddress = addr;
      }
      continue;
    }

    if (!inAudio) continue;

    if (type === 'a') {
      if (value.startsWith('rtpmap:')) {
        const m = /^rtpmap:(\d+)\s+([^\s/]+)(?:\/(\d+))?(?:\/(\d+))?/.exec(value);
        if (m) {
          const pt = parseInt(m[1], 10);
          const codec = ensureCodec(pt);
          codec.name = m[2].toUpperCase();
          if (m[3]) codec.clockRate = parseInt(m[3], 10);
          codec.channels = m[4] ? parseInt(m[4], 10) : 1;
        }
      } else if (value.startsWith('fmtp:')) {
        const m = /^fmtp:(\d+)\s+(.*)$/.exec(value);
        if (m) {
          const pt = parseInt(m[1], 10);
          const codec = ensureCodec(pt);
          if (codec.name.toUpperCase() === 'TELEPHONE-EVENT') {
            session.telephoneEventPt = pt;
          }
        }
      } else if (
        value === 'sendrecv' ||
        value === 'sendonly' ||
        value === 'recvonly' ||
        value === 'inactive'
      ) {
        session.sendDirection = value;
      }
    }
  }

  if (audioConnection) session.connectionAddress = audioConnection;

  for (const codec of session.codecs) {
    if (codec.name.toUpperCase() === 'TELEPHONE-EVENT') {
      session.telephoneEventPt = codec.payloadType;
    }
    if (codec.name) codec.name = codec.name.toUpperCase();
  }

  return session;
}

export interface BuildSdpParams {
  localAddress: string;
  localPort: number;
  codec: 'PCMU' | 'PCMA';
  telephoneEventPt?: number | null;
  /** Override the payload type used for `codec` (defaults to 0 / 8). */
  payloadType?: number;
}

function sessionIds(): { id: string; version: string } {
  // 64-bit-ish numeric session id / version, per RFC 4566 conventions.
  const id = BigInt('0x' + randomBytes(8).toString('hex')).toString(10);
  const version = BigInt('0x' + randomBytes(4).toString('hex')).toString(10);
  return { id, version };
}

export function buildSdpAnswer(p: BuildSdpParams): string {
  const pt = p.payloadType ?? (p.codec === 'PCMA' ? 8 : 0);
  const { id, version } = sessionIds();
  const lines: string[] = [
    'v=0',
    `o=- ${id} ${version} IN IP4 ${p.localAddress}`,
    's=-',
    `c=IN IP4 ${p.localAddress}`,
    't=0 0',
  ];
  const pts = [pt];
  if (p.telephoneEventPt !== null && p.telephoneEventPt !== undefined) {
    pts.push(p.telephoneEventPt);
  }
  lines.push(`m=audio ${p.localPort} RTP/AVP ${pts.join(' ')}`);
  lines.push(`a=rtpmap:${pt} ${p.codec}/8000/1`);
  if (p.telephoneEventPt !== null && p.telephoneEventPt !== undefined) {
    lines.push(`a=rtpmap:${p.telephoneEventPt} telephone-event/8000`);
  }
  lines.push('a=ptime:20');
  lines.push('a=sendrecv');
  return `${lines.join('\r\n')}\r\n`;
}

export function buildSdpOffer(p: BuildSdpParams): string {
  const { id, version } = sessionIds();
  // Both G.711 codecs plus telephone-event. telephoneEventPt defaults to
  // 101 when not explicitly set to null.
  const tePt = p.telephoneEventPt === undefined ? 101 : p.telephoneEventPt;
  const pts = [0, 8];
  if (tePt !== null) pts.push(tePt);
  const lines: string[] = [
    'v=0',
    `o=- ${id} ${version} IN IP4 ${p.localAddress}`,
    's=-',
    `c=IN IP4 ${p.localAddress}`,
    't=0 0',
    `m=audio ${p.localPort} RTP/AVP ${pts.join(' ')}`,
    'a=rtpmap:0 PCMU/8000/1',
    'a=rtpmap:8 PCMA/8000/1',
  ];
  if (tePt !== null) lines.push(`a=rtpmap:${tePt} telephone-event/8000`);
  lines.push('a=ptime:20');
  lines.push('a=sendrecv');
  return `${lines.join('\r\n')}\r\n`;
}

export interface SelectedCodec {
  codec: 'PCMU' | 'PCMA';
  payloadType: number;
  telephoneEventPt: number | null;
}

export function selectCodec(session: SdpSession): SelectedCodec | null {
  let telephoneEventPt = session.telephoneEventPt;
  if (telephoneEventPt === null) {
    for (const c of session.codecs) {
      if (c.name.toUpperCase() === 'TELEPHONE-EVENT') {
        telephoneEventPt = c.payloadType;
        break;
      }
    }
  }
  const eligible = (name: string): SdpCodec | undefined =>
    session.codecs.find((c) => c.name.toUpperCase() === name);

  const pcma = eligible('PCMA');
  if (pcma) {
    return { codec: 'PCMA', payloadType: pcma.payloadType, telephoneEventPt };
  }
  const pcmu = eligible('PCMU');
  if (pcmu) {
    return { codec: 'PCMU', payloadType: pcmu.payloadType, telephoneEventPt };
  }
  return null;
}
