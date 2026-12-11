import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as dgram from 'dgram';
import * as net from 'net';
import * as tls from 'tls';
import {
  buildSipMessage,
  getHeader,
  getHeaders,
  parseSipMessage,
  type SipMessage,
} from '../src/sip/parser';
import { parseSdp } from '../src/sip/sdp';
import { SipUa, type IncomingCallHandle, type SipLogger, type SipUaOptions } from '../src/sip/sip-ua';

const PASSWORD = 'secret123';
const RTP_MIN = 40000;
const RTP_MAX = 41000;

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function bindUdp(socket: dgram.Socket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve());
  });
}

interface Remote {
  address: string;
  port: number;
}

interface Rec {
  incoming: IncomingCallHandle[];
  ended: string[];
  dtmf: string[];
  answered: number;
  registered: number;
  failed: Error[];
  logs: string[];
  rtpReceived: Array<{ pkt: Buffer; remote: Remote }>;
}

function makeUa(port: number, overrides: Partial<SipUaOptions> = {}): { ua: SipUa; rec: Rec } {
  const rec: Rec = {
    incoming: [],
    ended: [],
    dtmf: [],
    answered: 0,
    registered: 0,
    failed: [],
    logs: [],
    rtpReceived: [],
  };
  const logger: SipLogger = {
    info: (m, ...a) => rec.logs.push([m, ...a].map(String).join(' ')),
    warn: (m, ...a) => rec.logs.push([m, ...a].map(String).join(' ')),
    error: (m, ...a) => rec.logs.push([m, ...a].map(String).join(' ')),
    debug: (m, ...a) => rec.logs.push([m, ...a].map(String).join(' ')),
  };
  const ua = new SipUa({
    host: '127.0.0.1',
    port,
    username: '1001',
    authUsername: '1001',
    password: PASSWORD,
    domain: 'provider.test',
    displayName: 'Bridge',
    transport: 'udp',
    outboundProxy: '',
    localPort: 0,
    publicAddress: '127.0.0.1',
    rtpPortMin: RTP_MIN,
    rtpPortMax: RTP_MAX,
    registerInterval: 300,
    log: logger,
    onRtpPacket: (pkt, remote) => rec.rtpReceived.push({ pkt: Buffer.from(pkt), remote }),
    ...overrides,
  });
  ua.on('incoming-call', (h: IncomingCallHandle) => rec.incoming.push(h));
  ua.on('call-ended', (reason: string) => rec.ended.push(reason));
  ua.on('dtmf', (d: string) => rec.dtmf.push(d));
  ua.on('call-answered', () => { rec.answered += 1; });
  ua.on('registered', () => { rec.registered += 1; });
  ua.on('register-failed', (e: Error) => rec.failed.push(e));
  return { ua, rec };
}

function buildRtpPacket(payloadType: number, seq: number, timestamp: number, ssrc: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header[0] = 0x80;
  header[1] = payloadType & 0x7f;
  header.writeUInt16BE(seq & 0xffff, 2);
  header.writeUInt32BE(timestamp >>> 0, 4);
  header.writeUInt32BE(ssrc >>> 0, 8);
  return Buffer.concat([header, payload]);
}

// ---------------------------------------------------------------------------
// UDP fake provider
// ---------------------------------------------------------------------------

interface InviteRec {
  from: string;
  raw: string;
  cseq: number;
  ok: SipMessage | null;
  byeRaw: string | null;
}

interface OfferOpts {
  connectionAddress?: string;
  audioPort?: number;
  pts?: number[];
  rtpmapLines?: string[];
}

class UdpProvider {
  errors: string[] = [];
  rtpPackets: Buffer[] = [];
  registerWire: SipMessage[] = [];
  registerAuthHeaders: Array<string | null> = [];
  responses: SipMessage[] = [];
  ackCount = 0;
  // behaviour knobs
  expires = '120';
  nonce = 'testnonce123';
  forbidAuth = false;
  staleOnce = false;
  private staleSent = false;

  sipPort = 0;
  rtpPort = 0;
  private sipSocket: dgram.Socket | null = null;
  private rtpSocket: dgram.Socket | null = null;
  private uaRemote: Remote = { address: '127.0.0.1', port: 0 };
  private invites = new Map<string, InviteRec>();
  private reqCounter = 0;

  async start(): Promise<void> {
    this.sipSocket = dgram.createSocket({ type: 'udp4' });
    this.sipSocket.on('message', (data, rinfo) => {
      try {
        this.handle(parseSipMessage(data), { address: rinfo.address, port: rinfo.port });
      } catch (err) {
        this.errors.push(err instanceof Error ? err.message : String(err));
      }
    });
    this.sipSocket.on('error', (e) => this.errors.push(e.message));
    await bindUdp(this.sipSocket);
    this.sipPort = (this.sipSocket.address() as { port: number }).port;

    this.rtpSocket = dgram.createSocket({ type: 'udp4' });
    this.rtpSocket.on('message', (d) => this.rtpPackets.push(Buffer.from(d)));
    this.rtpSocket.on('error', (e) => this.errors.push(e.message));
    await bindUdp(this.rtpSocket);
    this.rtpPort = (this.rtpSocket.address() as { port: number }).port;
  }

  close(): void {
    try { this.sipSocket?.close(); } catch { /* ignore */ }
    try { this.rtpSocket?.close(); } catch { /* ignore */ }
    this.sipSocket = null;
    this.rtpSocket = null;
  }

  setUaRemote(remote: Remote): void {
    this.uaRemote = remote.address === '0.0.0.0' ? { ...remote, address: '127.0.0.1' } : remote;
  }

  private sendSip(raw: string, to: Remote): void {
    this.sipSocket?.send(raw, to.port, to.address, (err) => {
      if (err) this.errors.push(err.message);
    });
  }

  sendRawToUa(data: Buffer | string): void {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    this.sipSocket?.send(buf, this.uaRemote.port, this.uaRemote.address, (err) => {
      if (err) this.errors.push(err.message);
    });
  }

  sendRtp(pkt: Buffer, port: number): void {
    this.rtpSocket?.send(pkt, port, '127.0.0.1', (err) => {
      if (err) this.errors.push(err.message);
    });
  }

  private response(req: SipMessage, status: number, reason: string, extra: Record<string, string | string[]> = {}, body = ''): string {
    const headers: Record<string, string | string[]> = {
      Via: getHeaders(req, 'via'),
      From: getHeader(req, 'from') ?? '',
      To: getHeader(req, 'to') ?? '',
      'Call-ID': getHeader(req, 'call-id') ?? '',
      CSeq: getHeader(req, 'cseq') ?? '',
      ...extra,
    };
    return buildSipMessage({ firstLine: `SIP/2.0 ${status} ${reason}`, headers, body });
  }

  private handle(msg: SipMessage, remote: Remote): void {
    if (msg.isRequest) {
      const method = msg.method ?? '';
      if (method === 'REGISTER') {
        this.registerWire.push(msg);
        const auth = getHeader(msg, 'authorization');
        this.registerAuthHeaders.push(auth);
        if (!auth) {
          const nonce = this.staleOnce ? 'nonce-old' : this.nonce;
          this.sendSip(this.response(msg, 401, 'Unauthorized', {
            'WWW-Authenticate': `Digest realm="provider.test", nonce="${nonce}", qop="auth", algorithm=MD5, opaque="opaque1"`,
          }), remote);
          return;
        }
        if (this.forbidAuth) {
          this.sendSip(this.response(msg, 403, 'Forbidden', {}), remote);
          return;
        }
        const authNonce = /nonce="([^"]+)"/.exec(auth)?.[1] ?? '';
        if (this.staleOnce && authNonce === 'nonce-old' && !this.staleSent) {
          this.staleSent = true;
          this.sendSip(this.response(msg, 401, 'Unauthorized', {
            'WWW-Authenticate': 'Digest realm="provider.test", nonce="nonce-new", qop="auth", algorithm=MD5, stale=true',
          }), remote);
          return;
        }
        const vias = getHeaders(msg, 'via');
        if (vias.length > 0) {
          vias[0] = vias[0].replace(/;\s*rport(?=;|$)/, `;rport=${remote.port}`).replace(/;(branch=)/, ';received=127.0.0.1;$1');
        }
        this.sendSip(this.response(msg, 200, 'OK', {
          Via: vias,
          Contact: `<sip:1001@127.0.0.1:${this.sipPort}>`,
          Expires: this.expires,
        }), remote);
        return;
      }
      if (method === 'ACK') { this.ackCount += 1; return; }
      if (method === 'BYE') { this.sendSip(this.response(msg, 200, 'OK', {}), remote); return; }
      if (method === 'OPTIONS') { this.sendSip(this.response(msg, 200, 'OK', {}), remote); return; }
      this.sendSip(this.response(msg, 501, 'Not Implemented', {}), remote);
      return;
    }
    this.responses.push(msg);
    const callId = getHeader(msg, 'call-id') ?? '';
    if (msg.statusCode === 200 && /\bINVITE\b/.test(getHeader(msg, 'cseq') ?? '')) {
      const rec = this.invites.get(callId);
      if (rec && !rec.ok) rec.ok = msg;
    }
  }

  responsesFor(callId: string, method: string, status?: number): SipMessage[] {
    return this.responses.filter((m) =>
      (getHeader(m, 'call-id') ?? '') === callId &&
      new RegExp(`\\b${method}\\b`).test(getHeader(m, 'cseq') ?? '') &&
      (status === undefined || m.statusCode === status));
  }

  okFor(callId: string): SipMessage | null {
    return this.invites.get(callId)?.ok ?? null;
  }

  offerSdp(opts: OfferOpts = {}): string {
    const pts = opts.pts ?? [8, 101];
    const lines = [
      'v=0',
      'o=- 111 222 IN IP4 127.0.0.1',
      's=-',
      `c=IN IP4 ${opts.connectionAddress ?? '127.0.0.1'}`,
      't=0 0',
      `m=audio ${opts.audioPort ?? this.rtpPort} RTP/AVP ${pts.join(' ')}`,
      ...(opts.rtpmapLines ?? ['a=rtpmap:8 PCMA/8000/1', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-16']),
      'a=ptime:20',
      'a=sendrecv',
      '',
    ];
    return lines.join('\r\n');
  }

  sendInvite(callId: string, opts: { sdp?: string; cseq?: number; fromTag?: string } = {}): void {
    const cseq = opts.cseq ?? 1;
    const from = `"Alice" <sip:+15551234567@provider.test>;tag=${opts.fromTag ?? `tag-${callId}`}`;
    const headers: Record<string, string | string[]> = {
      Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-inv-${callId};rport`,
      From: from,
      To: '<sip:1001@provider.test>',
      'Call-ID': callId,
      CSeq: `${cseq} INVITE`,
      Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
      'Max-Forwards': '70',
      Allow: 'INVITE, ACK, CANCEL, BYE, OPTIONS',
      'Content-Type': 'application/sdp',
    };
    const raw = buildSipMessage({
      firstLine: `INVITE sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers,
      body: opts.sdp ?? this.offerSdp(),
    });
    this.invites.set(callId, { from, raw, cseq, ok: null, byeRaw: null });
    this.sendSip(raw, this.uaRemote);
  }

  resendInvite(callId: string): void {
    const rec = this.invites.get(callId);
    if (rec) this.sendSip(rec.raw, this.uaRemote);
  }

  private dialogHeaders(callId: string, method: string, cseq: number): Record<string, string | string[]> {
    const rec = this.invites.get(callId) as InviteRec;
    return {
      Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-${method.toLowerCase()}-${callId}-${++this.reqCounter};rport`,
      From: rec.from,
      To: (rec.ok ? getHeader(rec.ok, 'to') : null) ?? '<sip:1001@provider.test>',
      'Call-ID': callId,
      CSeq: `${cseq} ${method}`,
      Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
      'Max-Forwards': '70',
    };
  }

  sendAck(callId: string): void {
    const rec = this.invites.get(callId) as InviteRec;
    const raw = buildSipMessage({
      firstLine: `ACK sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers: this.dialogHeaders(callId, 'ACK', rec.cseq),
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendCancel(callId: string): void {
    const rec = this.invites.get(callId) as InviteRec;
    const raw = buildSipMessage({
      firstLine: `CANCEL sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers: this.dialogHeaders(callId, 'CANCEL', rec.cseq),
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendBye(callId: string): void {
    const rec = this.invites.get(callId) as InviteRec;
    const raw = buildSipMessage({
      firstLine: `BYE sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers: this.dialogHeaders(callId, 'BYE', rec.cseq + 1),
    });
    rec.byeRaw = raw;
    this.sendSip(raw, this.uaRemote);
  }

  resendBye(callId: string): void {
    const rec = this.invites.get(callId);
    if (rec?.byeRaw) this.sendSip(rec.byeRaw, this.uaRemote);
  }

  sendUnknownAck(): void {
    const raw = buildSipMessage({
      firstLine: `ACK sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers: {
        Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-ack-unknown;rport`,
        From: '"Alice" <sip:+15551234567@provider.test>;tag=unknown-ack',
        To: '<sip:1001@provider.test>;tag=whatever',
        'Call-ID': 'unknown-ack@provider.test',
        CSeq: '9 ACK',
        Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
        'Max-Forwards': '70',
      },
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendUnknownBye(): void {
    const raw = buildSipMessage({
      firstLine: `BYE sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers: {
        Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-bye-unknown;rport`,
        From: '"Alice" <sip:+15551234567@provider.test>;tag=unknown-bye',
        To: '<sip:1001@provider.test>;tag=whatever',
        'Call-ID': 'unknown-bye@provider.test',
        CSeq: '1 BYE',
        Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
        'Max-Forwards': '70',
      },
    });
    this.sendSip(raw, this.uaRemote);
  }
}

// ---------------------------------------------------------------------------
// TCP fake provider
// ---------------------------------------------------------------------------

class TcpProvider {
  errors: string[] = [];
  requests: SipMessage[] = [];
  responses: SipMessage[] = [];
  registerAuthHeaders: Array<string | null> = [];
  rawChunks: Buffer[] = [];
  closedCount = 0;
  connectionCount = 0;
  lastSocket: net.Socket | null = null;
  optionsCallId = 'options-coalesce@provider.test';
  fragment401 = false;
  coalesceOnAuth = false;
  expires = '120';

  port = 0;
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  private buffers = new Map<net.Socket, Buffer>();
  private reqCounter = 0;

  async start(): Promise<void> {
    this.server = net.createServer((sock) => this.onConnection(sock));
    this.server.on('error', (e) => this.errors.push(e.message));
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as { port: number }).port;
  }

  close(): void {
    for (const s of this.sockets) { try { s.destroy(); } catch { /* ignore */ } }
    this.sockets.clear();
    try { this.server?.close(); } catch { /* ignore */ }
    this.server = null;
  }

  private onConnection(sock: net.Socket): void {
    this.connectionCount += 1;
    this.lastSocket = sock;
    this.sockets.add(sock);
    this.buffers.set(sock, Buffer.alloc(0));
    sock.on('data', (chunk: Buffer) => {
      this.rawChunks.push(Buffer.from(chunk));
      const buf = Buffer.concat([this.buffers.get(sock) ?? Buffer.alloc(0), chunk]);
      this.buffers.set(sock, buf);
      for (const frame of this.extractFrames(sock)) {
        void this.handleMessage(parseSipMessage(frame), sock).catch((e) => this.errors.push(String(e)));
      }
    });
    sock.on('error', (e) => this.errors.push(e.message));
    sock.on('close', () => {
      this.closedCount += 1;
      this.sockets.delete(sock);
      this.buffers.delete(sock);
      if (this.lastSocket === sock) this.lastSocket = null;
    });
  }

  private extractFrames(sock: net.Socket): string[] {
    const frames: string[] = [];
    let buf = this.buffers.get(sock) ?? Buffer.alloc(0);
    for (;;) {
      if (buf.length >= 2 && buf[0] === 13 && buf[1] === 10) { buf = buf.subarray(2); continue; }
      if (buf.length >= 1 && buf[0] === 10) { buf = buf.subarray(1); continue; }
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) break;
      const head = parseSipMessage(buf.subarray(0, idx).toString('utf8'));
      const cl = parseInt(getHeader(head, 'content-length') ?? '0', 10);
      const total = idx + 4 + (Number.isFinite(cl) && cl > 0 ? cl : 0);
      if (buf.length < total) break;
      frames.push(buf.subarray(0, total).toString('utf8'));
      buf = buf.subarray(total);
    }
    this.buffers.set(sock, Buffer.from(buf));
    return frames;
  }

  private response(req: SipMessage, status: number, reason: string, extra: Record<string, string | string[]> = {}, body = ''): string {
    const headers: Record<string, string | string[]> = {
      Via: getHeaders(req, 'via'),
      From: getHeader(req, 'from') ?? '',
      To: getHeader(req, 'to') ?? '',
      'Call-ID': getHeader(req, 'call-id') ?? '',
      CSeq: getHeader(req, 'cseq') ?? '',
      ...extra,
    };
    return buildSipMessage({ firstLine: `SIP/2.0 ${status} ${reason}`, headers, body });
  }

  private async handleMessage(msg: SipMessage, sock: net.Socket): Promise<void> {
    if (!msg.isRequest) { this.responses.push(msg); return; }
    this.requests.push(msg);
    const method = msg.method ?? '';
    if (method === 'REGISTER') {
      const auth = getHeader(msg, 'authorization');
      this.registerAuthHeaders.push(auth);
      if (!auth) {
        const raw401 = this.response(msg, 401, 'Unauthorized', {
          'WWW-Authenticate': 'Digest realm="provider.test", nonce="tcpnonce1", qop="auth", algorithm=MD5, opaque="opaque1"',
        }, 'auth-required');
        if (this.fragment401) {
          const buf = Buffer.from(raw401, 'utf8');
          const cuts = [buf.subarray(0, 37), buf.subarray(37, buf.length - 6), buf.subarray(buf.length - 6)];
          for (const cut of cuts) {
            sock.write(cut);
            await delay(30);
          }
        } else {
          sock.write(raw401);
        }
        return;
      }
      const vias = getHeaders(msg, 'via');
      if (vias.length > 0) {
        const addr = sock.remoteAddress ?? '127.0.0.1';
        const rport = sock.remotePort ?? 0;
        vias[0] = vias[0].replace(/;\s*rport(?=;|$)/, `;rport=${rport}`).replace(/;(branch=)/, `;received=${addr};$1`);
      }
      const raw200 = this.response(msg, 200, 'OK', {
        Via: vias,
        Contact: `<sip:1001@127.0.0.1:${this.port}>`,
        Expires: this.expires,
      });
      if (this.coalesceOnAuth) {
        const optionsReq = buildSipMessage({
          firstLine: `OPTIONS sip:1001@127.0.0.1:${sock.remotePort ?? 0} SIP/2.0`,
          headers: {
            Via: `SIP/2.0/TCP 127.0.0.1:${this.port};branch=z9hG4bK-opt-coalesce;rport`,
            From: '"Provider" <sip:provider@provider.test>;tag=prov-opt-tag',
            To: '<sip:1001@provider.test>',
            'Call-ID': this.optionsCallId,
            CSeq: '1 OPTIONS',
            Contact: `<sip:provider@127.0.0.1:${this.port};transport=tcp>`,
            'Max-Forwards': '70',
          },
        });
        sock.write(raw200 + optionsReq);
      } else {
        sock.write(raw200);
      }
      return;
    }
    if (method === 'OPTIONS' || method === 'BYE') {
      sock.write(this.response(msg, 200, 'OK', {}));
      return;
    }
    sock.write(this.response(msg, 501, 'Not Implemented', {}));
  }

  sendRaw(data: Buffer | string): void {
    this.lastSocket?.write(data);
  }

  sendOptionsRequest(): string {
    const callId = `provider-options-${++this.reqCounter}@provider.test`;
    const raw = buildSipMessage({
      firstLine: `OPTIONS sip:1001@127.0.0.1:${this.lastSocket?.remotePort ?? 0} SIP/2.0`,
      headers: {
        Via: `SIP/2.0/TCP 127.0.0.1:${this.port};branch=z9hG4bK-opt-${this.reqCounter};rport`,
        From: '"Provider" <sip:provider@provider.test>;tag=prov-opt-tag',
        To: '<sip:1001@provider.test>',
        'Call-ID': callId,
        CSeq: '1 OPTIONS',
        Contact: `<sip:provider@127.0.0.1:${this.port};transport=tcp>`,
        'Max-Forwards': '70',
      },
    });
    this.lastSocket?.write(raw);
    return callId;
  }
}

// ---------------------------------------------------------------------------
// shared flow helpers (UDP)
// ---------------------------------------------------------------------------

async function startRegisteredUdp(provider: UdpProvider, ua: SipUa, rec: Rec): Promise<void> {
  await ua.start();
  await waitFor(() => rec.registered >= 1, 'UA registered (UDP)');
  provider.setUaRemote(ua.boundAddress());
}

async function acceptCall(provider: UdpProvider, ua: SipUa, rec: Rec, callId: string): Promise<{ handle: IncomingCallHandle; ok: SipMessage }> {
  const before = rec.incoming.length;
  provider.sendInvite(callId);
  await waitFor(() => rec.incoming.length > before, `incoming-call ${callId}`);
  const handle = rec.incoming[before];
  await handle.accept();
  await waitFor(() => provider.okFor(callId) !== null, `200 OK ${callId}`);
  assert.ok(ua.session(), 'session exists after accept');
  return { handle, ok: provider.okFor(callId) as SipMessage };
}

async function establishActive(provider: UdpProvider, ua: SipUa, rec: Rec, callId: string): Promise<{ handle: IncomingCallHandle; ok: SipMessage }> {
  const answeredBefore = rec.answered;
  const { handle, ok } = await acceptCall(provider, ua, rec, callId);
  provider.sendAck(callId);
  await waitFor(() => rec.answered > answeredBefore, `call-answered ${callId}`);
  return { handle, ok };
}

async function endByProvider(provider: UdpProvider, rec: Rec, callId: string): Promise<void> {
  provider.sendBye(callId);
  await waitFor(() => provider.responsesFor(callId, 'BYE', 200).length >= 1, `200 to BYE ${callId}`);
  await waitFor(() => rec.ended.includes('remote-hangup'), `call-ended remote-hangup ${callId}`);
}

// ---------------------------------------------------------------------------
// parser-level Content-Length
// ---------------------------------------------------------------------------

test('parser: Content-Length smaller than body truncates body', () => {
  const raw =
    'INVITE sip:1001@provider.test SIP/2.0\r\n' +
    'Via: SIP/2.0/UDP 127.0.0.1:5060;branch=z9hG4bK-1\r\n' +
    'From: <sip:+1@provider.test>;tag=a\r\n' +
    'To: <sip:1001@provider.test>\r\n' +
    'Call-ID: cl-test@provider.test\r\n' +
    'CSeq: 1 INVITE\r\n' +
    'Content-Length: 5\r\n' +
    '\r\n' +
    'helloEXTRA';
  const msg = parseSipMessage(raw);
  assert.equal(msg.method, 'INVITE');
  assert.equal(msg.body, 'hello');

  const compact =
    'OPTIONS sip:provider.test SIP/2.0\r\n' +
    'Call-ID: cl2@provider.test\r\n' +
    'CSeq: 1 OPTIONS\r\n' +
    'l: 3\r\n' +
    '\r\n' +
    'abcdef';
  assert.equal(parseSipMessage(compact).body, 'abc');

  const leadingCrlf = parseSipMessage('\r\n\r\nOPTIONS sip:x SIP/2.0\r\nCall-ID: z@z\r\nCSeq: 1 OPTIONS\r\nContent-Length: 0\r\n\r\n');
  assert.equal(leadingCrlf.method, 'OPTIONS');
});

// ---------------------------------------------------------------------------
// duplicate INVITE / BYE / CANCEL / ACK (UDP)
// ---------------------------------------------------------------------------

test('duplicate INVITE while RINGING: incoming-call exactly once, second gets 180', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'dup-ring@provider.test';
    provider.sendInvite(callId);
    await waitFor(() => rec.incoming.length === 1, 'first incoming-call');
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 180).length >= 1, '180 Ringing');
    const before180 = provider.responsesFor(callId, 'INVITE', 180).length;
    provider.resendInvite(callId);
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 180).length > before180, '180 retransmit');
    await delay(200);
    assert.equal(rec.incoming.length, 1, 'incoming-call emitted exactly once');
    rec.incoming[0].reject();
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('duplicate INVITE while ACTIVE: 200 retransmit, no new incoming-call, no 486', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'dup-active@provider.test';
    await establishActive(provider, ua, rec, callId);
    const before200 = provider.responsesFor(callId, 'INVITE', 200).length;
    provider.resendInvite(callId);
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 200).length > before200, '200 retransmit for duplicate INVITE');
    await delay(200);
    assert.equal(rec.incoming.length, 1);
    assert.equal(provider.responsesFor(callId, 'INVITE', 486).length, 0, 'must not 486 a retransmission');
    assert.ok(ua.session(), 'call still active');
    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('duplicate BYE after call ended: response resent, no crash, no spurious events', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'dup-bye@provider.test';
    await establishActive(provider, ua, rec, callId);
    await endByProvider(provider, rec, callId);
    assert.equal(ua.session(), null);
    const before = provider.responsesFor(callId, 'BYE').length;
    const endedBefore = rec.ended.length;
    provider.resendBye(callId);
    await waitFor(() => provider.responsesFor(callId, 'BYE').length > before, 'response to duplicate BYE');
    await delay(200);
    assert.equal(rec.ended.length, endedBefore, 'no second call-ended');
    assert.equal(rec.incoming.length, 1);
    assert.equal(ua.session(), null);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('CANCEL while ringing: 200 to CANCEL, 487 to INVITE, pending cleared, call-ended(cancelled)', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'cancel-ring@provider.test';
    provider.sendInvite(callId);
    await waitFor(() => rec.incoming.length === 1, 'incoming before CANCEL');
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 180).length >= 1, '180 before CANCEL');
    provider.sendCancel(callId);
    await waitFor(() => provider.responsesFor(callId, 'CANCEL', 200).length >= 1, '200 to CANCEL');
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 487).length >= 1, '487 to INVITE');
    await waitFor(() => rec.ended.includes('cancelled'), 'call-ended(cancelled)');
    assert.equal(ua.pendingCall(), null, 'pending cleared');
    assert.equal(ua.session(), null);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('CANCEL after accept (post-ACK): 481 to CANCEL, established call NOT torn down', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'cancel-late@provider.test';
    await establishActive(provider, ua, rec, callId);
    provider.sendCancel(callId);
    await waitFor(() => provider.responsesFor(callId, 'CANCEL', 481).length >= 1, '481 to late CANCEL');
    await delay(200);
    assert.ok(ua.session(), 'call still active after late CANCEL');
    assert.equal(rec.ended.length, 0, 'no call-ended from late CANCEL');
    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('ACK for unknown dialog: no crash, no events', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    provider.sendUnknownAck();
    await delay(250);
    assert.equal(rec.incoming.length, 0);
    assert.equal(rec.answered, 0);
    assert.equal(ua.session(), null);
    assert.equal(ua.isRegistered(), true);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

// ---------------------------------------------------------------------------
// registration renewal + digest nc / stale / 403
// ---------------------------------------------------------------------------

test('registration renewal with Expires: 2 re-REGISTERs unaided and nc increments on nonce reuse', async () => {
  const provider = new UdpProvider();
  provider.expires = '2';
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await ua.start();
    await waitFor(() => rec.registered >= 1, 'first registration');
    assert.ok(provider.registerWire.length >= 2, 'first cycle = unauth + auth REGISTER');
    await waitFor(() => provider.registerWire.length >= 4, 'renewal REGISTER before expiry', 4500);
    const ncs = provider.registerAuthHeaders
      .filter((a): a is string => !!a)
      .map((a) => /nc=(\d+)/.exec(a)?.[1]);
    assert.equal(ncs[0], '00000001', `first auth nc: ${JSON.stringify(ncs)}`);
    assert.ok(ncs.includes('00000002'), `nc must increment when same nonce reused: ${JSON.stringify(ncs)}`);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('auth: 401 stale=true retries once with fresh nonce and succeeds', async () => {
  const provider = new UdpProvider();
  provider.staleOnce = true;
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await ua.start();
    await waitFor(() => rec.registered >= 1, 'registered after stale retry');
    const auths = provider.registerAuthHeaders.filter((a): a is string => !!a);
    const nonces = auths.map((a) => /nonce="([^"]+)"/.exec(a)?.[1]);
    assert.deepEqual(nonces.slice(0, 2), ['nonce-old', 'nonce-new']);
    const ncs = auths.map((a) => /nc=(\d+)/.exec(a)?.[1]);
    assert.equal(ncs[1], '00000001', 'fresh nonce resets nc');
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('auth: wrong password 403 -> register-failed carries 403 Forbidden, attempts bounded', async () => {
  const provider = new UdpProvider();
  provider.forbidAuth = true;
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await ua.start();
    await waitFor(() => rec.failed.length >= 1, 'register-failed(403)');
    const msg = rec.failed[0].message;
    assert.ok(msg.includes('403'), `failure message carries status: ${msg}`);
    assert.ok(/Forbidden/.test(msg), `failure message carries reason: ${msg}`);
    await delay(3000);
    assert.ok(
      provider.registerWire.length <= 4,
      `REGISTER attempts bounded in 3s (no hammer loop), saw ${provider.registerWire.length}`,
    );
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

// ---------------------------------------------------------------------------
// TCP: fragmentation, coalescing, CRLF keepalives, oversized stream
// ---------------------------------------------------------------------------

async function startRegisteredTcp(provider: TcpProvider, ua: SipUa, rec: Rec): Promise<void> {
  await ua.start();
  await waitFor(() => rec.registered >= 1, 'UA registered (TCP)');
}

test('TCP: REGISTER 401 fragmented mid-header and mid-body still parses (401 -> auth -> 200)', async () => {
  const provider = new TcpProvider();
  provider.fragment401 = true;
  await provider.start();
  const { ua, rec } = makeUa(provider.port, { transport: 'tcp' });
  try {
    await startRegisteredTcp(provider, ua, rec);
    assert.ok(provider.registerAuthHeaders.some(Boolean), 'UA answered the fragmented 401 with Digest auth');
    assert.equal(ua.isRegistered(), true);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('TCP: coalesced 200 REGISTER + OPTIONS in one write -> registers AND answers OPTIONS 200', async () => {
  const provider = new TcpProvider();
  provider.coalesceOnAuth = true;
  await provider.start();
  const { ua, rec } = makeUa(provider.port, { transport: 'tcp' });
  try {
    await startRegisteredTcp(provider, ua, rec);
    await waitFor(
      () => provider.responses.some((m) => m.statusCode === 200 && (getHeader(m, 'call-id') ?? '') === provider.optionsCallId),
      '200 response to coalesced OPTIONS',
    );
    assert.equal(ua.isRegistered(), true);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('TCP: double-CRLF keepalive response from peer -> UA replies single CRLF and survives', async () => {
  const provider = new TcpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.port, { transport: 'tcp' });
  try {
    await startRegisteredTcp(provider, ua, rec);
    const before = provider.rawChunks.length;
    provider.sendRaw('\r\n\r\n');
    await waitFor(
      () => provider.rawChunks.slice(before).some((c) => c.equals(Buffer.from('\r\n'))),
      'single CRLF reply to double-CRLF keepalive',
      3000,
    );
    // Still alive on the same socket afterwards.
    const callId = provider.sendOptionsRequest();
    await waitFor(
      () => provider.responses.some((m) => m.statusCode === 200 && (getHeader(m, 'call-id') ?? '') === callId),
      'OPTIONS answered after CRLF keepalive',
    );
    assert.equal(ua.isRegistered(), true);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('TCP: UA sends its own CRLF ping within ~2x keepAliveIntervalSeconds=1', async () => {
  const provider = new TcpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.port, { transport: 'tcp', keepAliveIntervalSeconds: 1 });
  try {
    await startRegisteredTcp(provider, ua, rec);
    await waitFor(
      () => provider.rawChunks.some((c) => c.equals(Buffer.from('\r\n'))),
      'UA-sent CRLF ping',
      3000,
    );
    assert.equal(ua.isRegistered(), true);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('TCP: oversized stream garbage >64KiB without terminator destroys socket; UA reconnects and re-registers', async () => {
  const provider = new TcpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.port, { transport: 'tcp' });
  try {
    await startRegisteredTcp(provider, ua, rec);
    const closedBefore = provider.closedCount;
    const connsBefore = provider.connectionCount;
    provider.sendRaw(Buffer.alloc(70 * 1024, 0x41));
    await waitFor(() => provider.closedCount > closedBefore, 'provider sees UA destroy oversized stream', 4000);
    assert.ok(
      rec.logs.some((l) => l.includes('stream buffer overflow')),
      `overflow warn-logged: ${rec.logs.join(' | ')}`,
    );
    await waitFor(() => provider.connectionCount > connsBefore, 'UA reconnects', 6000);
    await waitFor(() => rec.registered >= 2, 'UA re-registers after reconnect', 6000);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

// ---------------------------------------------------------------------------
// TLS certificate validation
// ---------------------------------------------------------------------------

// Self-signed pair generated once during development with openssl
// (CN=127.0.0.1, SAN IP:127.0.0.1 + DNS:localhost) and embedded so the test
// has zero external tool dependencies on any host.
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUEiKX7xYTfOimXSuTfnW3/c60qdMwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxMDIzNTYxM1oXDTM2MTIw
NzIzNTYxM1owFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAlej1BxYTL4nSrZKOaUZgT+ojOTkkFP/n+iebUC20X6N2
d22RzPhahNm4A9E/psVWE4q9DtHwavAosquSNwZKMh7zC+iNOQOa2PqHtPzUO/aa
j7W7k2mn57bR32ghef5N7iVdtB0hobHEnxCDgMZ3eZ5DTQdNawgX0MZKgS+3o4b1
pYCDTzoTCs4KljZDWn4obKiOe9XhdxaIXmz/pBvTOoHIuPCeEkPrfIZfansLTuL8
T3raeWa2RkK4UVqk0oYC4ad40fOsanUNvzGzVIDfgaCw5meMV4OfivG2zEIM+HH5
Q2mZ5gmQtkTEmchimao+yx9jc1SX2TrsfsPI5n1v5QIDAQABo28wbTAdBgNVHQ4E
FgQUoIMqZI6HaMhOyKEzZHBv9AjObAkwHwYDVR0jBBgwFoAUoIMqZI6HaMhOyKEz
ZHBv9AjObAkwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2Nh
bGhvc3QwDQYJKoZIhvcNAQELBQADggEBAA/rKGA3u7tZcHA7wzyk3HxiS2v1Tv9e
un0IOeRL3q+yfW3cahLBnpGGzdDD3eteabepgL85+48y9hfG7+j+KXBep2bFawYi
Xgbbh9NCuCZJ24mqRSLkIJFA+uUFEKOwxElvNSnv3Kftsbz57fWPMQVgH6W93pPC
4lRkFz64e1Nm1DKHH1X2RcijDgizSKoAoEMMc3EvWddpPMvqIIGVn7E6QnCfqNFj
ix2rG+JCAWXPzt98aOOQwVYRgff1YCVrNcvXI8TXGGXmoxtHS56tgMiz7qSNwAdc
Sh6We0wBUBwqE2ZujwRF0dm9EXexStUy/diGCLu7EsPxDINwV56ZAMU=
-----END CERTIFICATE-----`;
const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCV6PUHFhMvidKt
ko5pRmBP6iM5OSQU/+f6J5tQLbRfo3Z3bZHM+FqE2bgD0T+mxVYTir0O0fBq8Ciy
q5I3BkoyHvML6I05A5rY+oe0/NQ79pqPtbuTaafnttHfaCF5/k3uJV20HSGhscSf
EIOAxnd5nkNNB01rCBfQxkqBL7ejhvWlgINPOhMKzgqWNkNafihsqI571eF3Fohe
bP+kG9M6gci48J4SQ+t8hl9qewtO4vxPetp5ZrZGQrhRWqTShgLhp3jR86xqdQ2/
MbNUgN+BoLDmZ4xXg5+K8bbMQgz4cflDaZnmCZC2RMSZyGKZqj7LH2NzVJfZOux+
w8jmfW/lAgMBAAECggEAOP/+AvbCzsWR5Muf+Kl4v4ogYIa4kH+JXhWnOYJXXjIS
PnDcClq4WGFMVa8/i5LnGsEbB8KNrquoXd9c1i0/EvWvpmyDHhWf0DbaWNf1fuNS
e6g3LWL0I+fgvxih+ffW++EbUvvsqMWmJHEr/0/3Z7fkkSpgpnzKSWjMNXjGU5fN
X3BgSwrusRmM3q3ixMXF4i1ozvGGnkcCjsxtYUGPDzEWBLW9rDZLZCQ8sC6Yezmz
KhKFfwcqrCOLn0Ydw0jJrxSxueMj5ireDxlW2/L0zPDntmzEgS7az8fEVsqrbz09
qW6ppjDWtjmRI+IAvu2Ume1SHasQQQX0UZjizbq79QKBgQDEZ5xVHMvbTAWOHRqc
MiaDwtg4O2KS5TV+oXfVKAb+MfKmFMzmfE9PK4m7kOhqoN9yamtZkwA97ZgHipK0
SqA07sS+9qsBmFCvRi5IznDvWWw+hCwHC4PaDd7I4vZmrgT3crVYK5KkTU9Le6MV
ElAdtQPn+/yRIR9IYY/PMYSSRwKBgQDDZbaR39deGFfZqOGdVF47X3krEcvGUTkK
awnlRt3LgJx6aG8EMbLoIPPrde3jgmGeDaStEcmuqxjs4yiUemSWYcWIA9A3FtJF
27cI34Yf40Yum4LrtjX+b+htcssGlUpjG0uM82zGQ78FXTD/Zq3+skr8SxWuopf0
X6NlNeV2cwKBgQChFLEdBS8UvrbXpXsLm/4GlqkrBVmFTMOhBeD4S4ngtSpjmC+s
4UtSjUy7Ls/Pk/1vI2TD5FKQd+r2VGqZv5LBlwp57Gi4OCoEdrTDNb1eMKMcat6J
MKKFFlcfvzWDZTnhkIy2sZXldxqPt+k7APgARVPc0ciFZvr3LDz8G4q1RQKBgDHB
RKwAg6bCLByQlGKriRM1THVbIrhtFklA2FQ5p2Cabz38OcinnxbczT+318uG97R3
ZOdtEB4aE06+ySaFw/dHDjWEQxDEDuca+5CW2mBkTwqvLrc2vqj7dgPopyoV+csi
uCo8EgaqWYnUIRXn34ZrgAyeUfcWD/t6HvE2uCdhAoGAJD9KIEc8SBLX0odSkkum
lEYZMT8IqG2dHeMcqmthSzqPZ0s97HEtkbq/+8TnKpXYnSIcRTXVCCVHJarpgW82
hx12bZ02vFvAaS1kiewgqMVFDaghXOHLYJ4DzaPN76gG7Xd7c82wVWoyZNct9S2/
lCGfgiYr8wqQTLsyAf7dXBI=
-----END PRIVATE KEY-----`;

test('TLS: self-signed cert -> UA fails start (validation), positive control with rejectUnauthorized:false succeeds', async () => {
  let server: tls.Server | null = null;
  const sockets = new Set<net.Socket>();
  try {
    server = tls.createServer({ cert: TLS_CERT, key: TLS_KEY }, (sock) => {
      sockets.add(sock);
      sock.on('error', () => undefined);
      sock.on('close', () => sockets.delete(sock));
    });
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject);
      server?.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as { port: number }).port;

    // Positive control: the server/cert are fine when validation is off.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('positive-control TLS connect timed out')), 4000);
      const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
        clearTimeout(timer);
        sock.destroy();
        resolve();
      });
      sock.once('error', (e) => { clearTimeout(timer); reject(e); });
    });

    // UA with default validation must refuse.
    const { ua, rec } = makeUa(port, { transport: 'tls' });
    const outcome = await Promise.race([
      ua.start().then(() => 'started', (e: unknown) => `error: ${e instanceof Error ? e.message : String(e)}`),
      delay(8000).then(() => 'timeout'),
    ]);
    assert.ok(outcome.startsWith('error:'), `UA start must fail cert validation, got: ${outcome}`);
    assert.equal(rec.registered, 0, 'UA must not register over a rejected TLS connection');
    assert.equal(ua.isRegistered(), false);
    await ua.stop().catch(() => undefined);
  } finally {
    for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
    if (server) {
      await Promise.race([
        new Promise<void>((r) => { try { server?.close(() => r()); } catch { r(); } }),
        delay(2000),
      ]);
    }
  }
});

// ---------------------------------------------------------------------------
// SDP failure, dynamic payload types, RTP rollover, advertised port
// ---------------------------------------------------------------------------

test('SDP failure: G729-only offer -> incoming-call fires (API semantics), accept() sends 488, no session', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'sdp-488@provider.test';
    provider.sendInvite(callId, {
      sdp: provider.offerSdp({
        pts: [18, 101],
        rtpmapLines: ['a=rtpmap:18 G729/8000', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-16'],
      }),
    });
    await waitFor(() => rec.incoming.length === 1, 'incoming-call (fired before SDP validation)');
    await rec.incoming[0].accept();
    await waitFor(() => provider.responsesFor(callId, 'INVITE', 488).length >= 1, '488 response');
    assert.equal(ua.session(), null);
    assert.equal(ua.pendingCall(), null);
    assert.equal(rec.ended.length, 0, '488-at-accept emits no call-ended (endedEmitted suppressed)');
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('dynamic payload types: PCMA pt=111 / telephone-event pt=96 honoured for audio and DTMF; private SDP addr warns', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'dyn-pt@provider.test';
    const before = rec.incoming.length;
    const answeredBefore = rec.answered;
    provider.sendInvite(callId, {
      sdp: provider.offerSdp({
        pts: [111, 96],
        rtpmapLines: ['a=rtpmap:111 PCMA/8000/1', 'a=rtpmap:96 telephone-event/8000', 'a=fmtp:96 0-16'],
      }),
    });
    await waitFor(() => rec.incoming.length > before, 'incoming dynamic-PT call');
    await rec.incoming[before].accept();
    await waitFor(() => provider.okFor(callId) !== null, '200 with dynamic PTs');
    provider.sendAck(callId);
    await waitFor(() => rec.answered > answeredBefore, 'call-answered');

    const sess = ua.session();
    assert.ok(sess);
    assert.equal(sess.payloadType, 111);
    assert.equal(sess.telephoneEventPt, 96);
    assert.equal(sess.codec, 'PCMA');
    assert.ok(
      rec.logs.some((l) => l.includes('private/loopback') && l.includes('symmetric RTP')),
      `private-address symmetric-RTP warning logged: ${rec.logs.join(' | ')}`,
    );

    provider.rtpPackets.length = 0;
    ua.sendEncodedFrame(Buffer.alloc(160, 0xd5));
    await waitFor(() => provider.rtpPackets.some((p) => (p[1] & 0x7f) === 111), 'audio RTP with PT 111');
    assert.equal(provider.rtpPackets.find((p) => (p[1] & 0x7f) === 111)?.[12], 0xd5);

    assert.equal(await ua.sendDtmf('3'), true);
    await waitFor(() => provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 96).length >= 3, 'DTMF RTP with PT 96');
    const te = provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 96);
    assert.deepEqual(te.map((p) => p[12]), [3, 3, 3]);

    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('RTP rollover: seq wraps 65534,65535,0 and timestamp wraps modulo 2^32', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'rollover@provider.test';
    await establishActive(provider, ua, rec, callId);
    provider.rtpPackets.length = 0;
    // Reach into the live call context (field names per sip-ua.ts CallContext).
    const ctx = (ua as unknown as { call: { rtpSeq: number; rtpTimestamp: number } | null }).call;
    assert.ok(ctx, 'live call context present');
    ctx.rtpSeq = 65534;
    ctx.rtpTimestamp = 0xfffffff0;
    for (let i = 0; i < 3; i += 1) ua.sendEncodedFrame(Buffer.alloc(20, 0xaa));
    await waitFor(() => provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 8).length >= 3, '3 rollover RTP packets');
    const pkts = provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 8).slice(0, 3);
    assert.deepEqual(pkts.map((p) => p.readUInt16BE(2)), [65534, 65535, 0]);
    // M9: timestamp advances by the negotiated RTP CLOCK (160 per 20ms @8kHz),
    // not by payload byte length (previously +20 for this 20-byte dummy).
    assert.deepEqual(pkts.map((p) => p.readUInt32BE(4)), [0xfffffff0, 144, 304]);
    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('advertised RTP port: publicAddress host:port overrides SDP m= port, bound port unchanged in session()', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort, { publicAddress: '127.0.0.1:54321' });
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'advertised@provider.test';
    const { ok } = await acceptCall(provider, ua, rec, callId);
    const answer = parseSdp(ok.body);
    assert.equal(answer.audioPort, 54321, 'SDP answer advertises publicAddress port');
    const sess = ua.session();
    assert.ok(sess);
    assert.notEqual(sess.localRtpPort, 54321);
    assert.ok(sess.localRtpPort >= RTP_MIN && sess.localRtpPort <= RTP_MAX, `bound port in range: ${sess.localRtpPort}`);
    assert.equal(sess.localRtpPort, ua.rtpBoundPort());
    provider.sendAck(callId);
    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

// ---------------------------------------------------------------------------
// malformed input hardening
// ---------------------------------------------------------------------------

test('malformed UDP: garbage, INVITE missing Call-ID/From, FOO->501, BYE no dialog->481, no crash/events', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);

    provider.sendRawToUa(Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02, 0x7f]));
    await delay(150);
    assert.equal(rec.incoming.length, 0);

    const malformedInvite = buildSipMessage({
      firstLine: `INVITE sip:1001@127.0.0.1:${ua.boundAddress().port} SIP/2.0`,
      headers: {
        Via: `SIP/2.0/UDP 127.0.0.1:${provider.sipPort};branch=z9hG4bK-bad-invite;rport`,
        To: '<sip:1001@provider.test>',
        CSeq: '1 INVITE',
        Contact: '<sip:+1@127.0.0.1>',
        'Max-Forwards': '70',
      },
    });
    provider.sendRawToUa(malformedInvite);
    await delay(200);
    assert.equal(rec.incoming.length, 0, 'no incoming-call for INVITE missing Call-ID/From (silent drop: cannot respond without From/Call-ID)');

    const foo = buildSipMessage({
      firstLine: `FOO sip:1001@127.0.0.1:${ua.boundAddress().port} SIP/2.0`,
      headers: {
        Via: `SIP/2.0/UDP 127.0.0.1:${provider.sipPort};branch=z9hG4bK-foo;rport`,
        From: '"Alice" <sip:+15551234567@provider.test>;tag=foo-tag',
        To: '<sip:1001@provider.test>',
        'Call-ID': 'foo-method@provider.test',
        CSeq: '7 FOO',
        'Max-Forwards': '70',
      },
    });
    provider.sendRawToUa(foo);
    await waitFor(
      () => provider.responses.some((m) => m.statusCode === 501 && /\bFOO\b/.test(getHeader(m, 'cseq') ?? '')),
      '501 response to unknown method FOO',
    );

    provider.sendUnknownBye();
    await waitFor(
      () => provider.responses.some((m) => m.statusCode === 481 && /\bBYE\b/.test(getHeader(m, 'cseq') ?? '')),
      '481 response to BYE with no dialog',
    );

    assert.equal(rec.incoming.length, 0);
    assert.equal(ua.isRegistered(), true, 'UA survives all malformed input');
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

test('garbage to RTP port during call: no crash, valid RTP still delivered afterwards', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    const callId = 'rtp-garbage@provider.test';
    await establishActive(provider, ua, rec, callId);
    const sess = ua.session() as NonNullable<ReturnType<SipUa['session']>>;
    provider.sendRtp(Buffer.from([1, 2, 3]), sess.localRtpPort);
    provider.sendRtp(Buffer.alloc(20, 0xff), sess.localRtpPort);
    await delay(200);
    assert.ok(ua.session(), 'session survives RTP garbage');
    const beforeRtp = rec.rtpReceived.length;
    provider.sendRtp(buildRtpPacket(8, 42, 8000, 777, Buffer.alloc(160, 0xd5)), sess.localRtpPort);
    await waitFor(() => rec.rtpReceived.length > beforeRtp, 'valid RTP after garbage');
    await endByProvider(provider, rec, callId);
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});

// ---------------------------------------------------------------------------
// repeated calls on one UA instance
// ---------------------------------------------------------------------------

test('repeated calls: 3 sequential full calls, session null between, RTP port freed/reused, sendEncodedFrame after BYE no-op', async () => {
  const provider = new UdpProvider();
  await provider.start();
  const { ua, rec } = makeUa(provider.sipPort);
  try {
    await startRegisteredUdp(provider, ua, rec);
    let firstPort: number | null = null;
    for (let i = 1; i <= 3; i += 1) {
      const callId = `repeat-${i}@provider.test`;
      await establishActive(provider, ua, rec, callId);
      const sess = ua.session();
      assert.ok(sess, `session during call ${i}`);
      if (firstPort === null) firstPort = sess.localRtpPort;
      else assert.equal(sess.localRtpPort, firstPort, `call ${i} rebinds freed lowest RTP port`);

      const pktsBefore = provider.rtpPackets.length;
      ua.sendEncodedFrame(Buffer.alloc(160, 0xd5));
      await waitFor(() => provider.rtpPackets.length > pktsBefore, `RTP during repeated call ${i}`);

      assert.equal(ua.session()?.localRtpPort, firstPort);
      await endByProvider(provider, rec, callId);
      assert.equal(ua.session(), null, `session null after BYE ${i}`);
      assert.equal(rec.ended.length, i);
    }
    assert.equal(rec.incoming.length, 3, 'incoming-call count == 3');

    const pktsAfter = provider.rtpPackets.length;
    ua.sendEncodedFrame(Buffer.alloc(160, 0xd5));
    await delay(200);
    assert.equal(provider.rtpPackets.length, pktsAfter, 'sendEncodedFrame after BYE is a no-op');
  } finally {
    await ua.stop().catch(() => undefined);
    provider.close();
  }
});
