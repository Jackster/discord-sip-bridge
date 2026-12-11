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
import { PolyphaseResampler } from '../media/resample';
import { AudioMixer } from '../media/mixer';
import { JitterBuffer } from '../media/jitter-buffer';
import { parseRtp } from '../media/rtp';
import { generateDtmfPcmSequence } from '../media/dtmf';
import { pcm16ToStereoBuffer, silenceFrame48, ukRingTone48 } from '../media/tones';
import { DeadlineScheduler } from '../media/scheduler';
import { createSipCodec, type AudioCodec, type CodecName } from '../media/codec';
import { OpusCodec, OpusDecoderInstance } from './opus-codec';
import type { Logger } from '../util/logger';
import type { Metrics } from '../core/metrics';

/** Structural view of the SIP UA used by the bridge (keeps bridge testable with a fake). */
export interface SipSessionView {
  codecName: CodecName;
  payloadType: number;
  telephoneEventPt: number | null;
  sampleRate: number;
  rtpClockRate: number;
  channels: number;
}

export interface SipAudioPort {
  session(): SipSessionView | null;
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
  /** Discord-bound Opus encoder settings (M9 Phase D). */
  discordOpusBitrate?: number;
  discordOpusComplexity?: number;
  /** Encode Discord-bound audio as mono instead of stereo (default false). */
  discordVoiceMono?: boolean;
  /** SIP-bound Opus bitrate when an Opus session is negotiated. */
  sipOpusBitrate?: number;
}

type BridgeMode = 'ringing' | 'live' | 'stopped';

const FRAME_SAMPLES_48K = 960;
const TICK_MS = 20;
/** Comfort-noise payload type (RFC 3389 static PT 13) — never treated as audio. */
const COMFORT_NOISE_PT = 13;
/**
 * Output cushion primed before play and after resource recreation.
 * Keep SMALL: at equal producer/consumer rates a primed cushion persists
 * forever as added one-way latency (live-measured: 10 frames = 200 ms of
 * caller→Discord delay). 3 frames (60 ms) covers startup phase alignment;
 * rarer stalls recover via recreate-on-idle instead of permanent death.
 */
const PRIME_FRAMES = 3;
/** Drop output frames beyond this many buffered packets (backpressure bound). */
const MAX_OUTPUT_PACKETS_BUFFERED = 64;

/**
 * Bidirectional audio bridge between one SIP call and one Discord voice
 * connection (M9 rewrite):
 *   SIP RTP → adaptive jitter buffer → SIP codec decode → polyphase resample
 *     to 48 kHz → packetised 20 ms frames → Opus encode → Discord (object-mode
 *     packet stream; one stream item == one Opus packet, always)
 *   Discord users → PER-SPEAKER Opus decoders (independent state) → shared
 *     mixer (soft limiter) → polyphase resample to the SIP codec rate →
 *     SIP codec encode → RTP (timestamps from the negotiated RTP clock)
 *
 * Scheduling is deadline-based (DeadlineScheduler): missed deadlines are
 * skipped/resynced, never burst-caught-up. The Discord output is a master
 * object-mode stream piped into a disposable per-resource stream, because
 * @discordjs/voice destroys a resource's underlying stream on every state
 * change away from it (verified in library source) — the master must never
 * be handed to the library directly.
 */
export class AudioBridge {
  private readonly deps: BridgeDeps;
  /** Discord-bound Opus encoder/decoder pair (encoder used; decoder unused — per-speaker decoders below). */
  private codec: OpusCodec | null = null;
  private readonly mixer = new AudioMixer();
  // Capacity 24 absorbs throttle-stall bursts (live: overflow drops at 12);
  // steady-state depth still follows the adaptive playout target (40–80 ms).
  private readonly jitter = new JitterBuffer({ capacity: 24 });
  /** Master packet stream (object mode: one item == one Opus packet). */
  private readonly output = new PassThrough({ objectMode: true });
  private playerStream: PassThrough | null = null;
  private readonly player = createAudioPlayer();
  private resource: ReturnType<typeof createAudioResource> | null = null;
  private mode: BridgeMode = 'ringing';
  private readonly scheduler = new DeadlineScheduler(TICK_MS, () => this.tick());
  private voiceLostTimer: NodeJS.Timeout | null = null;
  private intentionalLeave = false;
  private lastJitterLost = 0;

  mutedCaller = false;
  mutedDiscord = false;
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
  /** Per-speaker independent Opus decoders (M9 B1) with serialised decode chains. */
  private decoders = new Map<
    string,
    { decoder: Promise<OpusDecoderInstance> | null; chain: Promise<void> }
  >();

  /** Per-call SIP codec + resamplers (created in goLive from the negotiated session). */
  private sipCodec: AudioCodec | null = null;
  private inResampler: PolyphaseResampler | null = null;
  private outResampler: PolyphaseResampler | null = null;
  private inAccum: Int16Array = new Int16Array(0);
  private outAccum: Int16Array = new Int16Array(0);
  private readonly inboundGain = new InboundGain();
  private dtmfPcmQueue: Int16Array[] = [];

  private readonly stats = {
    sipToDiscordFrames: 0,
    discordToSipFrames: 0,
    droppedOutputFrames: 0,
  };

  private readonly ringPcm = ukRingTone48();
  private ringPos = 0;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
    // The library destroys per-resource streams; if that error ever propagates
    // through the pipe into the master stream, swallow it instead of crashing.
    this.output.on('error', () => undefined);
  }

  /** Wrap a fresh disposable object-mode stream (piped from master) in a resource. */
  private attachFreshResource(): ReturnType<typeof createAudioResource> {
    const ps = new PassThrough({ objectMode: true });
    this.playerStream = ps;
    this.output.pipe(ps);
    const res = createAudioResource(ps, { inputType: StreamType.Opus });
    this.resource = res;
    return res;
  }

  /** Attach the audio player to the voice connection and start ringing into it. */
  async startRinging(): Promise<void> {
    const mono = this.deps.discordVoiceMono === true;
    this.codec = await OpusCodec.create(
      48000,
      mono ? 1 : 2,
      this.deps.discordOpusBitrate ?? 96000,
      this.deps.discordOpusComplexity,
    );
    this.deps.logger.info(
      `Opus backend: ${this.codec.backend}${this.codec.backend === 'native' ? ' (fallback — WASM unavailable)' : ''} (Discord encode ${mono ? 'mono' : 'stereo'})`,
    );
    const { connection } = this.deps;
    this.player.on('error', (err) => this.deps.logger.warn(`Discord audio player error: ${err.message}`));
    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this.mode === 'stopped') return;
      // @discordjs/voice ends a stream resource PERMANENTLY once it burns its
      // silence-padding frames during a >~100ms data gap, AND destroys the
      // resource's underlying stream on the state change (library source,
      // state setter). Recovery needs a FRESH disposable stream piped from
      // our untouched master output — never the old stream/resource.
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
    this.wireReceiver();
    this.wireConnectionLifecycle();
    // Wait for the voice connection to become Ready BEFORE attaching/playing
    // the player AND before starting the tick: pre-Ready, the player drains
    // frames into the void (killing the resource at the Ready transition),
    // and tick-written ring frames only overflow the master buffer
    // (live-verified: ~160 dropped output frames + idle-at-Ready every call).
    const connState = (connection as { state?: { status?: string } }).state;
    if (connState && connState.status !== VoiceConnectionStatus.Ready) {
      try {
        await entersState(connection, VoiceConnectionStatus.Ready, 10000);
      } catch {
        this.deps.logger.warn('Discord voice connection not Ready within 10s — starting playback anyway');
      }
    }
    const resource = this.attachFreshResource();
    // Prime a cushion BEFORE play: the player polls the stream every 20ms and
    // treats an empty buffer as end-of-stream padding burn-down (see above).
    this.primeOutput();
    connection.subscribe(this.player);
    this.player.play(resource);
    // Start the scheduler BEFORE awaiting Playing: the player only reaches
    // Playing once frames flow into it, so awaiting first would deadlock-wait
    // the full timeout (live-verified bug).
    this.scheduler.start();
    try {
      await entersState(this.player, AudioPlayerStatus.Playing, 5000);
    } catch {
      this.deps.logger.warn('Discord audio player did not reach Playing within 5s (continuing)');
    }
    this.deps.logger.info('Discord voice output stream started');
  }

  /**
   * Switch the bridge from ring tone to live SIP audio. Creates the SIP codec
   * instance for the negotiated session (G.711/G.722/Opus per SDP).
   */
  async goLive(): Promise<void> {
    if (this.mode !== 'ringing') return;
    const session = this.deps.sip.session();
    if (session) {
      try {
        this.sipCodec = await createSipCodec(session.codecName, session.payloadType, {
          opusBitrate: this.deps.sipOpusBitrate ?? 64000,
          opusChannels: session.channels,
        });
        this.inResampler = new PolyphaseResampler(session.sampleRate, 48000);
        this.outResampler = new PolyphaseResampler(48000, session.sampleRate);
      } catch (err) {
        this.deps.logger.error(`Failed to create SIP codec ${session.codecName}: ${(err as Error).message}`);
        this.sipCodec = null;
      }
    }
    this.mode = 'live';
    this.liveSinceMs = Date.now();
    this.warnedNoRtp = false;
    this.warnedSilentRtp = false;
    this.firstRtpLogged = false;
    this.firstAudioLogged = false;
    this.maxDecodedEnergy = 0;
    this.inAccum = new Int16Array(0);
    this.outAccum = new Int16Array(0);
    this.inboundGain.reset();
    this.dtmfPcmQueue = [];
    this.mixer.reset();
    this.jitter.reset();
    this.deps.logger.info(
      `Bidirectional audio bridge active${this.sipCodec ? ` (SIP codec ${this.sipCodec.name} @${this.sipCodec.sampleRate} Hz)` : ' (no SIP codec — silence only)'}`,
    );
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
    if (parsed.header.payloadType === COMFORT_NOISE_PT) {
      return; // RFC 3389 comfort noise: not audio, never feed the jitter buffer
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

  /** Queue in-band DTMF tones as PCM at the SIP codec's sample rate (used when RFC 4733 was not negotiated). */
  sendDtmfInBand(digits: string): void {
    if (!this.sipCodec) return;
    this.dtmfPcmQueue.push(...generateDtmfPcmSequence(digits, this.sipCodec.sampleRate));
  }

  /** Sanitised per-direction audio statistics for /sip audio-stats (no audio, no identifiers). */
  getAudioStats(): Record<string, string | number> {
    const j = this.jitter.stats as unknown as Record<string, number>;
    const m = this.mixer.getStats() as unknown as Record<string, number>;
    const s = this.scheduler.stats;
    const session = this.deps.sip.session();
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
    return {
      'sip.codec': this.sipCodec ? this.sipCodec.name : session ? session.codecName : '—',
      'sip.sampleRate': this.sipCodec ? this.sipCodec.sampleRate : session ? session.sampleRate : 0,
      'sip.rtpClockRate': this.sipCodec ? this.sipCodec.rtpClockRate : session ? session.rtpClockRate : 0,
      'sipToDiscord.packetsReceived': this.deps.metrics.get('rtp.packetsReceived'),
      'sipToDiscord.packetsLostNetwork': num(j.lostNetwork),
      'sipToDiscord.packetsOverflowDropped': num(j.overflowDropped),
      'sipToDiscord.latePackets': num(j.latePackets),
      'sipToDiscord.duplicates': num(j.duplicates),
      'sipToDiscord.jitterUnderruns': num(j.underruns),
      'sipToDiscord.jitterTargetDelayMs': num(j.targetDelayMs),
      'sipToDiscord.bufferDepth': this.jitter.depth(),
      'sipToDiscord.framesSentToDiscord': this.stats.sipToDiscordFrames,
      'sipToDiscord.maxDecodedEnergy': Math.round(this.maxDecodedEnergy),
      'sipToDiscord.inputGainDb': Math.round(this.inboundGain.currentGainDb * 10) / 10,
      'discordToSip.framesSentToSip': this.stats.discordToSipFrames,
      'discordToSip.mixerPeak': num(m.peak),
      'discordToSip.mixerRms': num(m.rms),
      'discordToSip.clippedFrames': num(m.clippedFrames),
      'discordToSip.activeSpeakers': this.mixer.activeSpeakers().length,
      'scheduler.ticks': s.ticks,
      'scheduler.avgLatenessMs': num(this.scheduler.averageLatenessMs),
      'scheduler.maxLatenessMs': num(s.maxLatenessMs),
      'scheduler.skippedDeadlines': s.skippedDeadlines,
      'output.droppedFrames': this.stats.droppedOutputFrames,
    };
  }

  async stop(): Promise<void> {
    this.mode = 'stopped';
    this.intentionalLeave = true;
    this.scheduler.stop();
    if (this.voiceLostTimer) clearTimeout(this.voiceLostTimer);
    this.voiceLostTimer = null;
    this.mixer.reset();
    this.jitter.reset();
    this.subscribedUsers.clear();
    for (const entry of this.decoders.values()) {
      entry.decoder?.then((d) => d.dispose()).catch(() => undefined);
    }
    this.decoders.clear();
    this.sipCodec?.dispose();
    this.sipCodec = null;
    this.dtmfPcmQueue = [];
    if (this.playerStream) {
      this.output.unpipe(this.playerStream);
      this.playerStream = null;
    }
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
      const entry = { decoder: null as Promise<OpusDecoderInstance> | null, chain: Promise.resolve() };
      this.decoders.set(userId, entry);
      this.mixer.addInput(userId);
      stream.on('data', (opusPacket: Buffer) => {
        // Serialise per-user decode work on that user's own chain so packet
        // order is preserved while speakers stay independent (M9 B1: each
        // speaker gets a STATEFUL decoder of their own — sharing one decoder
        // across interleaved streams destroys intelligibility, SNR ~2dB).
        entry.chain = entry.chain
          .then(async () => {
            if (this.mode !== 'live') return;
            try {
              entry.decoder ??= OpusDecoderInstance.create(48000, 2).catch((err) => {
                entry.decoder = null; // allow retry on a later packet
                throw err;
              });
              const dec = await entry.decoder;
              const pcmStereo = dec.decodeToStereoPcm48(opusPacket);
              const mono = stereoPcmToMono(pcmStereo);
              if (mono.length > 0) this.mixer.push(userId, mono);
            } catch {
              /* malformed packet / decoder init failure: drop */
            }
          })
          .catch(() => undefined);
      });
      const cleanup = () => {
        this.subscribedUsers.delete(userId);
        this.mixer.removeInput(userId);
        this.decoders.delete(userId);
        entry.decoder?.then((d) => d.dispose()).catch(() => undefined);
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

  /** Push cushion frames into the output so the player never polls an empty stream. */
  private primeOutput(frames = PRIME_FRAMES): void {
    for (let i = 0; i < frames; i++) {
      if (this.mode === 'ringing') this.pushRingFrame();
      else this.pushSipAudioToDiscord();
    }
  }

  /** Write one Opus packet to the master stream with a hard backpressure bound. */
  private writePacket(packet: Buffer): boolean {
    if (this.output.writableLength > MAX_OUTPUT_PACKETS_BUFFERED) {
      this.stats.droppedOutputFrames++;
      this.deps.metrics.inc('audio.outputDropped');
      return false;
    }
    this.output.write(packet);
    return true;
  }

  private frameToWireBuffer(frame48: Int16Array): Buffer {
    if (this.deps.discordVoiceMono === true) {
      return Buffer.from(frame48.buffer, frame48.byteOffset, frame48.byteLength);
    }
    return pcm16ToStereoBuffer(frame48);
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
      const j = this.jitter.stats;
      const lostDelta = j.lost - this.lastJitterLost;
      if (lostDelta > 0) {
        this.deps.metrics.inc('rtp.packetsLost', lostDelta);
        this.lastJitterLost = j.lost;
      }
      this.deps.metrics.setGauge('audio.bufferDepth', this.jitter.depth());
      this.deps.metrics.setGauge('audio.activeSpeakers', this.mixer.activeSpeakers().length);
      const sj = this.scheduler.stats;
      this.deps.metrics.setGauge('audio.schedulerAvgLatenessMs', Math.round(this.scheduler.averageLatenessMs * 100) / 100);
      this.deps.metrics.setGauge('audio.schedulerMaxLatenessMs', Math.round(sj.maxLatenessMs * 100) / 100);
      this.watchdogs();
    } catch (err) {
      this.deps.logger.warn(`Audio bridge tick error: ${(err as Error).message}`);
    }
  }

  /** One-shot warnings distinguishing arrival vs content vs playback failures. */
  private watchdogs(): void {
    if (this.mode !== 'live' || this.liveSinceMs <= 0) return;
    const ageMs = Date.now() - this.liveSinceMs;
    if (!this.warnedNoRtp && ageMs > 5000 && this.deps.metrics.get('rtp.packetsReceived') === 0) {
      this.warnedNoRtp = true;
      this.deps.logger.warn(
        'No RTP packets received from the SIP caller 5s after answer: the caller will hear Discord, ' +
          'but Discord will hear silence. Likely cause: provider RTP is not reaching this host ' +
          '(NAT/firewall or wrong advertised RTP destination). Check /sip status counters and docs/DEPLOYMENT.md "Ports".',
      );
    }
    if (
      !this.warnedSilentRtp &&
      ageMs > 6000 &&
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
  }

  private pushRingFrame(): void {
    if (!this.codec) return;
    const frame = new Int16Array(FRAME_SAMPLES_48K);
    for (let i = 0; i < FRAME_SAMPLES_48K; i++) {
      frame[i] = this.ringPcm[this.ringPos];
      this.ringPos = (this.ringPos + 1) % this.ringPcm.length;
    }
    this.writePacket(this.codec.encodeStereoPcm48(this.frameToWireBuffer(frame)));
  }

  private pushSipAudioToDiscord(): void {
    if (!this.codec || !this.sipCodec || !this.inResampler) {
      this.jitter.pull(); // drain one slot per tick to keep the buffer bounded
      return;
    }
    const codec = this.sipCodec;
    let pcm: Int16Array;
    if (this.mutedCaller) {
      this.jitter.pull();
      pcm = new Int16Array(Math.round(codec.sampleRate * 0.02));
    } else {
      // Resync discard if tick drift saturated the buffer (audible as a tiny skip).
      while (this.jitter.depth() > 16) this.jitter.pull();
      const payload = this.jitter.pull();
      if (payload && payload.length > 0) {
        pcm = codec.decode(payload);
        let energy = 0;
        for (const s of pcm) energy += Math.abs(s);
        energy = pcm.length > 0 ? energy / pcm.length : 0;
        if (energy > this.maxDecodedEnergy) this.maxDecodedEnergy = energy;
        if (energy > 80 && !this.firstAudioLogged) {
          this.firstAudioLogged = true;
          this.deps.logger.info('Caller audio decoded (first non-silent frame) — SIP->Discord path is live up to the player');
        }
      } else {
        pcm = new Int16Array(Math.round(codec.sampleRate * 0.02));
      }
    }
    // Slow makeup gain for consistently-quiet caller audio (live-measured
    // peaks ≈ −40 dBFS from this provider); measured energy above stays pre-gain.
    const gained = this.inboundGain.process(pcm);
    const pcm48 = this.inResampler.process(gained);
    if (pcm48.length > 0) {
      const merged = new Int16Array(this.inAccum.length + pcm48.length);
      merged.set(this.inAccum, 0);
      merged.set(pcm48, this.inAccum.length);
      this.inAccum = merged;
    }
    while (this.inAccum.length >= FRAME_SAMPLES_48K) {
      const frame = this.inAccum.slice(0, FRAME_SAMPLES_48K);
      this.inAccum = this.inAccum.slice(FRAME_SAMPLES_48K);
      if (this.writePacket(this.codec.encodeStereoPcm48(this.frameToWireBuffer(frame)))) {
        this.stats.sipToDiscordFrames++;
      }
    }
  }

  private pushDiscordAudioToSip(): void {
    if (!this.sipCodec || !this.outResampler) return;
    const codec = this.sipCodec;
    const needed = Math.round(codec.sampleRate * 0.02);
    let frame: Int16Array | null = null;

    const dtmfFrame = this.dtmfPcmQueue.shift();
    if (dtmfFrame) {
      frame = dtmfFrame;
    } else {
      const mixed48 = this.mixer.pull();
      const src = this.mutedDiscord ? silenceFrame48() : mixed48;
      const pcm = this.outResampler.process(src);
      if (pcm.length > 0) {
        const merged = new Int16Array(this.outAccum.length + pcm.length);
        merged.set(this.outAccum, 0);
        merged.set(pcm, this.outAccum.length);
        this.outAccum = merged;
      }
      if (this.outAccum.length >= needed) {
        frame = this.outAccum.slice(0, needed);
        this.outAccum = this.outAccum.slice(needed);
      }
    }
    if (!frame) return;
    for (const pkt of codec.encode(frame)) {
      this.deps.sip.sendEncodedFrame(pkt);
      this.deps.metrics.inc('rtp.packetsSent');
    }
    this.stats.discordToSipFrames++;
  }
}

/**
 * Slow inbound makeup gain for the SIP→Discord direction (M9 follow-up).
 * Live measurement showed provider audio arriving very quiet (max decoded
 * frame energy ≈ −40 dBFS peaks) with no gain stage on this path — the mixer
 * AGC only covers Discord→SIP. This boosts consistently-quiet inputs toward
 * −20 dBFS RMS with a slow attack (5%/frame), clamped to [0, +18] dB (never
 * cuts), through a soft knee at 0.9 FS so transients saturate smoothly
 * instead of hard-clipping. Silence freezes the gain (no pumping).
 */
export class InboundGain {
  private gainDb = 0;

  get currentGainDb(): number {
    return this.gainDb;
  }

  reset(): void {
    this.gainDb = 0;
  }

  process(pcm: Int16Array): Int16Array {
    if (pcm.length === 0) return pcm;
    let sumSq = 0;
    let peak = 0;
    for (const s of pcm) {
      sumSq += s * s;
      const a = Math.abs(s);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sumSq / pcm.length);
    if (rms > 20) {
      const rmsDb = 20 * Math.log10(rms / 32768);
      const targetDb = Math.min(18, Math.max(0, -20 - rmsDb));
      // Asymmetric smoothing: boost slowly (attack 5%/frame), release fast
      // (25%/frame) so a loud passage right after a quiet one is not blasted
      // through +16 dB of saturation (live-measured distortion cause).
      const rate = targetDb > this.gainDb ? 0.05 : 0.25;
      this.gainDb += (targetDb - this.gainDb) * rate;
    }
    if (this.gainDb < 0.05) return pcm;
    let g = 10 ** (this.gainDb / 20);
    // Per-frame peak cap: never let this frame exceed 0.95 FS after gain, so
    // loud transients ride under the knee instead of saturating through it.
    if (peak > 0) {
      const peakCap = (0.95 * 32767) / peak;
      if (peakCap < g) g = peakCap;
    }
    if (g <= 1.001) return pcm;
    const knee = 0.9 * 32767;
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] * g;
      const a = Math.abs(v);
      out[i] =
        a <= knee
          ? Math.round(v)
          : Math.round(Math.sign(v) * (knee + (32767 - knee) * Math.tanh((a - knee) / (32767 - knee))));
    }
    return out;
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
