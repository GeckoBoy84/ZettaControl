import { MessageFlags } from 'discord.js';
import type { Command } from '../interactions.ts';
import { managedPanels, resolveActor } from '../lib/access.ts';
import { AUDIT_RETENTION_DAYS } from '../lib/audit.ts';
import { UserFacingError } from '../lib/replies.ts';
import { NOT_MANAGER } from '../components/audit.ts';
import { renderAudit } from '../views/audit.ts';
import { guildSlashCommand, managedPanelAutocomplete, panelServerAutocomplete } from './shared.ts';

export const auditCommand: Command = {
	data: guildSlashCommand('audit', 'See who did what with this Discord server\'s panels')
		.addSubcommand((sub) =>
			sub
				.setName('view')
				.setDescription(`Actions on this server's panels, newest first (kept ${AUDIT_RETENTION_DAYS} days)`)
				.addStringOption((option) => option.setName('panel').setDescription('Only this panel').setAutocomplete(true))
				.addStringOption((option) => option.setName('server').setDescription('Only this game server (pick a panel first)').setAutocomplete(true))
				.addUserOption((option) => option.setName('user').setDescription('Only this person')),
		),

	async autocomplete(interaction) {
		const actor = await resolveActor(interaction);
		if (!actor.isManager) return interaction.respond([]);
		if (interaction.options.getFocused(true).name === 'panel') return managedPanelAutocomplete(interaction, (panel) => panel.scope === 'guild');
		const panelId = interaction.options.getString('panel');
		await panelServerAutocomplete(interaction, (await managedPanels(actor)).find((row) => row.id === panelId && row.scope === 'guild'));
	},

	async execute(interaction) {
		const actor = await resolveActor(interaction);
		if (!actor.guildId) throw new UserFacingError('Use this in a Discord server the bot has been added to.');
		if (!actor.isManager) throw new UserFacingError(NOT_MANAGER);

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		await interaction.editReply(
			await renderAudit(
				actor.guildId,
				{
					panelId: interaction.options.getString('panel') ?? undefined,
					serverId: interaction.options.getString('server') ?? undefined,
					userId: interaction.options.getUser('user')?.id,
				},
				0,
			),
		);
	},
};
