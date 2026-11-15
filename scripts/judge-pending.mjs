#!/usr/bin/env node
/**
 * Judge recall_events that never got a verdict (session never ended cleanly, or the
 * state file already said "evaluated" while the ledger row stayed pending).
 *
 *   node scripts/judge-pending.mjs [--since 2026-10-19] [--limit N] [--parallel 4] [--dry-run]
 *
 * Rebuilds a throwaway recall-state per session from the pending ledger rows and runs the
 * normal runFeedbackPass over the session transcript. Sessions whose transcript changed in
 * the last 30 minutes are left alone so a live session is not judged early.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

process.env.NEXUS_NO_CAPTURE = '1';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);

const since = argOf('--since', '2026-10-19');
const limit = Number(argOf('--limit', 0)) || Infinity;
const parallel = Number(argOf('--parallel', 4));
const dry = args.includes('--dry-run');

const { openDatabase, initializeSchema } = await dist('core/database.js');
const { runFeedbackPass } = await dist('capture/runner.js');
const { readTranscriptWindow } = await dist('capture/transcript.js');

const db = openDatabase();
initializeSchema(db);

const projects = join(homedir(), '.claude', 'projects');
const transcriptOf = new Map();
for (const d of readdirSync(projects)) {
	const dir = join(projects, d);
	if (!statSync(dir).isDirectory()) continue;
	for (const f of readdirSync(dir)) if (f.endsWith('.jsonl')) transcriptOf.set(f.slice(0, -6), join(dir, f));
}

const rows = db.prepare(`SELECT session_id, memory_id FROM recall_events WHERE helped IS NULL AND source = 'prompt' AND date(ts) >= ? ORDER BY ts`).all(since);
const bySession = new Map();
for (const r of rows) {
	if (!bySession.has(r.session_id)) bySession.set(r.session_id, new Set());
	bySession.get(r.session_id).add(r.memory_id);
}

const now = Date.now();
const todo = [];
let noTranscript = 0, live = 0;
for (const [sid, ids] of bySession) {
	const path = transcriptOf.get(sid);
	if (!path) { noTranscript++; continue; }
	if (now - statSync(path).mtimeMs < 30 * 60_000) { live++; continue; }
	todo.push({ sid, path, ids: [...ids] });
}
const batch = todo.slice(0, limit);
console.error(`${bySession.size} sessions with pending verdicts since ${since}: ${batch.length} to judge, ${noTranscript} without transcript, ${live} live`);
if (dry) process.exit(0);

const stateDir = mkdtempSync(join(tmpdir(), 'nexus-judge-'));
let done = 0, failed = 0;
const before = db.prepare(`SELECT COUNT(*) n FROM recall_events WHERE helped IS NULL AND date(ts) >= ?`).get(since).n;

async function one({ sid, path, ids }) {
	try {
		writeFileSync(join(stateDir, `${sid}.json`), JSON.stringify(ids.map((id) => ({ id, evaluated: false }))));
		const window = readTranscriptWindow(path, 0);
		const text = window.chunks.at(-1) ?? window.text;
		if (text) await runFeedbackPass(db, sid, text, stateDir);
	} catch (err) {
		failed++;
		console.error(`  ${sid}: ${err.message}`);
	}
	if (++done % 10 === 0) console.error(`  ${done}/${batch.length}`);
}

const queue = [...batch];
await Promise.all(Array.from({ length: parallel }, async () => { for (let t = queue.shift(); t; t = queue.shift()) await one(t); }));
rmSync(stateDir, { recursive: true, force: true });

const after = db.prepare(`SELECT COUNT(*) n FROM recall_events WHERE helped IS NULL AND date(ts) >= ?`).get(since).n;
console.error(`done: ${done} sessions (${failed} errors); pending ledger rows ${before} -> ${after}`);
db.close();
