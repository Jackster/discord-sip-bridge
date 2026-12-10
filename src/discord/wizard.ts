/**
 * Guided `/sip setup` wizard.
 *
 * One ephemeral message with channel/role selects and toggle/save/cancel
 * buttons, driven by a message-component collector scoped to the invoking
 * user (5 minute timeout). Selections mutate an in-memory draft only;
 * nothing is persisted until the user presses "Save & finish", at which
 * point the draft is handed to `svc.updateProfile` and diagnostics are
 * appended to the final summary.
 */
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  RoleSelectMenuBuilder,
  type ChatInputCommandInteraction,
  type Message,
  type MessageComponentInteraction,
} from 'discord.js';
import type { SipProfileConfig } from '../core/types';
import type { BotServices } from './client';

const WIZARD_TIMEOUT_MS = 5 * 60 * 1000;

const CUSTOM_ID = {
  voiceChannel: 'wizard:voice',
  textChannel: 'wizard:text',
  roles: 'wizard:roles',
  autoAnswer: 'wizard:auto-answer',
  save: 'wizard:save',
  cancel: 'wizard:cancel',
} as const;

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

function channelMention(channelId: string): string {
  return channelId ? `<#${channelId}>` : 'Not set';
}

function rolesSummary(roleIds: string[]): string {
  if (roleIds.length === 0) return 'None — administrators only';
  const shown = roleIds.slice(0, 5).map((id) => `<@&${id}>`).join(' ');
  const extra = roleIds.length > 5 ? ` +${roleIds.length - 5} more` : '';
  return `${shown}${extra}`;
}

function buildSummaryEmbed(
  svc: BotServices,
  draft: SipProfileConfig,
  opts?: { saved?: boolean; diagnosticLines?: string[]; cancelled?: boolean },
): EmbedBuilder {
  const credentialsConfigured = Boolean(
    svc.env.sipUsername && svc.env.sipPassword && svc.env.sipHost,
  );
  let sipRegistered = false;
  try {
    sipRegistered = svc.sipRegistered();
  } catch {
    sipRegistered = false;
  }

  const embed = new EmbedBuilder()
    .setTitle(opts?.cancelled ? 'SIP setup cancelled' : opts?.saved ? 'SIP setup saved' : 'SIP setup wizard')
    .setColor(opts?.cancelled ? 0x95a5a6 : 0x5865f2)
    .addFields(
      {
        name: 'SIP credentials configured',
        value: credentialsConfigured ? 'Yes' : 'No — set SIP_HOST / SIP_USERNAME / SIP_PASSWORD',
        inline: true,
      },
      { name: 'SIP registered', value: sipRegistered ? 'Yes' : 'No', inline: true },
      { name: 'Enabled', value: draft.enabled ? 'Yes' : 'No', inline: true },
      { name: 'Voice channel', value: channelMention(draft.voiceChannelId), inline: true },
      {
        name: 'Notification channel',
        value: channelMention(draft.notificationChannelId),
        inline: true,
      },
      {
        name: 'Caller ID shown',
        value: draft.showCallerId && !draft.maskCallerId ? 'Yes' : 'No (masked)',
        inline: true,
      },
      { name: 'Auto-answer', value: draft.autoAnswer ? 'On' : 'Off', inline: true },
      { name: 'Ring timeout', value: `${draft.ringTimeoutSeconds}s`, inline: true },
      { name: 'Allowed roles', value: truncate(rolesSummary(draft.allowedRoleIds), 1024) },
    );

  if (opts?.diagnosticLines && opts.diagnosticLines.length > 0) {
    embed.addFields({
      name: 'Diagnostics',
      value: truncate(`\`\`\`\n${opts.diagnosticLines.join('\n')}\n\`\`\``, 1024),
    });
  }
  return embed;
}

type WizardComponentRow =
  | ActionRowBuilder<ChannelSelectMenuBuilder>
  | ActionRowBuilder<RoleSelectMenuBuilder>
  | ActionRowBuilder<ButtonBuilder>;

function buildComponents(
  draft: SipProfileConfig,
  disabled: boolean,
): WizardComponentRow[] {
  const voiceRow = new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
    new ChannelSelectMenuBuilder()
      .setCustomId(CUSTOM_ID.voiceChannel)
      .setPlaceholder('Destination voice channel')
      .setMinValues(1)
      .setMaxValues(1)
      .addChannelTypes(ChannelType.GuildVoice)
      .setDisabled(disabled),
  );
  const textRow = new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(
    new ChannelSelectMenuBuilder()
      .setCustomId(CUSTOM_ID.textChannel)
      .setPlaceholder('Notification text channel')
      .setMinValues(1)
      .setMaxValues(1)
      .addChannelTypes(ChannelType.GuildText)
      .setDisabled(disabled),
  );
  const rolesRow = new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(
    new RoleSelectMenuBuilder()
      .setCustomId(CUSTOM_ID.roles)
      .setPlaceholder('Allowed roles (optional)')
      .setMinValues(0)
      .setMaxValues(5)
      .setDisabled(disabled),
  );
  const buttonRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID.autoAnswer)
      .setLabel(draft.autoAnswer ? 'Auto-answer: On' : 'Auto-answer: Off')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID.save)
      .setLabel('Save & finish')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID.cancel)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
  );
  return [voiceRow, textRow, rolesRow, buttonRow];
}

export async function startSetupWizard(
  interaction: ChatInputCommandInteraction,
  svc: BotServices,
): Promise<void> {
  // In-memory draft only; persisted on Save via svc.updateProfile.
  const current = svc.profile();
  const draft: SipProfileConfig = {
    ...current,
    guildId: interaction.guildId ?? current.guildId,
    allowedRoleIds: [...current.allowedRoleIds],
  };

  await interaction.reply({
    embeds: [buildSummaryEmbed(svc, draft)],
    components: buildComponents(draft, false),
    ephemeral: true,
  });

  const message: Message = (await interaction.fetchReply()) as unknown as Message;

  let finished = false;

  const collector = message.createMessageComponentCollector({
    filter: (i: MessageComponentInteraction) =>
      i.user.id === interaction.user.id && i.customId.startsWith('wizard:'),
    time: WIZARD_TIMEOUT_MS,
  });

  collector.on('collect', (i: MessageComponentInteraction) => {
    void handleWizardInteraction(i).catch((err: unknown) => {
      svc.logger.error('Setup wizard interaction failed:', err);
    });
  });

  collector.on('end', () => {
    if (finished) return;
    void (async () => {
      try {
        await interaction.editReply({
          content: 'Setup wizard timed out — re-run /sip setup',
          embeds: [buildSummaryEmbed(svc, draft)],
          components: buildComponents(draft, true),
        });
      } catch (err) {
        svc.logger.warn('Failed to disable timed-out setup wizard:', err);
      }
    })();
  });

  async function handleWizardInteraction(i: MessageComponentInteraction): Promise<void> {
    if (i.isChannelSelectMenu() && i.customId === CUSTOM_ID.voiceChannel) {
      draft.voiceChannelId = i.values[0] ?? '';
      await i.update({
        embeds: [buildSummaryEmbed(svc, draft)],
        components: buildComponents(draft, false),
      });
      return;
    }

    if (i.isChannelSelectMenu() && i.customId === CUSTOM_ID.textChannel) {
      draft.notificationChannelId = i.values[0] ?? '';
      await i.update({
        embeds: [buildSummaryEmbed(svc, draft)],
        components: buildComponents(draft, false),
      });
      return;
    }

    if (i.isRoleSelectMenu() && i.customId === CUSTOM_ID.roles) {
      draft.allowedRoleIds = [...i.values];
      await i.update({
        embeds: [buildSummaryEmbed(svc, draft)],
        components: buildComponents(draft, false),
      });
      return;
    }

    if (i.isButton() && i.customId === CUSTOM_ID.autoAnswer) {
      draft.autoAnswer = !draft.autoAnswer;
      await i.update({
        embeds: [buildSummaryEmbed(svc, draft)],
        components: buildComponents(draft, false),
      });
      return;
    }

    if (i.isButton() && i.customId === CUSTOM_ID.cancel) {
      finished = true;
      collector.stop('cancelled');
      await i.update({
        embeds: [buildSummaryEmbed(svc, draft, { cancelled: true })],
        components: [],
      });
      return;
    }

    if (i.isButton() && i.customId === CUSTOM_ID.save) {
      finished = true;
      collector.stop('saved');
      // Acknowledge immediately; profile save + diagnostics may take a while.
      await i.deferUpdate();
      await svc.updateProfile({
        ...draft,
        guildId: interaction.guildId ?? draft.guildId,
        allowedRoleIds: [...draft.allowedRoleIds],
      });
      let diagnosticLines: string[] = [];
      try {
        const diagnostics = await svc.runDiagnostics();
        diagnosticLines = diagnostics.lines.slice(0, 6);
      } catch (err) {
        svc.logger.warn('Diagnostics after setup wizard save failed:', err);
        diagnosticLines = ['(diagnostics unavailable)'];
      }
      await interaction.editReply({
        embeds: [buildSummaryEmbed(svc, draft, { saved: true, diagnosticLines })],
        components: [],
      });
    }
  }
}
