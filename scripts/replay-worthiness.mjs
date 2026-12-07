#!/usr/bin/env node
// Read-only replay of the capture worthiness gate over the windows capture really sent.
// Every model call is stored as its own transcript under ~/.claude/projects: the prompt
// holds the exact condensed window, the reply what the model found in it. The DB is only
// used to see what became of those findings. Needs a build (reads dist/).
//
// Usage: node scripts/replay-worthiness.mjs [--db <path>] [--examples N] [--dump <file.jsonl>]

import { readdirSync, readFileSync, existsSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { homedir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { parseFindings, parseCandidates } from '../dist/capture/extract.js';
import { worthinessSkip } from '../dist/capture/transcript.js';

const arg = (name, fallback) => {
	const i = process.argv.indexOf(name);
	return i > 0 ? process.argv[i + 1] : fallback;
};
const dbPath = arg('--db', join(homedir(), '.claude', 'memories', 'nexus.db'));
const dumpPath = arg('--dump', null);

const textOf = content => typeof content === 'string' ? content
	: Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('') : '';

/** One entry per distinct window; retries and eval re-runs of the same window are folded together. */
function readCalls() {
	const root = join(homedir(), '.claude', 'projects');
	const windows = new Map();
	for (const dir of readdirSync(root)) {
		let files;
		try { files = readdirSync(join(root, dir)); } catch { continue; }
		for (const file of files) {
			if (!file.endsWith('.jsonl')) continue;
			const raw = readFileSync(join(root, dir, file), 'utf-8');
			if (!raw.slice(0, 4000).includes('Project: ')) continue;
			let prompt = '', reply = '', ts = '';
			for (const line of raw.split('\n')) {
				let e;
				try { e = JSON.parse(line); } catch { continue; }
				if (e.type === 'user' && !prompt) { prompt = textOf(e.message?.content); ts = e.timestamp; }
				if (e.type === 'assistant') reply += textOf(e.message?.content);
			}
			const m = /^Project: (.*)\n[\s\S]*?<transcript>\n([\s\S]*)\n<\/transcript>\n\n(Classify|Extract)/.exec(prompt);
			if (!m || !reply) continue;
			const [, project, text, verb] = m;
			const found = verb === 'Classify' ? parseFindings(reply) : { memories: parseCandidates(reply), routes: [] };
			const key = createHash('sha1').update(text).digest('hex');
			const w = windows.get(key) ?? { ts, project, text, format: verb === 'Classify' ? 'findings' : 'legacy', memories: [], routes: [], calls: 0 };
			w.calls++;
			w.memories.push(...found.memories.map(x => ({ title: x.title, body: x.body, type: x.memory_type, ts })));
			w.routes.push(...found.routes.map(x => ({ title: x.title, body: x.body, kind: x.kind })));
			windows.set(key, w);
		}
	}
	return [...windows.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}

/** What became of each extracted memory: live, superseded (merged on), retired, or never stored. */
function joinMemories(windows) {
	if (!existsSync(dbPath)) return;
	const db = new Database(dbPath, { readonly: true, fileMustExist: true });
	const byTitle = new Map();
	const add = row => {
		if (!byTitle.has(row.title)) byTitle.set(row.title, []);
		byTitle.get(row.title).push(row);
	};
	for (const r of db.prepare(`SELECT title, source_session_id, created_at, superseded_by, review_status FROM memories`).all()) {
		add({ ...r, fate: r.superseded_by ? 'superseded' : r.review_status === 'approved' ? 'live' : r.review_status });
	}
	for (const { row_json } of db.prepare(`SELECT row_json FROM memories_retired`).all()) {
		const r = JSON.parse(row_json);
		add({ ...r, fate: 'retired' });
	}
	db.close();
	for (const w of windows) {
		for (const m of w.memories) {
			const called = Date.parse(m.ts);
			const hit = (byTitle.get(m.title) ?? []).find(r => {
				const d = Date.parse(`${r.created_at.replace(' ', 'T')}Z`) - called;
				return d > -60_000 && d < 900_000;
			});
			m.fate = hit?.fate ?? 'not-stored';
			if (hit) w.session = hit.source_session_id;
		}
	}
}

const windows = readCalls();
joinMemories(windows);
if (dumpPath) writeFileSync(dumpPath, windows.map(w => JSON.stringify(w)).join('\n'));

const pct = (a, b) => b ? `${(100 * a / b).toFixed(1)}%` : '-';
for (const format of ['findings', 'legacy']) {
	const set = windows.filter(w => w.format === format);
	const empty = set.filter(w => w.memories.length + w.routes.length === 0);
	const stored = set.filter(w => w.memories.some(m => m.fate !== 'not-stored'));
	console.log(`\n[${format}] ${set.length} distinct windows (${set.reduce((n, w) => n + w.calls, 0)} calls), ${set[0]?.ts.slice(0, 10)}..${set.at(-1)?.ts.slice(0, 10)}`);
	console.log(`  yielded nothing: ${empty.length} (${pct(empty.length, set.length)})`);
	console.log(`  yielded memories: ${set.filter(w => w.memories.length).length}, routes only: ${set.filter(w => !w.memories.length && w.routes.length).length}, with a stored memory: ${stored.length}`);
	const fates = {};
	for (const w of set) for (const m of w.memories) fates[m.fate] = (fates[m.fate] ?? 0) + 1;
	console.log('  memory fates:', JSON.stringify(fates));
}

// A window over one chunk arrives here as several calls; the live gate sees it whole, so
// scoring chunk by chunk can only overstate what is dropped.
const kept = m => m.fate !== 'not-stored' && m.fate !== 'retired';
const examples = Number(arg('--examples', 20));
for (const format of ['findings', 'legacy']) {
	const set = windows.filter(w => w.format === format);
	const dropped = set.filter(w => worthinessSkip(w.text));
	const found = dropped.filter(w => w.memories.length + w.routes.length);
	const falseDrops = found.filter(w => w.routes.length || w.memories.some(kept));
	console.log(`\n[${format}] gate drops ${dropped.length}/${set.length} windows (${pct(dropped.length, set.length)}): ${dropped.length - found.length} yielded nothing, ${found.length} yielded something, ${falseDrops.length} of those kept (stored memory or route)`);
	for (const w of found.slice(0, examples)) {
		console.log(`  ${w.ts.slice(0, 10)} ${w.project} ${w.text.length} chars [${worthinessSkip(w.text)}] ${JSON.stringify(w.text.slice(0, 140))}`);
		for (const m of w.memories) console.log(`      memory (${m.fate}): ${m.title}`);
		for (const r of w.routes) console.log(`      route (${r.kind}): ${r.title}`);
	}
}
