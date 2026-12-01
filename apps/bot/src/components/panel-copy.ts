import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { zettako } from '../brand.ts';
import { db } from '../db/client.ts';
import { ACCESS_LEVELS, ALL_SERVERS, panels, roleGrants, type AccessLevel, type PanelRow } from '../db/schema.ts';
import { emit } from '../hooks.ts';
import { customId, type ComponentHandler } from '../interactions.ts';
import { recordAudit } from '../lib/audit.ts';
import { ACCESS_LEVEL_DESCRIPTIONS, ACCESS_LEVEL_LABELS, managedPanels, resolveActor } from '../lib/access.ts';
import { decryptSecret, encryptSecret } from '../lib/crypto.ts';
import { findCopies, unlinkPanel } from '../lib/panel-copies.ts';
import { clientFor } from '../lib/panels.ts';
import { embed, UserFacingError } from '../lib/replies.ts';
import { assertRoom } from './panel-link.ts';

// Confirm buttons for copying a personal panel to a Discord server from /access grant,
// and for removing those copies along with the personal panel in /panel remove.

export const PANEL_COPY_PREFIX = 'pcopy';

export interface GrantRequest {
	roleId: string;
	level: AccessLevel;
	serverId: string;
}

export function grantTarget(grant: { serverId: string; serverName: string | null }): string {
	return grant.serverId === ALL_SERVERS ? 'all servers' : `**${grant.serverName ?? grant.serverId}**`;
}

/** Saves a role grant on a server panel and returns the confirmation text. */
export async function grantRole(panel: PanelRow, { roleId, level, serverId }: GrantRequest, createdBy: string): Promise<string> {
	// Checking the server exists also gives a friendly name for /access list.
	const serverName = serverId === ALL_SERVERS ? null : (await clientFor(panel).getServer(serverId)).name;

	const [existing] = await db
		.select({ level: roleGrants.level })
		.from(roleGrants)
		.where(and(eq(roleGrants.panelId, panel.id), eq(roleGrants.roleId, roleId), eq(roleGrants.serverId, serverId)))
		.limit(1);
	await db
		.insert(roleGrants)
		.values({ panelId: panel.id, roleId, serverId, serverName, level, createdBy })
		.onConflictDoUpdate({ target: [roleGrants.panelId, roleGrants.roleId, roleGrants.serverId], set: { level, serverName } });
	recordAudit({
		panel,
		serverId: serverId === ALL_SERVERS ? undefined : serverId,
		userId: createdBy,
		action: 'access.grant',
		detail: `<@&${roleId}> on ${serverId === ALL_SERVERS ? 'all servers' : (serverName ?? serverId)}`,
		before: existing ? ACCESS_LEVEL_LABELS[existing.level] : 'No access',
		after: ACCESS_LEVEL_LABELS[level],
	});

	return `<@&${roleId}> now has **${ACCESS_LEVEL_LABELS[level]}** access (${ACCESS_LEVEL_DESCRIPTIONS[level]}) to ${grantTarget({ serverId, serverName })} on **${panel.name}**.`;
}

/**
 * The server panel copy of a personal panel in this guild, made if there is none yet.
 * A separate admin key is not copied: managers can set one with `/admin key`.
 */
export async function copyToGuild(source: PanelRow, guildId: string, createdBy: string): Promise<PanelRow> {
	const existing = (await findCopies(source)).find((copy) => copy.ownerId === guildId);
	if (existing) return existing;

	await assertRoom('guild', guildId);
	const id = randomUUID();
	const [copy] = await db
		.insert(panels)
		.values({
			id,
			scope: 'guild',
			ownerId: guildId,
			name: source.name,
			kind: source.kind,
			url: source.url,
			apiKeyEncrypted: encryptSecret(decryptSecret(source.apiKeyEncrypted, source.id), id),
			panelUsername: source.panelUsername,
			createdBy,
		})
		.onConflictDoNothing()
		.returning();
	if (!copy) {
		throw new UserFacingError(
			`This server already has a panel called **${source.name}**. Remove that one with \`/panel remove\`, or link yours again under another name with \`/panel add for:This Discord server\`.`,
		);
	}

	emit('onPanelLinked', { kind: copy.kind, scope: 'guild', isZettako: copy.url === zettako.panelUrl });
	recordAudit({ panel: copy, userId: createdBy, action: 'panel.copy', detail: `${copy.name}: ${copy.url} as ${copy.panelUsername}` });
	return copy;
}

export async function renderCopyPrompt(source: PanelRow, request: GrantRequest): Promise<InteractionReplyOptions> {
	const serverName = request.serverId === ALL_SERVERS ? null : (await clientFor(source).getServer(request.serverId)).name;
	return {
		flags: MessageFlags.Ephemeral,
		allowedMentions: { parse: [] },
		embeds: [
			embed()
				.setTitle(`Copy ${source.name} to this server?`)
				.setDescription(
					[
						`**${source.name}** is your personal panel. Role access only works on server panels, so this makes a copy for this server that uses the same API key (signed in as \`${source.panelUsername}\`).`,
						'',
						'- Panel managers get full access to the copy, including the console.',
						'- Your personal panel stays as it is.',
						'- You can always remove the copy with `/panel remove`, even if you stop being a manager.',
						'',
						`Then <@&${request.roleId}> gets **${ACCESS_LEVEL_LABELS[request.level]}** access to ${grantTarget({ serverId: request.serverId, serverName })}.`,
					].join('\n'),
				),
		],
		components: [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId(customId(PANEL_COPY_PREFIX, 'grant', source.id, request.roleId, request.level, request.serverId))
					.setLabel('Copy to this server and grant')
					.setStyle(ButtonStyle.Primary),
				new ButtonBuilder().setCustomId(customId(PANEL_COPY_PREFIX, 'cancel')).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
			),
		],
	};
}

export function renderRemovePrompt(source: PanelRow, copies: PanelRow[], guildName: (guildId: string) => string): InteractionReplyOptions {
	const places = copies.map((copy) => `- ${guildName(copy.ownerId)}`).join('\n');
	return {
		flags: MessageFlags.Ephemeral,
		embeds: [
			embed()
				.setTitle(`Remove ${source.name}?`)
				.setDescription(
					[
						`You copied **${source.name}** to ${copies.length === 1 ? 'this Discord server' : 'these Discord servers'}:`,
						places,
						'',
						'The copies use the same API key and keep working if you only remove your personal panel. Removing a copy also removes its role access, consoles, status boards and alerts.',
					].join('\n'),
				),
		],
		components: [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder()
					.setCustomId(customId(PANEL_COPY_PREFIX, 'remove', source.id, 'all'))
					.setLabel(copies.length === 1 ? 'Remove it and the copy' : `Remove it and ${copies.length} copies`)
					.setStyle(ButtonStyle.Danger),
				new ButtonBuilder().setCustomId(customId(PANEL_COPY_PREFIX, 'remove', source.id, 'one')).setLabel('Only my personal panel').setStyle(ButtonStyle.Secondary),
				new ButtonBuilder().setCustomId(customId(PANEL_COPY_PREFIX, 'cancel')).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
			),
		],
	};
}

const isLevel = (value: string | undefined): value is AccessLevel => ACCESS_LEVELS.includes(value as AccessLevel);

export const panelCopyHandler: ComponentHandler = {
	prefix: PANEL_COPY_PREFIX,

	async handle(interaction, [action, panelId, ...args]) {
		if (!interaction.isButton()) return;

		if (action === 'cancel') {
			await interaction.update({ embeds: [embed().setDescription('Nothing changed.')], components: [] });
			return;
		}

		// Checked again on click: only the owner can copy or remove their personal panel.
		const actor = await resolveActor(interaction);
		const source = (await managedPanels(actor)).find((row) => row.id === panelId && row.scope === 'user');
		if (!source) throw new UserFacingError('That panel is no longer linked, or it is not yours.');

		if (action === 'grant') {
			const [roleId, level, serverId] = args;
			if (!roleId || !isLevel(level) || !serverId) return;
			if (!actor.guildId || !actor.isManager) {
				throw new UserFacingError('Only panel managers can change access: members with Manage Server, or a manager role set with `/access managers`.');
			}

			await interaction.deferUpdate();
			const copy = await copyToGuild(source, actor.guildId, actor.userId);
			const line = await grantRole(copy, { roleId, level, serverId }, actor.userId);
			await interaction.editReply({
				allowedMentions: { parse: [] },
				embeds: [embed().setDescription(`Copied **${source.name}** to this server. Find it as a server panel in \`/panel list\`.\n\n${line}`)],
				components: [],
			});
		} else if (action === 'remove') {
			const copies = args[0] === 'all' ? await findCopies(source) : [];
			for (const copy of copies) await unlinkPanel(copy, interaction.user.id);
			await unlinkPanel(source, interaction.user.id);

			const text =
				args[0] === 'all'
					? `Unlinked **${source.name}** and ${copies.length === 1 ? 'its copy' : `its ${copies.length} copies`}, and deleted the stored keys and role access. You may also want to delete the key on the panel itself.`
					: `Unlinked your personal **${source.name}**. Its server copies still use the key until they are removed with \`/panel remove\`.`;
			await interaction.update({ embeds: [embed().setDescription(text)], components: [] });
		}
	},
};
