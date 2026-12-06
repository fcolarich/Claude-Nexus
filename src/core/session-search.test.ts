import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, initializeSchema } from './database.js';
import { vecToBlob, normalize } from './memories.js';
import { searchSessionDigests, formatSessionDigestHits } from './session-search.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const noEmbed = async () => null;

function add(db: Database.Database, id: string, project: string, digest: string, lastActive: string, vec?: Float32Array) {
	db.prepare(`INSERT INTO sessions (session_id, project, jsonl_path, digest, last_active) VALUES (?, ?, ?, ?, ?)`)
		.run(id, project, `/t/${id}.jsonl`, digest, lastActive);
	db.prepare(`INSERT INTO session_digest_fts (session_id, project, digest) VALUES (?, ?, ?)`).run(id, project, digest);
	if (vec) {
		const { rowid } = db.prepare(`SELECT rowid FROM sessions WHERE session_id = ?`).get(id) as { rowid: number };
		db.prepare(`INSERT INTO session_digest_vec(rowid, embedding) VALUES (${rowid}, ?)`).run(vecToBlob(normalize(vec)));
	}
}

function unit(i: number): Float32Array {
	const v = new Float32Array(1024);
	v[i] = 1;
	return v;
}

describe('searchSessionDigests', () => {
	let db: Database.Database;
	beforeEach(() => { db = openDatabase(':memory:') as unknown as Database.Database; initializeSchema(db); });
	afterEach(() => db.close());

	it('ranks by FTS relevance when embedding is unavailable', async () => {
		add(db, 'a', 'p', 'Tuned the reranker threshold in recall.ts.', '2026-11-30T00:00:00Z');
		add(db, 'b', 'p', 'Fixed the reranker reranker reranker timeout in llama-swap config.', '2026-11-30T00:00:00Z');
		add(db, 'c', 'p', 'Wrote the dashboard sessions view.', '2026-11-30T00:00:00Z');
		const hits = await searchSessionDigests(db, 'reranker', { embed: noEmbed, now: NOW });
		expect(hits.map(h => h.session_id).sort()).toEqual(['a', 'b']);
	});

	it('recency breaks a tie but does not override relevance rank by much', async () => {
		add(db, 'old', 'p', 'Migrated the claims table.', '2026-01-01T00:00:00Z');
		add(db, 'new', 'p', 'Migrated the claims table.', '2026-11-30T00:00:00Z');
		const hits = await searchSessionDigests(db, 'claims table', { embed: noEmbed, now: NOW });
		expect(hits[0].session_id).toBe('new');
		expect(hits[0].score / hits[1].score).toBeLessThan(1.25);
	});

	it('filters by project', async () => {
		add(db, 'a', 'p1', 'Added digest search.', '2026-11-30T00:00:00Z');
		add(db, 'b', 'p2', 'Added digest search.', '2026-11-30T00:00:00Z');
		const hits = await searchSessionDigests(db, 'digest', { project: 'p2', embed: noEmbed, now: NOW });
		expect(hits.map(h => h.session_id)).toEqual(['b']);
	});

	it('fuses the vector lane: a semantic-only match is returned', async () => {
		const hasVec = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='session_digest_vec'`).get();
		if (!hasVec) return; // sqlite-vec not loadable here
		add(db, 'lex', 'p', 'Changed the score floor.', '2026-11-30T00:00:00Z', unit(1));
		add(db, 'sem', 'p', 'Lowered the injection cutoff.', '2026-11-30T00:00:00Z', unit(0));
		const hits = await searchSessionDigests(db, 'score floor', { embed: async () => unit(0), now: NOW });
		expect(hits.map(h => h.session_id).sort()).toEqual(['lex', 'sem']);
	});

	it('drops vector neighbours below the cosine floor', async () => {
		const hasVec = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name='session_digest_vec'`).get();
		if (!hasVec) return;
		add(db, 'far', 'p', 'Wrote the dashboard sessions view.', '2026-11-30T00:00:00Z', unit(1));
		const hits = await searchSessionDigests(db, 'banana bread', { embed: async () => unit(0), now: NOW });
		expect(hits).toEqual([]);
	});

	it('returns nothing for a blank query', async () => {
		expect(await searchSessionDigests(db, '  ', { embed: noEmbed })).toEqual([]);
	});

	it('formats hits with session_id, digest and transcript path', () => {
		const text = formatSessionDigestHits('q', [{ session_id: 's', project: 'p', last_active: '2026-11-30T01:00:00Z', digest: 'D', jsonl_path: '/t/s.jsonl', score: 1 }]);
		expect(text).toContain('**2026-11-30** p — session_id: s');
		expect(text).toContain('transcript_path: /t/s.jsonl');
		expect(formatSessionDigestHits('q', [])).toBe('No session digests match "q".');
	});
});
