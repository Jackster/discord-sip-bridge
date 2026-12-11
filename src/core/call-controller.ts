import { Client, Message, PermissionsBitField, TextChannel, VoiceChannel } from 'discord.js';
import {
  VoiceConnection,
  joinVoiceChannel,
} from '@discordjs/voice';
import type { EnvConfig, CallState, CallSummary, CallerInfo, EndReason } from './types';
import { maskCallerId } from './types';
import type { ConfigStore } from '../config/store';
import type { Logger } from '../util/logger';
import type { Metrics } from './metrics';
import { AudioBridge, SipAudioPort, SipSessionView } from '../bridge/audio-bridge';
import { CallNotifier, NotificationState } from '../discord/notifications';

/** Structural subset of SipUa as used by the controller. */
export interface SipUaLike extends SipAudioPort {
  start(): Promise<void>;
  stop(): Promise<void>;
  register(): Promise<void>;
  unregister(): Promise<void>;
  isRegistered(): boolean;
  setBusy(busy: boolean): void;
  answer(): Promise<void>;
  rejectPending(statusCode?: number): void;
  hangup(): Promise<void>;
  sendDtmf(digit: string): Promise<boolean>;
  session(): SipSessionView | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface IncomingCallHandleLike {
  caller: CallerInfo;
  accept(): Promise<void>;
  reject(statusCode?: number): void;
}

export interface ControllerDeps {
  env: EnvConfig;
  store: ConfigStore;
  logger: Logger;
  metrics: Metrics;
  getClient: () => Client | null;
  createSipUa: (onRtpPacket: (pkt: Buffer) => void) => SipUaLike;
}

const DURATION_UPDATE_MS = 15000; // spec §7: never update Discord embeds at a rate that risks rate limits

/**
 * Call state machine (spec §13):
 * DISABLED -> REGISTERING -> IDLE -> RINGING -> CONNECTING -> ACTIVE -> ENDING -> IDLE
 * ERROR is entered on registration/voice failures and left automatically when
 * SIP registration succeeds again. All timers, sockets and subscriptions are
 * released by finishEnd(), which is idempotent.
 */
export class CallController {
  private readonly deps: ControllerDeps;
  private ua: SipUaLike | null = null;
  private state: CallState = 'DISABLED';
  private summary: CallSummary | null = null;
  private pendingHandle: IncomingCallHandleLike | null = null;
  private bridge: AudioBridge | null = null;
  private connection: VoiceConnection | null = null;
  private notification: Message | null = null;
  private voiceChannelName = '';
  private ringTimer: NodeJS.Timeout | null = null;
  private durationTimer: NodeJS.Timeout | null = null;
  private leaveTimer: NodeJS.Timeout | null = null;
  private ending = false;
  private shuttingDown = false;
  private readonly notifier: CallNotifier;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    this.notifier = new CallNotifier(deps.logger);
  }

  get currentState(): CallState {
    return this.state;
  }

  sipRegistered(): boolean {
    return this.ua?.isRegistered() ?? false;
  }

  /** Sanitised per-direction audio statistics for /sip audio-stats (zeros when idle). */
  audioStats(): Record<string, string | number> {
    if (!this.bridge) {
      return { 'call.state': this.state, 'bridge.active': 'no' };
    }
    return { ...this.bridge.getAudioStats(), 'call.state': this.state };
  }

  private isRinging(): boolean {
    return this.state === 'RINGING';
  }

  callSummary(): CallSummary | null {
    return this.summary;
  }

  async start(): Promise<void> {
    const { env, logger } = this.deps;
    if (!env.sipHost || !env.sipUsername || !env.sipPassword) {
      logger.warn('SIP credentials not fully configured in .env; incoming calls disabled until set');
      this.setState('DISABLED');
      return;
    }
    this.ua = this.deps.createSipUa((pkt) => {
      this.bridge?.handleSipRtp(pkt);
    });
    this.wireUaEvents();
    this.setState('REGISTERING');
    await this.ua.start();
    logger.info('SIP client started');
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.clearCallTimers();
    try {
      if (this.state === 'ACTIVE' || this.state === 'CONNECTING') {
        await this.ua?.hangup();
      } else if (this.state === 'RINGING') {
        this.pendingHandle?.reject(603);
      }
    } catch {
      /* best effort */
    }
    await this.bridge?.stop();
    this.bridge = null;
    try {
      this.connection?.destroy();
    } catch {
      /* already destroyed */
    }
    this.connection = null;
    try {
      await this.ua?.stop();
    } catch {
      /* best effort */
    }
    this.setState('DISABLED');
  }

  /** Called by the services layer after any persisted profile change. */
  onProfileChanged(): void {
    const profile = this.deps.store.profile;
    if (!profile.enabled && this.state !== 'DISABLED') {
      this.deps.logger.info('Incoming calls disabled by configuration');
      if (this.state === 'RINGING') {
        this.pendingHandle?.reject(603);
      }
      this.setState(this.sipRegistered() ? 'IDLE' : 'DISABLED');
      // Stay registered so re-enabling is instant; only new calls are refused.
      if (this.state === 'IDLE') this.setState('DISABLED');
    } else if (profile.enabled && this.state === 'DISABLED' && this.sipRegistered()) {
      this.setState('IDLE');
      this.deps.logger.info('Waiting for incoming calls');
    }
  }

  async registerSip(): Promise<void> {
    if (!this.ua) throw new Error('SIP account is not configured in .env (SIP_HOST/SIP_USERNAME/SIP_PASSWORD)');
    this.setState('REGISTERING');
    await this.ua.register();
  }

  async unregisterSip(): Promise<void> {
    if (!this.ua) throw new Error('SIP account is not configured in .env');
    await this.ua.unregister();
    if (this.state !== 'ACTIVE' && this.state !== 'RINGING') this.setState('DISABLED');
  }

  async answer(userTag: string): Promise<void> {
    if (this.state !== 'RINGING' || !this.pendingHandle) {
      throw new Error('There is no ringing call to answer');
    }
    this.clearRingTimer();
    this.setState('CONNECTING');
    if (this.summary && !this.summary.answeredBy) this.summary.answeredBy = userTag;
    this.deps.logger.info(`Call answered by ${userTag}`);
    try {
      await this.pendingHandle.accept();
    } catch (err) {
      this.deps.logger.error(`Failed to answer SIP call: ${(err as Error).message}`);
      await this.finishEnd('sip-error');
    }
  }

  async reject(userTag: string): Promise<void> {
    if (this.state === 'RINGING' && this.pendingHandle) {
      this.deps.logger.info(`Call rejected by ${userTag}`);
      this.pendingHandle.reject(603);
      await this.finishEnd('rejected');
    } else if (this.state === 'ACTIVE' || this.state === 'CONNECTING') {
      await this.hangup(userTag);
    } else {
      throw new Error('There is no call to reject');
    }
  }

  async hangup(userTag: string): Promise<void> {
    if (this.state === 'ACTIVE' || this.state === 'CONNECTING') {
      this.deps.logger.info(`Call ended by ${userTag}`);
      this.setState('ENDING');
      try {
        await this.ua?.hangup();
      } catch {
        /* UA may already be cleaning up */
      }
      await this.finishEnd('local-hangup');
    } else if (this.state === 'RINGING') {
      await this.reject(userTag);
    } else {
      throw new Error('There is no active call to hang up');
    }
  }

  setMuted(side: 'caller' | 'discord', muted: boolean): void {
    if (!this.bridge) throw new Error('No active call to mute');
    if (side === 'caller') this.bridge.mutedCaller = muted;
    else this.bridge.mutedDiscord = muted;
    void this.updateNotification('active');
  }

  async sendDtmf(digits: string): Promise<void> {
    if (!/^[0-9*#a-dA-D]+$/.test(digits) || digits.length > 32) {
      throw new Error('DTMF must be 1-32 characters of 0-9, *, #, A-D');
    }
    if (this.state !== 'ACTIVE' || !this.ua || !this.bridge) {
      throw new Error('DTMF requires an active call');
    }
    for (const digit of digits.toUpperCase()) {
      const sentVia2833 = await this.ua.sendDtmf(digit).catch(() => false);
      if (!sentVia2833) {
        this.bridge.sendDtmfInBand(digit);
        break; // remaining digits continue in-band with the bridge queue
      }
    }
  }

  // ---------------------------------------------------------------------------
  // SIP events
  // ---------------------------------------------------------------------------

  private wireUaEvents(): void {
    const ua = this.ua!;
    const { logger, metrics } = this.deps;
    ua.on('registered', () => {
      logger.info('SIP registration successful');
      logger.info('Waiting for incoming calls');
      if (!this.shuttingDown && this.deps.store.profile.enabled && this.state !== 'ACTIVE' && this.state !== 'RINGING' && this.state !== 'CONNECTING') {
        this.setState('IDLE');
      }
      ua.setBusy(this.state !== 'IDLE');
    });
    ua.on('register-failed', (err: Error) => {
      metrics.inc('sip.reconnects');
      logger.warn(`SIP registration failed: ${err.message} (will retry automatically)`);
      if (this.state === 'IDLE' || this.state === 'REGISTERING') this.setState('ERROR');
    });
    ua.on('unregistered', () => {
      logger.info('SIP unregistered');
      if (this.state === 'IDLE' || this.state === 'REGISTERING' || this.state === 'ERROR') {
        this.setState('DISABLED');
      }
    });
    ua.on('incoming-call', (handle: IncomingCallHandleLike) => {
      void this.onIncomingCall(handle);
    });
    ua.on('call-answered', () => {
      void this.onCallAnswered();
    });
    ua.on('call-ended', (reason: string) => {
      void this.onSipCallEnded(reason);
    });
  }

  private async onIncomingCall(handle: IncomingCallHandleLike): Promise<void> {
    const { logger, metrics } = this.deps;
    metrics.inc('calls.total');
    const profile = this.deps.store.profile;

    if (this.state !== 'IDLE') {
      logger.info(`Incoming SIP call while busy (state ${this.state}); responding 486`);
      handle.reject(486);
      return;
    }
    if (!profile.enabled) {
      logger.info('Incoming SIP call while disabled; responding 603');
      handle.reject(603);
      return;
    }

    const client = this.deps.getClient();
    const textChannel = client && profile.notificationChannelId
      ? (client.channels.cache.get(profile.notificationChannelId) as TextChannel | undefined)
      : undefined;
    const voiceChannel = client && profile.voiceChannelId
      ? (client.channels.cache.get(profile.voiceChannelId) as VoiceChannel | undefined)
      : undefined;

    if (!client?.user || !textChannel || !voiceChannel || !profile.guildId) {
      logger.error('Incoming SIP call but Discord destination is not configured (run /sip setup)');
      handle.reject(603);
      return;
    }
    const voicePerms = voiceChannel.permissionsFor(client.user);
    if (!voicePerms?.has(PermissionsBitField.Flags.Connect)) {
      logger.error(`Bot lacks Connect permission in ${voiceChannel.name}`);
      handle.reject(603);
      return;
    }
    const textPerms = textChannel.permissionsFor(client.user);
    if (!textPerms?.has(PermissionsBitField.Flags.SendMessages) || !textPerms?.has(PermissionsBitField.Flags.EmbedLinks)) {
      logger.error(`Bot lacks SendMessages/EmbedLinks permission in ${textChannel.name}`);
      handle.reject(603);
      return;
    }

    this.summary = {
      caller: handle.caller,
      startedAt: Date.now(),
      answeredAt: null,
      answeredBy: null,
      endedAt: null,
      endReason: null,
    };
    this.voiceChannelName = voiceChannel.name;
    this.pendingHandle = handle;
    this.setState('RINGING');
    this.ua?.setBusy(true);
    logger.info('Incoming SIP call received');

    try {
      this.notification = await this.notifier.post(textChannel, this.notificationState('ringing'));
    } catch (err) {
      logger.warn(`Failed to post call notification: ${(err as Error).message}`);
    }

    try {
      await this.joinVoice(voiceChannel);
    } catch (err) {
      logger.error(
        `Failed to join Discord voice channel "${voiceChannel.name}": ${(err as Error).message} ` +
          '(check Connect/Speak permissions and DAVE status via `npm run diag`)',
      );
      handle.reject(603);
      await this.finishEnd('discord-disconnect');
      return;
    }

    const ringSeconds = Math.max(5, profile.ringTimeoutSeconds);
    this.ringTimer = setTimeout(() => {
      void this.onRingTimeout();
    }, ringSeconds * 1000);
    this.ringTimer.unref?.();

    // Guard on RINGING: a manual answer may have raced ahead while joining.
    if (profile.autoAnswer && this.isRinging()) {
      const humans = voiceChannel.members.filter((m) => m.id !== client.user!.id).size;
      if (humans > 0 || profile.answerWhenEmpty) {
        logger.info('Auto-answering incoming call');
        void this.answer('auto-answer').catch((e) => logger.warn(`Auto-answer failed: ${e.message}`));
      }
    }
  }

  private async joinVoice(voiceChannel: VoiceChannel): Promise<void> {
    // Cancel a pending delayed leave from a previous call and reuse the connection if possible.
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
    if (this.connection && this.connection.joinConfig.channelId === voiceChannel.id) {
      // already connected to the right channel; bridge is recreated per call below
    } else {
      this.connection?.destroy();
      this.connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: voiceChannel.guild.id,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: false,
      });
    }
    if (!this.ua) throw new Error('SIP UA unavailable');
    this.bridge = new AudioBridge({
      connection: this.connection,
      sip: this.ua,
      logger: this.deps.logger,
      metrics: this.deps.metrics,
      isIgnoredUser: (userId) => {
        if (userId === this.deps.getClient()?.user?.id) return true;
        const member = voiceChannel.members.get(userId);
        return member?.user.bot ?? false;
      },
      onVoiceLost: () => {
        void this.onVoiceLost();
      },
      discordOpusBitrate: this.deps.env.discordOpusBitrate,
      discordOpusComplexity: this.deps.env.discordOpusComplexity,
      discordVoiceMono: this.deps.env.discordVoiceMono,
      sipOpusBitrate: this.deps.env.sipOpusBitrate,
    });
    await this.bridge.startRinging();
  }

  private async onCallAnswered(): Promise<void> {
    if (this.state !== 'CONNECTING' && this.state !== 'RINGING') return;
    this.clearRingTimer();
    await this.bridge?.goLive();
    if (this.summary) {
      this.summary.answeredAt = Date.now();
      if (!this.summary.answeredBy) this.summary.answeredBy = 'Discord user';
    }
    this.setState('ACTIVE');
    this.deps.metrics.inc('calls.answered');
    // ('Bidirectional audio bridge active' is logged by AudioBridge.goLive.)
    await this.updateNotification('active');
    this.durationTimer = setInterval(() => {
      void this.updateNotification('active');
    }, DURATION_UPDATE_MS);
    this.durationTimer.unref?.();
  }

  private async onSipCallEnded(reason: string): Promise<void> {
    if (this.shuttingDown) return;
    if (this.state === 'RINGING') {
      // Caller hung up before answer (CANCEL) or the pending call otherwise ended.
      this.deps.logger.info(`Remote party cancelled before answer (${reason})`);
      await this.finishEnd(reason === 'cancelled' ? 'cancelled' : 'remote-hangup');
    } else if (this.state === 'CONNECTING' || this.state === 'ACTIVE') {
      this.deps.logger.info(`Call terminated by remote party (${reason})`);
      await this.finishEnd('remote-hangup');
    }
  }

  private async onRingTimeout(): Promise<void> {
    if (this.state !== 'RINGING') return;
    this.deps.logger.info('No answer within ring timeout; rejecting SIP call (480)');
    // 480 lets the provider apply voicemail/forwarding rules.
    this.pendingHandle?.reject(480);
    this.deps.metrics.inc('calls.missed');
    await this.finishEnd('missed');
  }

  private async onVoiceLost(): Promise<void> {
    if (this.state === 'ACTIVE' || this.state === 'CONNECTING' || this.state === 'RINGING') {
      this.deps.logger.error('Discord voice lost during call; terminating SIP call');
      try {
        await this.ua?.hangup();
      } catch {
        /* best effort */
      }
      await this.finishEnd('discord-disconnect');
    }
  }

  // ---------------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------------

  /** Idempotent teardown: safe to call from every event path. */
  private async finishEnd(reason: EndReason): Promise<void> {
    if (this.ending) return;
    this.ending = true;
    try {
      this.clearCallTimers();
      if (this.summary) {
        this.summary.endedAt = Date.now();
        this.summary.endReason = reason;
      }
      if (reason === 'rejected') this.deps.metrics.inc('calls.rejected');
      if (reason === 'missed') this.deps.metrics.inc('calls.missed');

      await this.updateNotification('ended');
      this.deps.logger.info('Audio resources released');

      const delaySec = this.deps.store.profile.disconnectDelaySeconds;
      await this.bridge?.stop();
      this.bridge = null;
      this.pendingHandle = null;

      const leave = () => {
        try {
          this.connection?.destroy();
        } catch {
          /* already destroyed */
        }
        this.connection = null;
        this.leaveTimer = null;
      };
      if (delaySec > 0 && !this.shuttingDown) {
        this.leaveTimer = setTimeout(leave, delaySec * 1000);
        this.leaveTimer.unref?.();
      } else {
        leave();
      }

      this.notification = null;
      this.ua?.setBusy(false);
      this.deps.metrics.resetCallCounters();
      this.summary = null;

      if (!this.shuttingDown) {
        const enabled = this.deps.store.profile.enabled;
        this.setState(this.sipRegistered() ? (enabled ? 'IDLE' : 'DISABLED') : enabled ? 'REGISTERING' : 'DISABLED');
        if (this.state === 'IDLE') this.deps.logger.info('Waiting for incoming calls');
      }
    } finally {
      this.ending = false;
    }
  }

  private notificationState(kind: 'ringing' | 'active' | 'ended'): NotificationState {
    const profile = this.deps.store.profile;
    const summary = this.summary;
    const callerNumber = summary
      ? profile.showCallerId && !profile.maskCallerId
        ? summary.caller.number
        : maskCallerId(summary.caller.number)
      : '';
    return {
      kind,
      callerNumber,
      showCallerId: profile.showCallerId,
      maskCallerId: profile.maskCallerId,
      voiceChannelName: this.voiceChannelName,
      answeredBy: summary?.answeredBy ?? null,
      startedAt: summary?.startedAt ?? null,
      endedReason: summary?.endReason ?? null,
      durationMs:
        summary?.answeredAt != null
          ? (summary.endedAt ?? Date.now()) - summary.answeredAt
          : null,
      mutedCaller: this.bridge?.mutedCaller ?? false,
      mutedDiscord: this.bridge?.mutedDiscord ?? false,
    };
  }

  private async updateNotification(kind: 'ringing' | 'active' | 'ended'): Promise<void> {
    if (!this.notification) return;
    try {
      await this.notifier.update(this.notification, this.notificationState(kind));
    } catch (err) {
      this.deps.logger.debug(`Notification update failed: ${(err as Error).message}`);
    }
  }

  private clearRingTimer(): void {
    if (this.ringTimer) clearTimeout(this.ringTimer);
    this.ringTimer = null;
  }

  private clearCallTimers(): void {
    this.clearRingTimer();
    if (this.durationTimer) clearInterval(this.durationTimer);
    this.durationTimer = null;
  }

  private setState(next: CallState): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.deps.logger.debug(`Call state ${prev} -> ${next}`);
  }
}
