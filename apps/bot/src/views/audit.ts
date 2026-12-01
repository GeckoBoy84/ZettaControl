import { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, type InteractionEditReplyOptions, type InteractionReplyOptions } from 'discord.js';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { auditLog, type AuditLogRow } from '../db/schema.ts';
import { customId } from '../interactions.ts';
import { AUDIT_ACTIONS, AUDIT_RETENTION_DAYS, type AuditAction } from '../lib/audit.ts';
import { truncate } from '../lib/format.ts';
import { embed } from '../lib/replies.ts';

export const AUDIT_PREFIX = 'aud';

export const AUDIT_PAGE_SIZE = 15;
/** Pages reachable with one set of filters. Filter by panel, server or person to look further back. */
export const AUDIT_MAX_PAGES = 5;

/** Unset filters are `-` in custom IDs. */
export interface AuditFilter {
	panelId?: string;
	serverId?: string;
	userId?: string;
}

const NONE = '-';
const orNone = (value: string | undefined) => value ?? NONE;
export const fromArg = (arg: string | undefined) => (arg && arg !== NONE ? arg : undefined);

// Actions whose detail is something typed or named by a person, shown as code. The rest are sentences with mentions.
const LITERAL_DETAIL: ReadonlySet<string> = new Set(['power', 'command', 'backup.create', 'backup.restore', 'backup.delete', 'file.download', 'file.save', 'startup.set']);

function label(action: string): string {
	return AUDIT_ACTIONS[action as AuditAction] ?? action;
}

function oneLine(text: string, max: number): string {
	return truncate(text.replaceAll('\n', ' ').replaceAll('`', "'"), max);
}

function describe(row: AuditLogRow, index: number, showPanel: boolean): string {
	const detail = row.detail ? ` ${LITERAL_DETAIL.has(row.action) ? `\`${oneLine(row.detail, 70)}\`` : oneLine(row.detail, 70)}` : '';
	const short = (value: string) => value.length <= 25 && !value.includes('\n');
	const change =
		row.before !== null && row.after !== null && short(row.before) && short(row.after)
			? ` (\`${oneLine(row.before, 25) || 'empty'}\` → \`${oneLine(row.after, 25) || 'empty'}\`)`
			: row.before !== null || row.after !== null
				? ' (changed, see details)'
				: '';
	const target = row.serverName ?? row.serverId;
	const where = [target ? `on **${oneLine(target, 40)}**` : null, showPanel && row.panelName ? `(${oneLine(row.panelName, 30)})` : null].filter(Boolean).join(' ');
	const when = `<t:${Math.floor(row.createdAt.getTime() / 1000)}:R>`;
	return `**${index}.** ${when} <@${row.userId}> **${label(row.action)}**${detail}${change}${where ? ` ${where}` : ''}`;
}

async function fetchPage(guildId: string, filter: AuditFilter, page: number): Promise<{ rows: AuditLogRow[]; hasNext: boolean }> {
	const rows = await db
		.select()
		.from(auditLog)
		.where(
			and(
				eq(auditLog.guildId, guildId),
				filter.panelId ? eq(auditLog.panelId, filter.panelId) : undefined,
				filter.serverId ? eq(auditLog.serverId, filter.serverId) : undefined,
				filter.userId ? eq(auditLog.userId, filter.userId) : undefined,
			),
		)
		.orderBy(desc(auditLog.createdAt))
		.limit(AUDIT_PAGE_SIZE + 1)
		.offset(page * AUDIT_PAGE_SIZE);
	return { rows: rows.slice(0, AUDIT_PAGE_SIZE), hasNext: rows.length > AUDIT_PAGE_SIZE };
}

export async function renderAudit(guildId: string, filter: AuditFilter, requestedPage: number): Promise<InteractionEditReplyOptions> {
	const page = Math.min(Math.max(requestedPage, 0), AUDIT_MAX_PAGES - 1);
	const { rows, hasNext } = await fetchPage(guildId, filter, page);

	const lines: string[] = [];
	let length = 0;
	for (const [i, row] of rows.entries()) {
		const line = describe(row, page * AUDIT_PAGE_SIZE + i + 1, !filter.panelId);
		if (length + line.length > 3_900) break;
		lines.push(line);
		length += line.length + 1;
	}

	const canNext = hasNext && page < AUDIT_MAX_PAGES - 1;
	const footer = [`Page ${page + 1} of up to ${AUDIT_MAX_PAGES}`, `kept ${AUDIT_RETENTION_DAYS} days`];
	if (hasNext && !canNext) footer.push('filter by panel, server or person to go further back');

	const components: ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>[] = [];
	if (lines.length > 0) {
		components.push(
			new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(
				new StringSelectMenuBuilder()
					.setCustomId(customId(AUDIT_PREFIX, 'open'))
					.setPlaceholder('See everything about an entry, including old and new values')
					.addOptions(
						rows.slice(0, lines.length).map((row, i) => ({
							label: truncate(`${page * AUDIT_PAGE_SIZE + i + 1}. ${label(row.action)}`, 100),
							description: truncate((row.detail ?? row.serverName ?? row.panelName ?? 'No more detail').replaceAll('\n', ' '), 100),
							value: row.id,
						})),
					),
			),
		);
	}
	const nav = (target: number) => customId(AUDIT_PREFIX, 'page', String(target), orNone(filter.panelId), orNone(filter.serverId), orNone(filter.userId));
	components.push(
		new ActionRowBuilder<StringSelectMenuBuilder | ButtonBuilder>().addComponents(
			new ButtonBuilder().setCustomId(nav(page - 1)).setLabel('Newer').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
			new ButtonBuilder().setCustomId(nav(page + 1)).setLabel('Older').setStyle(ButtonStyle.Secondary).setDisabled(!canNext),
		),
	);

	return {
		allowedMentions: { parse: [] },
		embeds: [
			embed()
				.setTitle('Audit log')
				.setDescription(lines.length ? lines.join('\n') : page === 0 ? 'Nothing logged yet for that.' : 'No more entries.')
				.setFooter({ text: footer.join(' · ') }),
		],
		components,
	};
}

/** Code block that survives values containing code fences. */
function block(value: string | null): string {
	if (value === null) return '*Not recorded*';
	if (value === '') return '*Empty*';
	return `\`\`\`\n${truncate(value, 1_700).replaceAll('```', '`​``')}\n\`\`\``;
}

/** Everything about one entry, for the select menu. Null when it is not one of this server's entries. */
export async function renderAuditEntry(guildId: string, entryId: string): Promise<InteractionReplyOptions | null> {
	const [row] = await db
		.select()
		.from(auditLog)
		.where(and(eq(auditLog.id, entryId), eq(auditLog.guildId, guildId)))
		.limit(1);
	if (!row) return null;

	const lines = [
		`**When:** <t:${Math.floor(row.createdAt.getTime() / 1000)}:F> (<t:${Math.floor(row.createdAt.getTime() / 1000)}:R>)`,
		`**Who:** <@${row.userId}> (\`${row.userId}\`)`,
		row.panelName ? `**Panel:** ${oneLine(row.panelName, 80)}${row.panelId ? ` (\`${row.panelId}\`)` : ''}` : null,
		row.serverId ? `**Game server:** ${row.serverName ? `${oneLine(row.serverName, 80)} ` : ''}(\`${oneLine(row.serverId, 60)}\`)` : null,
		row.detail ? `**Detail:** ${LITERAL_DETAIL.has(row.action) ? `\`${oneLine(row.detail, 300)}\`` : oneLine(row.detail, 300)}` : null,
	].filter(Boolean);
	if (row.before !== null || row.after !== null) lines.push('', '**Before**', block(row.before), '**After**', block(row.after));

	return { allowedMentions: { parse: [] }, embeds: [embed().setTitle(label(row.action)).setDescription(truncate(lines.join('\n'), 4_096))] };
}
