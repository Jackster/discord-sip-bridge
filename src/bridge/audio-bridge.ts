import { PassThrough } from 'stream';
import {
  AudioPlayerStatus,
  StreamType,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
} from '@discordjs/voice';
import { decodeG711, encodeG711, generateSilenceG711, CodecKind } from '../media/g711';
import { downsample48to8, upsample8to48 } from '../media/resample';
import { AudioMixer } from '../media/mixer';
import { JitterBuffer } from '../media/jitter-buffer';
import { parseRtp } from '../media/rtp';
import { generateDtmfSequence } from '../media/dtmf';
import { pcm16ToStereoBuffer, silenceFrame48, ukRingTone48 } from '../media/tones';
import { OpusCodec } from './opus-codec';
import type { Logger } from '../util/logger';
import type { Metrics } from '../core/metrics';

/** Structural view of the SIP UA used by the bridge (keeps bridge testable with a fake). */
export interface SipAudioPort {
  session(): { codec: CodecKind; payloadType: number; telephoneEventPt: number | null } | null;
  sendEncodedFrame(payload: Buffer): void;
  sendDtmf(digit: string): Promise<boolean>;
}

export interface BridgeDeps {
  connection: VoiceConnection;
  sip: SipAudioPort;
  logger: Logger;
  metrics: Metrics;
  /** True for the bot itself and other bots (their audio is ignored by default). */
  isIgnoredUser: (userId: string) => boolean;
  onVoiceLost: () => void;
}

type BridgeMode = 'ringing' | 'live' | 'stopped';

const FRAME_SAMPLES_48K = 960;
const TICK_MS = 20;

/**
 * Bidirectional audio bridge between one SIP call and one Discord voice
 * connection (spec §8). A single 20 ms tick drives both directions so
 * queues stay bounded and latency is predictable:
 *   SIP RTP -> jitter buffer -> G.711 decode -> 8k->48k -> Opus -> Discord
 *   Discord users -> Opus decode -> shared mixer (48k mono) -> 48k->8k
 *     -> G.711 encode -> SIP RTP (one stream, many speakers)
 * Ringing mode plays the locally generated UK ring tone into the same
 * output stream; goLive() transparently switches the source to SIP audio.
 */
export class AudioBridge {
  private readonly deps: BridgeDeps;
  /** Created asynchronously in startRinging() (WASM init); null until then. */
  private codec: OpusCodec | null = null;
  private readonly mixer = new AudioMixer();
  // Capacity 12 (240ms) instead of the 5-packet default: on a 35%-CPU container
  // the 20ms tick drifts late vs the RTP arrival rate, saturating a small
  // buffer and converting drift into packet loss (live: ~27% jitter loss at
  // capacity 5, depth pinned at 4-5). Excess beyond 10 is discarded per tick
  // in pushSipAudioToDiscord() so latency stays bounded.
  private readonly jitter = new JitterBuffer({ capacity: 12 });
  /**
   * Master output stream: the tick writes Opus frames here; a per-resource
   * PassThrough piped from it is what the voice library actually plays.
   * NEVER hand the master stream to createAudioResource: @discordjs/voice
   * destroys the resource's playStream on every state change away from it
   * (verified in library source), which would kill our only output forever.
   */
  private readonly output = new PassThrough();
  private playerStream: PassThrough | null = null;
  private readonly player = createAudioPlayer();
  /** The current output resource (recreated fresh whenever the player idles). */
  private resource: ReturnType<typeof createAudioResource> | null = null;
  private mode: BridgeMode = 'ringing';
  private tickTimer: NodeJS.Timeout | null = null;
  private voiceLostTimer: NodeJS.Timeout | null = null;
  private intentionalLeave = false;
  private lastJitterLost = 0;

  mutedCaller = false;
  mutedDiscord = false;
  private dtmfFrames: Buffer[] = [];
  private liveSinceMs = 0;
  private warnedNoRtp = false;
  private warnedSilentRtp = false;
  private firstRtpLogged = false;
  private firstAudioLogged = false;
  private maxDecodedEnergy = 0;
  private readyLogged = false;
  private playingLogged = false;
  /** Users with a live receiver subscription (avoids duplicate listeners). */
  private subscribedUsers = new Set<string>();

  private readonly ringPcm = ukRingTone48();
  private ringPos = 0;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
    // The library destroys per-resource streams; if that error ever propagates
    // through the pipe into the master stream, swallow it instead of crashing.
    this.output.on('error', () => undefined);
  }

  /** Wrap a fresh disposable stream (piped from the master output) in a resource. */
  private attachFreshResource(): ReturnType<typeof createAudioResource> {
    const ps = new PassThrough();
    this.playerStream = ps;
    this.output.pipe(ps);
    const res = createAudioResource(ps, { inputType: StreamType.Opus });
    this.resource = res;
    return res;
  }

  /** Attach the audio player to the voice connection and start ringing into it. */
  async startRinging(): Promise<void> {
    this.codec = await OpusCodec.create(48000, 2);
    this.deps.logger.info(`Opus backend: ${this.codec.backend}${this.codec.backend === 'native' ? ' (fallback — WASM unavailable)' : ''}`);
    const { connection } = this.deps;
    this.player.on('error', (err) => this.deps.logger.warn(`Discord audio player error: ${err.message}`));
    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.mode === 'stopped') return;
      // @discordjs/voice ends a stream resource PERMANENTLY once it burns its
      // silence-padding frames during a >~100ms data gap, AND destroys the
      // resource's underlying stream on the state change (library source,
      // state setter). Recovery therefore needs a FRESH disposable stream
      // piped from our untouched master output — never the old stream, never
      // the old resource ("Cannot play a resource that has already ended").
      this.deps.logger.warn('Discord audio player went idle during call — recreating output resource');
      try {
        if (this.playerStream) {
          this.output.unpipe(this.playerStream);
          this.playerStream = null;
        }
        const fresh = this.attachFreshResource();
        this.primeOutput();
        this.player.play(fresh);
      } catch (err) {
        this.deps.logger.warn(`Discord audio player restart failed: ${(err as Error).message}`);
      }
    });
    this.player.on('stateChange', (_oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Playing && !this.playingLogged) {
        this.playingLogged = true;
        this.deps.logger.info('Discord audio player is now Playing');
      }
    });
    const resource = this.attachFreshResource();
    // Prime a cushion BEFORE play: the player polls the stream every 20ms and
    // treats an empty buffer as end-of-stream padding burn-down (see above).
    // ~10 frames (200ms) of headroom absorbs tick/player phase skew and
    // event-loop stalls without touching steady-state latency materially.
    this.primeOutput();
    connection.subscribe(this.player);
    this.player.play(resource);
    this.wireReceiver();
    this.wireConnectionLifecycle();
    // Start the tick BEFORE awaiting Playing: the player only reaches Playing
    // once frames flow into it, so awaiting first deadlock-waits the full
    // timeout (live-verified bug: 5s delay + silent Discord playback).
    this.startTick();
    try {
      await entersState(this.player, AudioPlayerStatus.Playing, 5000);
    } catch {
      this.deps.logger.warn('Discord audio player did not reach Playing within 5s (continuing)');
    }
    this.deps.logger.info('Discord voice output stream started');
  }

  /** Switch the bridge from ring tone to live SIP audio. */
  goLive(): void {
    if (this.mode === 'ringing') {
      this.mode = 'live';
      this.liveSinceMs = Date.now();
      this.warnedNoRtp = false;
      this.warnedSilentRtp = false;
      this.firstRtpLogged = false;
      this.firstAudioLogged = false;
      this.maxDecodedEnergy = 0;
      this.mixer.reset();
      this.jitter.reset();
      this.deps.logger.info('Bidirectional audio bridge active');
    }
  }

  /** Entry point for raw RTP packets from the SIP UA (already source-validated there). */
  handleSipRtp(packet: Buffer): void {
    if (this.mode !== 'live') return;
    const parsed = parseRtp(packet);
    if (!parsed) return;
    const session = this.deps.sip.session();
    if (session && session.telephoneEventPt !== null && parsed.header.payloadType === session.telephoneEventPt) {
      return; // DTMF handled by the UA event path
    }
    this.jitter.push({
      sequenceNumber: parsed.header.sequenceNumber,
      timestamp: parsed.header.timestamp,
      payload: parsed.payload,
    });
    this.deps.metrics.inc('rtp.packetsReceived');
    if (!this.firstRtpLogged) {
      this.firstRtpLogged = true;
      this.deps.logger.info(
        `First caller RTP packet received (payloadType=${parsed.header.payloadType}, payloadBytes=${parsed.payload.length}, seq=${parsed.header.sequenceNumber})`,
      );
    }
  }

  /** Queue in-band DTMF tones (used when RFC 2833 was not negotiated). */
  sendDtmfInBand(digits: string): void {
    const session = this.deps.sip.session();
    if (!session) return;
    this.dtmfFrames.push(...generateDtmfSequence(digits, session.codec));
  }

  async stop(): Promise<void> {
    this.mode = 'stopped';
    this.intentionalLeave = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.voiceLostTimer) clearTimeout(this.voiceLostTimer);
    this.voiceLostTimer = null;
    this.mixer.reset();
    this.jitter.reset();
    this.subscribedUsers.clear();
    if (this.playerStream) {
      this.output.unpipe(this.playerStream);
      this.playerStream = null;
    }
    this.dtmfFrames = [];
    this.codec?.dispose();
    this.codec = null;
    try {
      this.player.stop(true);
    } catch {
      /* already stopped */
    }
    try {
      this.output.end();
    } catch {
      /* already ended */
    }
  }

  // -------------------------------------------------------------------------

  private wireReceiver(): void {
    const { connection, logger } = this.deps;
    const receiver = connection.receiver;
    receiver.speaking.on('start', (userId: string) => {
      if (this.mode === 'stopped') return;
      if (this.deps.isIgnoredUser(userId)) return;
      // receiver.subscribe() returns the EXISTING stream for already-subscribed
      // users — attaching listeners again would duplicate decoding/mixing and
      // leak listeners (live-verified MaxListenersExceededWarning).
      if (this.subscribedUsers.has(userId)) return;
      let stream;
      try {
        // @discordjs/voice 0.19+: subscriptions always yield Opus packets (DAVE-decrypted).
        stream = receiver.subscribe(userId);
      } catch (err) {
        logger.debug(`Failed to subscribe to Discord user ${userId}: ${(err as Error).message}`);
        return;
      }
      this.subscribedUsers.add(userId);
      this.mixer.addInput(userId);
      stream.on('data', (opusPacket: Buffer) => {
        if (this.mode !== 'live' || !this.codec) return;
        try {
          const pcmStereo = this.codec.decodeToStereoPcm48(opusPacket);
          const mono = stereoPcmToMono(pcmStereo);
          if (mono.length > 0) this.mixer.push(userId, mono);
        } catch {
          /* malformed packet: drop */
        }
      });
      const cleanup = () => {
        this.subscribedUsers.delete(userId);
        this.mixer.removeInput(userId);
      };
      stream.on('end', cleanup);
      stream.on('error', cleanup);
    });
  }

  private wireConnectionLifecycle(): void {
    const { connection, logger } = this.deps;
    connection.on(VoiceConnectionStatus.Ready, () => {
      if (this.voiceLostTimer) {
        clearTimeout(this.voiceLostTimer);
        this.voiceLostTimer = null;
      }
      if (!this.readyLogged) {
        this.readyLogged = true;
        logger.info('Discord voice connection ready (signalling + DAVE encryption session established)');
      }
    });
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.intentionalLeave || this.mode === 'stopped') return;
      logger.warn('Discord voice connection disconnected; waiting 5s for reconnect');
      this.deps.metrics.inc('discord.reconnects');
      if (this.voiceLostTimer) clearTimeout(this.voiceLostTimer);
      this.voiceLostTimer = setTimeout(() => {
        if (connection.state.status === VoiceConnectionStatus.Destroyed) return;
        logger.error(
          'Discord voice connection lost during call; terminating SIP call. ' +
            'Usual causes: bot moved/kicked, missing Connect permission, or DAVE encryption failure (4017) — check the DAVE line in `npm run diag`.',
        );
        this.deps.onVoiceLost();
      }, 5000);
      this.voiceLostTimer.unref?.();
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.intentionalLeave || this.mode === 'stopped') return;
      this.deps.onVoiceLost();
    });
  }

  private startTick(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.tickTimer.unref?.();
  }

  private tick(): void {
    if (this.mode === 'stopped') return;
    try {
      if (this.mode === 'ringing') {
        this.pushRingFrame();
      } else {
        this.pushSipAudioToDiscord();
        this.pushDiscordAudioToSip();
      }
      const lostDelta = this.jitter.stats.lost - this.lastJitterLost;
      if (lostDelta > 0) {
        this.deps.metrics.inc('rtp.packetsLost', lostDelta);
        this.lastJitterLost = this.jitter.stats.lost;
      }
      this.deps.metrics.setGauge('audio.bufferDepth', this.jitter.depth());
      this.deps.metrics.setGauge('audio.activeSpeakers', this.mixer.activeSpeakers().length);
      // One-way-audio watchdog (§6): if the SIP side sends no RTP shortly after
      // answer, say so loudly and once — this is the classic NAT/provider RTP
      // destination problem, distinct from Discord-side failures.
      if (
        this.mode === 'live' &&
        !this.warnedNoRtp &&
        this.liveSinceMs > 0 &&
        Date.now() - this.liveSinceMs > 5000 &&
        this.deps.metrics.get('rtp.packetsReceived') === 0
      ) {
        this.warnedNoRtp = true;
        this.deps.logger.warn(
          'No RTP packets received from the SIP caller 5s after answer: the caller will hear Discord, ' +
            'but Discord will hear silence. Likely cause: provider RTP is not reaching this host ' +
            '(NAT/firewall or wrong advertised RTP destination). Check /sip status counters and docs/DEPLOYMENT.md "Ports".',
        );
      }
      if (
        this.mode === 'live' &&
        !this.warnedSilentRtp &&
        this.liveSinceMs > 0 &&
        Date.now() - this.liveSinceMs > 6000 &&
        this.deps.metrics.get('rtp.packetsReceived') > 200 &&
        this.maxDecodedEnergy < 80
      ) {
        this.warnedSilentRtp = true;
        this.deps.logger.warn(
          `Caller RTP is arriving (${this.deps.metrics.get('rtp.packetsReceived')} packets) but decoded audio is silent ` +
            `(max frame energy ${Math.round(this.maxDecodedEnergy)}). Causes: provider sending comfort-noise/silence, ` +
            'wrong codec negotiated vs actual media, or muted caller feed (/call unmute caller).',
        );
      }
    } catch (err) {
      this.deps.logger.warn(`Audio bridge tick error: ${(err as Error).message}`);
    }
  }

  /** Push ~200ms of frames into the output so the player never polls an empty stream. */
  private primeOutput(frames = 10): void {
    for (let i = 0; i < frames; i++) {
      if (this.mode === 'ringing') this.pushRingFrame();
      else this.pushSipAudioToDiscord();
    }
  }

  private pushRingFrame(): void {
    if (!this.codec) return;
    const frame = new Int16Array(FRAME_SAMPLES_48K);
    for (let i = 0; i < FRAME_SAMPLES_48K; i++) {
      frame[i] = this.ringPcm[this.ringPos];
      this.ringPos = (this.ringPos + 1) % this.ringPcm.length;
    }
    this.output.write(this.codec.encodeStereoPcm48(pcm16ToStereoBuffer(frame)));
  }

  private pushSipAudioToDiscord(): void {
    if (!this.codec) return;
    const session = this.deps.sip.session();
    let samples48 = silenceFrame48();
    if (session && !this.mutedCaller) {
      // Resync if tick drift let the buffer saturate: discard oldest excess
      // (audible as a tiny skip) rather than letting depth/latency run away.
      while (this.jitter.depth() > 10) this.jitter.pull();
      const payload = this.jitter.pull();
      if (payload && payload.length > 0) {
        const decoded = decodeG711(payload, session.codec);
        let energy = 0;
        for (const s of decoded) energy += Math.abs(s);
        energy = decoded.length > 0 ? energy / decoded.length : 0;
        if (energy > this.maxDecodedEnergy) this.maxDecodedEnergy = energy;
        if (energy > 80 && !this.firstAudioLogged) {
          this.firstAudioLogged = true;
          this.deps.logger.info('Caller audio decoded (first non-silent frame) — SIP->Discord path is live up to the player');
        }
        samples48 = upsample8to48(decoded);
      }
    } else {
      this.jitter.pull(); // drain one slot per tick to keep the buffer bounded
    }
    this.output.write(this.codec.encodeStereoPcm48(pcm16ToStereoBuffer(samples48)));
  }

  private pushDiscordAudioToSip(): void {
    const session = this.deps.sip.session();
    if (!session) return;
    let frame: Buffer;
    const dtmf = this.dtmfFrames.shift();
    if (dtmf) {
      frame = dtmf;
    } else if (!this.mutedDiscord) {
      const mixed48 = this.mixer.pull();
      frame = encodeG711(downsample48to8(mixed48), session.codec);
    } else {
      this.mixer.pull();
      frame = generateSilenceG711(session.codec);
    }
    this.deps.sip.sendEncodedFrame(frame);
    this.deps.metrics.inc('rtp.packetsSent');
  }
}

/** Convert interleaved-stereo PCM16LE buffer to mono Int16Array (averaging channels). */
function stereoPcmToMono(pcmStereo: Buffer): Int16Array {
  const totalSamples = Math.floor(pcmStereo.length / 2);
  const frames = Math.floor(totalSamples / 2);
  const mono = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    const l = pcmStereo.readInt16LE(i * 4);
    const r = pcmStereo.readInt16LE(i * 4 + 2);
    mono[i] = Math.round((l + r) / 2);
  }
  return mono;
}
