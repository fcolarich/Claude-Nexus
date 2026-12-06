import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDatabase, initializeSchema } from '../core/database.js';
import { getNexusConfig } from '../core/config.js';
import { insertMemory, embedMemory, getMemory, recordFeedback, normalize } from '../core/memories.js';
import { reflect } from './reflector.js';
import { expandMemory } from './expand.js';
import type { MemoryCandidate } from './extract.js';

const fresh = () => { const db = openDatabase(':memory:'); initializeSchema(db); return db; };
const vec = (seed: number) => { const v = new Float32Array(1024); for (let i = 0; i < 1024; i++) v[i] = ((i * seed) % 7 + 1) / 10; return v; };

function transcript(): string {
	const p = join(mkdtempSync(join(tmpdir(), 'nexus-ec-')), 't.jsonl');
	const e = [
		{ type: 'user', message: { role: 'user', content: "no, don't use global variables here" } },
		{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood.' }] } },
	];
	writeFileSync(p, e.map(x => JSON.stringify(x)).join('\n') + '\n');
	return p;
}

const cand = (over: Partial<MemoryCandidate>): MemoryCandidate => ({
	title: 'No globals', body: 'Avoid global variables in this project; inject dependencies.',
	memory_type: 'convention', scope: 'project', decay_class: 'stable', confidence: 0.95, tags: [], promotion_target: 'none', ...over,
});

describe('evidence-derived confidence', () => {
	it('stores captured memories at start_confidence while the model score still gates approval', async () => {
		const db = fresh();
		const hi = cand({});
		const lo = cand({ title: 'Other', body: 'Prefer async await over raw promise chains.', confidence: 0.5 });
		await reflect(db, { session_id: 's1', transcript_path: transcript(), project: 'p' },
			{ extract: async () => [hi, lo], embed: async (t) => vec(t.length) });
		const rows = db.prepare(`SELECT title, confidence, review_status FROM memories`).all() as { title: string; confidence: number; review_status: string }[];
		const start = getNexusConfig().capture.start_confidence;
		expect(rows.find(r => r.title === 'No globals')).toMatchObject({ confidence: start, review_status: 'approved' });
		expect(rows.find(r => r.title === 'Other')).toMatchObject({ confidence: start, review_status: 'pending' });
	});

	it('starts a correction-sourced capture at remember.start_confidence', async () => {
		const db = fresh();
		await reflect(db, { session_id: 's2', transcript_path: transcript(), project: 'p' },
			{ extract: async () => [cand({ verbatim: "no, don't use global variables" })], embed: async (t) => vec(t.length) });
		const row = db.prepare(`SELECT confidence, from_correction FROM memories`).get() as { confidence: number; from_correction: number };
		expect(row).toEqual({ confidence: getNexusConfig().remember.start_confidence, from_correction: 1 });
	});

	it('a helped verdict bumps confidence (capped at 1.0); not-helped leaves it', () => {
		const db = fresh();
		const mk = (body: string, confidence: number) => insertMemory(db, {
			title: body, body, memory_type: 'convention', scope: 'project', project: 'p', confidence, decay_class: 'stable',
			review_status: 'approved', source_session_id: 's', discovered_from: null, tags: [], promotion_target: 'none',
		}).id;
		const a = mk('alpha', 0.6), b = mk('beta', 0.98), c = mk('gamma', 0.6);
		const bump = getNexusConfig().remember.helped_bump;
		recordFeedback(db, a, true);
		recordFeedback(db, b, true);
		recordFeedback(db, c, false);
		expect(getMemory(db, a)!.confidence).toBeCloseTo(0.6 + bump, 5);
		expect(getMemory(db, b)!.confidence).toBe(1);
		expect(getMemory(db, c)!.confidence).toBe(0.6);
	});

	it('expand keeps the match confidence instead of the candidate model score', async () => {
		const db = fresh();
		const { id } = insertMemory(db, {
			title: 'Build step', body: 'Run `npm run build` before restarting the daemon.', memory_type: 'convention',
			scope: 'project', project: 'p', confidence: 0.65, decay_class: 'stable', review_status: 'approved',
			source_session_id: 's', discovered_from: null, tags: [], promotion_target: 'none',
		});
		const SAME = vec(1);
		await embedMemory(db, id, async () => SAME);
		const r = await expandMemory(db, getMemory(db, id)!,
			{ title: 'Build step', body: 'Restart with scripts/restart-daemon.mjs after building.', confidence: 0.99, tags: [] },
			normalize(SAME), async () => SAME,
			async () => JSON.stringify({ title: 'Build step', body: 'Run `npm run build`, then restart via scripts/restart-daemon.mjs.' }), 's');
		expect(r).not.toBeNull();
		expect(getMemory(db, r!)!.confidence).toBe(0.65);
	});
});
