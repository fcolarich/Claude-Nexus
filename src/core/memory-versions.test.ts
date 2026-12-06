import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from './database.js';
import { recordMemoryVersion, getMemoryVersions, recordSupersedeVersion } from './memory-versions.js';
import { retireMemory } from './retire.js';
import { deleteMemory } from './memories.js';

function freshDb() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

function add(db: ReturnType<typeof freshDb>, id: string) {
	db.prepare(`
		INSERT INTO memories (id, title, body, memory_type, review_status, content_hash)
		VALUES (?, ?, ?, 'insight', 'approved', ?)
	`).run(id, `title ${id}`, `body ${id}`, `hash-${id}`);
}

const count = (db: ReturnType<typeof freshDb>) =>
	(db.prepare(`SELECT COUNT(*) c FROM memory_versions`).get() as { c: number }).c;

describe('memory_versions migration', () => {
	it('creates the table and index on a fresh DB', () => {
		const db = freshDb();
		expect(db.prepare(`SELECT name FROM schema_version WHERE name = 'memory-versions'`).get()).toBeTruthy();
		expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memory_versions_memory'`).get()).toBeTruthy();
		db.close();
	});

	it('applies to an existing DB that predates it, keeping data', () => {
		const db = freshDb();
		add(db, 'a');
		db.exec(`DROP TABLE memory_versions`);
		db.prepare(`DELETE FROM schema_version WHERE name = 'memory-versions'`).run();
		initializeSchema(db);
		expect(count(db)).toBe(0);
		expect(db.prepare(`SELECT id FROM memories`).all()).toEqual([{ id: 'a' }]);
		db.close();
	});
});

describe('recordMemoryVersion', () => {
	it('writes one row with old and new text', () => {
		const db = freshDb();
		expect(recordMemoryVersion(db, { memoryId: 'm', oldTitle: 't1', oldBody: 'b1', newTitle: 't2', newBody: 'b2', reason: 'distill', actor: 'x' })).toBe(true);
		const rows = getMemoryVersions(db, 'm');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ old_title: 't1', old_body: 'b1', new_title: 't2', new_body: 'b2', reason: 'distill', actor: 'x' });
		db.close();
	});

	it('writes nothing when title and body are unchanged', () => {
		const db = freshDb();
		expect(recordMemoryVersion(db, { memoryId: 'm', oldTitle: 't', oldBody: 'b', newTitle: 't', newBody: 'b', reason: 'distill' })).toBe(false);
		expect(count(db)).toBe(0);
		db.close();
	});

	it('records when only the body changes', () => {
		const db = freshDb();
		expect(recordMemoryVersion(db, { memoryId: 'm', oldTitle: 't', oldBody: 'b', newTitle: 't', newBody: 'b2', reason: 'edit' })).toBe(true);
		db.close();
	});
});

describe('hooked paths', () => {
	it('retireMemory writes one version per chain row with reason retire:<reason> and null new_*', () => {
		const db = freshDb();
		add(db, 'C');
		add(db, 'B');
		db.prepare(`UPDATE memories SET superseded_by = 'C' WHERE id = 'B'`).run();
		retireMemory(db, 'C', 'inbox:1', 'filed');
		const c = getMemoryVersions(db, 'C');
		expect(c).toHaveLength(1);
		expect(c[0]).toMatchObject({ old_title: 'title C', old_body: 'body C', new_title: null, new_body: null, reason: 'retire:filed' });
		expect(getMemoryVersions(db, 'B')).toHaveLength(1);
		db.close();
	});

	it('deleteMemory writes one version and the history survives the delete', () => {
		const db = freshDb();
		add(db, 'a');
		expect(deleteMemory(db, 'a')).toBe(true);
		const rows = getMemoryVersions(db, 'a');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ old_body: 'body a', new_body: null, reason: 'edit:delete' });
		db.close();
	});

	it('recordSupersedeVersion stores loser text as old and survivor text as new', () => {
		const db = freshDb();
		add(db, 'loser');
		add(db, 'winner');
		expect(recordSupersedeVersion(db, 'loser', 'winner', 'consolidate', 'consolidate')).toBe(true);
		expect(getMemoryVersions(db, 'loser')[0]).toMatchObject({ old_body: 'body loser', new_body: 'body winner', reason: 'consolidate' });
		db.close();
	});
});
