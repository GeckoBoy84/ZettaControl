import { MessageFlags } from 'discord.js';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { auditLog, type PanelRow } from '../db/schema.ts';
import type { Command } from '../interactions.ts';
import { managedPanels, resolveActor } from '../lib/access.ts';
import { AUDIT_ACTIONS, AUDIT_RETENTION_DAYS, type AuditAction } from '../lib/audit.ts';
import { truncate } from '../lib/format.ts';
import { listServersCached } from '../lib/panels.ts';
import { embed, UserFacingError } from '../lib/replies.ts';
import { guildSlashCommand, managedPanelAutocomplete, panelServerAutocomplete, withTimeout } from './shared.ts';

const PAGE_SIZE = 25;
const SERVER_NAME_BUDGET_MS = 2_500;

/** Server names for the panels in the result, falling back to the ID when a panel does not answer. */
async function serverNames(panels: PanelRow[]): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	await Promise.all(
		panels.map(async (panel) => {
			const servers = (await withTimeout(listServersCached(panel), SERVER_NAME_BUDGET_MS).catch(() => null)) ?? [];
			for (const server of servers) names.set(`${panel.id}:${server.id}`, server.name);
		}),
	);
	return names;
}

export const auditCommand: Command = {
	data: guildSlashCommand('audit', 'See who did what on this Discord server\'s panels')
		.addSubcommand((sub) =>
			sub
				.setName('view')
				.setDescription(`The latest actions on this server's panels (kept ${AUDIT_RETENTION_DAYS} days)`)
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
		if (!actor.isManager) {
			throw new UserFacingError('Only panel managers can see the audit log: members with Manage Server, or a manager role set with `/access managers`.');
		}

		const guildPanels = (await managedPanels(actor)).filter((panel) => panel.scope === 'guild');
		const panelId = interaction.options.getString('panel');
		const picked = panelId ? guildPanels.filter((panel) => panel.id === panelId) : guildPanels;
		if (picked.length === 0) {
			throw new UserFacingError(panelId ? 'Pick a panel from the list.' : 'This Discord server has no linked panels yet. Link one with `/panel add`.');
		}

		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		const serverId = interaction.options.getString('server');
		const user = interaction.options.getUser('user');
		const rows = await db
			.select()
			.from(auditLog)
			.where(
				and(
					inArray(auditLog.panelId, picked.map((panel) => panel.id)),
					serverId ? eq(auditLog.serverId, serverId) : undefined,
					user ? eq(auditLog.userId, user.id) : undefined,
				),
			)
			.orderBy(desc(auditLog.createdAt))
			.limit(PAGE_SIZE);

		const names = await serverNames(picked);
		const panelNames = new Map(picked.map((panel) => [panel.id, panel.name]));
		const lines = rows.map((row) => {
			const server = names.get(`${row.panelId}:${row.serverId}`) ?? row.serverId;
			const label = AUDIT_ACTIONS[row.action as AuditAction] ?? row.action;
			const detail = row.detail ? `: \`${row.detail.replaceAll('`', "'").replaceAll('\n', ' ')}\`` : '';
			const where = picked.length > 1 ? `${server} (${panelNames.get(row.panelId)})` : server;
			return `<t:${Math.floor(row.createdAt.getTime() / 1000)}:R> <@${row.userId}> **${label}**${detail} on ${truncate(where, 60)}`;
		});

		await interaction.editReply({
			allowedMentions: { parse: [] },
			embeds: [
				embed()
					.setTitle('Audit log')
					.setDescription(truncate(lines.length ? lines.join('\n') : 'Nothing logged yet for that.', 4_096))
					.setFooter({ text: `Latest ${PAGE_SIZE}, kept for ${AUDIT_RETENTION_DAYS} days. Only actions on this server's panels are logged.` }),
			],
		});
	},
};
