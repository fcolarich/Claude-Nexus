#!/usr/bin/env node
/**
 * Blinded Opus rubric judge for the extraction-arms experiment.
 *
 * Per unit: pool every distinct memory produced by any arm in any mode (exact
 * dedupe by candidateKey), shuffle them under opaque ids, load the raw session text
 * once, and score the pool in forks of that load. The judge never sees which arm or
 * mode produced a memory. Scores are keyed by candidateKey so the report can map
 * them back. One JSON per unit under .flow/memory-extraction-eval/judge/; rerun resumes.
 *
 * Usage: node scripts/eval-arms-judge.mjs [--only UNITID] [--calls 3]
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

process.env.NEXUS_NO_CAPTURE = '1';
const SCRATCH = join(homedir(), '.claude', 'tmp', 'eval-arms-judge-cwd');
mkdirSync(SCRATCH, { recursive: true });
process.chdir(SCRATCH);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);
const { buildTranscriptBlock } = await dist('capture/extract.js');
const { blind, candidateKey, forkCall, deleteSessionFiles } = await dist('capture/eval-arms.js');
const { parseJsonLoose } = await dist('core/llm.js');

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const ONLY = argOf('--only', null);
const CALLS = Number(argOf('--calls', 3));
const OPUS = 'claude-opus-5-5';
const BATCH = 30;
// --vcc: judge only the VCC-mode memories against the VCC text they were extracted from
const VCC = args.includes('--vcc');

const OUT = join(ROOT, '.flow', 'memory-extraction-eval');
const CELLS = join(OUT, 'cells');
const JUDGE = join(OUT, VCC ? 'judge-vcc' : 'judge');
mkdirSync(JUDGE, { recursive: true });
const sample = JSON.parse(readFileSync(join(OUT, 'sample.json'), 'utf8'));

const SYSTEM = `You grade candidate memories that an assistant extracted from a Claude Code session, for a persistent memory system that injects recalled memories into FUTURE, unrelated sessions of the same user.

The session transcript is given first. Then you receive a numbered batch of candidate memories. Grade each one independently on five yes/no criteria:
- durable_nonderivable: still true and useful in a future session, and NOT something a reader gets by reading the code or docs.
- actionable: states or implies when it applies (a trigger) and what to do or avoid.
- scope_ok: its scope label (project/global/shared) is right; global only for facts about the user or their tooling everywhere; and it concerns this user's code, tools or working preferences, not general knowledge or book-derived principles.
- supported: the transcript actually supports it; nothing invented.
- useful: holistic call. A future assistant working in a related situation would be materially helped if this memory were recalled. Narration of what the session did, trivia, and restated documentation are not useful, even if supported.

Be strict and consistent. Reply with a JSON array only, no prose, no fences, one object per candidate:
[{"id": "m001", "durable_nonderivable": true, "actionable": false, "scope_ok": true, "supported": true, "useful": false}]`;

const batchPrompt = (entries) => `Grade these ${entries.length} candidate memories against the transcript above.\n\n${entries.map((e) => `${e.bid} [${e.item.memory_type}, ${e.item.scope}] ${e.item.title}\n   ${e.item.body}`).join('\n')}`;

const FIELDS = ['durable_nonderivable', 'actionable', 'scope_ok', 'supported', 'useful'];
const valid = (o) => o && typeof o.id === 'string' && FIELDS.every((f) => typeof o[f] === 'boolean');

const queue = [];
let active = 0;
const limitCall = (fn) => new Promise((ok, bad) => {
	queue.push({ fn, ok, bad });
	const pump = () => {
		while (active < CALLS && queue.length) {
			const q = queue.shift();
			active++;
			q.fn().then(q.ok, q.bad).finally(() => { active--; pump(); });
		}
	};
	pump();
});
const call = (prompt, opts) => limitCall(async () => {
	try { return await forkCall(prompt, { cwd: SCRATCH, system: SYSTEM, timeoutMs: 600_000, ...opts }); }
	catch { return await forkCall(prompt, { cwd: SCRATCH, system: SYSTEM, timeoutMs: 600_000, ...opts }); }
});

function poolFor(unitId) {
	const pool = new Map();
	for (const mode of VCC ? ['vcc'] : ['raw', 'vcc']) {
		const f = join(CELLS, `${unitId}.${mode}.json`);
		if (!existsSync(f)) continue;
		const cell = JSON.parse(readFileSync(f, 'utf8'));
		for (const [name, s] of Object.entries(cell.steps)) {
			if (!['A0', 'A1', 'A1b', 'A2', 'S0'].includes(name)) continue;
			for (const c of s.candidates ?? []) pool.set(candidateKey(c), c);
		}
	}
	return [...pool.entries()].map(([key, c]) => ({ key, ...c }));
}

async function judgeUnit(unit) {
	const file = join(JUDGE, `${unit.unitId}.json`);
	if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).done) return 'skipped';
	const pool = poolFor(unit.unitId);
	if (pool.length === 0) {
		writeFileSync(file, JSON.stringify({ unitId: unit.unitId, done: true, scores: {}, n: 0 }));
		return 'empty';
	}
	const seed = [...unit.unitId].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
	const { entries } = blind(pool, seed);
	const sessions = [];
	const scores = {};
	try {
		const load = await call(`${buildTranscriptBlock(VCC ? unit.vccText : unit.rawText, { project: unit.slug })}\n\nReply with the single word OK.`, { model: OPUS });
		sessions.push(load.sessionId);
		let usage = [load.usage];
		for (let i = 0; i < entries.length; i += BATCH) {
			let batch = entries.slice(i, i + BATCH);
			for (let attempt = 0; attempt < 2 && batch.length; attempt++) {
				const r = await call(batchPrompt(batch), { model: OPUS, resume: load.sessionId });
				sessions.push(r.sessionId);
				usage.push(r.usage);
				const parsed = parseJsonLoose(r.text);
				for (const o of Array.isArray(parsed) ? parsed : []) {
					const e = batch.find((b) => b.bid === o?.id);
					if (e && valid(o)) scores[e.item.key] = Object.fromEntries(FIELDS.map((f) => [f, o[f]]));
				}
				batch = batch.filter((b) => !scores[b.item.key]);
			}
		}
		const missing = entries.filter((e) => !scores[e.item.key]).length;
		writeFileSync(file, JSON.stringify({ unitId: unit.unitId, done: true, n: pool.length, missing, scores, usage }, null, 1));
		return missing ? 'partial' : 'done';
	} catch (e) {
		writeFileSync(file, JSON.stringify({ unitId: unit.unitId, done: false, error: String(e?.message ?? e) }));
		return 'failed';
	} finally {
		deleteSessionFiles(SCRATCH, sessions.filter(Boolean));
	}
}

const ready = new Set(readdirSync(CELLS).filter((f) => f.endsWith('.json') && JSON.parse(readFileSync(join(CELLS, f), 'utf8')).done).map((f) => f.split('.')[0]));
// a unit is judged once, so both of its modes must be finished
for (const u of sample.units) if (u.vccText && !existsSync(join(CELLS, `${u.unitId}.vcc.json`))) ready.delete(u.unitId);
const units = sample.units.filter((u) => ready.has(u.unitId) && (!VCC || u.vccText) && (!ONLY || u.unitId === ONLY));
console.log(`${units.length} units to judge`);
const tally = {};
let next = 0;
const worker = async () => {
	while (next < units.length) {
		const u = units[next++];
		const r = await judgeUnit(u);
		tally[r] = (tally[r] ?? 0) + 1;
		console.log(`[${next}/${units.length}] ${r.padEnd(8)} ${u.unitId} ${u.project}`);
	}
};
await Promise.all(Array.from({ length: 2 }, worker));
console.log(JSON.stringify(tally));
if (!tally.failed) rmSync(join(homedir(), '.claude', 'projects', SCRATCH.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true, force: true });
