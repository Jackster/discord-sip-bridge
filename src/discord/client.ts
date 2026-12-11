/**
 * Discord client, slash-command registration and interaction routing for
 * discord-sip-bridge.
 *
 * The bridge core is reached only through the {@link BotServices} interface
 * implemented by the host; this module owns permission helpers, command
 * definitions and the mapping from Discord interactions to service calls.
 * Wizard component interactions (`wizard:*`) are handled by the wizard's own
 * collector (see wizard.ts) and are deliberately ignored here.
 */
import {
  ChannelType,
  Client,
  Collection,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  GuildMember,
  PermissionFlagsBits,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  type BaseInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type SlashCommandStringOption,
} from 'discord.js';
import { maskCallerId, type CallSummary, type EnvConfig, type SipProfileConfig } from '../core/types';
import { BUTTON_IDS, buildCallButtons, buildKeypadButtons } from './notifications';
import { startSetupWizard } from './wizard';

export { BUTTON_IDS };

export interface BotLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}

/**
 * Services the host (bridge core) provides to the Discord layer.
 * Permission checks are NOT part of this interface: they live in this
 * module ({@link isAdminMember} / {@link canControlCall}) so there is a
 * single source of truth based on the current profile.
 */
export interface BotServices {
  env: EnvConfig;
  logger: BotLogger;
  profile(): SipProfileConfig;
  updateProfile(patch: Partial<SipProfileConfig>): Promise<SipProfileConfig>;
  callState(): string;
  callSummary(): CallSummary | null;
  sipRegistered(): boolean;
  controllerAnswer(userTag: string): Promise<void>;
  controllerReject(userTag: string): Promise<void>;
  controllerHangup(userTag: string): Promise<void>;
  controllerSetMuted(side: 'caller' | 'discord', muted: boolean, userTag: string): Promise<void>;
  controllerSendDtmf(digits: string, userTag: string): Promise<void>;
  registerSip(): Promise<void>;
  unregisterSip(): Promise<void>;
  runDiagnostics(): Promise<{ lines: string[] }>;
  metricsSnapshot(): Record<string, string | number>;
  /** Sanitised per-direction audio statistics (counts/levels only, no audio/identifiers). */
  audioStats(): Record<string, string | number>;
}

/**
 * True when the member holds the Discord Administrator permission.
 * The profile argument is accepted for call-site symmetry with
 * {@link canControlCall}; administrator checks do not consult the profile.
 */
export function isAdminMember(m: GuildMember, _profile?: SipProfileConfig): boolean {
  if (!m) return false;
  const permissions: unknown = (m as { permissions?: unknown }).permissions;
  if (typeof permissions === 'string') {
    try {
      return new PermissionsBitField(BigInt(permissions)).has(PermissionFlagsBits.Administrator);
    } catch {
      return false;
    }
  }
  const has = (permissions as { has?: unknown } | null | undefined)?.has;
  if (typeof has !== 'function') return false;
  return Boolean(
    (has as (permission: unknown) => boolean).call(permissions, PermissionFlagsBits.Administrator),
  );
}

/**
 * May this member control a call?
 *
 * Administrators always may. Otherwise the member must hold at least one
 * role in `profile.allowedRoleIds`. When `allowedRoleIds` is empty, only
 * administrators may control calls.
 */
export function canControlCall(m: GuildMember, profile: SipProfileConfig): boolean {
  if (!m || !profile) return false;
  if (isAdminMember(m, profile)) return true;
  const allowedRoleIds = profile.allowedRoleIds ?? [];
  if (allowedRoleIds.length === 0) return false;
  const cache = (m.roles as { cache?: { has?: unknown } } | undefined)?.cache;
  if (!cache || typeof cache.has !== 'function') return false;
  const has = cache.has as (id: string) => boolean;
  return allowedRoleIds.some((roleId) => {
    try {
      return Boolean(has.call(cache, roleId));
    } catch {
      return false;
    }
  });
}

/**
 * Guild binding (deployment safety): the bot must only be administered/
 * controlled from ONE explicitly authorised Discord server.
 * Precedence: DISCORD_GUILD_ID env (hard bind) > profile.guildId (set by the
 * first completed /sip setup) > unbound (first guild to configure wins).
 */
export function guildBindingAllows(env: EnvConfig, profile: SipProfileConfig, guildId: string | null): boolean {
  if (!guildId) return false;
  if (env.discordGuildId) return guildId === env.discordGuildId;
  if (profile.guildId) return guildId === profile.guildId;
  return true;
}

/** True if `userId` is the configured bot owner (DISCORD_OWNER_ID). */
export function isBotOwner(env: EnvConfig, userId: string | undefined | null): boolean {
  return Boolean(env.discordOwnerId && userId && env.discordOwnerId === userId);
}

const GUILD_BINDING_DENIAL =
  'This bot is bound to a different Discord server (or not set up yet). ' +
  'Run /sip setup in the intended server first; administrators of other servers cannot reconfigure this bot.';

export function canAdminister(env: EnvConfig, member: GuildMember | null, profile: SipProfileConfig, userId: string): boolean {
  if (isBotOwner(env, userId)) return true;
  return member !== null && isAdminMember(member, profile);
}

export function canControl(env: EnvConfig, member: GuildMember | null, profile: SipProfileConfig, userId: string): boolean {
  if (isBotOwner(env, userId)) return true;
  return member !== null && canControlCall(member, profile);
}

const DTMF_PATTERN = /^[0-9*#]+$/;
const DTMF_MAX_LENGTH = 32;

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

/** Error message safe to show to Discord users: secrets are redacted and length capped. */
function safeErrorMessage(err: unknown, svc: BotServices): string {
  let message = err instanceof Error ? err.message : String(err);
  for (const secret of [svc.env.discordToken, svc.env.sipPassword]) {
    if (secret) message = message.split(secret).join('[redacted]');
  }
  return truncate(message || 'Unknown error', 500);
}

function resolveGuildMember(interaction: BaseInteraction): GuildMember | null {
  const member: unknown = interaction.member;
  if (!member) return null;
  if (member instanceof GuildMember) return member;

  const cached = interaction.guild?.members.cache.get(interaction.user.id);
  if (cached) return cached;

  // APIInteractionGuildMember shape (permissions bitfield string + role id array).
  const apiMember = member as { permissions?: unknown; roles?: unknown };
  if (typeof apiMember.permissions === 'string' && Array.isArray(apiMember.roles)) {
    try {
      const cache = new Collection<string, unknown>();
      for (const roleId of apiMember.roles as string[]) cache.set(roleId, {});
      return {
        permissions: new PermissionsBitField(BigInt(apiMember.permissions)),
        roles: { cache },
      } as unknown as GuildMember;
    } catch {
      return null;
    }
  }

  // Structural (GuildMember-like) member objects.
  const maybe = member as GuildMember;
  if (maybe.permissions && maybe.roles) return maybe;
  return null;
}

function sideOption(interaction: ChatInputCommandInteraction): 'caller' | 'discord' {
  const side = interaction.options.getString('side', true);
  return side === 'discord' ? 'discord' : 'caller';
}

function buildSlashCommands() {
  const muteSideOption = (option: SlashCommandStringOption): SlashCommandStringOption =>
    option
      .setName('side')
      .setDescription('Which side to mute')
      .setRequired(true)
      .addChoices(
        { name: 'Caller (SIP side)', value: 'caller' },
        { name: 'Discord mic', value: 'discord' },
      );

  const sip = new SlashCommandBuilder()
    .setName('sip')
    .setDescription('Manage the SIP telephone bridge')
    .addSubcommand((sub) =>
      sub.setName('setup').setDescription('Run the guided setup wizard'),
    )
    .addSubcommand((sub) => sub.setName('status').setDescription('Show bridge status'))
    .addSubcommand((sub) =>
      sub.setName('audio-stats').setDescription('Show per-direction audio pipeline statistics'),
    )
    .addSubcommand((sub) =>
      sub.setName('register').setDescription('Register with the SIP provider'),
    )
    .addSubcommand((sub) =>
      sub.setName('unregister').setDescription('Unregister from the SIP provider'),
    )
    .addSubcommand((sub) =>
      sub.setName('test').setDescription('Run bridge diagnostics'),
    )
    .addSubcommand((sub) => sub.setName('config').setDescription('Show the current profile'))
    .addSubcommand((sub) => sub.setName('enable').setDescription('Enable the bridge profile'))
    .addSubcommand((sub) => sub.setName('disable').setDescription('Disable the bridge profile'))
    .addSubcommand((sub) =>
      sub
        .setName('set-voice-channel')
        .setDescription('Set the destination voice channel')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Destination voice channel')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildVoice),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('set-text-channel')
        .setDescription('Set the call notification text channel')
        .addChannelOption((option) =>
          option
            .setName('channel')
            .setDescription('Notification text channel')
            .setRequired(true)
            .addChannelTypes(ChannelType.GuildText),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('auto-answer')
        .setDescription('Toggle automatic answering of incoming calls')
        .addBooleanOption((option) =>
          option.setName('enabled').setDescription('Auto-answer incoming calls').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('ring-timeout')
        .setDescription('Seconds to ring before giving up on an incoming call')
        .addIntegerOption((option) =>
          option
            .setName('seconds')
            .setDescription('Ring timeout in seconds (5-300)')
            .setRequired(true)
            .setMinValue(5)
            .setMaxValue(300),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('allowed-role')
        .setDescription('Add a role whose members may control calls')
        .addRoleOption((option) =>
          option.setName('role').setDescription('Role allowed to control calls').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('caller-id')
        .setDescription('Show the full caller number in notifications')
        .addBooleanOption((option) =>
          option.setName('show').setDescription('Show full caller number').setRequired(true),
        ),
    );

  const call = new SlashCommandBuilder()
    .setName('call')
    .setDescription('Control the current telephone call')
    .addSubcommand((sub) => sub.setName('answer').setDescription('Answer the ringing call'))
    .addSubcommand((sub) => sub.setName('reject').setDescription('Reject the ringing call'))
    .addSubcommand((sub) => sub.setName('hangup').setDescription('Hang up the current call'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Show the current call status'))
    .addSubcommand((sub) =>
      sub
        .setName('mute')
        .setDescription('Mute the caller or the Discord mic')
        .addStringOption(muteSideOption),
    )
    .addSubcommand((sub) =>
      sub
        .setName('unmute')
        .setDescription('Unmute the caller or the Discord mic')
        .addStringOption(muteSideOption),
    )
    .addSubcommand((sub) =>
      sub
        .setName('dtmf')
        .setDescription('Send DTMF digits to the caller')
        .addStringOption((option) =>
          option
            .setName('digits')
            .setDescription('Digits to send (0-9, *, #)')
            .setRequired(true)
            .setMaxLength(DTMF_MAX_LENGTH),
        ),
    );

  return [sip, call];
}

export function createBot(svc: BotServices): {
  client: Client;
  registerCommands(guildId?: string): Promise<void>;
} {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });
  const commands = buildSlashCommands();

  async function registerCommands(guildId?: string): Promise<void> {
    const clientId = svc.env.discordClientId;
    if (!clientId || !svc.env.discordToken) {
      throw new Error(
        'Cannot register Discord commands: DISCORD_CLIENT_ID / DISCORD_TOKEN is not configured',
      );
    }
    const rest = new REST({ version: '10' }).setToken(svc.env.discordToken);
    const body = commands.map((command) => command.toJSON());
    if (guildId) {
      await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body });
      svc.logger.info(`Registered guild slash commands for guild ${guildId}`);
    } else {
      await rest.put(Routes.applicationCommands(clientId), { body });
      svc.logger.info('Registered global slash commands');
    }
  }

  client.once(Events.ClientReady, (readyClient) => {
    svc.logger.info(`Connected to Discord as ${readyClient.user.tag}`);
    if (!svc.env.discordClientId) {
      svc.logger.warn(
        'DISCORD_CLIENT_ID is not configured; call registerCommands() after setting it so slash commands exist',
      );
    }
  });

  async function handleSipCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = resolveGuildMember(interaction);
    const profile = svc.profile();
    if (!canAdminister(svc.env, member, profile, interaction.user.id)) {
      await interaction.reply({
        content: 'You need the Administrator permission to use /sip commands.',
        ephemeral: true,
      });
      return;
    }
    if (!interaction.guildId) {
      await interaction.reply({
        content: 'This command can only be used in a guild.',
        ephemeral: true,
      });
      return;
    }
    if (!guildBindingAllows(svc.env, profile, interaction.guildId)) {
      await interaction.reply({ content: GUILD_BINDING_DENIAL, ephemeral: true });
      return;
    }

    const subcommand = interaction.options.getSubcommand();

    switch (subcommand) {
      case 'setup': {
        await startSetupWizard(interaction, svc);
        return;
      }

      case 'audio-stats': {
        const stats = svc.audioStats();
        const lines = Object.entries(stats)
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n');
        const embed = new EmbedBuilder()
          .setTitle('Audio pipeline statistics')
          .setColor(0x5865f2)
          .setDescription(
            'Per-direction counters (no audio content). `sipToDiscord.*` = caller→Discord, ' +
              '`discordToSip.*` = Discord→caller. Live values during a call; counters reset per call/boot.',
          )
          .addFields({ name: 'Statistics', value: truncate(lines || '(none — no active bridge)', 1024) });
        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }

      case 'status': {
        const channelName = (channelId: string): string => {
          if (!channelId) return 'Not set';
          const channel = interaction.guild?.channels.cache.get(channelId);
          return channel ? `#${channel.name}` : `<#${channelId}>`;
        };
        const roles =
          profile.allowedRoleIds.length > 0
            ? profile.allowedRoleIds.map((id) => `<@&${id}>`).join(' ')
            : 'None — administrators only';
        const metrics = Object.entries(svc.metricsSnapshot())
          .map(([key, value]) => `${key}: ${value}`)
          .join('\n');
        const embed = new EmbedBuilder()
          .setTitle('SIP bridge status')
          .setColor(0x5865f2)
          .addFields(
            { name: 'Discord', value: `Connected as ${interaction.client.user?.tag ?? 'unknown'}` },
            { name: 'SIP registered', value: svc.sipRegistered() ? 'Yes' : 'No', inline: true },
            { name: 'Call state', value: svc.callState(), inline: true },
            { name: 'Enabled', value: profile.enabled ? 'Yes' : 'No', inline: true },
            { name: 'Voice channel', value: channelName(profile.voiceChannelId), inline: true },
            {
              name: 'Notification channel',
              value: channelName(profile.notificationChannelId),
              inline: true,
            },
            { name: 'Auto-answer', value: profile.autoAnswer ? 'Yes' : 'No', inline: true },
            {
              name: 'Ring timeout',
              value: `${profile.ringTimeoutSeconds}s`,
              inline: true,
            },
            {
              name: 'Caller ID shown',
              value: profile.showCallerId && !profile.maskCallerId ? 'Yes' : 'No (masked)',
              inline: true,
            },
            { name: 'Allowed roles', value: truncate(roles, 1024) },
          );
        if (metrics) {
          embed.addFields({ name: 'Metrics', value: truncate(metrics, 1024) });
        }
        await interaction.reply({ embeds: [embed], ephemeral: true });
        return;
      }

      case 'register':
      case 'unregister': {
        try {
          if (subcommand === 'register') await svc.registerSip();
          else await svc.unregisterSip();
          await interaction.reply({
            content:
              subcommand === 'register'
                ? 'SIP registration requested.'
                : 'SIP unregistration requested.',
            ephemeral: true,
          });
        } catch (err) {
          svc.logger.error(`SIP ${subcommand} failed:`, err);
          await interaction.reply({
            content: `Failed to ${subcommand}: ${safeErrorMessage(err, svc)}`,
            ephemeral: true,
          });
        }
        return;
      }

      case 'test': {
        await interaction.deferReply({ ephemeral: true });
        try {
          const diagnostics = await svc.runDiagnostics();
          const text = diagnostics.lines.join('\n') || '(no diagnostic output)';
          await interaction.editReply({ content: truncate(text, 3800) });
        } catch (err) {
          svc.logger.error('Diagnostics failed:', err);
          await interaction.editReply({
            content: `Diagnostics failed: ${safeErrorMessage(err, svc)}`,
          });
        }
        return;
      }

      case 'config': {
        const json = truncate(JSON.stringify(svc.profile(), null, 2), 4000);
        await interaction.reply({
          embeds: [
            new EmbedBuilder()
              .setTitle('SIP bridge profile')
              .setDescription(`\`\`\`json\n${json}\n\`\`\``),
          ],
          ephemeral: true,
        });
        return;
      }

      case 'enable':
      case 'disable': {
        const enabled = subcommand === 'enable';
        await svc.updateProfile({ enabled });
        await interaction.reply({
          content: enabled ? 'SIP bridge profile enabled.' : 'SIP bridge profile disabled.',
          ephemeral: true,
        });
        return;
      }

      case 'set-voice-channel':
      case 'set-text-channel': {
        const channel = interaction.options.getChannel('channel', true);
        const isVoice = subcommand === 'set-voice-channel';
        await svc.updateProfile({
          guildId: interaction.guildId,
          ...(isVoice
            ? { voiceChannelId: channel.id }
            : { notificationChannelId: channel.id }),
        });
        await interaction.reply({
          content: `${isVoice ? 'Voice' : 'Notification text'} channel set to <#${channel.id}>.`,
          ephemeral: true,
        });
        return;
      }

      case 'auto-answer': {
        const enabled = interaction.options.getBoolean('enabled', true);
        await svc.updateProfile({ autoAnswer: enabled });
        await interaction.reply({
          content: `Auto-answer ${enabled ? 'enabled' : 'disabled'}.`,
          ephemeral: true,
        });
        return;
      }

      case 'ring-timeout': {
        const seconds = interaction.options.getInteger('seconds', true);
        await svc.updateProfile({ ringTimeoutSeconds: seconds });
        await interaction.reply({
          content: `Ring timeout set to ${seconds}s.`,
          ephemeral: true,
        });
        return;
      }

      case 'allowed-role': {
        const role = interaction.options.getRole('role', true);
        const current = svc.profile().allowedRoleIds ?? [];
        const alreadyAllowed = current.includes(role.id);
        await svc.updateProfile({
          guildId: interaction.guildId,
          allowedRoleIds: alreadyAllowed ? current : [...current, role.id],
        });
        await interaction.reply({
          content: alreadyAllowed
            ? `<@&${role.id}> is already allowed to control calls.`
            : `<@&${role.id}> can now control calls.`,
          ephemeral: true,
        });
        return;
      }

      case 'caller-id': {
        const show = interaction.options.getBoolean('show', true);
        await svc.updateProfile({ showCallerId: show });
        await interaction.reply({
          content: show
            ? 'Full caller numbers will be shown in notifications.'
            : 'Caller numbers will be masked in notifications.',
          ephemeral: true,
        });
        return;
      }

      default:
        await interaction.reply({ content: 'Unknown /sip subcommand.', ephemeral: true });
    }
  }

  async function handleCallCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = resolveGuildMember(interaction);
    const profile = svc.profile();
    if (!canControl(svc.env, member, profile, interaction.user.id)) {
      await interaction.reply({
        content:
          'You are not allowed to control calls. You need Administrator, or a role in the profile allowed roles.',
        ephemeral: true,
      });
      return;
    }
    if (!guildBindingAllows(svc.env, profile, interaction.guildId)) {
      await interaction.reply({ content: GUILD_BINDING_DENIAL, ephemeral: true });
      return;
    }

    const subcommand = interaction.options.getSubcommand();
    const userTag = interaction.user.tag;

    const runAndReply = async (action: () => Promise<void>, success: string): Promise<void> => {
      try {
        await action();
        await interaction.reply({ content: success, ephemeral: true });
      } catch (err) {
        svc.logger.error(`Call command ${subcommand} failed:`, err);
        await interaction.reply({
          content: `Failed: ${safeErrorMessage(err, svc)}`,
          ephemeral: true,
        });
      }
    };

    switch (subcommand) {
      case 'answer':
        await runAndReply(() => svc.controllerAnswer(userTag), 'Answer requested.');
        return;
      case 'reject':
        await runAndReply(() => svc.controllerReject(userTag), 'Reject requested.');
        return;
      case 'hangup':
        await runAndReply(() => svc.controllerHangup(userTag), 'Hang up requested.');
        return;
      case 'mute': {
        const side = sideOption(interaction);
        await runAndReply(
          () => svc.controllerSetMuted(side, true, userTag),
          `${side === 'caller' ? 'Caller' : 'Discord mic'} muted.`,
        );
        return;
      }
      case 'unmute': {
        const side = sideOption(interaction);
        await runAndReply(
          () => svc.controllerSetMuted(side, false, userTag),
          `${side === 'caller' ? 'Caller' : 'Discord mic'} unmuted.`,
        );
        return;
      }
      case 'dtmf': {
        const digits = interaction.options.getString('digits', true);
        if (!DTMF_PATTERN.test(digits) || digits.length > DTMF_MAX_LENGTH) {
          await interaction.reply({
            content: `Invalid DTMF digits. Use 0-9, * and # only (max ${DTMF_MAX_LENGTH} characters).`,
            ephemeral: true,
          });
          return;
        }
        await runAndReply(
          () => svc.controllerSendDtmf(digits, userTag),
          `Sent DTMF: ${digits}`,
        );
        return;
      }
      case 'status': {
        const summary = svc.callSummary();
        const fields: { name: string; value: string; inline?: boolean }[] = [
          { name: 'Call state', value: svc.callState(), inline: true },
          { name: 'SIP registered', value: svc.sipRegistered() ? 'Yes' : 'No', inline: true },
        ];
        if (summary) {
          const caller =
            summary.caller.number && (!profile.showCallerId || profile.maskCallerId)
              ? maskCallerId(summary.caller.number)
              : summary.caller.number || 'Unknown';
          fields.push(
            { name: 'Caller', value: caller, inline: true },
            { name: 'Answered by', value: summary.answeredBy ?? '—', inline: true },
            {
              name: 'Started',
              value: `<t:${Math.floor(summary.startedAt / 1000)}:R>`,
              inline: true,
            },
          );
          if (summary.endReason) {
            fields.push({ name: 'End reason', value: summary.endReason, inline: true });
          }
        } else {
          fields.push({ name: 'Current call', value: 'No call summary available' });
        }
        await interaction.reply({
          embeds: [new EmbedBuilder().setTitle('Call status').setColor(0x5865f2).addFields(fields)],
          ephemeral: true,
        });
        return;
      }
      default:
        await interaction.reply({ content: 'Unknown /call subcommand.', ephemeral: true });
    }
  }

  async function handleCallButton(interaction: ButtonInteraction): Promise<void> {
    const member = resolveGuildMember(interaction);
    const profile = svc.profile();
    if (!guildBindingAllows(svc.env, profile, interaction.guildId)) {
      await interaction.reply({ content: GUILD_BINDING_DENIAL, ephemeral: true });
      return;
    }
    if (!canControl(svc.env, member, profile, interaction.user.id)) {
      await interaction.reply({
        content: 'You are not allowed to control this call.',
        ephemeral: true,
      });
      return;
    }

    await interaction.deferUpdate();
    const userTag = interaction.user.tag;
    const customId = interaction.customId;

    try {
      if (customId === BUTTON_IDS.answer) {
        await svc.controllerAnswer(userTag);
        await interaction.followUp({ content: 'Answer requested.', ephemeral: true });
      } else if (customId === BUTTON_IDS.reject) {
        await svc.controllerReject(userTag);
        await interaction.followUp({ content: 'Reject requested.', ephemeral: true });
      } else if (customId === BUTTON_IDS.hangup) {
        await svc.controllerHangup(userTag);
        await interaction.followUp({ content: 'Hang up requested.', ephemeral: true });
      } else if (customId === BUTTON_IDS.muteCaller || customId === BUTTON_IDS.muteDiscord) {
        const side: 'caller' | 'discord' =
          customId === BUTTON_IDS.muteCaller ? 'caller' : 'discord';
        // The button label baked into the notification reflects current state.
        const label = (
          (interaction.component as { label?: unknown } | undefined)?.label ?? ''
        )
          .toString()
          .toLowerCase();
        const muted = !label.startsWith('unmute');
        await svc.controllerSetMuted(side, muted, userTag);
        await interaction.followUp({
          content: `${side === 'caller' ? 'Caller' : 'Discord mic'} ${muted ? 'muted' : 'unmuted'}.`,
          ephemeral: true,
        });
      } else if (customId === BUTTON_IDS.keypad) {
        await interaction.followUp({
          content: 'Send a DTMF digit:',
          components: buildKeypadButtons(),
          ephemeral: true,
        });
      } else if (customId.startsWith(BUTTON_IDS.keypadPrefix)) {
        const digit = customId.slice(BUTTON_IDS.keypadPrefix.length);
        await svc.controllerSendDtmf(digit, userTag);
        await interaction.followUp({ content: `Sent DTMF: ${digit}`, ephemeral: true });
      }
      // 'call:ended' and unknown call:* ids: acknowledged via deferUpdate, no-op.
    } catch (err) {
      svc.logger.error(`Call button ${customId} failed:`, err);
      await interaction.followUp({
        content: `Failed: ${safeErrorMessage(err, svc)}`,
        ephemeral: true,
      });
    }
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (interaction.isChatInputCommand()) {
        if (interaction.commandName === 'sip') await handleSipCommand(interaction);
        else if (interaction.commandName === 'call') await handleCallCommand(interaction);
        return;
      }

      if (interaction.isButton()) {
        // Wizard buttons/selects are owned by the wizard collector.
        if (interaction.customId.startsWith('wizard:')) return;
        if (!interaction.customId.startsWith('call:')) return;
        await handleCallButton(interaction);
        return;
      }
      // All other component interactions (including wizard:* selects) are
      // handled by their own collectors, never here, to avoid double-handling.
    } catch (err) {
      svc.logger.error('Failed to handle interaction:', err);
      try {
        if (interaction.isRepliable() && (interaction.replied || interaction.deferred)) {
          await interaction.followUp({
            content: `Something went wrong: ${safeErrorMessage(err, svc)}`,
            ephemeral: true,
          });
        } else if (interaction.isRepliable()) {
          await interaction.reply({
            content: `Something went wrong: ${safeErrorMessage(err, svc)}`,
            ephemeral: true,
          });
        }
      } catch {
        // Secondary reply failed (e.g. interaction expired); already logged.
      }
    }
  });

  return { client, registerCommands };
}

// Re-exported for callers that prefer a single discord-layer entry point.
export { buildCallButtons };
