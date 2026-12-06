// Cross-project promotion step of consolidateMemories (FEAT-20261206191507-75).

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { openDatabase, initializeSchema } from './database.js';
import { consolidateMemories } from './consolidate.js';
import { getNexusConfig } from './config.js';
import { getMemoryVersions } from './memory-versions.js';

const confirmed = async () => 'confirmed' as const;
const noHaiku = async () => JSON.stringify({ conflict: false, reason: '' });

// Bodies containing SAME share one vector (cosine 1); others hash to near-orthogonal vectors.
function vec(seed: string): Float32Array {
	let h = 2166136261;
	for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
	const v = new Float32Array(1024);
	let x = (h >>> 0) || 1;
	for (let i = 0; i < 1024; i++) { x = (Math.imul(x, 1103515245) + 12345) >>> 0; v[i] = (x / 0xffffffff) * 2 - 1; }
	return v;
}
const embed = async (t: string) => vec(t.includes('SAME') ? 'same' : t);

function freshDb(): Database.Database {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	return db;
}

function seed(db: Database.Database, id: string, project: string, o: { confidence?: number; type?: string; body?: string } = {}): void {
	db.prepare(`
		INSERT INTO memories (id, title, body, memory_type, scope, project, confidence, decay_class,
			last_verified_at, review_status, tags, content_hash)
		VALUES (?, ?, ?, ?, 'project', ?, ?, 'stable', datetime('now'), 'approved', '[]', ?)
	`).run(id, `t-${id}`, o.body ?? `SAME fact ${id}`, o.type ?? 'insight', project, o.confidence ?? 0.9, `h-${id}`);
}

function row(db: Database.Database, id: string) {
	return db.prepare(`SELECT scope, project, superseded_by FROM memories WHERE id = ?`).get(id) as
		{ scope: string; project: string | null; superseded_by: string | null };
}

const cfg = getNexusConfig().consolidate;
const original = cfg.cross_project_promotion;
afterEach(() => { cfg.cross_project_promotion = original; });

describe('cross-project promotion', () => {
	it('propose reports the cluster and changes nothing', async () => {
		cfg.cross_project_promotion = 'propose';
		const db = freshDb();
		seed(db, 'a', 'p1', { confidence: 0.95 });
		seed(db, 'b', 'p2');
		const r = await consolidateMemories(db, embed, noHaiku, confirmed);
		expect(r.promotions).toHaveLength(1);
		expect(r.promotions[0]).toMatchObject({ canonicalId: 'a', copyIds: ['b'], targetScope: 'shared' });
		expect(r.promotions[0].projects.sort()).toEqual(['p1', 'p2']);
		expect(r.promotionsApplied).toBe(false);
		expect(row(db, 'a')).toMatchObject({ scope: 'project', project: 'p1', superseded_by: null });
		expect(row(db, 'b')).toMatchObject({ scope: 'project', superseded_by: null });
		expect(getMemoryVersions(db, 'a')).toHaveLength(0);
	});

	it('off skips the step', async () => {
		cfg.cross_project_promotion = 'off';
		const db = freshDb();
		seed(db, 'a', 'p1');
		seed(db, 'b', 'p2');
		expect((await consolidateMemories(db, embed, noHaiku, confirmed)).promotions).toEqual([]);
	});

	it('apply rescopes the canonical, supersedes copies and records versions', async () => {
		cfg.cross_project_promotion = 'apply';
		const db = freshDb();
		seed(db, 'a', 'p1', { confidence: 0.95 });
		seed(db, 'b', 'p2');
		const r = await consolidateMemories(db, embed, noHaiku, confirmed);
		expect(r.promotionsApplied).toBe(true);
		expect(row(db, 'a')).toMatchObject({ scope: 'shared', project: null, superseded_by: null });
		expect(row(db, 'b').superseded_by).toBe('a');
		const va = getMemoryVersions(db, 'a');
		expect(va).toHaveLength(1);
		expect(va[0].reason).toContain('consolidate:promote-scope');
		expect(va[0].reason).toContain('project:p1 -> shared');
		expect(getMemoryVersions(db, 'b').map((v) => v.reason)).toEqual(['consolidate:promote-scope']);
	});

	it('promotes to global only for eligible types in 3+ projects', async () => {
		cfg.cross_project_promotion = 'apply';
		const db = freshDb();
		seed(db, 'a', 'p1', { type: 'preference', confidence: 0.95 });
		seed(db, 'b', 'p2', { type: 'preference' });
		seed(db, 'c', 'p3', { type: 'preference' });
		await consolidateMemories(db, embed, noHaiku, confirmed);
		expect(row(db, 'a').scope).toBe('global');
		expect(row(db, 'b').superseded_by).toBe('a');
		expect(row(db, 'c').superseded_by).toBe('a');
	});

	it('does not promote duplicates confined to one project', async () => {
		cfg.cross_project_promotion = 'apply';
		const db = freshDb();
		seed(db, 'a', 'p1');
		seed(db, 'b', 'p1');
		const r = await consolidateMemories(db, embed, noHaiku, confirmed);
		expect(r.promotions).toEqual([]);
		expect(row(db, 'a').scope).toBe('project');
	});

	it('does not promote below average confidence 0.8', async () => {
		cfg.cross_project_promotion = 'apply';
		const db = freshDb();
		seed(db, 'a', 'p1', { confidence: 0.85 });
		seed(db, 'b', 'p2', { confidence: 0.6 });
		const r = await consolidateMemories(db, embed, noHaiku, confirmed);
		expect(r.promotions).toEqual([]);
		expect(row(db, 'b').superseded_by).toBeNull();
	});

	it('does not promote when the gate rejects the pair', async () => {
		cfg.cross_project_promotion = 'apply';
		const db = freshDb();
		seed(db, 'a', 'p1');
		seed(db, 'b', 'p2');
		const r = await consolidateMemories(db, embed, noHaiku, async () => 'insufficient' as const);
		expect(r.promotions).toEqual([]);
	});
});
