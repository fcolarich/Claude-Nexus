import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from './database.js';
import { retireMemory, restoreMemory, purgeRetired, countRetired } from './retire.js';

function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

function add(db: ReturnType<typeof freshDb>, id: string, supersededBy: string | null = null) {
	db.prepare(`
		INSERT INTO memories (id, title, body, memory_type, review_status, content_hash, superseded_by)
		VALUES (?, ?, ?, 'insight', 'approved', ?, NULL)
	`).run(id, `title ${id}`, `body ${id}`, `hash-${id}`);
	if (supersededBy) db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(supersededBy, id);
}

/** A <- B <- C: A superseded by B, B superseded by C, C live. Parents must exist before children point at them. */
function chain(db: ReturnType<typeof freshDb>) {
	add(db, 'C');
	add(db, 'B', 'C');
	add(db, 'A', 'B');
}

const recallable = (db: ReturnType<typeof freshDb>) =>
	(db.prepare(`SELECT id FROM memories WHERE review_status = 'approved' AND superseded_by IS NULL ORDER BY id`).all() as { id: string }[]).map((r) => r.id);

describe('retire / restore / purge', () => {
	it('retires the survivor with its whole supersede chain, so no predecessor becomes recallable again', () => {
		const db = freshDb();
		chain(db);
		add(db, 'other');

		const res = retireMemory(db, 'C', 'inbox:abc', 'filed as a bug');

		expect(res.retired).toEqual(['C', 'B', 'A']);
		expect(recallable(db)).toEqual(['other']);
		expect(db.prepare(`SELECT id FROM memories WHERE id IN ('A','B','C')`).all()).toEqual([]);
		const rows = db.prepare(`SELECT id, unit_id, chain_order FROM memories_retired ORDER BY chain_order`).all();
		expect(rows).toEqual([
			{ id: 'C', unit_id: 'C', chain_order: 0 },
			{ id: 'B', unit_id: 'C', chain_order: 1 },
			{ id: 'A', unit_id: 'C', chain_order: 2 },
		]);
		db.close();
	});

	it('is a no-op for a missing id and for a row that was superseded in the meantime', () => {
		const db = freshDb();
		chain(db);
		expect(retireMemory(db, 'nope', 'x', 'y')).toEqual({ retired: [], note: 'missing' });
		expect(retireMemory(db, 'B', 'x', 'y')).toEqual({ retired: [], note: 'superseded' });
		expect(countRetired(db)).toBe(0);
		expect(recallable(db)).toEqual(['C']);
		db.close();
	});

	it('restores the unit survivor first, keeps predecessors superseded and re-embeds only the live row', async () => {
		const db = freshDb();
		chain(db);
		retireMemory(db, 'C', 'inbox:abc', 'filed');
		const embedded: string[] = [];
		const embedFn = async (text: string) => { embedded.push(text); return new Float32Array(1024).fill(0.01); };

		const res = await restoreMemory(db, 'C', embedFn);

		expect(res.restored).toEqual(['C', 'B', 'A']);
		expect(recallable(db)).toEqual(['C']);
		expect((db.prepare(`SELECT superseded_by FROM memories WHERE id = 'A'`).get() as { superseded_by: string }).superseded_by).toBe('B');
		expect(countRetired(db)).toBe(0);
		expect(embedded.length).toBe(1);
		db.close();
	});

	it('skips a restore whose survivor id was re-created meanwhile, and one that is not retired', async () => {
		const db = freshDb();
		chain(db);
		retireMemory(db, 'C', 'x', 'y');
		add(db, 'C');
		expect(await restoreMemory(db, 'C')).toEqual({ restored: [], skipped: 'collision', embedded: false });
		expect(countRetired(db)).toBe(3);
		expect(await restoreMemory(db, 'unknown')).toEqual({ restored: [], skipped: 'missing', embedded: false });
		db.close();
	});

	it('purges only expired retired rows and never touches live memories', () => {
		const db = freshDb();
		chain(db);
		add(db, 'live');
		add(db, 'old');
		retireMemory(db, 'C', 'x', 'y');
		retireMemory(db, 'old', 'x', 'y');
		db.prepare(`UPDATE memories_retired SET retired_at = datetime('now', '-40 days') WHERE unit_id = 'C'`).run();

		expect(purgeRetired(db, 30)).toBe(3);
		expect(countRetired(db)).toBe(1);
		expect(recallable(db)).toEqual(['live']);
		db.close();
	});
});
