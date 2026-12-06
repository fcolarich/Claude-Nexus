import type Database from 'better-sqlite3';
import { embedMemory } from './memories.js';
import { recordMemoryVersion } from './memory-versions.js';

/**
 * Retiring takes a live memory out of recall without deleting it at once: the row
 * (and every row it superseded) moves to memories_retired as JSON and stays
 * restorable until purgeRetired. Recall and search never see memories_retired.
 */

export interface RetireResult {
	/** Ids moved out of `memories` (the live row plus its supersede chain). */
	retired: string[];
	/** Set when nothing was retired. */
	note?: 'missing' | 'superseded';
}

export interface RestoreResult {
	restored: string[];
	skipped?: 'collision' | 'missing';
	/** Chain members whose id was already live again; their retired copy is kept. */
	collisions?: string[];
	embedded: boolean;
}

interface Row { [column: string]: unknown }

/** The live row first, then everything transitively superseded by it, parents before children. */
function collectChain(db: Database.Database, id: string): string[] {
	const out = [id];
	let frontier = [id];
	const children = db.prepare(`SELECT id FROM memories WHERE superseded_by = ?`);
	while (frontier.length) {
		const next: string[] = [];
		for (const parent of frontier) {
			for (const r of children.all(parent) as { id: string }[]) {
				if (!out.includes(r.id)) { out.push(r.id); next.push(r.id); }
			}
		}
		frontier = next;
	}
	return out;
}

/**
 * Retire a live memory with its whole supersede chain, in one transaction. The chain is
 * collected and serialized before any delete because ON DELETE SET NULL would otherwise
 * null the predecessors' superseded_by the moment the survivor goes, resurrecting them.
 * A missing or already-superseded id is a no-op: the content now lives in another row.
 */
export function retireMemory(db: Database.Database, id: string, to: string, reason: string): RetireResult {
	const head = db.prepare(`SELECT superseded_by FROM memories WHERE id = ?`).get(id) as { superseded_by: string | null } | undefined;
	if (!head) return { retired: [], note: 'missing' };
	if (head.superseded_by) return { retired: [], note: 'superseded' };

	const chain = collectChain(db, id);
	const select = db.prepare(`SELECT rowid AS _rowid, * FROM memories WHERE id = ?`);
	const rows = chain.map((cid) => select.get(cid) as Row);

	db.transaction(() => {
		const ins = db.prepare(`
			INSERT OR REPLACE INTO memories_retired (id, unit_id, chain_order, project, retired_at, retired_to, retired_reason, row_json)
			VALUES (?, ?, ?, ?, datetime('now'), ?, ?, ?)
		`);
		rows.forEach((r, i) => {
			const { _rowid, ...cols } = r;
			recordMemoryVersion(db, {
				memoryId: chain[i], oldTitle: cols.title as string, oldBody: cols.body as string,
				newTitle: null, newBody: null, reason: `retire:${reason}`, actor: 'retire',
			});
			ins.run(chain[i], id, i, (cols.project as string | null) ?? null, to, reason, JSON.stringify(cols));
			try { db.prepare(`DELETE FROM memories_vec WHERE rowid = ?`).run(_rowid); } catch { /* vec table absent */ }
		});
		// Children first: the survivor's delete then has nothing left to null.
		for (const cid of [...chain].reverse()) db.prepare(`DELETE FROM memories WHERE id = ?`).run(cid);
	})();
	return { retired: chain };
}

/**
 * Restore a retired unit (survivor first, then predecessors in chain order, so the
 * superseded_by foreign key always finds its target). Only the live row is re-embedded:
 * superseded rows are kept out of memories_vec on purpose.
 */
export async function restoreMemory(
	db: Database.Database,
	unitId: string,
	embedFn?: Parameters<typeof embedMemory>[2],
): Promise<RestoreResult> {
	const rows = db.prepare(`SELECT id, row_json FROM memories_retired WHERE unit_id = ? ORDER BY chain_order`).all(unitId) as { id: string; row_json: string }[];
	if (rows.length === 0) return { restored: [], skipped: 'missing', embedded: false };
	if (db.prepare(`SELECT 1 FROM memories WHERE id = ?`).get(unitId)) return { restored: [], skipped: 'collision', embedded: false };

	const columns = new Set((db.prepare(`PRAGMA table_info(memories)`).all() as { name: string }[]).map((c) => c.name));
	const restored: string[] = [];
	const collisions: string[] = [];
	db.transaction(() => {
		for (const r of rows) {
			const data = JSON.parse(r.row_json) as Row;
			const keys = Object.keys(data).filter((k) => columns.has(k));
			const res = db.prepare(`INSERT OR IGNORE INTO memories (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
				.run(...keys.map((k) => data[k] as never));
			if (res.changes === 0) { collisions.push(r.id); continue; }
			db.prepare(`DELETE FROM memories_retired WHERE id = ?`).run(r.id);
			restored.push(r.id);
		}
	})();
	const embedded = await embedMemory(db, unitId, embedFn);
	return collisions.length ? { restored, collisions, embedded } : { restored, embedded };
}

/** Delete retired rows older than the retention. Never touches `memories`. */
export function purgeRetired(db: Database.Database, days: number): number {
	return db.prepare(`DELETE FROM memories_retired WHERE retired_at < datetime('now', ?)`).run(`-${Math.max(0, Math.floor(days))} days`).changes;
}

export function countRetired(db: Database.Database): number {
	return (db.prepare(`SELECT COUNT(*) c FROM memories_retired`).get() as { c: number }).c;
}
