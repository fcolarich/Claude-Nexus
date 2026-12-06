#!/usr/bin/env node
/**
 * Backfill recall_events.prompt for historical prompt-source events by finding the user
 * message in the session transcript that triggered the injection.
 *
 *   node scripts/backfill-recall-prompts.mjs [--db PATH] [--apply] [--slack-ms 15000] [--max-gap-ms 120000]
 *
 * Dry-run by default (prints coverage). Match rule: the last user prompt whose timestamp is
 * <= event ts + slack (the hook fires before the transcript line is flushed, so a little
 * forward slack is needed) and at most max-gap before the event.
 * Requires `npx tsc` (imports from dist/). Point --db at a snapshot.
 */
import { homedir } from 'node:os';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);

const apply = args.includes('--apply');
const slack = Number(argOf('--slack-ms', 15000));
const maxGap = Number(argOf('--max-gap-ms', 120000));
const dbPath = argOf('--db', undefined);

const { openDatabase, initializeSchema } = await dist('core/database.js');
const { extractUserPrompts } = await dist('capture/transcript.js');
const { redactPrompt } = await dist('core/recall-events.js');

const db = openDatabase(dbPath);
initializeSchema(db);

// sessions.jsonl_path can be stale; fall back to scanning ~/.claude/projects.
let scanned;
function findTranscript(sid, recorded) {
	if (recorded && existsSync(recorded)) return recorded;
	if (!scanned) {
		scanned = new Map();
		const root = join(homedir(), '.claude', 'projects');
		for (const d of readdirSync(root)) {
			const dir = join(root, d);
			if (!statSync(dir).isDirectory()) continue;
			for (const f of readdirSync(dir)) if (f.endsWith('.jsonl')) scanned.set(f.slice(0, -6), join(dir, f));
		}
	}
	return scanned.get(sid) ?? null;
}

const events = db.prepare(`SELECT e.id, e.session_id, e.ts, s.jsonl_path FROM recall_events e LEFT JOIN sessions s ON s.session_id = e.session_id WHERE e.prompt IS NULL AND e.source = 'prompt' AND e.session_id IS NOT NULL ORDER BY e.session_id, e.ts`).all();
const upd = db.prepare(`UPDATE recall_events SET prompt = ? WHERE id = ?`);
const stats = { total: events.length, found: 0, no_transcript: 0, no_match: 0 };
const writes = [];
let curSid = null, prompts = [];
for (const ev of events) {
	if (ev.session_id !== curSid) {
		curSid = ev.session_id;
		const path = findTranscript(curSid, ev.jsonl_path);
		prompts = path ? extractUserPrompts(path) : null;
	}
	if (prompts === null) { stats.no_transcript++; continue; }
	const t = Date.parse(ev.ts.replace(' ', 'T') + 'Z');
	let best = null;
	for (const p of prompts) { if (p.ts <= t + slack) best = p; else break; }
	if (!best || t - best.ts > maxGap) { stats.no_match++; continue; }
	stats.found++;
	writes.push([redactPrompt(best.text), ev.id]);
}
if (apply) db.transaction(() => { for (const w of writes) upd.run(...w); })();
const pct = (n) => events.length ? (100 * n / events.length).toFixed(1) + '%' : 'n/a';
console.log(`${apply ? 'APPLIED' : 'DRY-RUN'} events=${stats.total} found=${stats.found} (${pct(stats.found)}) no_transcript=${stats.no_transcript} no_match=${stats.no_match}`);
db.close();
