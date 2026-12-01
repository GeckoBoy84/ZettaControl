import { MessageFlags, type AutocompleteInteraction } from 'discord.js';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { ACCESS_LEVELS, ALL_SERVERS, roleGrants, type AccessLevel, type PanelRow } from '../db/schema.ts';
import type { Command } from '../interactions.ts';
import {
	ACCESS_LEVEL_DESCRIPTIONS,
	ACCESS_LEVEL_LABELS,
	managedPanels,
	managerRoleIds,
	resolveActor,
	setManagerRoleIds,
	type Actor,
} from '../lib/access.ts';
import { recordAudit } from '../lib/audit.ts';
import { truncate } from '../lib/format.ts';
import { findCopies } from '../lib/panel-copies.ts';
import { embed, UserFacingError } from '../lib/replies.ts';
import { grantRole, grantTarget, renderCopyPrompt } from '../components/panel-copy.ts';
import { guildSlashCommand, panelChoiceName, panelServerAutocomplete } from './shared.ts';

const isGuildPanel = (panel: PanelRow) => panel.scope === 'guild';

// Autocomplete value for the hint shown when there is nothing to pick, so Discord does not show an empty list.
const NO_PANEL = 'none';
const NO_PANELS = 'Role access only works on server panels. Link one with `/panel add for:This Discord server`, or link a personal one and pick it in `/access grant` to copy it here.';

function notManager(): UserFacingError {
	return new UserFacingError('Only panel managers can change access: members with Manage Server, or a manager role set with `/access managers`.');
}

/**
 * Panels a manager can pick. Grants also offer their own personal panels, which get copied
 * to this server on confirm, unless a copy is already here (then the copy is listed).
 */
async function pickablePanels(actor: Actor, includePersonal: boolean): Promise<PanelRow[]> {
	if (!actor.isManager || !actor.guildId) return [];
	const rows = await managedPanels(actor);
	const guildPanels = rows.filter(isGuildPanel);
	if (!includePersonal) return guildPanels;

	const guildPanelIds = new Set(guildPanels.map((panel) => panel.id));
	const personal = [];
	for (const panel of rows.filter((row) => !isGuildPanel(row))) {
		const copied = (await findCopies(panel)).some((copy) => guildPanelIds.has(copy.id));
		if (!copied) personal.push(panel);
	}
	return [...guildPanels, ...personal];
}

async function requirePickedPanel(actor: Actor, panelId: string, includePersonal: boolean): Promise<PanelRow> {
	if (!actor.isManager) throw notManager();
	const rows = await pickablePanels(actor, includePersonal);
	const panel = rows.find((row) => row.id === panelId);
	if (!panel) throw new UserFacingError(panelId === NO_PANEL || rows.length === 0 ? NO_PANELS : 'Pick a panel from the list.');
	return panel;
}

function choiceName(panel: PanelRow): string {
	return isGuildPanel(panel) ? panelChoiceName(panel) : truncate(`${panel.name} - personal, picking it copies it to this server`, 100);
}

async function panelAutocomplete(interaction: AutocompleteInteraction, actor: Actor): Promise<void> {
	if (!actor.isManager) {
		await interaction.respond([{ name: 'Only panel managers can change access', value: NO_PANEL }]);
		return;
	}
	const rows = await pickablePanels(actor, interaction.options.getSubcommand() === 'grant');
	if (rows.length === 0) {
		await interaction.respond([{ name: 'No server panels yet. Link one with /panel add for:This Discord server', value: NO_PANEL }]);
		return;
	}
	const query = interaction.options.getFocused().toLowerCase();
	await interaction.respond(
		rows
			.filter((panel) => panel.name.toLowerCase().includes(query))
			.slice(0, 25)
			.map((panel) => ({ name: choiceName(panel), value: panel.id })),
	);
}

async function serverAutocomplete(interaction: AutocompleteInteraction, actor: Actor): Promise<void> {
	const panelId = interaction.options.getString('panel');
	const rows = panelId ? await pickablePanels(actor, interaction.options.getSubcommand() === 'grant') : [];
	await panelServerAutocomplete(interaction, rows.find((row) => row.id === panelId));
}

export const accessCommand: Command = {
	data: guildSlashCommand('access', 'Who can use this server\'s panels')
		.addSubcommand((sub) =>
			sub
				.setName('grant')
				.setDescription('Give a role access to a panel, or to one game server on it')
				.addStringOption((option) => option.setName('panel').setDescription('Panel').setRequired(true).setAutocomplete(true))
				.addRoleOption((option) => option.setName('role').setDescription('Role').setRequired(true))
				.addStringOption((option) =>
					option
						.setName('level')
						.setDescription('What the role can do')
						.setRequired(true)
						.addChoices(...ACCESS_LEVELS.map((level) => ({ name: `${ACCESS_LEVEL_LABELS[level]}: ${ACCESS_LEVEL_DESCRIPTIONS[level]}`, value: level }))),
				)
				.addStringOption((option) =>
					option.setName('server').setDescription('Only this game server (default: every server on the panel)').setAutocomplete(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName('revoke')
				.setDescription('Remove a role\'s access to a panel or game server')
				.addStringOption((option) => option.setName('panel').setDescription('Panel').setRequired(true).setAutocomplete(true))
				.addRoleOption((option) => option.setName('role').setDescription('Role').setRequired(true))
				.addStringOption((option) =>
					option.setName('server').setDescription('Only this game server (default: the panel wide grant)').setAutocomplete(true),
				),
		)
		.addSubcommand((sub) => sub.setName('list').setDescription('Show managers and every role grant'))
		.addSubcommand((sub) =>
			sub
				.setName('managers')
				.setDescription('Add or remove a panel manager role (needs Manage Server)')
				.addRoleOption((option) => option.setName('role').setDescription('Role to add or remove').setRequired(true)),
		),

	async autocomplete(interaction) {
		const actor = await resolveActor(interaction);
		if (interaction.options.getFocused(true).name === 'server') {
			await serverAutocomplete(interaction, actor);
		} else {
			await panelAutocomplete(interaction, actor);
		}
	},

	async execute(interaction) {
		const actor = await resolveActor(interaction);
		if (!actor.guildId) throw new UserFacingError('Use this in a Discord server the bot has been added to.');

		switch (interaction.options.getSubcommand()) {
			case 'grant': {
				const panel = await requirePickedPanel(actor, interaction.options.getString('panel', true), true);
				const request = {
					roleId: interaction.options.getRole('role', true).id,
					level: interaction.options.getString('level', true) as AccessLevel,
					serverId: interaction.options.getString('server') ?? ALL_SERVERS,
				};

				if (!isGuildPanel(panel)) {
					await interaction.reply(await renderCopyPrompt(panel, request));
					return;
				}

				await interaction.reply({
					flags: MessageFlags.Ephemeral,
					allowedMentions: { parse: [] },
					embeds: [embed().setDescription(await grantRole(panel, request, actor.userId))],
				});
				return;
			}

			case 'revoke': {
				const panel = await requirePickedPanel(actor, interaction.options.getString('panel', true), false);
				const role = interaction.options.getRole('role', true);
				const serverId = interaction.options.getString('server') ?? ALL_SERVERS;

				const removed = await db
					.delete(roleGrants)
					.where(and(eq(roleGrants.panelId, panel.id), eq(roleGrants.roleId, role.id), eq(roleGrants.serverId, serverId)))
					.returning();
				const grant = removed[0];
				if (!grant) throw new UserFacingError(`<@&${role.id}> has no grant for that on **${panel.name}**. See \`/access list\`.`);
					recordAudit({
						panel,
						serverId: serverId === ALL_SERVERS ? undefined : serverId,
						userId: actor.userId,
						action: 'access.revoke',
						detail: `<@&${role.id}> on ${serverId === ALL_SERVERS ? 'all servers' : (grant.serverName ?? serverId)}`,
						before: ACCESS_LEVEL_LABELS[grant.level],
						after: 'No access',
					});

				await interaction.reply({
					flags: MessageFlags.Ephemeral,
					allowedMentions: { parse: [] },
					embeds: [embed().setDescription(`Removed <@&${role.id}>'s access to ${grantTarget(grant)} on **${panel.name}**.`)],
				});
				return;
			}

			case 'list': {
				if (!actor.isManager) throw notManager();
				const managers = await managerRoleIds(actor.guildId);
				const guildPanels = (await managedPanels(actor)).filter(isGuildPanel);
				const grants = guildPanels.length
					? await db.select().from(roleGrants).where(inArray(roleGrants.panelId, guildPanels.map((panel) => panel.id)))
					: [];

				const managerLine = ['Members with **Manage Server**', ...managers.map((id) => `<@&${id}>`)].join(', ');
				const panelBlocks = guildPanels.map((panel) => {
					const lines = grants
						.filter((grant) => grant.panelId === panel.id)
						.map((grant) => `<@&${grant.roleId}> ${ACCESS_LEVEL_LABELS[grant.level]} on ${grantTarget(grant)}`);
					return `**${panel.name}**\n${lines.length ? lines.join('\n') : 'Managers only'}`;
				});
				if (panelBlocks.length === 0) panelBlocks.push('No server panels yet. Link one with `/panel add for:This Discord server`.');

				await interaction.reply({
					flags: MessageFlags.Ephemeral,
					allowedMentions: { parse: [] },
					embeds: [
						embed()
							.setTitle('Panel access')
							.setDescription(
								truncate([`**Managers** (full access to every panel, can link panels and change access)\n${managerLine}`, ...panelBlocks].join('\n\n'), 4096),
							),
					],
				});
				return;
			}

			case 'managers': {
				// Only real Manage Server holders can change who is a manager, so a manager role cannot hand itself out.
				if (!actor.hasManageServer) throw new UserFacingError('You need the Manage Server permission to change manager roles.');
				const role = interaction.options.getRole('role', true);
				if (role.id === actor.guildId) throw new UserFacingError('@everyone cannot be a manager role. Use `/access grant` to give everyone a lower level.');

				const current = await managerRoleIds(actor.guildId);
				const isManagerRole = current.includes(role.id);
				const next = isManagerRole ? current.filter((id) => id !== role.id) : [...current, role.id];
					await setManagerRoleIds(actor.guildId, next);
					const describeRoles = (ids: string[]) => (ids.length ? ids.map((id) => `<@&${id}>`).join(', ') : 'No manager roles');
					recordAudit({
						guildId: actor.guildId,
						userId: actor.userId,
						action: 'access.managers',
						detail: `${isManagerRole ? 'Removed' : 'Added'} <@&${role.id}>`,
						before: describeRoles(current),
						after: describeRoles(next),
					});

				await interaction.reply({
					flags: MessageFlags.Ephemeral,
					allowedMentions: { parse: [] },
					embeds: [
						embed().setDescription(
							isManagerRole
								? `<@&${role.id}> is no longer a panel manager.`
								: `<@&${role.id}> is now a panel manager: full access to every server panel, and can link panels and change role access. Members with Manage Server always are.`,
						),
					],
				});
				return;
			}
		}
	},
};
