/**
 * Minimal SIP user agent: UDP/TCP/TLS REGISTER (with Digest auth),
 * inbound INVITE handling, RTP media plumbing for negotiated G.711
 * sessions. Outbound INVITE is intentionally out of scope.
 *
 * Transport note: UDP is bound locally; TCP/TLS connect to the outbound
 * proxy (or registrar) with Content-Length stream framing.
 * Logging never includes passwords or Authorization header values.
 */
import { EventEmitter } from 'events';
import * as dgram from 'dgram';
import * as net from 'net';
import * as tls from 'tls';
import { randomBytes, randomInt } from 'crypto';
import type { CallerInfo, SipTransport } from '../core/types';
import {
  buildSipMessage,
  getHeader,
  getHeaders,
  parseCSeq,
  parseSipMessage,
  parseTag,
  type SipMessage,
} from './parser';
import {
  buildAuthorizationHeader,
  computeResponse,
  parseDigestChallenge,
  selectQop,
  type DigestChallenge,
} from './digest';
import { buildSdpAnswerForCodec, parseSdp, selectCodec, type SdpCodecName } from './sdp';

export interface SipLogger {
  info(msg: string, ...a: unknown[]): void;
  warn(msg: string, ...a: unknown[]): void;
  error(msg: string, ...a: unknown[]): void;
  debug(msg: string, ...a: unknown[]): void;
}

export interface SipUaOptions {
  host: string;
  port: number;
  username: string;
  authUsername: string;
  password: string;
  domain: string;
  displayName: string;
  transport: SipTransport;
  outboundProxy: string;
  localPort: number;
  publicAddress: string;
  rtpPortMin: number;
  rtpPortMax: number;
  registerInterval: number;
  userAgent?: string;
  onRtpPacket?: (pkt: Buffer, remote: { address: string; port: number }) => void;
  log?: SipLogger;
  /** RFC 5626 CRLF keepalive interval in seconds (default 30 when undefined). */
  keepAliveIntervalSeconds?: number;
  /**
   * Codec negotiation preference, most preferred first, from
   * ['OPUS','G722','PCMA','PCMU']. Defaults to the M9 order
   * (OPUS > G722 > PCMA > PCMU) when undefined. Only codecs present in the
   * remote SDP AND implemented locally can ever be selected.
   */
  codecPreference?: string[];
}

export interface IncomingCallHandle {
  caller: CallerInfo;
  accept(): Promise<void>;
  reject(statusCode?: number): void;
  readonly remoteTag: string;
}

export interface ActiveSessionInfo {
  /** Back-compat: same value as codecName. */
  codec: SdpCodecName;
  codecName: SdpCodecName;
  payloadType: number;
  telephoneEventPt: number | null;
  /** PCM sample rate of decoded/encoded audio (8000 G.711, 16000 G.722, 48000 Opus). */
  sampleRate: number;
  /** RTP timestamp clock rate in Hz. */
  rtpClockRate: number;
  /** Wire channel count negotiated for this session. */
  channels: number;
  localRtpPort: number;
  remoteRtpAddress: string;
  remoteRtpPort: number;
}

const DEFAULT_LOGGER: SipLogger = {
  info: (msg, ...a) => console.log(msg, ...a),
  warn: (msg, ...a) => console.warn(msg, ...a),
  error: (msg, ...a) => console.error(msg, ...a),
  debug: (msg, ...a) => console.log(msg, ...a),
};

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function escapeQuoted(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function reasonPhrase(statusCode: number): string {
  switch (statusCode) {
    case 100: return 'Trying';
    case 180: return 'Ringing';
    case 183: return 'Session Progress';
    case 200: return 'OK';
    case 400: return 'Bad Request';
    case 401: return 'Unauthorized';
    case 403: return 'Forbidden';
    case 404: return 'Not Found';
    case 407: return 'Proxy Authentication Required';
    case 480: return 'Temporarily Unavailable';
    case 481: return 'Call/Transaction Does Not Exist';
    case 486: return 'Busy Here';
    case 487: return 'Request Terminated';
    case 488: return 'Not Acceptable Here';
    case 500: return 'Server Internal Error';
    case 501: return 'Not Implemented';
    case 503: return 'Service Unavailable';
    case 603: return 'Decline';
    default: return 'Status';
  }
}

function formatHostPort(host: string, port: number): string {
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${h}:${port}`;
}

interface ParsedHostPort {
  host: string;
  port: number | null;
}

function parseHostPortValue(value: string): ParsedHostPort | null {
  let v = value.trim();
  if (!v) return null;
  const scheme = /^sips?:(?:\/\/)?/i.exec(v);
  if (scheme) v = v.slice(scheme[0].length);
  // Strip any userinfo.
  const at = v.lastIndexOf('@');
  if (at >= 0) v = v.slice(at + 1);
  // Cut parameters / path.
  const cut = v.search(/[;/?\s]/);
  if (cut >= 0) v = v.slice(0, cut);
  if (!v) return null;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end >= 0) {
      const host = v.slice(1, end);
      const rest = v.slice(end + 1);
      const port = rest.startsWith(':') ? parseInt(rest.slice(1), 10) : NaN;
      return { host, port: Number.isFinite(port) ? port : null };
    }
  }
  const lastColon = v.lastIndexOf(':');
  if (lastColon > 0) {
    const port = parseInt(v.slice(lastColon + 1), 10);
    if (Number.isFinite(port)) return { host: v.slice(0, lastColon), port };
  }
  return { host: v, port: null };
}

interface ExtractedUri {
  /** SIP URI without parameters, e.g. sip:+1555@host (scheme preserved). */
  uri: string;
  user: string | null;
  host: string;
  port: number | null;
  displayName: string | null;
}

function extractUri(headerValue: string | null | undefined): ExtractedUri | null {
  if (!headerValue) return null;
  let displayName: string | null = null;
  const quoted = /^\s*"((?:\\.|[^"\\])*)"\s*</.exec(headerValue);
  if (quoted) displayName = quoted[1].replace(/\\(.)/g, '$1');
  else {
    const bare = /^\s*([^<>\s][^<>]*?)\s*</.exec(headerValue);
    if (bare && !/^sips?:/i.test(bare[1].trim())) displayName = bare[1].trim();
  }
  let inside: string | null = null;
  const angle = /<([^>]*)>/.exec(headerValue);
  if (angle) inside = angle[1].trim();
  else {
    const tok = /(sips?:[^\s;,>]+)/i.exec(headerValue);
    if (tok) inside = tok[1].trim();
  }
  if (!inside) return null;
  const uri = inside.split(';')[0];
  const withoutScheme = uri.replace(/^sips?:(?:\/\/)?/i, '');
  const at = withoutScheme.lastIndexOf('@');
  let user: string | null = null;
  let hostPortPart = withoutScheme;
  if (at >= 0) {
    user = withoutScheme.slice(0, at).split(':')[0];
    hostPortPart = withoutScheme.slice(at + 1);
  }
  const hp = parseHostPortValue(hostPortPart);
  if (!hp) return null;
  return { uri, user: user && user.length > 0 ? user : null, host: hp.host, port: hp.port, displayName };
}

function headerWithTag(value: string, tag: string): string {
  if (parseTag(value)) return value;
  return `${value};tag=${tag}`;
}

/** 10/8, 172.16/12, 192.168/16, 127/8 (plus IPv6 loopback/ULA/link-local). */
function isPrivateOrLoopbackAddress(addr: string): boolean {
  const a = addr.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (a === '::1' || a === 'localhost') return true;
  if (a.startsWith('fe80:') || a.startsWith('fc') && a.includes(':') || a.startsWith('fd') && a.includes(':')) return true;
  const parts = a.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (!nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  const [o1, o2] = nums as number[];
  if (o1 === 10 || o1 === 127) return true;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
  if (o1 === 192 && o2 === 168) return true;
  return false;
}

interface PendingTransaction {
  key: string;
  resolve: (msg: SipMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

type CallStateName = 'ringing' | 'accepting' | 'accepted' | 'active' | 'ended';

interface CallContext {
  state: CallStateName;
  caller: CallerInfo;
  handle: IncomingCallHandle;
  callId: string;
  localTag: string;
  remoteTag: string;
  inviteMsg: SipMessage;
  inviteCSeqNum: number;
  inviteRemote: { address: string; port: number } | null;
  remoteTargetUri: string | null;
  recordRoute: string[];
  inviteFrom: string;
  inviteTo: string;
  lastProvisionalRaw: string | null;
  lastOkRaw: string | null;
  retransmitTimer: NodeJS.Timeout | null;
  retransmitCount: number;
  // Media (set on accept)
  codec: SdpCodecName;
  codecName: SdpCodecName;
  sampleRate: number;
  rtpClockRate: number;
  channels: number;
  /** RTP timestamp increment per 20ms outgoing frame (clockRate * 0.02). */
  frameTsIncrement: number;
  payloadType: number;
  telephoneEventPt: number | null;
  localRtpPort: number;
  remoteRtpAddress: string | null;
  remoteRtpPort: number | null;
  rtpSocket: dgram.Socket | null;
  rtcpSocket: dgram.Socket | null;
  rtcpCount: number;
  learnedRemote: { address: string; port: number } | null;
  rtpSeq: number;
  rtpTimestamp: number;
  ssrc: number;
  localCSeq: number;
  endedEmitted: boolean;
  cleaned: boolean;
  hangupPromise: Promise<void> | null;
  lastDtmfEnd: { code: number; timestamp: number; at: number } | null;
}

const DTMF_CHARS = '0123456789*#ABCD';

export class SipUa extends EventEmitter {
  private readonly opts: SipUaOptions;
  private readonly log: SipLogger;
  private readonly userAgent: string;

  private started = false;
  private transportReady = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  private udpSocket: dgram.Socket | null = null;
  private streamSocket: net.Socket | null = null;
  private streamConnected = false;
  private streamBuffer: Buffer = Buffer.alloc(0);
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1000;

  private registered = false;
  private desiredRegister = false;
  private registerPromise: Promise<void> | null = null;
  private registerBackoffMs = 5000;
  private refreshTimer: NodeJS.Timeout | null = null;
  private optionsTimer: NodeJS.Timeout | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private readonly nonceCounts = new Map<string, number>();
  private retryTimer: NodeJS.Timeout | null = null;
  private registerCSeq = 0;
  private standaloneCSeq = 0;
  private authCache: { challenge: DigestChallenge; proxy: boolean } | null = null;
  private learnedPublic: { host: string; port: number } | null = null;

  private busy = false;
  private call: CallContext | null = null;
  private lastBye: { key: string; raw: string } | null = null;

  private readonly transactions = new Map<string, PendingTransaction>();

  constructor(opts: SipUaOptions) {
    super();
    this.opts = opts;
    this.log = opts.log ?? DEFAULT_LOGGER;
    this.userAgent = opts.userAgent ?? 'discord-sip-bridge/0.1.0';
  }

  // ---------------------------------------------------------------- logging
  private safeLog(level: 'info' | 'warn' | 'error' | 'debug', msg: string, ...a: unknown[]): void {
    try {
      this.log[level](msg, ...a);
    } catch {
      /* logger must never break the UA */
    }
  }

  private keepAliveIntervalSeconds(): number {
    const v = this.opts.keepAliveIntervalSeconds;
    return v === undefined ? 30 : v;
  }

  private optionsIntervalMs(): number {
    const s = this.keepAliveIntervalSeconds();
    return Number.isFinite(s) && s > 0 ? Math.max(5000, s * 1000) : 60000;
  }

  // ------------------------------------------------------------ addressing
  private domain(): string {
    return this.opts.domain && this.opts.domain.length > 0 ? this.opts.domain : this.opts.host;
  }

  private authUsername(): string {
    return this.opts.authUsername && this.opts.authUsername.length > 0
      ? this.opts.authUsername
      : this.opts.username;
  }

  private registrarEndpoint(): { host: string; port: number } {
    if (this.opts.outboundProxy && this.opts.outboundProxy.trim().length > 0) {
      const parsed = parseHostPortValue(this.opts.outboundProxy);
      if (parsed) {
        return { host: parsed.host, port: parsed.port ?? this.opts.port };
      }
    }
    return { host: this.opts.host, port: this.opts.port };
  }

  private rawBoundAddress(): { address: string; port: number } {
    if (this.udpSocket) {
      try {
        const addr = this.udpSocket.address();
        if (addr && typeof addr === 'object') return { address: addr.address, port: addr.port };
      } catch {
        /* not bound yet */
      }
    }
    if (this.streamSocket) {
      const address = this.streamSocket.localAddress;
      const port = this.streamSocket.localPort;
      if (port !== undefined) return { address: address ?? '127.0.0.1', port };
    }
    const pub = this.opts.publicAddress ? parseHostPortValue(this.opts.publicAddress) : null;
    return {
      address: pub ? pub.host : '127.0.0.1',
      port: this.opts.localPort || 0,
    };
  }

  boundAddress(): { address: string; port: number } {
    return this.rawBoundAddress();
  }

  private effectiveContactHost(): string {
    if (this.learnedPublic) return this.learnedPublic.host;
    if (this.opts.publicAddress) {
      const parsed = parseHostPortValue(this.opts.publicAddress);
      if (parsed) return parsed.host;
    }
    const raw = this.rawBoundAddress();
    if (raw.address && raw.address !== '0.0.0.0' && raw.address !== '::') return raw.address;
    return '127.0.0.1';
  }

  private effectiveContactPort(): number {
    if (this.learnedPublic) return this.learnedPublic.port;
    if (this.opts.publicAddress) {
      const parsed = parseHostPortValue(this.opts.publicAddress);
      if (parsed && parsed.port !== null) return parsed.port;
    }
    return this.rawBoundAddress().port;
  }

  private contactValue(): string {
    const hostPort = formatHostPort(this.effectiveContactHost(), this.effectiveContactPort());
    return `<sip:${this.opts.username}@${hostPort};transport=${this.opts.transport}>`;
  }

  private makeVia(): string {
    const token = this.opts.transport.toUpperCase();
    const hostPort = formatHostPort(this.effectiveContactHost(), this.effectiveContactPort());
    return `SIP/2.0/${token} ${hostPort};branch=z9hG4bK-${randomHex(8)};rport`;
  }

  private fromValue(tag: string): string {
    const name = this.opts.displayName && this.opts.displayName.length > 0
      ? this.opts.displayName
      : this.opts.username;
    return `"${escapeQuoted(name)}" <sip:${this.opts.username}@${this.domain()}>;tag=${tag}`;
  }

  private toValue(): string {
    return `<sip:${this.opts.username}@${this.domain()}>`;
  }

  private learnFromVia(msg: SipMessage): void {
    const vias = getHeaders(msg, 'via');
    if (vias.length === 0) return;
    const first = vias[0];
    const received = /;\s*received\s*=\s*([^;\s]+)/i.exec(first);
    const rport = /;\s*rport\s*=\s*(\d+)/i.exec(first);
    if (!received && !rport) return;
    const host = received
      ? received[1].replace(/^\[|\]$/g, '')
      : this.learnedPublic?.host ?? this.effectiveContactHost();
    const port = rport ? parseInt(rport[1], 10) : this.effectiveContactPort();
    if (host && Number.isFinite(port) && port > 0) {
      this.learnedPublic = { host, port };
    }
  }

  // -------------------------------------------------------------- lifecycle
  async start(): Promise<void> {
    if (this.started) return;
    this.stopPromise = null;
    this.stopping = false;
    this.started = true;
    this.desiredRegister = true;
    this.lastBye = null;
    try {
      await this.ensureTransport();
    } catch (err) {
      this.started = false;
      throw err instanceof Error ? err : new Error(String(err));
    }
    {
      const ep = this.registrarEndpoint();
      const local = this.rawBoundAddress();
      this.safeLog(
        'info',
        `[sip] transport ready (${this.opts.transport.toUpperCase()}) local ${local.address}:${local.port} -> registrar ${ep.host}:${ep.port} as sip:${this.opts.username}@${this.domain()}`,
      );
    }
    // Kick off registration without blocking start() on the round-trip:
    // listeners attached before/around start() still observe the events.
    void this.register().catch((err: unknown) => {
      this.safeLog('warn', `[sip] register() failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (!this.started && !this.transportReady && !this.udpSocket && !this.streamSocket) {
      this.clearAllTimers();
      return;
    }
    this.stopPromise = (async () => {
      this.stopping = true;
      this.desiredRegister = false;
      this.started = false;
      this.clearRefreshTimer();
      this.clearOptionsTimer();
      this.clearRetryTimer();
      this.clearReconnectTimer();
      // Settle any in-flight register attempt promptly.
      this.rejectAllTransactions(new Error('SIP UA stopping'));
      if (this.registerPromise) {
        try { await this.registerPromise; } catch { /* ignored */ }
      }
      // Best-effort unregister (Expires: 0) while transport is still up.
      if (this.transportReady) {
        try {
          await this.performRegister(0, 1500);
        } catch {
          this.safeLog('debug', '[sip] unregister on stop failed (ignored)');
        }
      }
      this.registered = false;
      this.emit('unregistered');
      if (this.call) this.cleanupCall(this.call, undefined);
      this.rejectAllTransactions(new Error('SIP UA stopped'));
      this.transportReady = false;
      this.streamConnected = false;
      if (this.udpSocket) {
        try { this.udpSocket.close(); } catch { /* already closed */ }
        this.udpSocket = null;
      }
      if (this.streamSocket) {
        try { this.streamSocket.destroy(); } catch { /* ignored */ }
        this.streamSocket = null;
      }
      this.streamBuffer = Buffer.alloc(0);
      this.clearAllTimers();
      this.stopping = false;
    })();
    return this.stopPromise;
  }

  isRegistered(): boolean {
    return this.registered;
  }

  setBusy(b: boolean): void {
    this.busy = b;
  }

  // ------------------------------------------------------------ transport
  private async ensureTransport(): Promise<void> {
    if (this.transportReady) return;
    if (this.opts.transport === 'udp') {
      await this.bindUdp();
    } else {
      await this.connectStream();
    }
    this.transportReady = true;
  }

  private bindUdp(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      this.udpSocket = socket;
      socket.on('message', (data: Buffer, rinfo: dgram.RemoteInfo) => {
        this.handleRawMessage(data, { address: rinfo.address, port: rinfo.port });
      });
      socket.on('error', (err: Error) => {
        this.safeLog('error', `[sip] udp socket error: ${err.message}`);
      });
      const onError = (err: Error): void => {
        socket.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        socket.off('error', onError);
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      try {
        socket.bind(this.opts.localPort || 0, '0.0.0.0');
      } catch (err) {
        socket.off('error', onError);
        socket.off('listening', onListening);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private connectStream(): Promise<void> {
    if (this.streamSocket && this.streamConnected) return Promise.resolve();
    const endpoint = this.registrarEndpoint();
    const connectOpts: net.NetConnectOpts = {
      host: endpoint.host,
      port: endpoint.port,
    };
    if (this.opts.localPort && this.opts.localPort > 0) connectOpts.localPort = this.opts.localPort;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const socket: net.Socket = this.opts.transport === 'tls'
        ? tls.connect({ ...connectOpts, servername: endpoint.host })
        : net.connect(connectOpts);
      this.streamSocket = socket;

      socket.on('data', (chunk: Buffer) => {
        this.streamBuffer = Buffer.concat([this.streamBuffer, chunk]);
        try {
          this.processStreamBuffer();
        } catch (err) {
          this.safeLog('warn', `[sip] stream framing error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
      const onConnect = (): void => {
        this.streamConnected = true;
        this.reconnectDelayMs = 1000;
        this.startKeepAliveTimer();
        if (!settled) { settled = true; resolve(); }
      };
      socket.once('connect', onConnect);
      if (this.opts.transport === 'tls') {
        // TLSSocket signals handshake completion with secureConnect (and
        // may also emit connect); resolving twice is guarded by `settled`
        // and startKeepAliveTimer() clears any prior timer.
        (socket as tls.TLSSocket).once('secureConnect', onConnect);
      }
      socket.on('error', (err: Error) => {
        this.safeLog('error', `[sip] stream socket error: ${err.message}`);
        if (!settled) { settled = true; reject(err); }
      });
      socket.on('close', () => {
        const wasConnected = this.streamConnected;
        this.streamConnected = false;
        if (this.streamSocket === socket) this.streamSocket = null;
        this.streamBuffer = Buffer.alloc(0);
        this.transportReady = false;
        this.clearKeepAliveTimer();
        // Transport loss invalidates any registration; the reconnect path
        // re-registers when the socket is re-established.
        this.registered = false;
        this.clearRefreshTimer();
        this.clearOptionsTimer();
        this.rejectAllTransactions(new Error('SIP transport closed'));
        if (!settled) { settled = true; reject(new Error('SIP transport closed')); }
        if (this.started && !this.stopping) {
          this.safeLog('warn', '[sip] stream closed, will reconnect');
          this.scheduleStreamReconnect();
          void wasConnected;
        }
      });
    });
  }

  private scheduleStreamReconnect(): void {
    this.clearReconnectTimer();
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 15000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.started || this.stopping) return;
      void (async () => {
        try {
          await this.ensureTransport();
          this.reconnectDelayMs = 1000;
          if (this.desiredRegister && !this.registered) {
            void this.register().catch(() => undefined);
          }
        } catch (err) {
          this.safeLog('warn', `[sip] stream reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
          if (this.started && !this.stopping) this.scheduleStreamReconnect();
        }
      })();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private static readonly STREAM_BUFFER_CAP = 64 * 1024;

  private writeCrlf(): void {
    const socket = this.streamSocket;
    if (!socket || socket.destroyed || !socket.writable) return;
    try {
      socket.write('\r\n', 'utf8', (err) => {
        if (err) this.safeLog('debug', `[sip] CRLF keepalive write failed: ${err.message}`);
      });
    } catch (err) {
      this.safeLog('debug', `[sip] CRLF keepalive write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private startKeepAliveTimer(): void {
    this.clearKeepAliveTimer();
    if (this.opts.transport === 'udp') return;
    const sec = this.keepAliveIntervalSeconds();
    if (!Number.isFinite(sec) || sec <= 0) return;
    this.keepAliveTimer = setInterval(() => {
      if (!this.streamConnected || this.stopping) return;
      this.writeCrlf();
    }, Math.floor(sec * 1000));
    this.keepAliveTimer.unref?.();
  }

  private clearKeepAliveTimer(): void {
    if (this.keepAliveTimer) { clearInterval(this.keepAliveTimer); this.keepAliveTimer = null; }
  }

  private checkStreamBufferOverflow(): boolean {
    if (this.streamBuffer.length <= SipUa.STREAM_BUFFER_CAP) return false;
    this.safeLog(
      'warn',
      `[sip] stream buffer overflow: ${this.streamBuffer.length} bytes exceeds ${SipUa.STREAM_BUFFER_CAP} byte cap, destroying stream socket`,
    );
    this.streamBuffer = Buffer.alloc(0);
    try { this.streamSocket?.destroy(); } catch { /* ignore */ }
    return true;
  }

  private processStreamBuffer(): void {
    for (;;) {
      const buf = this.streamBuffer;
      if (buf.length === 0) return;

      // RFC 5626 CRLF keepalives at frame boundaries: strip leading CRLF(s).
      // A partial CRLF (single '\r', or '\r\n\r' which may be half of a
      // double-CRLF split across TCP chunks) waits for more bytes.
      if (buf.length === 1 && buf[0] === 13) return;
      if (buf.length === 3 && buf[0] === 13 && buf[1] === 10 && buf[2] === 13) return;
      if (buf.length >= 4 && buf[0] === 13 && buf[1] === 10 && buf[2] === 13 && buf[3] === 10) {
        // Double CRLF = keepalive response from the peer: reply once.
        this.streamBuffer = Buffer.from(buf.subarray(4));
        this.writeCrlf();
        continue;
      }
      if (buf.length >= 2 && buf[0] === 13 && buf[1] === 10) {
        this.streamBuffer = Buffer.from(buf.subarray(2));
        continue;
      }
      if (buf[0] === 10) {
        this.streamBuffer = Buffer.from(buf.subarray(1));
        continue;
      }

      const sep = findHeaderSeparator(buf);
      if (!sep) {
        this.checkStreamBufferOverflow();
        return;
      }
      const headerBytes = buf.subarray(0, sep.index);
      const headerText = headerBytes.toString('utf8');
      const parsedHead = parseSipMessage(headerText);
      const clRaw = getHeader(parsedHead, 'content-length');
      let contentLength = clRaw !== null ? parseInt(clRaw, 10) : 0;
      if (!Number.isFinite(contentLength) || contentLength < 0) contentLength = 0;
      const total = sep.index + sep.length + contentLength;
      if (buf.length < total) {
        this.checkStreamBufferOverflow();
        return;
      }
      const frame = buf.subarray(0, total).toString('utf8');
      this.streamBuffer = Buffer.from(buf.subarray(total));
      // Empty frames (only separators) must never reach handleRawMessage.
      if (frame.trim().length > 0) this.handleRawMessage(frame, null);
      if (this.streamBuffer.length === 0) return;
    }
  }

  private sendRaw(raw: string, dest?: { host: string; port: number }): void {
    try {
      if (this.opts.transport === 'udp') {
        if (!this.udpSocket) {
          this.safeLog('warn', '[sip] udp socket not available, dropping message');
          return;
        }
        const endpoint = dest ?? this.registrarEndpoint();
        this.udpSocket.send(raw, endpoint.port, endpoint.host, (err) => {
          if (err) this.safeLog('warn', `[sip] udp send failed: ${err.message}`);
        });
        return;
      }
      const socket = this.streamSocket;
      if (!socket || socket.destroyed || !socket.writable) {
        this.safeLog('warn', '[sip] stream not connected, dropping message');
        return;
      }
      socket.write(raw, 'utf8', (err) => {
        if (err) this.safeLog('warn', `[sip] stream write failed: ${err.message}`);
      });
    } catch (err) {
      this.safeLog('warn', `[sip] send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sendToRemote(raw: string, remote: { address: string; port: number } | null): void {
    if (this.opts.transport === 'udp' && remote) {
      this.sendRaw(raw, { host: remote.address, port: remote.port });
    } else {
      this.sendRaw(raw);
    }
  }

  private rejectAllTransactions(err: Error): void {
    if (this.transactions.size === 0) return;
    const pending = [...this.transactions.values()];
    this.transactions.clear();
    for (const tx of pending) {
      if (tx.timer) clearTimeout(tx.timer);
      try { tx.reject(err); } catch { /* ignore */ }
    }
  }

  private sendRequestTransaction(
    raw: string,
    callId: string,
    cseq: number,
    method: string,
    opts?: { dest?: { host: string; port: number }; timeoutMs?: number },
  ): Promise<SipMessage> {
    const timeoutMs = opts?.timeoutMs ?? 8000;
    const key = `${callId}:${cseq}:${method.toUpperCase()}`;
    return new Promise<SipMessage>((resolve, reject) => {
      const tx: PendingTransaction = {
        key,
        resolve,
        reject,
        timer: null,
      };
      tx.timer = setTimeout(() => {
        if (this.transactions.get(key) === tx) this.transactions.delete(key);
        const ep = opts?.dest ?? this.registrarEndpoint();
        reject(
          new Error(
            `SIP ${method} timed out after ${timeoutMs}ms (no response from ${ep.host}:${ep.port}/${this.opts.transport})`,
          ),
        );
      }, timeoutMs);
      tx.timer.unref?.();
      this.transactions.set(key, tx);
      this.sendRaw(raw, opts?.dest);
    });
  }

  // ------------------------------------------------------------ REGISTER
  async register(): Promise<void> {
    if (this.registerPromise) return this.registerPromise;
    this.desiredRegister = true;
    this.clearRetryTimer();
    let promise!: Promise<void>;
    promise = (async (): Promise<void> => {
      try {
        if (!this.started) {
          this.started = true;
          await this.ensureTransport();
        } else {
          await this.ensureTransport();
        }
        if (!this.desiredRegister) return;
        const result = await this.performRegister(this.opts.registerInterval, 8000);
        if (!this.desiredRegister) return;
        if (result && result.status === 200) {
          this.registered = true;
          this.registerBackoffMs = 5000;
          this.scheduleRefresh(result.response);
          this.startOptionsTimer();
          this.safeLog('info', '[sip] registered');
          this.emit('registered');
        } else {
          this.registered = false;
          this.clearRefreshTimer();
          this.clearOptionsTimer();
          const status = result ? result.status : 'no response';
          const reason = result && result.response.reasonPhrase && result.response.reasonPhrase.trim().length > 0
            ? result.response.reasonPhrase.trim()
            : (typeof status === 'number' ? reasonPhrase(status) : 'no response');
          const err = new Error(
            typeof status === 'number'
              ? `SIP registration failed: ${status} ${reason}`
              : `SIP registration failed: ${status}`,
          );
          this.safeLog('warn', `[sip] ${err.message}`);
          this.emit('register-failed', err);
          this.scheduleRegisterRetry();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (this.desiredRegister && this.started) {
          this.registered = false;
          this.clearRefreshTimer();
          this.clearOptionsTimer();
          this.safeLog('warn', `[sip] register failed: ${error.message}`);
          this.emit('register-failed', error);
          this.scheduleRegisterRetry();
        }
      } finally {
        if (this.registerPromise === promise) this.registerPromise = null;
      }
    })();
    this.registerPromise = promise;
    return promise;
  }

  async unregister(): Promise<void> {
    this.desiredRegister = false;
    this.clearRetryTimer();
    this.clearRefreshTimer();
    this.clearOptionsTimer();
    if (this.registerPromise) {
      try { await this.registerPromise; } catch { /* ignored */ }
    }
    if (this.transportReady) {
      try {
        await this.performRegister(0, 3000);
      } catch (err) {
        this.safeLog('debug', `[sip] unregister failed (best effort): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.registered = false;
    this.emit('unregistered');
  }

  private makeAuthorization(
    challenge: DigestChallenge,
    headerName: 'authorization' | 'proxy-authorization',
    method: string,
    uri: string,
  ): { name: string; value: string } {
    const qop = selectQop(challenge.qop);
    const cnonce = qop ? randomHex(8) : undefined;
    // RFC 7616 §3.4.2: nc increments for each request reusing the same
    // nonce value; a fresh nonce starts again at 00000001.
    let nc: string | undefined;
    if (qop) {
      const count = (this.nonceCounts.get(challenge.nonce) ?? 0) + 1;
      this.nonceCounts.set(challenge.nonce, count);
      nc = String(count).padStart(8, '0');
    }
    const response = computeResponse({
      username: this.authUsername(),
      password: this.opts.password,
      realm: challenge.realm,
      nonce: challenge.nonce,
      method,
      uri,
      qop,
      nc,
      cnonce,
      algorithm: challenge.algorithm ?? 'MD5',
    });
    const value = buildAuthorizationHeader({
      username: this.authUsername(),
      realm: challenge.realm,
      nonce: challenge.nonce,
      uri,
      response,
      qop,
      nc,
      cnonce,
      opaque: challenge.opaque,
      algorithm: challenge.algorithm,
    });
    return { name: headerName, value };
  }

  private async performRegister(
    expiresSec: number,
    timeoutMs: number,
    initialAuth?: { name: string; value: string } | null,
  ): Promise<{ status: number; response: SipMessage } | null> {
    const domain = this.domain();
    const uri = `sip:${domain}`;
    const callId = `${randomHex(12)}@${this.effectiveContactHost()}`;
    const fromTag = randomHex(6);

    const build = (auth: { name: string; value: string } | null): { raw: string; cseq: number } => {
      const cseq = ++this.registerCSeq;
      const headers: Record<string, string | string[]> = {
        Via: this.makeVia(),
        From: this.fromValue(fromTag),
        To: this.toValue(),
        'Call-ID': callId,
        CSeq: `${cseq} REGISTER`,
        Contact: this.contactValue(),
        Expires: String(expiresSec),
        'Max-Forwards': '70',
        'User-Agent': this.userAgent,
      };
      if (auth) headers[auth.name === 'proxy-authorization' ? 'Proxy-Authorization' : 'Authorization'] = auth.value;
      const raw = buildSipMessage({ firstLine: `REGISTER ${uri} SIP/2.0`, headers });
      return { raw, cseq };
    };

    let attempt = build(initialAuth ?? null);
    let response = await this.sendRequestTransaction(attempt.raw, callId, attempt.cseq, 'REGISTER', { timeoutMs });

    const challengeFrom = (resp: SipMessage): { challenge: DigestChallenge; proxy: boolean } | null => {
      const proxy = resp.statusCode === 407;
      const headerName = proxy ? 'proxy-authenticate' : 'www-authenticate';
      const candidates = getHeaders(resp, headerName);
      const digestValue = candidates.find((v) => /digest/i.test(v)) ?? candidates[0] ?? null;
      const challenge = digestValue ? parseDigestChallenge(digestValue) : null;
      return challenge ? { challenge, proxy } : null;
    };

    const attemptWithChallenge = async (resp: SipMessage): Promise<SipMessage | null> => {
      const parsed = challengeFrom(resp);
      if (!parsed) return null;
      this.authCache = { challenge: parsed.challenge, proxy: parsed.proxy };
      const auth = this.makeAuthorization(
        parsed.challenge,
        parsed.proxy ? 'proxy-authorization' : 'authorization',
        'REGISTER',
        uri,
      );
      attempt = build(auth);
      return this.sendRequestTransaction(attempt.raw, callId, attempt.cseq, 'REGISTER', { timeoutMs });
    };

    if (response.statusCode === 401 || response.statusCode === 407) {
      const authed = await attemptWithChallenge(response);
      if (authed) response = authed;
    }
    // Stale nonce (RFC 7616 §3.4.3 / RFC 2617 stale=true): retry exactly
    // once with the fresh nonce carried by this new 401/407 challenge.
    if (response.statusCode === 401 || response.statusCode === 407) {
      const parsed = challengeFrom(response);
      if (parsed?.challenge.stale) {
        const authed = await attemptWithChallenge(response);
        if (authed) response = authed;
      }
    }
    return response.statusCode !== null ? { status: response.statusCode, response } : null;
  }

  private scheduleRefresh(response: SipMessage): void {
    this.clearRefreshTimer();
    let expiresSec: number | null = null;
    const expHeader = getHeader(response, 'expires');
    if (expHeader !== null) {
      const n = parseInt(expHeader, 10);
      if (Number.isFinite(n)) expiresSec = n;
    }
    if (expiresSec === null) {
      const contact = getHeader(response, 'contact');
      if (contact) {
        const m = /;\s*expires\s*=\s*(\d+)/i.exec(contact);
        if (m) expiresSec = parseInt(m[1], 10);
      }
    }
    const configured = this.opts.registerInterval;
    let effective: number | null = null;
    if (expiresSec !== null && expiresSec > 0 && configured > 0) effective = Math.min(expiresSec, configured);
    else if (expiresSec !== null && expiresSec > 0) effective = expiresSec;
    else if (configured > 0) effective = configured;
    if (effective === null || effective <= 0) return;
    const delayMs = Math.max(250, Math.floor(effective * 1000 * 0.75));
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.started && this.desiredRegister) {
        void this.register().catch(() => undefined);
      }
    }, delayMs);
    this.refreshTimer.unref?.();
  }

  private startOptionsTimer(): void {
    if (this.optionsTimer) return;
    this.optionsTimer = setInterval(() => {
      if (!this.started || !this.registered) return;
      void this.sendOptionsKeepalive().catch(() => undefined);
    }, this.optionsIntervalMs());
    this.optionsTimer.unref?.();
  }

  private async sendOptionsKeepalive(): Promise<void> {
    const domain = this.domain();
    const uri = `sip:${domain}`;
    const callId = `${randomHex(12)}@${this.effectiveContactHost()}`;
    const cseq = ++this.standaloneCSeq;
    const headers: Record<string, string | string[]> = {
      Via: this.makeVia(),
      From: this.fromValue(randomHex(6)),
      To: this.toValue(),
      'Call-ID': callId,
      CSeq: `${cseq} OPTIONS`,
      Contact: this.contactValue(),
      'Max-Forwards': '70',
      'User-Agent': this.userAgent,
    };
    const raw = buildSipMessage({ firstLine: `OPTIONS ${uri} SIP/2.0`, headers });
    try {
      await this.sendRequestTransaction(raw, callId, cseq, 'OPTIONS', { timeoutMs: 5000 });
    } catch (err) {
      this.safeLog('debug', `[sip] OPTIONS keepalive failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private scheduleRegisterRetry(): void {
    if (!this.started || !this.desiredRegister) return;
    this.clearRetryTimer();
    const delay = this.registerBackoffMs;
    this.registerBackoffMs = Math.min(this.registerBackoffMs * 2, 60000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.started && this.desiredRegister) {
        void this.register().catch(() => undefined);
      }
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
  }

  private clearOptionsTimer(): void {
    if (this.optionsTimer) { clearInterval(this.optionsTimer); this.optionsTimer = null; }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private clearAllTimers(): void {
    this.clearRefreshTimer();
    this.clearOptionsTimer();
    this.clearRetryTimer();
    this.clearReconnectTimer();
    this.clearKeepAliveTimer();
  }

  // ------------------------------------------------------- message handling
  private handleRawMessage(data: string | Buffer, remote: { address: string; port: number } | null): void {
    try {
      const msg = parseSipMessage(data);
      if (!msg.isRequest && msg.statusCode === null) {
        this.safeLog('debug', '[sip] ignoring malformed message');
        return;
      }
      if (msg.isRequest) this.handleRequest(msg, remote);
      else this.handleResponse(msg);
    } catch (err) {
      this.safeLog('warn', `[sip] failed to handle message: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleResponse(msg: SipMessage): void {
    const cseqRaw = getHeader(msg, 'cseq');
    const parsed = parseCSeq(cseqRaw);
    const callId = getHeader(msg, 'call-id');
    if (!parsed) {
      if (parsed === null && cseqRaw !== null) return;
    }
    if (parsed && parsed.method === 'REGISTER') this.learnFromVia(msg);
    if (!parsed || !callId || msg.statusCode === null) return;
    const key = `${callId}:${parsed.number}:${parsed.method}`;
    const tx = this.transactions.get(key);
    if (!tx) {
      this.safeLog('debug', `[sip] ignoring unmatched response ${msg.statusCode} for ${parsed.method}`);
      return;
    }
    if (msg.statusCode < 200) return; // provisional: keep waiting
    this.transactions.delete(key);
    if (tx.timer) clearTimeout(tx.timer);
    tx.resolve(msg);
  }

  private buildResponseRaw(
    req: SipMessage,
    statusCode: number,
    reason: string,
    extraHeaders: Record<string, string | string[]>,
    body: string | undefined,
    localTag: string | null,
  ): string {
    const from = getHeader(req, 'from') ?? '';
    let to = getHeader(req, 'to') ?? '';
    if (localTag) to = headerWithTag(to, localTag);
    const headers: Record<string, string | string[]> = {};
    const vias = getHeaders(req, 'via');
    if (vias.length > 0) headers['Via'] = vias;
    headers['From'] = from;
    headers['To'] = to;
    headers['Call-ID'] = getHeader(req, 'call-id') ?? '';
    headers['CSeq'] = getHeader(req, 'cseq') ?? '';
    for (const [k, v] of Object.entries(extraHeaders)) headers[k] = v;
    if (body !== undefined && body.length > 0 && !Object.keys(extraHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/sdp';
    }
    return buildSipMessage({
      firstLine: `SIP/2.0 ${statusCode} ${reason}`,
      headers,
      body: body ?? '',
    });
  }

  private buildResponseForCtx(
    ctx: CallContext,
    statusCode: number,
    reason: string,
    extraHeaders: Record<string, string | string[]>,
    body?: string,
  ): string {
    return this.buildResponseRaw(ctx.inviteMsg, statusCode, reason, extraHeaders, body, ctx.localTag);
  }

  private sendResponseForRequest(
    req: SipMessage,
    statusCode: number,
    reason: string,
    extraHeaders: Record<string, string | string[]>,
    body: string | undefined,
    remote: { address: string; port: number } | null,
    localTag: string | null = null,
  ): void {
    const raw = this.buildResponseRaw(req, statusCode, reason, extraHeaders, body, localTag);
    this.sendToRemote(raw, remote);
  }

  private canRespond(msg: SipMessage): boolean {
    return !!(
      getHeader(msg, 'via') &&
      getHeader(msg, 'from') &&
      getHeader(msg, 'to') &&
      getHeader(msg, 'call-id') &&
      getHeader(msg, 'cseq')
    );
  }

  private handleRequest(msg: SipMessage, remote: { address: string; port: number } | null): void {
    const method = (msg.method ?? '').toUpperCase();
    try {
      switch (method) {
        case 'OPTIONS':
          if (this.canRespond(msg)) {
            this.sendResponseForRequest(msg, 200, 'OK', {
              Contact: this.contactValue(),
              Allow: 'INVITE, ACK, CANCEL, BYE, OPTIONS',
              'User-Agent': this.userAgent,
            }, undefined, remote);
          }
          return;
        case 'ACK':
          this.handleAck(msg);
          return;
        case 'CANCEL':
          this.handleCancel(msg, remote);
          return;
        case 'BYE':
          this.handleBye(msg, remote);
          return;
        case 'INVITE':
          this.handleInvite(msg, remote);
          return;
        default:
          if (this.canRespond(msg)) {
            this.sendResponseForRequest(msg, 501, reasonPhrase(501), {}, undefined, remote);
          }
          return;
      }
    } catch (err) {
      this.safeLog('warn', `[sip] error handling ${method}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sendBusyResponse(msg: SipMessage, remote: { address: string; port: number } | null): void {
    if (!this.canRespond(msg)) return;
    this.sendResponseForRequest(msg, 486, reasonPhrase(486), {
      'User-Agent': this.userAgent,
    }, undefined, remote, randomHex(6));
  }

  private handleInvite(msg: SipMessage, remote: { address: string; port: number } | null): void {
    const callId = getHeader(msg, 'call-id');
    const from = getHeader(msg, 'from');
    const to = getHeader(msg, 'to');
    const cseqRaw = getHeader(msg, 'cseq');
    const parsedCSeq = parseCSeq(cseqRaw);
    if (!callId || !from || !to || !cseqRaw || !parsedCSeq || !getHeader(msg, 'via')) {
      this.safeLog('warn', '[sip] dropping malformed INVITE (missing required headers)');
      if (this.canRespond(msg)) {
        this.sendResponseForRequest(msg, 400, reasonPhrase(400), {}, undefined, remote);
      }
      return;
    }

    const existing = this.call;
    if (existing) {
      if (existing.callId === callId) {
        if (parsedCSeq.number === existing.inviteCSeqNum) {
          // Retransmission of the original INVITE.
          if (existing.state === 'accepted' || existing.state === 'active') {
            if (existing.lastOkRaw) this.sendToRemote(existing.lastOkRaw, remote ?? existing.inviteRemote);
          } else if (existing.state === 'ringing' || existing.state === 'accepting') {
            if (existing.lastProvisionalRaw) this.sendToRemote(existing.lastProvisionalRaw, remote ?? existing.inviteRemote);
          }
          return;
        }
        this.sendBusyResponse(msg, remote);
        return;
      }
      this.sendBusyResponse(msg, remote);
      return;
    }

    if (this.busy) {
      this.sendBusyResponse(msg, remote);
      return;
    }

    // Caller identity: PAID first, then From.
    const paid = getHeader(msg, 'p-asserted-identity');
    const paidUri = extractUri(paid);
    const fromUri = extractUri(from);
    const number = paidUri?.user ?? fromUri?.user ?? paidUri?.host ?? fromUri?.host ?? '';
    const displayName =
      paidUri?.displayName ?? fromUri?.displayName ?? (number.length > 0 ? number : '');
    const caller: CallerInfo = { number, displayName };

    const remoteTag = parseTag(from) ?? '';
    const localTag = parseTag(to) ?? randomHex(6);
    const contactUri = extractUri(getHeader(msg, 'contact'));

    const ctx: CallContext = {
      state: 'ringing',
      caller,
      handle: null as unknown as IncomingCallHandle,
      callId,
      localTag,
      remoteTag,
      inviteMsg: msg,
      inviteCSeqNum: parsedCSeq.number,
      inviteRemote: remote,
      remoteTargetUri: contactUri ? contactUri.uri : null,
      recordRoute: getHeaders(msg, 'record-route'),
      inviteFrom: from,
      inviteTo: to,
      lastProvisionalRaw: null,
      lastOkRaw: null,
      retransmitTimer: null,
      retransmitCount: 0,
      codec: 'PCMA',
      codecName: 'PCMA',
      sampleRate: 8000,
      rtpClockRate: 8000,
      channels: 1,
      frameTsIncrement: 160,
      payloadType: 8,
      telephoneEventPt: null,
      localRtpPort: 0,
      remoteRtpAddress: null,
      remoteRtpPort: null,
      rtpSocket: null,
      rtcpSocket: null,
      rtcpCount: 0,
      learnedRemote: null,
      rtpSeq: randomInt(0, 0x10000),
      rtpTimestamp: randomInt(0, 0x100000000),
      ssrc: randomInt(0, 0x100000000),
      localCSeq: parsedCSeq.number,
      endedEmitted: false,
      cleaned: false,
      hangupPromise: null,
      lastDtmfEnd: null,
    };
    ctx.handle = {
      caller,
      remoteTag,
      accept: () => this.acceptCall(ctx),
      reject: (statusCode?: number) => this.rejectCall(ctx, statusCode ?? 603),
    };
    this.call = ctx;

    // Provisional 180 while ringing.
    const provisionalHeaders: Record<string, string | string[]> = {
      Contact: this.contactValue(),
      'User-Agent': this.userAgent,
    };
    if (ctx.recordRoute.length > 0) provisionalHeaders['Record-Route'] = ctx.recordRoute;
    const raw180 = this.buildResponseForCtx(ctx, 180, reasonPhrase(180), provisionalHeaders, undefined);
    ctx.lastProvisionalRaw = raw180;
    this.sendToRemote(raw180, remote);

    this.safeLog('info', `[sip] incoming INVITE call-id=${callId} from=${number}`);
    this.emit('incoming-call', ctx.handle);
  }

  pendingCall(): IncomingCallHandle | null {
    const ctx = this.call;
    if (ctx && ctx.state === 'ringing') return ctx.handle;
    return null;
  }

  async answer(): Promise<void> {
    const ctx = this.call;
    if (ctx && ctx.state === 'ringing') await this.acceptCall(ctx);
  }

  rejectPending(statusCode?: number): void {
    const ctx = this.call;
    if (ctx && ctx.state === 'ringing') this.rejectCall(ctx, statusCode ?? 603);
  }

  private async acceptCall(ctx: CallContext): Promise<void> {
    if (ctx.state !== 'ringing') return;
    ctx.state = 'accepting';

    const sdp = parseSdp(ctx.inviteMsg.body ?? '');
    const selected = selectCodec(sdp, this.opts.codecPreference);
    if (!selected) {
      const raw = this.buildResponseForCtx(ctx, 488, reasonPhrase(488), {
        'User-Agent': this.userAgent,
      }, undefined);
      ctx.state = 'ended';
      ctx.endedEmitted = true;
      if (this.call === ctx) this.call = null;
      this.sendToRemote(raw, ctx.inviteRemote);
      this.safeLog('info', `[sip] INVITE rejected 488 (no mutually supported codec) call-id=${ctx.callId}`);
      return;
    }

    let rtpSocket: dgram.Socket;
    let rtcpSocket: dgram.Socket | null;
    let localPort: number;
    try {
      const allocated = await this.allocateRtpPair();
      rtpSocket = allocated.rtpSocket;
      rtcpSocket = allocated.rtcpSocket;
      localPort = allocated.port;
    } catch (err) {
      this.safeLog('error', `[sip] RTP allocation failed: ${err instanceof Error ? err.message : String(err)}`);
      const raw = this.buildResponseForCtx(ctx, 500, reasonPhrase(500), {
        'User-Agent': this.userAgent,
      }, undefined);
      ctx.state = 'ended';
      ctx.endedEmitted = true;
      if (this.call === ctx) this.call = null;
      this.sendToRemote(raw, ctx.inviteRemote);
      return;
    }

    // The call may have been cancelled/rejected while we were binding.
    if (this.call !== ctx || ctx.state !== 'accepting') {
      try { rtpSocket.close(); } catch { /* ignore */ }
      if (rtcpSocket) { try { rtcpSocket.close(); } catch { /* ignore */ } }
      return;
    }

    ctx.codec = selected.codec;
    ctx.codecName = selected.codecName;
    ctx.sampleRate = selected.sampleRate;
    ctx.rtpClockRate = selected.rtpClockRate;
    ctx.channels = selected.channels;
    // Outgoing frames are always 20ms; timestamp advance derives from the
    // negotiated RTP CLOCK, never payload byte length (M9 C1).
    ctx.frameTsIncrement = Math.round(selected.rtpClockRate * 0.02);
    ctx.payloadType = selected.payloadType;
    ctx.telephoneEventPt = selected.telephoneEventPt;
    ctx.localRtpPort = localPort;
    ctx.remoteRtpAddress = sdp.connectionAddress;
    ctx.remoteRtpPort = sdp.audioPort;
    if (sdp.connectionAddress && isPrivateOrLoopbackAddress(sdp.connectionAddress)) {
      this.safeLog(
        'warn',
        `[sip] remote SDP address ${sdp.connectionAddress} is private/loopback; symmetric RTP learning will be used to reach the peer`,
      );
    }
    this.safeLog(
      'info',
      `[sip] call media negotiated: codec=${selected.codecName} pt=${selected.payloadType} proto=${sdp.audioProto ?? 'RTP/AVP'} sampleRate=${selected.sampleRate} clock=${selected.rtpClockRate} channels=${selected.channels} remote=${sdp.connectionAddress ?? '?'}:${sdp.audioPort ?? '?'} localRtp:${localPort}`,
    );
    if (sdp.audioProto && /SAVP/i.test(sdp.audioProto)) {
      this.safeLog(
        'warn',
        '[sip] provider offered SRTP (RTP/SAVP): encrypted media is NOT supported yet — caller audio will be unintelligible despite arriving. Plain-RTP accounts/providers work; see docs/MILESTONES.md.',
      );
    }
    ctx.rtpSocket = rtpSocket;
    ctx.rtcpSocket = rtcpSocket;
    this.attachRtpSocket(ctx, rtpSocket);
    if (rtcpSocket) this.attachRtcpSocket(ctx, rtcpSocket);

    const rtpHost = this.effectiveContactHost();
    // Advertised-port override: a "host:port" publicAddress advertises
    // that port in the SDP m= line; the bound RTP socket/port is unchanged
    // (session().localRtpPort still reports the bound port).
    const pubParsed = this.opts.publicAddress ? parseHostPortValue(this.opts.publicAddress) : null;
    const advertisedPort = pubParsed && pubParsed.port !== null ? pubParsed.port : localPort;
    const answerSdp = buildSdpAnswerForCodec({
      localAddress: rtpHost,
      localPort: advertisedPort,
      codecName: selected.codecName,
      payloadType: selected.payloadType,
      telephoneEventPt: selected.telephoneEventPt,
      channels: selected.channels,
      fmtp: selected.codecName === 'OPUS' ? (selected.fmtp ?? 'useinbandfec=1') : undefined,
    });

    const okHeaders: Record<string, string | string[]> = {
      Contact: this.contactValue(),
      'User-Agent': this.userAgent,
      'Content-Type': 'application/sdp',
    };
    if (ctx.recordRoute.length > 0) okHeaders['Record-Route'] = ctx.recordRoute;
    const raw200 = this.buildResponseForCtx(ctx, 200, 'OK', okHeaders, answerSdp);
    ctx.lastOkRaw = raw200;
    ctx.state = 'accepted';
    this.sendToRemote(raw200, ctx.inviteRemote);
    this.safeLog('info', `[sip] call answered codec=${selected.codec} rtp=${localPort} call-id=${ctx.callId}`);

    // Retransmit 200 OK every 500ms (up to 5 times) until ACK arrives.
    ctx.retransmitCount = 0;
    if (ctx.retransmitTimer) clearInterval(ctx.retransmitTimer);
    ctx.retransmitTimer = setInterval(() => {
      if (ctx.state !== 'accepted') {
        if (ctx.retransmitTimer) { clearInterval(ctx.retransmitTimer); ctx.retransmitTimer = null; }
        return;
      }
      if (ctx.retransmitCount >= 5) {
        if (ctx.retransmitTimer) { clearInterval(ctx.retransmitTimer); ctx.retransmitTimer = null; }
        return;
      }
      ctx.retransmitCount += 1;
      if (ctx.lastOkRaw) this.sendToRemote(ctx.lastOkRaw, ctx.inviteRemote);
    }, 500);
    ctx.retransmitTimer.unref?.();
  }

  private rejectCall(ctx: CallContext, statusCode: number): void {
    if (ctx.state !== 'ringing') return;
    ctx.state = 'ended';
    ctx.endedEmitted = true;
    if (this.call === ctx) this.call = null;
    const raw = this.buildResponseForCtx(ctx, statusCode, reasonPhrase(statusCode), {
      Contact: this.contactValue(),
      'User-Agent': this.userAgent,
    }, undefined);
    this.sendToRemote(raw, ctx.inviteRemote);
    this.safeLog('info', `[sip] incoming call rejected ${statusCode} call-id=${ctx.callId}`);
  }

  private handleAck(msg: SipMessage): void {
    const callId = getHeader(msg, 'call-id');
    const ctx = this.call;
    if (!ctx || !callId || ctx.callId !== callId) return;
    if (ctx.state === 'accepted') {
      ctx.state = 'active';
      if (ctx.retransmitTimer) { clearInterval(ctx.retransmitTimer); ctx.retransmitTimer = null; }
      this.safeLog('info', `[sip] call active call-id=${ctx.callId}`);
      this.emit('call-answered');
    }
  }

  private handleCancel(msg: SipMessage, remote: { address: string; port: number } | null): void {
    const callId = getHeader(msg, 'call-id');
    const ctx = this.call;
    if (ctx && callId && ctx.callId === callId && (ctx.state === 'ringing' || ctx.state === 'accepting')) {
      // Pending INVITE transaction exists: 200 to CANCEL, 487 to INVITE.
      // During 'accepting' the 200 OK has not been sent yet, so the CANCEL
      // still applies; acceptCall() re-checks state after binding RTP and
      // aborts (closing the freshly bound sockets).
      if (this.canRespond(msg)) {
        this.sendResponseForRequest(msg, 200, 'OK', { 'User-Agent': this.userAgent }, undefined, remote);
      }
      const raw487 = this.buildResponseForCtx(ctx, 487, reasonPhrase(487), {
        'User-Agent': this.userAgent,
      }, undefined);
      this.sendToRemote(raw487, ctx.inviteRemote);
      this.cleanupCall(ctx, 'cancelled');
      return;
    }
    // No pending INVITE transaction to cancel (unknown dialog, or the
    // dialog is already confirmed/answered): RFC 3261 §9.2/§12.2 -> 481,
    // and an established call is NOT torn down by a late CANCEL.
    if (this.canRespond(msg)) {
      this.sendResponseForRequest(msg, 481, reasonPhrase(481), {}, undefined, remote);
    }
  }

  private handleBye(msg: SipMessage, remote: { address: string; port: number } | null): void {
    const callId = getHeader(msg, 'call-id');
    const cseqHeader = getHeader(msg, 'cseq') ?? '';
    const key = `${callId ?? ''}|${cseqHeader}`;
    if (this.lastBye && this.lastBye.key === key && callId) {
      this.sendToRemote(this.lastBye.raw, remote);
      return;
    }
    const ctx = this.call;
    if (ctx && callId && ctx.callId === callId) {
      let raw200: string | null = null;
      if (this.canRespond(msg)) {
        raw200 = this.buildResponseRaw(msg, 200, 'OK', { 'User-Agent': this.userAgent }, undefined, null);
        this.lastBye = { key, raw: raw200 };
        this.sendToRemote(raw200, remote);
      }
      this.cleanupCall(ctx, 'remote-hangup');
      return;
    }
    if (this.canRespond(msg)) {
      const raw = this.buildResponseRaw(msg, 481, reasonPhrase(481), {}, undefined, null);
      this.lastBye = { key, raw };
      this.sendToRemote(raw, remote);
    }
  }

  // ------------------------------------------------------------------ RTP
  private async allocateRtpPair(): Promise<{ rtpSocket: dgram.Socket; rtcpSocket: dgram.Socket | null; port: number }> {
    const min = this.opts.rtpPortMin;
    const max = this.opts.rtpPortMax;
    let start = min;
    if (start % 2 !== 0) start += 1;
    for (let port = start; port + 1 <= max; port += 2) {
      const rtpSocket = dgram.createSocket({ type: 'udp4' });
      try {
        await bindUdpSocket(rtpSocket, port);
      } catch {
        try { rtpSocket.close(); } catch { /* ignore */ }
        continue;
      }
      const rtcpSocket = dgram.createSocket({ type: 'udp4' });
      try {
        await bindUdpSocket(rtcpSocket, port + 1);
        return { rtpSocket, rtcpSocket, port };
      } catch {
        try { rtcpSocket.close(); } catch { /* ignore */ }
        try { rtpSocket.close(); } catch { /* ignore */ }
        continue;
      }
    }
    throw new Error(`no RTP port available in range ${min}-${max}`);
  }

  private attachRtpSocket(ctx: CallContext, socket: dgram.Socket): void {
    socket.on('message', (pkt: Buffer, rinfo: dgram.RemoteInfo) => {
      try {
        this.handleRtpPacket(ctx, pkt, { address: rinfo.address, port: rinfo.port });
      } catch (err) {
        this.safeLog('warn', `[sip] RTP handling error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    socket.on('error', (err: Error) => {
      this.safeLog('error', `[sip] RTP socket error: ${err.message}`);
    });
  }

  private attachRtcpSocket(ctx: CallContext, socket: dgram.Socket): void {
    socket.on('message', () => {
      ctx.rtcpCount += 1; // RTCP is counted and otherwise ignored.
    });
    socket.on('error', (err: Error) => {
      this.safeLog('error', `[sip] RTCP socket error: ${err.message}`);
    });
  }

  private learnRemote(ctx: CallContext, remote: { address: string; port: number }): boolean {
    if (!ctx.learnedRemote) {
      ctx.learnedRemote = { address: remote.address, port: remote.port };
      return true;
    }
    if (ctx.learnedRemote.address === remote.address && ctx.learnedRemote.port === remote.port) return true;
    if (
      ctx.remoteRtpAddress !== null &&
      ctx.remoteRtpPort !== null &&
      remote.address === ctx.remoteRtpAddress &&
      remote.port === ctx.remoteRtpPort
    ) {
      return true;
    }
    return false;
  }

  private handleRtpPacket(ctx: CallContext, pkt: Buffer, remote: { address: string; port: number }): void {
    if (pkt.length < 12) return;
    const pt = pkt[1] & 0x7f;
    if (pt >= 72 && pt <= 76) {
      ctx.rtcpCount += 1;
      return;
    }
    if (!this.learnRemote(ctx, remote)) {
      this.safeLog('debug', '[sip] dropping RTP from unexpected source');
      return;
    }

    if (ctx.telephoneEventPt !== null && pt === ctx.telephoneEventPt) {
      this.handleTelephoneEvent(ctx, pkt);
      return;
    }

    if (pt === ctx.payloadType || pt === 0 || pt === 8) {
      if (this.opts.onRtpPacket) {
        try {
          this.opts.onRtpPacket(pkt, { address: remote.address, port: remote.port });
        } catch (err) {
          this.safeLog('warn', `[sip] onRtpPacket callback error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  private handleTelephoneEvent(ctx: CallContext, pkt: Buffer): void {
    let offset = 12;
    const b0 = pkt[0];
    const cc = b0 & 0x0f;
    offset += cc * 4;
    if ((b0 & 0x10) !== 0) {
      if (pkt.length < offset + 4) return;
      const extWords = pkt.readUInt16BE(offset + 2);
      offset += 4 + extWords * 4;
    }
    if (pkt.length < offset + 4) return;
    const eventCode = pkt[offset];
    const endBit = (pkt[offset + 1] & 0x80) !== 0;
    if (!endBit) return;
    const timestamp = pkt.readUInt32BE(4);
    const last = ctx.lastDtmfEnd;
    const now = Date.now();
    if (last && last.code === eventCode && last.timestamp === timestamp && now - last.at < 1000) {
      return;
    }
    ctx.lastDtmfEnd = { code: eventCode, timestamp, at: now };
    if (eventCode < DTMF_CHARS.length) {
      const digit = DTMF_CHARS[eventCode];
      this.safeLog('info', `[sip] DTMF received: ${digit}`);
      this.emit('dtmf', digit);
    }
  }

  private sessionCtx(): CallContext | null {
    const ctx = this.call;
    if (ctx && (ctx.state === 'accepted' || ctx.state === 'active')) return ctx;
    return null;
  }

  session(): ActiveSessionInfo | null {
    const ctx = this.sessionCtx();
    if (!ctx) return null;
    const learned = ctx.learnedRemote;
    return {
      codec: ctx.codec,
      codecName: ctx.codecName,
      payloadType: ctx.payloadType,
      telephoneEventPt: ctx.telephoneEventPt,
      sampleRate: ctx.sampleRate,
      rtpClockRate: ctx.rtpClockRate,
      channels: ctx.channels,
      localRtpPort: ctx.localRtpPort,
      remoteRtpAddress: learned ? learned.address : ctx.remoteRtpAddress ?? '',
      remoteRtpPort: learned ? learned.port : ctx.remoteRtpPort ?? 0,
    };
  }

  rtpBoundPort(): number | null {
    const ctx = this.call;
    if (ctx && (ctx.state === 'accepted' || ctx.state === 'active')) return ctx.localRtpPort;
    return null;
  }

  private sendRtpRaw(pkt: Buffer, ctx: CallContext): boolean {
    if (!ctx.rtpSocket || ctx.cleaned) return false;
    const dest = ctx.learnedRemote
      ? { address: ctx.learnedRemote.address, port: ctx.learnedRemote.port }
      : {
          address: ctx.remoteRtpAddress ?? '',
          port: ctx.remoteRtpPort ?? 0,
        };
    if (!dest.address || !dest.port) return false;
    try {
      ctx.rtpSocket.send(pkt, dest.port, dest.address, (err) => {
        if (err) this.safeLog('warn', `[sip] RTP send failed: ${err.message}`);
      });
      return true;
    } catch (err) {
      this.safeLog('warn', `[sip] RTP send failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private buildRtpHeader(ctx: CallContext, payloadType: number, seq: number, timestamp: number, marker: boolean): Buffer {
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = ((marker ? 0x80 : 0) | (payloadType & 0x7f));
    header.writeUInt16BE(seq & 0xffff, 2);
    header.writeUInt32BE(timestamp >>> 0, 4);
    header.writeUInt32BE(ctx.ssrc >>> 0, 8);
    return header;
  }

  sendEncodedFrame(payload: Buffer): void {
    const ctx = this.sessionCtx();
    if (!ctx || !payload || payload.length === 0) return;
    const header = this.buildRtpHeader(ctx, ctx.payloadType, ctx.rtpSeq, ctx.rtpTimestamp, false);
    const pkt = Buffer.concat([header, payload]);
    // Advance shared counters: seq per packet; timestamp by the negotiated
    // RTP CLOCK for a 20ms frame (160 @ 8kHz G.711/G.722, 960 @ 48kHz Opus) —
    // never by payload byte length (M9 C1; byte length ≠ duration for Opus).
    ctx.rtpSeq = (ctx.rtpSeq + 1) & 0xffff;
    ctx.rtpTimestamp = (ctx.rtpTimestamp + (ctx.frameTsIncrement || payload.length)) >>> 0;
    this.sendRtpRaw(pkt, ctx);
  }

  sendRtpPacket(pkt: Buffer): void {
    const ctx = this.sessionCtx();
    if (!ctx || !pkt || pkt.length === 0) return;
    this.sendRtpRaw(pkt, ctx);
  }

  private dtmfCodeFor(digit: string): number | null {
    if (!digit || digit.length !== 1) return null;
    const idx = DTMF_CHARS.indexOf(digit.toUpperCase());
    return idx >= 0 ? idx : null;
  }

  private buildDtmfPacket(ctx: CallContext, code: number, seq: number, timestamp: number, duration: number, end: boolean): Buffer {
    const header = this.buildRtpHeader(ctx, ctx.telephoneEventPt ?? 101, seq, timestamp, false);
    const payload = Buffer.alloc(4);
    payload[0] = code & 0x7f;
    payload[1] = (end ? 0x80 : 0) | 10; // E bit + volume 10
    payload.writeUInt16BE(duration & 0xffff, 2);
    return Buffer.concat([header, payload]);
  }

  async sendDtmf(digit: string): Promise<boolean> {
    const ctx = this.sessionCtx();
    if (!ctx || ctx.telephoneEventPt === null) return false;
    const code = this.dtmfCodeFor(digit);
    if (code === null) return false;

    const baseSeq = ctx.rtpSeq;
    const baseTs = ctx.rtpTimestamp;
    // Reserve sequence/timestamp space up-front so concurrent audio frames
    // cannot collide with the DTMF packets. Durations/advance use the audio
    // clock increment (160 @ 8kHz clocks, 960 @ 48kHz Opus) — RFC 4733
    // durations are in RTP timestamp units of the session clock.
    const tsStep = ctx.frameTsIncrement || 160;
    ctx.rtpSeq = (baseSeq + 3) & 0xffff;
    ctx.rtpTimestamp = (baseTs + tsStep) >>> 0;

    const stillValid = (): boolean => this.sessionCtx() === ctx;

    this.sendRtpRaw(this.buildDtmfPacket(ctx, code, baseSeq, baseTs, 0, false), ctx);
    await delay(20);
    if (!stillValid()) return false;
    this.sendRtpRaw(this.buildDtmfPacket(ctx, code, (baseSeq + 1) & 0xffff, baseTs, tsStep, false), ctx);
    await delay(20);
    if (!stillValid()) return false;
    this.sendRtpRaw(this.buildDtmfPacket(ctx, code, (baseSeq + 2) & 0xffff, baseTs, tsStep, true), ctx);
    return true;
  }

  // --------------------------------------------------------------- hangup
  async hangup(): Promise<void> {
    const ctx = this.call;
    if (!ctx) return;
    if (ctx.state === 'ringing') {
      this.rejectCall(ctx, 603);
      return;
    }
    if (ctx.state === 'accepting') {
      // Accept is in flight (binding RTP); treat as a plain rejection path
      // once it settles is complex, so just wait a tick via hangupPromise
      // semantics below if an accept completes.
      return;
    }
    if (ctx.state !== 'accepted' && ctx.state !== 'active') return;
    if (ctx.hangupPromise) return ctx.hangupPromise;
    const promise = (async (): Promise<void> => {
      try {
        await this.sendByeWithAuth(ctx);
      } catch (err) {
        this.safeLog('debug', `[sip] BYE failed (cleaning up anyway): ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.cleanupCall(ctx, 'local-hangup');
      }
    })();
    ctx.hangupPromise = promise;
    return promise;
  }

  private intendedByeDestination(ctx: CallContext): { host: string; port: number } {
    if (ctx.remoteTargetUri) {
      const parsed = parseHostPortValue(ctx.remoteTargetUri.replace(/^sips?:\/\//i, ''));
      if (parsed && parsed.port !== null) return { host: parsed.host, port: parsed.port };
    }
    return this.registrarEndpoint();
  }

  private async sendByeWithAuth(ctx: CallContext): Promise<void> {
    const uri = ctx.remoteTargetUri
      ?? `sip:${ctx.caller.number.length > 0 ? ctx.caller.number : this.opts.username}@${this.domain()}`;
    const dest = this.intendedByeDestination(ctx);

    const buildBye = (auth: { name: string; value: string } | null): { raw: string; cseq: number } => {
      const cseq = ++ctx.localCSeq;
      const headers: Record<string, string | string[]> = {
        Via: this.makeVia(),
        From: headerWithTag(ctx.inviteTo, ctx.localTag),
        To: ctx.inviteFrom,
        'Call-ID': ctx.callId,
        CSeq: `${cseq} BYE`,
        Contact: this.contactValue(),
        'Max-Forwards': '70',
        'User-Agent': this.userAgent,
      };
      if (ctx.remoteTag && ctx.inviteFrom && !parseTag(ctx.inviteFrom)) {
        headers['To'] = `${ctx.inviteFrom};tag=${ctx.remoteTag}`;
      }
      if (ctx.recordRoute.length > 0) headers['Route'] = ctx.recordRoute;
      if (auth) headers[auth.name === 'proxy-authorization' ? 'Proxy-Authorization' : 'Authorization'] = auth.value;
      const raw = buildSipMessage({ firstLine: `BYE ${uri} SIP/2.0`, headers });
      return { raw, cseq };
    };

    let attempt = buildBye(null);
    let response = await this.sendRequestTransaction(attempt.raw, ctx.callId, attempt.cseq, 'BYE', {
      dest,
      timeoutMs: 5000,
    });

    if (response.statusCode === 401 || response.statusCode === 407) {
      const proxy = response.statusCode === 407;
      const headerName = proxy ? 'proxy-authenticate' : 'proxy-authenticate';
      const actualHeader = proxy ? 'proxy-authenticate' : 'www-authenticate';
      void headerName;
      const candidates = getHeaders(response, actualHeader);
      const digestValue = candidates.find((v) => /digest/i.test(v)) ?? candidates[0] ?? null;
      const challenge = digestValue ? parseDigestChallenge(digestValue) : null;
      if (challenge) {
        const auth = this.makeAuthorization(challenge, proxy ? 'proxy-authorization' : 'authorization', 'BYE', uri);
        attempt = buildBye(auth);
        response = await this.sendRequestTransaction(attempt.raw, ctx.callId, attempt.cseq, 'BYE', {
          dest,
          timeoutMs: 5000,
        });
      }
    }
    void response;
  }

  private cleanupCall(ctx: CallContext, reason: string | undefined): void {
    if (ctx.retransmitTimer) { clearInterval(ctx.retransmitTimer); ctx.retransmitTimer = null; }
    if (ctx.rtpSocket) {
      try { ctx.rtpSocket.close(); } catch { /* ignore */ }
      ctx.rtpSocket = null;
    }
    if (ctx.rtcpSocket) {
      try { ctx.rtcpSocket.close(); } catch { /* ignore */ }
      ctx.rtcpSocket = null;
    }
    ctx.cleaned = true;
    ctx.state = 'ended';
    if (this.call === ctx) this.call = null;
    if (reason !== undefined && !ctx.endedEmitted) {
      ctx.endedEmitted = true;
      this.emit('call-ended', reason);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bindUdpSocket(socket: dgram.Socket, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      socket.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      socket.off('error', onError);
      resolve();
    };
    socket.once('error', onError);
    socket.once('listening', onListening);
    try {
      socket.bind(port, '0.0.0.0');
    } catch (err) {
      socket.off('error', onError);
      socket.off('listening', onListening);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function findHeaderSeparator(buf: Buffer): { index: number; length: number } | null {
  const patterns: number[][] = [
    [13, 10, 13, 10],
    [13, 10, 10],
    [10, 13, 10],
    [10, 10],
  ];
  let best: { index: number; length: number } | null = null;
  for (const pattern of patterns) {
    const idx = indexOfBytes(buf, pattern);
    if (idx >= 0 && (best === null || idx < best.index)) {
      best = { index: idx, length: pattern.length };
    }
  }
  return best;
}

function indexOfBytes(buf: Buffer, pattern: number[]): number {
  if (pattern.length === 0 || buf.length < pattern.length) return -1;
  outer: for (let i = 0; i <= buf.length - pattern.length; i++) {
    for (let j = 0; j < pattern.length; j++) {
      if (buf[i + j] !== pattern[j]) continue outer;
    }
    return i;
  }
  return -1;
}
