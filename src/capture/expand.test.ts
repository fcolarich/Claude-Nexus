import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from '../core/database.js';
import { insertMemory, embedMemory, getMemory, normalize } from '../core/memories.js';
import { getNexusConfig } from '../core/config.js';
import { expandMemory, strictIdentifiers } from './expand.js';

const SAME = (() => { const v = new Float32Array(1024); for (let i = 0; i < 1024; i++) v[i] = ((i % 7) + 1) / 10; return v; })();
const OTHER = (() => { const v = new Float32Array(1024); for (let i = 0; i < 1024; i++) v[i] = i % 2 === 0 ? 1 : -1; return v; })();
const embed = async () => SAME;

async function setup() {
	const db = openDatabase(':memory:');
	initializeSchema(db);
	const { id } = insertMemory(db, {
		title: 'Build step', body: 'Run `npm run build` before restarting the daemon.', memory_type: 'convention',
		scope: 'project', project: 'proj', confidence: 0.9, decay_class: 'stable', review_status: 'approved',
		source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none',
	});
	await embedMemory(db, id, embed);
	return { db, match: getMemory(db, id)! };
}

const cand = (body: string) => ({ title: 'Build step', body, confidence: 0.9, tags: [] });
const mergeReply = async () => JSON.stringify({ title: 'Build step', body: 'Run `npm run build`, then restart via scripts/restart-daemon.mjs.' });

describe('strictIdentifiers', () => {
	it('keeps paths, dotted names and CONST_NAMES; drops CamelCase and bare numbers', () => {
		expect(strictIdentifiers('See src/core/a.ts, NEXUS_NO_CAPTURE, ReflectDeps, 150, 0.86')).toEqual(['src/core/a.ts', 'NEXUS_NO_CAPTURE']);
	});
});

describe('expandMemory', () => {
	it('returns null without a model call when the candidate adds no new identifier', async () => {
		const { db, match } = await setup();
		let called = false;
		const r = await expandMemory(db, match, cand('Always npm run build first.'), normalize(SAME), embed,
			async () => { called = true; return ''; }, 's1');
		expect(r).toBeNull();
		expect(called).toBe(false);
	});

	it('supersedes the match with a merged row carrying the new identifier', async () => {
		const { db, match } = await setup();
		const r = await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs after building.'),
			normalize(SAME), embed, mergeReply, 's1');
		expect(r).not.toBeNull();
		expect(getMemory(db, match.id)!.superseded_by).toBe(r);
		expect(getMemory(db, r!)!.identifiers).toContain('scripts/restart-daemon.mjs');
		const versions = db.prepare(`SELECT reason, actor FROM memory_versions WHERE memory_id = ?`).all(match.id);
		expect(versions).toEqual([{ reason: 'capture-merge', actor: 'expand' }]);
	});

	it('size veto: touch-only (null, no model call) when the match is already over distill.max_body_chars', async () => {
		const { db, match } = await setup();
		let called = false;
		const big = { ...match, body: 'x'.repeat(getNexusConfig().distill.max_body_chars + 1) };
		const r = await expandMemory(db, big, cand('Restart with scripts/restart-daemon.mjs.'), normalize(SAME), embed,
			async () => { called = true; return mergeReply(); }, 's1');
		expect(r).toBeNull();
		expect(called).toBe(false);
		expect(getMemory(db, match.id)!.superseded_by).toBeNull();
	});

	it('size veto: drops a merge whose result exceeds the cap, and max_body_chars 0 disables it', async () => {
		const { db, match } = await setup();
		const cfg = getNexusConfig().distill;
		const prev = cfg.max_body_chars;
		const hugeReply = async () => JSON.stringify({ title: 'Build step', body: 'scripts/restart-daemon.mjs ' + 'y'.repeat(cfg.max_body_chars) });
		try {
			expect(await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs.'), normalize(SAME), embed, hugeReply, 's1')).toBeNull();
			cfg.max_body_chars = 0;
			expect(await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs.'), normalize(SAME), embed, hugeReply, 's1')).not.toBeNull();
		} finally { cfg.max_body_chars = prev; }
	});

	it('keeps project scope when the model widens a non-eligible kind to global', async () => {
		const { db, match } = await setup();
		const widen = async () => JSON.stringify({ title: 'Build step', body: 'Run `npm run build`, then restart via scripts/restart-daemon.mjs.', memory_type: 'convention', scope: 'global' });
		const r = await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs after building.'), normalize(SAME), embed, widen, 's1');
		expect(getMemory(db, r!)).toMatchObject({ scope: 'project', project: 'proj' });
	});

	it('keeps the match live when the model call fails', async () => {
		const { db, match } = await setup();
		const r = await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs.'), normalize(SAME), embed,
			async () => { throw new Error('401'); }, 's1');
		expect(r).toBeNull();
		expect(getMemory(db, match.id)!.superseded_by).toBeNull();
	});

	it('discards a merge that drifted away from the candidate', async () => {
		const { db, match } = await setup();
		const before = (db.prepare(`SELECT COUNT(*) c FROM memories`).get() as { c: number }).c;
		const r = await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs.'), normalize(OTHER), embed, mergeReply, 's1');
		expect(r).toBeNull();
		expect(getMemory(db, match.id)!.superseded_by).toBeNull();
		expect((db.prepare(`SELECT COUNT(*) c FROM memories`).get() as { c: number }).c).toBe(before);
	});

	it('does not fork history when the match was superseded during the model call', async () => {
		const { db, match } = await setup();
		const other = insertMemory(db, { ...match, body: 'a concurrent distill rewrite', load_at_init: false }).id;
		const r = await expandMemory(db, match, cand('Restart with scripts/restart-daemon.mjs.'), normalize(SAME), embed,
			async () => { db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(other, match.id); return mergeReply(); }, 's1');
		expect(r).toBeNull();
		expect(getMemory(db, match.id)!.superseded_by).toBe(other);
	});
});
