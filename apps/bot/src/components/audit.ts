import { MessageFlags } from 'discord.js';
import type { ComponentHandler } from '../interactions.ts';
import { resolveActor } from '../lib/access.ts';
import { updateMessage, UserFacingError } from '../lib/replies.ts';
import { AUDIT_PREFIX, fromArg, renderAudit, renderAuditEntry } from '../views/audit.ts';

export const NOT_MANAGER = 'Only panel managers can see the audit log: members with Manage Server, or a manager role set with `/access managers`.';

export const auditHandler: ComponentHandler = {
	prefix: AUDIT_PREFIX,

	async handle(interaction, [action = '', page = '0', panelId, serverId, userId]) {
		// Checked on every click: the message can outlive someone's manager role.
		const actor = await resolveActor(interaction);
		if (!actor.guildId || !actor.isManager) throw new UserFacingError(NOT_MANAGER);
		const { guildId } = actor;

		if (action === 'page' && interaction.isButton()) {
			await updateMessage(interaction, () => renderAudit(guildId, { panelId: fromArg(panelId), serverId: fromArg(serverId), userId: fromArg(userId) }, Number(page) || 0));
		} else if (action === 'open' && interaction.isStringSelectMenu()) {
			const entry = await renderAuditEntry(guildId, interaction.values[0] ?? '');
			if (!entry) throw new UserFacingError('That entry has expired or is not from this server.');
			await interaction.reply({ ...entry, flags: MessageFlags.Ephemeral });
		}
	},
};
