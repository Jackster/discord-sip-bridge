/**
 * Call notification builders and sender for the Discord layer.
 *
 * Pure builders (embed / buttons / keypad) plus a thin {@link CallNotifier}
 * that posts and edits the notification message in a text channel. This
 * module owns the `call:*` component custom ids; `client.ts` re-exports
 * {@link BUTTON_IDS} and routes interactions by those ids.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type Message,
  type TextChannel,
} from 'discord.js';
import { formatDuration, maskCallerId } from '../core/types';

export type NotificationKind = 'ringing' | 'active' | 'ended';

export interface NotificationState {
  kind: NotificationKind;
  callerNumber: string;
  showCallerId: boolean;
  maskCallerId: boolean;
  voiceChannelName: string;
  answeredBy?: string | null;
  startedAt?: number | null;
  endedReason?: string | null;
  durationMs?: number | null;
  mutedCaller?: boolean;
  mutedDiscord?: boolean;
}

/** Custom ids for every call-notification component. Keep in sync with client.ts routing. */
export const BUTTON_IDS = {
  answer: 'call:answer',
  reject: 'call:reject',
  hangup: 'call:hangup',
  muteCaller: 'call:mute-caller',
  muteDiscord: 'call:mute-discord',
  keypad: 'call:keypad',
  ended: 'call:ended',
  keypadPrefix: 'call:keypad:',
} as const;

export const KEYPAD_DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

const COLOR_YELLOW = 0xfee75c;
const COLOR_GREEN = 0x57f287;
const COLOR_RED = 0xed4245;
const COLOR_GREY = 0x95a5a6;

function displayCallerNumber(s: NotificationState): string {
  const number = s.callerNumber?.trim() ? s.callerNumber : 'Unknown';
  if (number === 'Unknown') return number;
  // Mask whenever the caller id is not explicitly allowed to be shown.
  return !s.showCallerId || s.maskCallerId ? maskCallerId(number) : number;
}

function resolveDurationMs(s: NotificationState): number {
  if (s.durationMs !== null && s.durationMs !== undefined) return Math.max(0, s.durationMs);
  if (s.startedAt !== null && s.startedAt !== undefined) return Math.max(0, Date.now() - s.startedAt);
  return 0;
}

function endedTitle(reason: string | null | undefined): string {
  switch (reason) {
    case 'rejected':
      return 'Call rejected';
    case 'missed':
      return 'Missed call';
    case 'cancelled':
      return 'Call cancelled';
    default:
      return 'Call ended';
  }
}

function endedColor(reason: string | null | undefined): number {
  // Rejected / missed reads as an alert; a plain hangup or cancellation is neutral.
  return reason === 'rejected' || reason === 'missed' ? COLOR_RED : COLOR_GREY;
}

export function buildCallEmbed(s: NotificationState): EmbedBuilder {
  const caller = displayCallerNumber(s);
  const embed = new EmbedBuilder();

  if (s.kind === 'ringing') {
    embed
      .setTitle('Incoming telephone call')
      .setColor(COLOR_YELLOW)
      .addFields(
        { name: 'Caller', value: caller, inline: true },
        { name: 'Destination', value: s.voiceChannelName || '—', inline: true },
        { name: 'Status', value: 'Ringing', inline: true },
      );
    return embed;
  }

  if (s.kind === 'active') {
    const statusNotes: string[] = [];
    if (s.mutedCaller) statusNotes.push('caller muted');
    if (s.mutedDiscord) statusNotes.push('Discord mic muted');
    const status = statusNotes.length > 0 ? `Active — ${statusNotes.join(', ')}` : 'Active';

    embed
      .setTitle('Telephone call active')
      .setColor(COLOR_GREEN)
      .addFields(
        { name: 'Caller', value: caller, inline: true },
        { name: 'Answered by', value: s.answeredBy || '—', inline: true },
        { name: 'Voice channel', value: s.voiceChannelName || '—', inline: true },
        { name: 'Duration', value: formatDuration(resolveDurationMs(s)), inline: true },
        { name: 'Status', value: status, inline: true },
      );
    return embed;
  }

  // ended
  embed.setTitle(endedTitle(s.endedReason)).setColor(endedColor(s.endedReason));
  embed.addFields({ name: 'Caller', value: caller, inline: true });
  if (s.startedAt !== null && s.startedAt !== undefined) {
    embed.addFields({ name: 'Duration', value: formatDuration(resolveDurationMs(s)), inline: true });
  }
  embed.addFields({ name: 'Reason', value: s.endedReason || '—', inline: true });
  return embed;
}

export function buildCallButtons(
  kind: NotificationKind,
  opts?: { mutedCaller?: boolean; mutedDiscord?: boolean },
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();

  if (kind === 'ringing') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.answer)
        .setLabel('Answer')
        .setEmoji('▶')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.reject)
        .setLabel('Reject')
        .setStyle(ButtonStyle.Danger),
    );
    return row;
  }

  if (kind === 'active') {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.hangup)
        .setLabel('Hang up')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.muteCaller)
        .setLabel(opts?.mutedCaller ? 'Unmute caller' : 'Mute caller')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.muteDiscord)
        .setLabel(opts?.mutedDiscord ? 'Unmute Discord mic' : 'Mute Discord mic')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(BUTTON_IDS.keypad)
        .setLabel('Keypad')
        .setStyle(ButtonStyle.Secondary),
    );
    return row;
  }

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(BUTTON_IDS.ended)
      .setLabel('Call ended')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true),
  );
  return row;
}

/** One keypad row (4 digits). Row indexes: 0 = 1-4, 1 = 5-8, 2 = 9,*,0,#. */
export function buildKeypadRow(digitsRow: number): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  const start = Math.max(0, digitsRow) * 4;
  for (const digit of KEYPAD_DIGITS.slice(start, start + 4)) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${BUTTON_IDS.keypadPrefix}${digit}`)
        .setLabel(digit)
        .setStyle(ButtonStyle.Secondary),
    );
  }
  return row;
}

/**
 * Keypad as component rows for an ephemeral reply. Discord allows at most
 * 5 buttons per row, so the 12 digits are split into 3 rows of 4.
 */
export function buildKeypadButtons(): ActionRowBuilder<ButtonBuilder>[] {
  return [buildKeypadRow(0), buildKeypadRow(1), buildKeypadRow(2)];
}

export interface NotifierLogger {
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

function isUnknownMessageError(err: unknown): boolean {
  // DiscordAPIError 10008 = "Unknown Message" (message was deleted).
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 10008
  );
}

/**
 * Posts and edits call notifications. `update` is best-effort: editing a
 * deleted message (DiscordAPIError 10008) is swallowed silently, other
 * failures are logged and swallowed so a notification problem never
 * tears down a live call.
 */
export class CallNotifier {
  private readonly logger: NotifierLogger;

  constructor(logger?: NotifierLogger) {
    this.logger = logger ?? console;
  }

  async post(channel: TextChannel, s: NotificationState): Promise<Message> {
    return channel.send({
      embeds: [buildCallEmbed(s)],
      components: [buildCallButtons(s.kind, s)],
    });
  }

  async update(msg: Message | null, s: NotificationState): Promise<void> {
    if (!msg) return;
    try {
      await msg.edit({
        embeds: [buildCallEmbed(s)],
        components: [buildCallButtons(s.kind, s)],
      });
    } catch (err) {
      if (isUnknownMessageError(err)) return;
      this.logger.error('Failed to update call notification message:', err);
    }
  }
}
