// A personal panel can be copied to a Discord server so roles can be given access to it.
// The copy is a separate server panel with the same URL and key, so the personal panel
// keeps working everywhere. Copies are found by matching the key, not stored links.

import { and, eq } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { panels, type PanelRow } from '../db/schema.ts';
import { emit } from '../hooks.ts';
import { recordAudit } from './audit.ts';
import { decryptSecret } from './crypto.ts';
import { forgetClient } from './panels.ts';

function sameKey(a: PanelRow, b: PanelRow): boolean {
	try {
		return decryptSecret(a.apiKeyEncrypted, a.id) === decryptSecret(b.apiKeyEncrypted, b.id);
	} catch {
		return false;
	}
}

/** Server panels the owner of a personal panel linked with the same panel and key. */
export async function findCopies(source: PanelRow): Promise<PanelRow[]> {
	if (source.scope !== 'user') return [];
	const candidates = await db
		.select()
		.from(panels)
		.where(and(eq(panels.scope, 'guild'), eq(panels.createdBy, source.ownerId), eq(panels.url, source.url), eq(panels.kind, source.kind)));
	return candidates.filter((candidate) => sameKey(source, candidate));
}

/** Deletes a panel. Role grants, consoles, status boards and alerts go with it (cascade). */
export async function unlinkPanel(panel: PanelRow, userId: string): Promise<void> {
	await db.delete(panels).where(eq(panels.id, panel.id));
	forgetClient(panel.id);
	recordAudit({ panel, userId, action: 'panel.unlink', detail: `${panel.name}: ${panel.url} as ${panel.panelUsername}` });
	emit('onPanelUnlinked', { kind: panel.kind, scope: panel.scope });
}
