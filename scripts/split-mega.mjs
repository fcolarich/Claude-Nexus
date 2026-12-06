/**
 * Split live mega-memories (body > 3000 chars) into 2-6 self-contained parts.
 *
 * A split is rejected (original kept) if any identifier of the original is
 * missing from the union of the parts, any part exceeds 1500 chars, or the
 * model reply is unusable.
 *
 * DRY RUN BY DEFAULT: the model is still called and the report printed, but
 * nothing is written. --apply snapshots via VACUUM INTO first (the rollback),
 * then per memory in one transaction inserts the parts, supersedes the
 * original with the first part and links every part to it.
 *
 * Usage: node scripts/split-mega.mjs [--apply] [--limit N] [--ids id1,id2,...]
 */

import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Agent SDK sessions write .jsonl transcripts into the cwd's project dir; run
// from a scratch dir so they never land in the real project.
process.chdir(mkdtempSync(join(tmpdir(), 'split-mega-')));

import { openDatabase } from '../dist/core/database.js';
import { callModel } from '../dist/core/llm.js';
import { firstJsonObject } from '../dist/core/distill.js';
import { insertMemory, embedMemory } from '../dist/core/memories.js';
import { extractIdentifiers } from '../dist/core/identifiers.js';

const MIN_BODY = 3000;
const MAX_PART = 1500;

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const limIdx = args.indexOf('--limit');
const limit = limIdx === -1 ? Infinity : Number(args[limIdx + 1]);
// Replies vary per call, so --ids lets an --apply run retry only the memories a dry run split cleanly.
const idsIdx = args.indexOf('--ids');
const onlyIds = idsIdx === -1 ? null : new Set(args[idsIdx + 1].split(','));

const SPLIT_PROMPT = `Split this memory into 2-6 self-contained memories. Each covers exactly one topic and has a body of at most ${MAX_PART} characters. Keep the same memory_type. Reproduce every identifier VERBATIM (file names and paths, function/script/class names, config keys, CLI flags, numbers, versions, URLs). Drop nothing that matters; do not add anything.

Output STRICT JSON ONLY: {"memories":[{"title":"...","body":"..."}]}  No prose or fences.`;

const db = openDatabase();
const rows = db.prepare(`
	SELECT * FROM memories WHERE superseded_by IS NULL AND length(body) > ? ORDER BY length(body) DESC
`).all(MIN_BODY).filter(m => !onlyIds || onlyIds.has(m.id)).slice(0, limit);

const plans = [];
for (const m of rows) {
	const raw = await callModel(SPLIT_PROMPT, `(${m.memory_type}) ${m.title}\n${m.body}`);
	const obj = firstJsonObject(raw);
	let reason = null;
	let parts = [];
	if (!obj || !Array.isArray(obj.memories)) reason = 'unparseable reply';
	else {
		parts = obj.memories.filter(p => p && typeof p.title === 'string' && typeof p.body === 'string');
		if (parts.length !== obj.memories.length || parts.length < 2 || parts.length > 6) reason = `bad part count (${obj.memories.length})`;
		else if (parts.some(p => p.body.length > MAX_PART)) reason = `part over ${MAX_PART} chars`;
		else {
			const have = new Set(parts.flatMap(p => extractIdentifiers(`${p.title}\n${p.body}`)));
			const missing = extractIdentifiers(`${m.title}\n${m.body}`).filter(i => !have.has(i));
			if (missing.length) reason = `missing identifiers: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', ...' : ''}`;
		}
	}
	plans.push({ m, parts, reason });
	const detail = reason ? `REJECTED: ${reason}` : parts.map(p => `"${p.title.slice(0, 60)}" (${p.body.length})`).join('; ');
	console.log(`${m.id}  ${m.body.length} chars  ${reason ? 0 : parts.length} parts  ${detail}`);
}

const ok = plans.filter(p => !p.reason);
console.log(`\n${rows.length} mega-memories, ${ok.length} splittable, ${plans.length - ok.length} rejected`);

if (!apply) {
	console.log('DRY RUN — nothing written. Re-run with --apply to split.');
	db.close();
	process.exit(0);
}
if (ok.length === 0) { db.close(); process.exit(0); }

// VACUUM INTO, not a file copy: WAL means the .db file alone can be stale.
const snapshot = join(homedir(), '.claude', 'memories', `nexus.pre-split-mega-${Date.now()}.db`);
db.exec(`VACUUM INTO '${snapshot.replace(/\\/g, '/').replace(/'/g, "''")}'`);
console.log(`snapshot: ${snapshot}`);

const supersede = db.prepare(`UPDATE memories SET superseded_by = ?, updated_at = datetime('now') WHERE id = ?`);
const link = db.prepare(
	`INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence) VALUES (?, ?, 'supersedes', 1.0)`
);
const split = db.transaction(({ m, parts }) => {
	const ids = [];
	for (const p of parts) {
		const ins = insertMemory(db, {
			title: p.title.slice(0, 120),
			body: p.body,
			memory_type: m.memory_type,
			scope: m.scope,
			project: m.project,
			confidence: m.confidence,
			decay_class: m.decay_class,
			review_status: 'approved',
			source_session_id: null,
			discovered_from: null,
			tags: JSON.parse(m.tags || '[]'),
			load_at_init: m.load_at_init === 1,
			promotion_target: 'none',
			identifiers: extractIdentifiers(`${p.title}\n${p.body}`),
		});
		if (!ins.inserted) throw new Error(`part already exists for ${m.id}: ${p.title}`);
		ids.push(ins.id);
	}
	supersede.run(ids[0], m.id);
	for (const id of ids) link.run(id, m.id);
	return ids;
});

let done = 0;
for (const plan of ok) {
	try {
		const ids = split(plan);
		for (const id of ids) await embedMemory(db, id);
		done++;
	} catch (e) {
		console.warn(`skipped ${plan.m.id}: ${e.message}`);
	}
}
console.log(`split ${done}/${ok.length} memories. Restore by replacing nexus.db with the snapshot above.`);
db.close();
