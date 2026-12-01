// An audit trail of what people did with a Discord server's panels, so its managers can
// see who did what and when without asking anyone. Personal panels are not logged: only
// their owner uses them.

import { lt } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { auditLog, type PanelRow } from '../db/schema.ts';
import { logger } from '../logger.ts';
import { truncate } from './format.ts';
import { listServersCached } from './panels.ts';

export const AUDIT_ACTIONS = {
	power: 'Power',
	command: 'Console command',
	'console.open': 'Opened console',
	'backup.create': 'Created backup',
	'backup.download': 'Downloaded backup',
	'backup.restore': 'Restored backup',
	'backup.delete': 'Deleted backup',
	'file.download': 'Downloaded file',
	'file.save': 'Edited file',
	'schedule.run': 'Ran schedule',
	'startup.set': 'Changed startup variable',
	'database.reveal': 'Viewed database password',
	'database.rotate': 'Rotated database password',
	'panel.link': 'Linked panel',
	'panel.copy': 'Copied personal panel here',
	'panel.unlink': 'Unlinked panel',
	'admin.key': 'Changed admin key',
	'admin.server': 'Changed server (admin)',
	'admin.user': 'Changed panel user (admin)',
	'access.grant': 'Changed role access',
	'access.revoke': 'Removed role access',
	'access.managers': 'Changed manager roles',
	'alert.add': 'Added alert',
	'alert.remove': 'Removed alert',
	'status.add': 'Posted status board',
	'status.remove': 'Removed status board',
	'stats.add': 'Posted stats board',
	'stats.remove': 'Removed stats board',
} as const;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const AUDIT_RETENTION_DAYS = 90;
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_DETAIL = 300;
// Files are at most 4000 characters to edit in Discord, so a file change fits whole.
const MAX_VALUE = 4_000;

export interface AuditEntry {
	userId: string;
	action: AuditAction;
	/** The Discord server this belongs to. Taken from `panel` when that is a server panel. */
	guildId?: string;
	/** Personal panels are never logged unless `guildId` says which Discord server the action was in. */
	panel?: PanelRow;
	/** Panel server ID, for actions on one game server. */
	serverId?: string;
	detail?: string;
	/** Old and new value of whatever changed. Never put API keys or passwords here. */
	before?: string | null;
	after?: string | null;
}

async function serverNameOf(panel: PanelRow, serverId: string): Promise<string | null> {
	try {
		return (await listServersCached(panel)).find((server) => server.id === serverId)?.name ?? null;
	} catch {
		return null;
	}
}

async function write(entry: AuditEntry, guildId: string): Promise<void> {
	const { panel, serverId } = entry;
	await db.insert(auditLog).values({
		guildId,
		panelId: panel?.id ?? null,
		panelName: panel?.name ?? null,
		serverId: serverId ?? null,
		serverName: panel && serverId ? await serverNameOf(panel, serverId) : null,
		userId: entry.userId,
		action: entry.action,
		detail: entry.detail ? truncate(entry.detail, MAX_DETAIL) : null,
		before: entry.before == null ? null : truncate(entry.before, MAX_VALUE),
		after: entry.after == null ? null : truncate(entry.after, MAX_VALUE),
	});
}

/**
 * Records something that succeeded. Never throws and is not awaited: a failed log write
 * must not undo or hide an action that already happened.
 */
export function recordAudit(entry: AuditEntry): void {
	const guildId = entry.guildId ?? (entry.panel?.scope === 'guild' ? entry.panel.ownerId : null);
	if (!guildId) return;
	write(entry, guildId).catch((error: unknown) => logger.warn({ err: error, action: entry.action }, 'Could not write audit log'));
}

async function prune(): Promise<void> {
	const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
	await db.delete(auditLog).where(lt(auditLog.createdAt, cutoff));
}

export function startAuditPruning(): void {
	const run = () => prune().catch((error: unknown) => logger.warn({ err: error }, 'Could not prune audit log'));
	void run();
	setInterval(run, PRUNE_EVERY_MS).unref();
}
