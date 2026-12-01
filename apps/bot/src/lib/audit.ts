// An audit trail of what people did on a server's panels, so whoever linked the API key
// can see who used it and when. Personal panels are not logged: only their owner uses them.

import { lt } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { auditLog, type PanelRow } from '../db/schema.ts';
import { logger } from '../logger.ts';
import { truncate } from './format.ts';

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
} as const;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const AUDIT_RETENTION_DAYS = 90;
const PRUNE_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_DETAIL = 300;

/**
 * Records something that succeeded. Never throws: a failed log write must not undo or
 * hide an action that already happened. Pass `detail` without secrets or file contents.
 */
export function recordAudit(panel: PanelRow, serverId: string, userId: string, action: AuditAction, detail?: string): void {
	if (panel.scope !== 'guild') return;
	db.insert(auditLog)
		.values({ panelId: panel.id, serverId, userId, action, detail: detail ? truncate(detail, MAX_DETAIL) : null })
		.then(
			() => undefined,
			(error: unknown) => logger.warn({ err: error, panel: panel.id, action }, 'Could not write audit log'),
		);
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
