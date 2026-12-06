import type Database from 'better-sqlite3';

// Append-only history of memory text changes. Nothing here updates or deletes rows,
// and the table has no foreign key, so deleting a memory never removes its history.

export interface MemoryVersionInput {
	memoryId: string;
	oldTitle: string | null;
	oldBody: string | null;
	newTitle: string | null;
	newBody: string | null;
	reason: string;
	actor?: string | null;
}

export interface MemoryVersion {
	id: number;
	memory_id: string;
	old_title: string | null;
	old_body: string | null;
	new_title: string | null;
	new_body: string | null;
	reason: string;
	actor: string | null;
	created_at: string;
}

/** Returns false (and writes nothing) when title and body are both unchanged. */
export function recordMemoryVersion(db: Database.Database, v: MemoryVersionInput): boolean {
	if (v.oldTitle === v.newTitle && v.oldBody === v.newBody) return false;
	db.prepare(`
		INSERT INTO memory_versions (memory_id, old_title, old_body, new_title, new_body, reason, actor)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(v.memoryId, v.oldTitle, v.oldBody, v.newTitle, v.newBody, v.reason, v.actor ?? null);
	return true;
}

/** Oldest first. */
export function getMemoryVersions(db: Database.Database, memoryId: string): MemoryVersion[] {
	return db.prepare(`SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY id`).all(memoryId) as MemoryVersion[];
}

/**
 * Record a memory being folded into another: old = the loser's text, new = the survivor's.
 * Call inside the same transaction as the supersede write.
 */
export function recordSupersedeVersion(
	db: Database.Database, loserId: string, winnerId: string, reason: string, actor?: string,
): boolean {
	const get = db.prepare(`SELECT title, body FROM memories WHERE id = ?`);
	const l = get.get(loserId) as { title: string; body: string } | undefined;
	if (!l) return false;
	const w = get.get(winnerId) as { title: string; body: string } | undefined;
	return recordMemoryVersion(db, {
		memoryId: loserId, oldTitle: l.title, oldBody: l.body,
		newTitle: w?.title ?? null, newBody: w?.body ?? null, reason, actor,
	});
}

/**
 * Record a scope change. Text is unchanged, so recordMemoryVersion's no-op guard
 * would skip it; the old to new scope goes in the reason instead. Call in the same transaction.
 */
export function recordScopeVersion(
	db: Database.Database, id: string, oldScope: string, newScope: string, reason: string, actor?: string,
): boolean {
	const r = db.prepare(`SELECT title, body FROM memories WHERE id = ?`).get(id) as { title: string; body: string } | undefined;
	if (!r) return false;
	db.prepare(`
		INSERT INTO memory_versions (memory_id, old_title, old_body, new_title, new_body, reason, actor)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(id, r.title, r.body, r.title, r.body, `${reason} (scope ${oldScope} -> ${newScope})`, actor ?? null);
	return true;
}

/** Record a memory about to be deleted (new_* null). Call inside the delete transaction, before the delete. */
export function recordDeleteVersion(db: Database.Database, id: string, reason: string, actor?: string): boolean {
	const r = db.prepare(`SELECT title, body FROM memories WHERE id = ?`).get(id) as { title: string; body: string } | undefined;
	if (!r) return false;
	return recordMemoryVersion(db, { memoryId: id, oldTitle: r.title, oldBody: r.body, newTitle: null, newBody: null, reason, actor });
}
