#!/usr/bin/env node
/**
 * Append 'identifier-partial' rows to scripts/recall-eval-corpus.jsonl (FEAT: measure trigram).
 *
 * The trigram fallback fires only for a code-like token with zero porter-FTS hits, so each
 * query is a camelCase identifier cut mid-word ("recallByQu" from "recallByQuery"). Gold is
 * deterministic, no model labelling: live memories in scope whose body contains the full
 * identifier. Candidates whose cut token still matches FTS are skipped.
 *
 * Usage: node scripts/add-partial-identifier-rows.mjs [--count 20]   (run on the live DB, read-only)
 */
import Database from 'better-sqlite3';
import { homedir } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';

const CORPUS = 'scripts/recall-eval-corpus.jsonl';
const COUNT = Number(process.argv[process.argv.indexOf('--count') + 1]) || 20;

let seed = 20261020;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const db = new Database(homedir() + '/.claude/memories/nexus.db', { readonly: true });
const mems = db.prepare(`
	SELECT id, project, scope, body FROM memories
	WHERE review_status = 'approved' AND superseded_by IS NULL AND scope = 'project' AND project IS NOT NULL
`).all();

// identifier -> project -> memory ids containing it
const byIdent = new Map();
for (const m of mems) {
	for (const ident of new Set(m.body.match(/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+){2,}\b/g) ?? [])) {
		if (ident.length < 12) continue;
		const perProject = byIdent.get(ident) ?? new Map();
		perProject.set(m.project, [...(perProject.get(m.project) ?? []), m.id]);
		byIdent.set(ident, perProject);
	}
}

const porterHit = db.prepare(`SELECT 1 FROM memories_fts WHERE memories_fts MATCH ? LIMIT 1`);
const existing = readFileSync(CORPUS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.stratum !== 'identifier-partial');
const rows = [];
for (const [ident, perProject] of shuffle([...byIdent.entries()])) {
	if (rows.length >= COUNT) break;
	const [project, ids] = [...perProject.entries()].sort((a, b) => b[1].length - a[1].length)[0];
	if (ids.length < 2 || ids.length > 15) continue;
	// Cut inside the last hump so the token stays camelCase but is not a word the index knows.
	const humps = ident.match(/[a-z][a-z0-9]*|[A-Z][a-z0-9]+/g);
	const last = humps.pop();
	const cutLen = Math.max(2, Math.floor(last.length * 0.6));
	const partial = humps.join('') + last.slice(0, cutLen);
	if (!/[a-z][A-Z]/.test(partial) || partial.length >= ident.length) continue;
	let hit = true;
	try { hit = !!porterHit.get(`"${partial}"`); } catch { /* bad token */ }
	if (hit) continue;
	rows.push({
		id: `q${String(existing.length + rows.length + 1).padStart(3, '0')}`,
		query: `What do we know about ${partial}?`, project, relevant: ids, stratum: 'identifier-partial',
		notes: `gold = live ${project} memories containing "${ident}" (substring match, no model labels)`,
	});
}
writeFileSync(CORPUS, [...existing, ...rows].map((r) => JSON.stringify(r)).join('\n') + '\n');
console.error(`added ${rows.length} identifier-partial rows (corpus now ${existing.length + rows.length})`);
for (const r of rows.slice(0, 6)) console.error(`  ${r.query}  (${r.relevant.length} gold, ${r.project})`);
