import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as dgram from 'dgram';
import { EventEmitter } from 'events';
import {
  buildSipMessage,
  getHeader,
  getHeaders,
  parseSipMessage,
  type SipMessage,
} from '../src/sip/parser';
import { computeResponse } from '../src/sip/digest';
import { parseSdp } from '../src/sip/sdp';
import { SipUa, type IncomingCallHandle, type SipLogger } from '../src/sip/sip-ua';

const PASSWORD = 'secret123';
const PROVIDER_NONCE = 'testnonce123';
const INVITE1_CALL_ID = 'invite1@provider.test';
const INVITE2_CALL_ID = 'invite2@provider.test';

interface Remote {
  address: string;
  port: number;
}

function nextEvent<T>(emitter: EventEmitter, event: string, timeoutMs = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, handler);
      reject(new Error(`timed out waiting for event '${event}'`));
    }, timeoutMs);
    const handler = (...args: unknown[]): void => {
      clearTimeout(timer);
      resolve(args[0] as T);
    };
    emitter.once(event, handler);
  });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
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

function buildTelephoneEventPacket(code: number, seq: number, timestamp: number, duration: number, end: boolean): Buffer {
  const payload = Buffer.alloc(4);
  payload[0] = code;
  payload[1] = (end ? 0x80 : 0) | 10;
  payload.writeUInt16BE(duration, 2);
  return buildRtpPacket(101, seq, timestamp, 424242, payload);
}

class FakeProvider {
  readonly errors: string[] = [];
  readonly rtpPackets: Buffer[] = [];
  registerAuthHeader: string | null = null;
  invite1Responses: SipMessage[] = [];
  invite1Ok: SipMessage | null = null;
  invite2Status: number | null = null;
  providerByeResponseStatus: number | null = null;
  ackReceived = false;
  uaByeResponseStatus: number | null = null;

  private sipSocket: dgram.Socket | null = null;
  private rtpSocketInternal: dgram.Socket | null = null;
  sipPort = 0;
  rtpPort = 0;
  private uaRemote: Remote = { address: '127.0.0.1', port: 0 };
  private invite1From = '';
  private invite2From = '';

  async start(): Promise<void> {
    this.sipSocket = dgram.createSocket({ type: 'udp4' });
    this.sipSocket.on('message', (data, rinfo) => {
      try {
        this.handleSip(parseSipMessage(data), { address: rinfo.address, port: rinfo.port });
      } catch (err) {
        this.errors.push(err instanceof Error ? err.message : String(err));
      }
    });
    this.sipSocket.on('error', (err) => this.errors.push(err.message));
    await bind(this.sipSocket);
    this.sipPort = (this.sipSocket.address() as { port: number }).port;

    this.rtpSocketInternal = dgram.createSocket({ type: 'udp4' });
    this.rtpSocketInternal.on('message', (data) => {
      this.rtpPackets.push(Buffer.from(data));
    });
    this.rtpSocketInternal.on('error', (err) => this.errors.push(err.message));
    await bind(this.rtpSocketInternal);
    this.rtpPort = (this.rtpSocketInternal.address() as { port: number }).port;
  }

  close(): void {
    try { this.sipSocket?.close(); } catch { /* ignore */ }
    try { this.rtpSocketInternal?.close(); } catch { /* ignore */ }
    this.sipSocket = null;
    this.rtpSocketInternal = null;
  }

  setUaRemote(remote: Remote): void {
    this.uaRemote = remote.address === '0.0.0.0' ? { ...remote, address: '127.0.0.1' } : remote;
  }

  private sendSip(raw: string, to: Remote): void {
    this.sipSocket?.send(raw, to.port, to.address, (err) => {
      if (err) this.errors.push(err.message);
    });
  }

  private response(req: SipMessage, status: number, reason: string, extra: Record<string, string | string[]> = {}, body = '', toTag?: string): string {
    let to = getHeader(req, 'to') ?? '';
    if (toTag && !/;\s*tag=/i.test(to)) to = `${to};tag=${toTag}`;
    const headers: Record<string, string | string[]> = {
      Via: getHeaders(req, 'via'),
      From: getHeader(req, 'from') ?? '',
      To: to,
      'Call-ID': getHeader(req, 'call-id') ?? '',
      CSeq: getHeader(req, 'cseq') ?? '',
      ...extra,
    };
    return buildSipMessage({ firstLine: `SIP/2.0 ${status} ${reason}`, headers, body });
  }

  private handleSip(msg: SipMessage, remote: Remote): void {
    if (msg.isRequest) {
      const method = msg.method ?? '';
      if (method === 'REGISTER') {
        const auth = getHeader(msg, 'authorization');
        if (!auth) {
          const raw = this.response(msg, 401, 'Unauthorized', {
            'WWW-Authenticate': `Digest realm="provider.test", nonce="${PROVIDER_NONCE}", qop="auth", algorithm=MD5, opaque="opaque1"`,
          });
          this.sendSip(raw, remote);
          return;
        }
        this.registerAuthHeader = auth;
        // Simulate rport/received learning in the echoed Via.
        const vias = getHeaders(msg, 'via');
        if (vias.length > 0) {
          vias[0] = vias[0].replace(/;\s*rport(?=;|$)/, `;rport=${remote.port}`).replace(
            /;(branch=)/,
            ';received=127.0.0.1;$1',
          );
        }
        const raw = this.response(msg, 200, 'OK', {
          Via: vias,
          Contact: `<sip:1001@127.0.0.1:${this.sipPort}>`,
          Expires: '120',
        });
        this.sendSip(raw, remote);
        return;
      }
      if (method === 'ACK') {
        this.ackReceived = true;
        return;
      }
      if (method === 'BYE') {
        const raw = this.response(msg, 200, 'OK', {});
        this.uaByeResponseStatus = 200;
        this.sendSip(raw, remote);
        return;
      }
      if (method === 'OPTIONS') {
        this.sendSip(this.response(msg, 200, 'OK', {}), remote);
        return;
      }
      this.sendSip(this.response(msg, 501, 'Not Implemented', {}), remote);
      return;
    }

    // Responses to provider-originated requests.
    const cseq = getHeader(msg, 'cseq') ?? '';
    const callId = getHeader(msg, 'call-id') ?? '';
    if (/\bINVITE\b/.test(cseq)) {
      if (callId === INVITE1_CALL_ID) {
        this.invite1Responses.push(msg);
        if (msg.statusCode === 200 && !this.invite1Ok) this.invite1Ok = msg;
      } else if (callId === INVITE2_CALL_ID) {
        this.invite2Status = msg.statusCode;
      }
    } else if (/\bBYE\b/.test(cseq)) {
      this.providerByeResponseStatus = msg.statusCode;
    }
  }

  private offerSdp(): string {
    return [
      'v=0',
      'o=- 111 222 IN IP4 127.0.0.1',
      's=-',
      'c=IN IP4 127.0.0.1',
      't=0 0',
      `m=audio ${this.rtpPort} RTP/AVP 8 101`,
      'a=rtpmap:8 PCMA/8000/1',
      'a=rtpmap:101 telephone-event/8000',
      'a=fmtp:101 0-16',
      'a=ptime:20',
      'a=sendrecv',
      '',
    ].join('\r\n');
  }

  sendInvite(callId: string, fromTag: string): void {
    const from = `"Alice" <sip:+15551234567@provider.test>;tag=${fromTag}`;
    if (callId === INVITE1_CALL_ID) this.invite1From = from;
    else this.invite2From = from;
    void this.invite2From;
    const headers: Record<string, string | string[]> = {
      Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-${callId};rport`,
      From: from,
      To: '<sip:1001@provider.test>',
      'Call-ID': callId,
      CSeq: '1 INVITE',
      Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
      'Max-Forwards': '70',
      Allow: 'INVITE, ACK, CANCEL, BYE, OPTIONS',
      'Content-Type': 'application/sdp',
    };
    const raw = buildSipMessage({
      firstLine: `INVITE sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers,
      body: this.offerSdp(),
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendAck(ok: SipMessage): void {
    const headers: Record<string, string | string[]> = {
      Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-ack1;rport`,
      From: this.invite1From,
      To: getHeader(ok, 'to') ?? '',
      'Call-ID': INVITE1_CALL_ID,
      CSeq: '1 ACK',
      Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
      'Max-Forwards': '70',
    };
    const raw = buildSipMessage({
      firstLine: `ACK sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers,
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendBye(ok: SipMessage): void {
    const headers: Record<string, string | string[]> = {
      Via: `SIP/2.0/UDP 127.0.0.1:${this.sipPort};branch=z9hG4bK-bye1;rport`,
      From: this.invite1From,
      To: getHeader(ok, 'to') ?? '',
      'Call-ID': INVITE1_CALL_ID,
      CSeq: '2 BYE',
      Contact: `<sip:+15551234567@127.0.0.1:${this.sipPort};transport=udp>`,
      'Max-Forwards': '70',
    };
    const raw = buildSipMessage({
      firstLine: `BYE sip:1001@127.0.0.1:${this.uaRemote.port} SIP/2.0`,
      headers,
    });
    this.sendSip(raw, this.uaRemote);
  }

  sendRtp(pkt: Buffer, to: Remote): void {
    this.rtpSocketInternal?.send(pkt, to.port, to.address, (err) => {
      if (err) this.errors.push(err.message);
    });
  }
}

function bind(socket: dgram.Socket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve());
  });
}

test('sip loopback: register with digest, invite, RTP both ways, DTMF, busy, BYE', async () => {
  const provider = new FakeProvider();
  await provider.start();

  const logLines: string[] = [];
  const logger: SipLogger = {
    info: (msg, ...a) => logLines.push([msg, ...a].map(String).join(' ')),
    warn: (msg, ...a) => logLines.push([msg, ...a].map(String).join(' ')),
    error: (msg, ...a) => logLines.push([msg, ...a].map(String).join(' ')),
    debug: (msg, ...a) => logLines.push([msg, ...a].map(String).join(' ')),
  };

  const rtpReceivedByUa: Array<{ pkt: Buffer; remote: Remote }> = [];

  const ua = new SipUa({
    host: '127.0.0.1',
    port: provider.sipPort,
    username: '1001',
    authUsername: '1001',
    password: PASSWORD,
    domain: 'provider.test',
    displayName: 'Bridge',
    transport: 'udp',
    outboundProxy: '',
    localPort: 0,
    publicAddress: '127.0.0.1',
    rtpPortMin: 40000,
    rtpPortMax: 40100,
    registerInterval: 300,
    log: logger,
    onRtpPacket: (pkt, remote) => {
      rtpReceivedByUa.push({ pkt: Buffer.from(pkt), remote });
    },
  });

  try {
    const registeredPromise = nextEvent(ua, 'registered');
    const incomingPromise = nextEvent<IncomingCallHandle>(ua, 'incoming-call');
    const answeredPromise = nextEvent(ua, 'call-answered');
    const dtmfPromise = nextEvent<string>(ua, 'dtmf');
    const endedPromise = nextEvent<string>(ua, 'call-ended');
    // Attach handlers now so a timeout rejection cannot become an
    // unhandled rejection if the test aborts before awaiting them.
    for (const p of [registeredPromise, incomingPromise, answeredPromise, dtmfPromise, endedPromise]) {
      void p.catch(() => undefined);
    }

    await ua.start();
    await registeredPromise;
    assert.equal(ua.isRegistered(), true);
    assert.deepEqual(provider.errors, []);

    // --- REGISTER digest auth -------------------------------------------
    const auth = provider.registerAuthHeader;
    assert.ok(auth, 'provider should have seen an Authorization header on REGISTER retry');
    assert.ok(auth.includes('username="1001"'), auth);
    assert.ok(auth.includes('realm="provider.test"'), auth);
    assert.ok(auth.includes('nonce="testnonce123"'), auth);
    assert.ok(auth.includes('uri="sip:provider.test"'), auth);
    assert.ok(auth.includes('nc=00000001'), auth);
    const cnonceMatch = /cnonce="([^"]+)"/.exec(auth);
    assert.ok(cnonceMatch, auth);
    const expectedResponse = computeResponse({
      username: '1001',
      password: PASSWORD,
      realm: 'provider.test',
      nonce: PROVIDER_NONCE,
      method: 'REGISTER',
      uri: 'sip:provider.test',
      qop: 'auth',
      nc: '00000001',
      cnonce: cnonceMatch[1],
      algorithm: 'MD5',
    });
    assert.ok(auth.includes(`response="${expectedResponse}"`), auth);

    // Logging must never leak the password or Authorization value.
    const joinedLogs = logLines.join('\n');
    assert.ok(!joinedLogs.includes(PASSWORD), 'password leaked into logs');
    assert.ok(!joinedLogs.includes(auth), 'Authorization header leaked into logs');

    provider.setUaRemote(ua.boundAddress());

    // --- Inbound INVITE -> 180 -> accept -> 200 -------------------------
    provider.sendInvite(INVITE1_CALL_ID, 'provider-tag-1');
    const handle = await incomingPromise;
    assert.equal(handle.caller.number, '+15551234567');
    assert.equal(handle.caller.displayName, 'Alice');
    assert.equal(handle.remoteTag, 'provider-tag-1');
    assert.equal(ua.pendingCall(), handle);

    await waitFor(
      () => provider.invite1Responses.some((m) => m.statusCode === 180),
      '180 Ringing from UA',
    );

    await handle.accept();
    await waitFor(() => provider.invite1Ok !== null, '200 OK from UA');
    const ok = provider.invite1Ok as SipMessage;
    const okTo = getHeader(ok, 'to') ?? '';
    assert.ok(/;\s*tag=/.test(okTo), `200 OK To should carry UA tag: ${okTo}`);

    const answerSession = parseSdp(ok.body);
    assert.ok(answerSession.audioPort, '200 OK should carry an SDP answer with audio port');
    assert.equal(answerSession.connectionAddress, '127.0.0.1');

    const sess = ua.session();
    assert.ok(sess, 'session should exist right after answer');
    assert.equal(sess.codec, 'PCMA');
    assert.equal(sess.payloadType, 8);
    assert.equal(sess.telephoneEventPt, 101);
    assert.equal(sess.localRtpPort, answerSession.audioPort);
    assert.ok(sess.localRtpPort >= 40000 && sess.localRtpPort <= 40100);
    assert.equal(ua.rtpBoundPort(), answerSession.audioPort);

    // --- ACK -> call-answered -------------------------------------------
    provider.sendAck(ok);
    await answeredPromise;
    assert.equal(ua.pendingCall(), null);

    // --- Busy: second INVITE while active gets 486 ----------------------
    provider.sendInvite(INVITE2_CALL_ID, 'provider-tag-2');
    await waitFor(() => provider.invite2Status === 486, '486 Busy Here for second INVITE');

    // --- RTP provider -> UA ---------------------------------------------
    const uaRtpTarget: Remote = {
      address: answerSession.connectionAddress ?? '127.0.0.1',
      port: answerSession.audioPort as number,
    };
    const inboundPayload = Buffer.alloc(160, 0xd5);
    provider.sendRtp(buildRtpPacket(8, 100, 8000, 777, inboundPayload), uaRtpTarget);
    await waitFor(() => rtpReceivedByUa.length >= 1, 'UA onRtpPacket callback');
    assert.equal(rtpReceivedByUa[0].pkt[1] & 0x7f, 8);
    assert.equal(rtpReceivedByUa[0].pkt[12], 0xd5);
    assert.equal(rtpReceivedByUa[0].remote.port, provider.rtpPort);

    // --- RTP UA -> provider via sendEncodedFrame (learned symmetric addr)
    ua.sendEncodedFrame(Buffer.alloc(160, 0xd5));
    await waitFor(
      () => provider.rtpPackets.some((p) => p.length >= 172 && (p[1] & 0x7f) === 8),
      'provider receiving UA audio RTP',
    );
    const audioPkt = provider.rtpPackets.find((p) => p.length >= 172 && (p[1] & 0x7f) === 8) as Buffer;
    assert.equal(audioPkt[12], 0xd5);

    // --- Outbound DTMF via RFC 2833 --------------------------------------
    const sent4243 = await ua.sendDtmf('7');
    assert.equal(sent4243, true);
    await waitFor(
      () => provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 101).length >= 3,
      'provider receiving UA RFC2833 DTMF packets',
    );
    const tePackets = provider.rtpPackets.filter((p) => (p[1] & 0x7f) === 101);
    assert.deepEqual(tePackets.map((p) => p[12]), [7, 7, 7]);
    assert.deepEqual(tePackets.map((p) => (p[13] & 0x80) !== 0), [false, false, true]);
    assert.deepEqual(tePackets.map((p) => p.readUInt16BE(14)), [0, 160, 160]);

    // --- Inbound DTMF RFC 2833 end packet -> 'dtmf' event ----------------
    provider.sendRtp(buildTelephoneEventPacket(5, 900, 123456, 160, true), uaRtpTarget);
    const digit = await dtmfPromise;
    assert.equal(digit, '5');

    // --- BYE -> 200 + call-ended(remote-hangup) --------------------------
    provider.sendBye(ok);
    void okTo;
    await waitFor(() => provider.providerByeResponseStatus === 200, 'UA 200 OK to BYE');
    const reason = await endedPromise;
    assert.equal(reason, 'remote-hangup');
    assert.equal(ua.session(), null);
    assert.equal(ua.rtpBoundPort(), null);
    assert.equal(ua.pendingCall(), null);

    assert.deepEqual(provider.errors, []);
  } finally {
    try {
      await ua.stop();
    } catch {
      // best effort in cleanup
    }
    provider.close();
  }
});
