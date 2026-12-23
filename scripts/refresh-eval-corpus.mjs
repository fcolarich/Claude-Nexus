#!/usr/bin/env node
/**
 * Rebuild scripts/recall-eval-corpus.jsonl from real prompts (FEAT-20260924220817-24).
 *
 * 1. Queries: real user prompts from recent desktop/CLI transcripts (string turns only,
 *    not meta/sidechain/SDK, system reminders stripped), each with the project its cwd
 *    resolves to; plus identifier queries naming a path-like identifier of a live memory.
 * 2. Pool per query: union of FTS top POOL_DEPTH, vector top POOL_DEPTH and the
 *    production recallByQuery pool (captured through rerankFn). Deep pooling so a
 *    future retriever (e.g. a new embedder) gets credit for gold outside today's top 10.
 * 3. Opus labels every pooled memory relevant / not, blind to rank and source.
 * 4. Rows with < 2 relevant are dropped (loadCorpus rejects them). The old corpus is kept
 *    as recall-eval-corpus.v1.jsonl.
 *
 * Runs on a snapshot: recallByQuery writes recall_events.
 * Usage: npm run build && node scripts/refresh-eval-corpus.mjs [--prompts 70] [--identifiers 14] [--days 45]
 */
import { openDatabase } from '../dist/core/database.js';
import { recallByQuery } from '../dist/core/recall.js';
import { generateEmbedding } from '../dist/core/embeddings.js';
import { normalize } from '../dist/core/memories.js';
import { resolveProjectFromCwd } from '../dist/core/project-root.js';
import { callModelAs } from '../dist/core/llm.js';
import { parseJsonLoose } from '../dist/core/llm.js';
import { localFtsSanitize } from './recall-eval.mjs';
import { readFileSync, mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// The claude CLI adds the project's auto-memory index to every call; keep it out of the labels.
process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
const POOL_DEPTH = 40;
const LABEL_MODEL = 'claude-opus-5-5';
const CORPUS = 'scripts/recall-eval-corpus.jsonl';

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : dflt; };
const N_PROMPTS = arg('prompts', 70);
const N_IDENT = arg('identifiers', 14);
const IDENT_ONLY = process.argv.includes('--identifiers-only'); // regenerate just the identifier stratum, keep prompt rows
const DAYS = arg('days', 45);
const N_FOLLOW = arg('follow-ups', 25);
const CONTEXT_CHARS = 600;

// Deterministic shuffle so a re-run samples the same prompts.
let seed = 20261019;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const live = homedir() + '/.claude/memories/nexus.db';
const snap = join(tmpdir(), `nexus-eval-refresh-${Date.now()}.db`);
{
	const src = openDatabase(live);
	src.prepare(`VACUUM INTO ?`).run(snap);
	src.close();
}
const db = openDatabase(snap);

function cleanPrompt(text) {
	const t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
		.replace(/<pasted_content[\s\S]*?<\/pasted_content[^>]*>/g, '').trim();
	if (!t || t.startsWith('/') || /<command-|<local-command|<task-notification|\[SYSTEM|Caveat:|<agent-message/.test(t)) return null;
	const words = t.split(/\s+/).filter(Boolean).length;
	return words >= 6 && words <= 150 ? t : null;
}

function samplePrompts() {
	// Scan transcripts by mtime: the sessions table is only refreshed by a full CLI index.
	const root = join(homedir(), '.claude', 'projects');
	const cutoff = Date.now() - DAYS * 86_400_000;
	const sessions = [];
	for (const dir of readdirSync(root)) {
		let files; try { files = readdirSync(join(root, dir)); } catch { continue; }
		for (const f of files) {
			if (!f.endsWith('.jsonl')) continue;
			const path = join(root, dir, f);
			if (statSync(path).mtimeMs >= cutoff) sessions.push({ jsonl_path: path });
		}
	}
	sessions.sort((a, b) => a.jsonl_path.localeCompare(b.jsonl_path));
	const picked = [];
	for (const { jsonl_path } of shuffle(sessions)) {
		if (picked.filter((p) => p.stratum === 'prompt').length >= N_PROMPTS * 4) break;
		if (!existsSync(jsonl_path)) continue;
		const turns = [];
		const followUps = [];
		let prevAssistant = ''; // the last assistant text before each prompt: FEAT-051's history-aware query reads it
		for (const line of readFileSync(jsonl_path, 'utf8').split('\n')) {
			if (line.includes('"type":"assistant"')) {
				let o; try { o = JSON.parse(line); } catch { continue; }
				if (o.type !== 'assistant' || o.isSidechain || !Array.isArray(o.message?.content)) continue;
				const text = o.message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
				if (text) prevAssistant = text;
				continue;
			}
			if (!line.includes('"type":"user"')) continue;
			let o; try { o = JSON.parse(line); } catch { continue; }
			if (o.type !== 'user' || o.isMeta || o.isSidechain) continue;
			if (o.entrypoint !== 'claude-desktop' && o.entrypoint !== 'cli') break; // SDK/automation session
			if (typeof o.message?.content !== 'string' || !o.cwd) continue;
			const context = prevAssistant.slice(-CONTEXT_CHARS);
			const text = cleanPrompt(o.message.content);
			if (text) turns.push({ query: text, cwd: o.cwd, context });
			else if (context) {
				const f = cleanFollowUp(o.message.content);
				if (f) followUps.push({ query: f, cwd: o.cwd, context });
			}
		}
		for (const t of shuffle(turns).slice(0, 2)) picked.push({ ...t, project: resolveProjectFromCwd(db, t.cwd), stratum: 'prompt' });
		for (const t of shuffle(followUps).slice(0, 1)) picked.push({ ...t, project: resolveProjectFromCwd(db, t.cwd), stratum: 'follow-up' });
	}
	return picked;
}

// Below recall.min_words (6), so today's hook never recalls for them: "ok do the second option".
function cleanFollowUp(text) {
	const t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
	if (!t || t.startsWith('/') || /<|\[SYSTEM|Caveat:/.test(t)) return null;
	const words = t.split(/\s+/).filter(Boolean).length;
	return words >= 2 && words <= 5 && /[a-z]/i.test(t) ? t : null;
}

function sampleIdentifierQueries() {
	const rows = db.prepare(`
		SELECT project, identifiers FROM memories
		WHERE review_status = 'approved' AND superseded_by IS NULL AND scope = 'project' AND project IS NOT NULL
			AND identifiers LIKE '%/%'
	`).all();
	const out = [];
	for (const r of shuffle(rows)) {
		if (out.length >= N_IDENT * 2) break;
		const ids = JSON.parse(r.identifiers).filter(t => /[\/\\]/.test(t) && /\.[A-Za-z0-9]{1,5}$/.test(t) && !/\s/.test(t));
		if (ids.length === 0) continue;
		const id = ids[Math.floor(rand() * ids.length)];
		// Half the queries cite a truncated basename ("recall-ev"): a full identifier hits porter FTS
		// and never reaches the trigram fallback, which is the path this stratum exists to measure.
		const base = id.split(/[\/\\]/).pop().replace(/\.[A-Za-z0-9]+$/, '');
		const partial = base.length >= 9 && out.length % 2 === 0 ? base.slice(0, Math.ceil(base.length * 0.65)) : null;
		out.push({ query: `What do we know about ${partial ?? id}?`, project: r.project, stratum: 'identifier' });
	}
	return out;
}

const scopeSql = `m.review_status = 'approved' AND m.superseded_by IS NULL AND (m.project = @p OR m.scope IN ('global', 'shared'))`;
const ftsStmt = db.prepare(`
	SELECT m.id FROM memories_fts f JOIN memories m ON m.rowid = f.rowid
	WHERE memories_fts MATCH @q AND ${scopeSql} ORDER BY bm25(memories_fts, 5, 1, 1, 1) LIMIT ${POOL_DEPTH}
`);
const vecStmt = db.prepare(`SELECT rowid FROM memories_vec WHERE embedding MATCH json(?) ORDER BY distance LIMIT ${POOL_DEPTH * 10}`);
const inScope = db.prepare(`SELECT m.id FROM memories m WHERE m.rowid = @rowid AND ${scopeSql}`);
const byBody = db.prepare(`SELECT id FROM memories WHERE body = ? AND superseded_by IS NULL`);
const byId = db.prepare(`SELECT id, title, body, memory_type, scope FROM memories WHERE id = ?`);

async function poolFor(query, project, ids) {
	try { for (const r of ftsStmt.all({ q: localFtsSanitize(query), p: project })) ids.add(r.id); } catch { /* bad FTS syntax */ }
	const vec = await generateEmbedding(query);
	if (!vec) throw new Error('embedding model unreachable');
	let n = 0;
	for (const r of vecStmt.all(JSON.stringify(Array.from(normalize(vec))))) {
		const m = inScope.get({ rowid: r.rowid, p: project });
		if (m) { ids.add(m.id); if (++n >= POOL_DEPTH) break; }
	}
	let prod = [];
	await recallByQuery(db, { project, query, rerankFn: async (_q, docs) => { prod = docs; return null; } });
	for (const b of prod) { const m = byBody.get(b); if (m) ids.add(m.id); }
}

// Pooled from the prompt alone and from prompt + previous turn, so a history-aware
// query (FEAT-051) and today's prompt-only query both get credit for what they find.
async function pool(q) {
	const ids = new Set();
	await poolFor(q.query, q.project, ids);
	if (q.context) await poolFor(`${q.query}\n${q.context}`, q.project, ids);
	return shuffle([...ids]); // blind to rank and source
}

const LABEL_SYSTEM = `You judge a memory store used by a coding assistant. Given a user's message to the assistant and a list of stored memories, mark each memory RELEVANT if injecting it alongside that message would genuinely help the assistant respond (it states a fact, rule, decision or pitfall that applies to what the user asked). Topical overlap alone is not enough. Respond with strict JSON only: {"relevant": [<numbers of relevant memories>]}.`;

async function label(q, ids) {
	const mems = ids.map(id => byId.get(id));
	const listing = mems.map((m, i) => `[${i + 1}] (${m.memory_type}, ${m.scope}) ${m.title}\n${m.body.slice(0, 450)}`).join('\n\n');
	const prev = q.context ? `End of the assistant's previous message (context only; judge against what the user now asks):\n${q.context}\n\n` : '';
	const raw = await callModelAs(LABEL_MODEL, LABEL_SYSTEM, `${prev}User message (project ${q.project}):\n${q.query}\n\nMemories:\n${listing}`);
	const nums = parseJsonLoose(raw)?.relevant;
	if (!Array.isArray(nums)) throw new Error(`unparseable label reply: ${String(raw).slice(0, 200)}`);
	return nums.map(n => mems[n - 1]?.id).filter(Boolean);
}

const queries = [...(IDENT_ONLY ? [] : samplePrompts()), ...sampleIdentifierQueries()];
const sampled = Object.fromEntries(['prompt', 'follow-up', 'identifier'].map(k => [k, queries.filter(q => q.stratum === k).length]));
console.error(`sampled ${JSON.stringify(sampled)}; pooling + labelling with ${LABEL_MODEL}...`);
if (process.argv.includes('--sample-only')) {
	// --out FILE: every sampled query, before labelling drops the ones with nothing relevant (scripts/follow-up-eval.mjs).
	const out = process.argv.indexOf('--out');
	if (out > 0) writeFileSync(process.argv[out + 1], queries.map(q => JSON.stringify(q)).join('\n') + '\n');
	for (const q of [...queries.filter(q => q.stratum === 'prompt').slice(0, 5), ...queries.filter(q => q.stratum === 'follow-up').slice(0, 5)]) console.log(`[${q.project}] ${q.query.slice(0, 160).replace(/\s+/g, ' ')}`);
	db.close(); rmSync(snap, { force: true }); process.exit(0);
}
const rows = IDENT_ONLY ? readFileSync(CORPUS, 'utf8').split(String.fromCharCode(10)).filter(Boolean).map(l => JSON.parse(l)).filter(r => r.stratum !== 'identifier') : [];
// Assistant text goes to git-ignored .flow/, never into the corpus: the repo is public.
const CONTEXTS = '.flow/recall-eval-context.json';
const contexts = {};
let dropped = 0;
const want = { prompt: N_PROMPTS, 'follow-up': N_FOLLOW, identifier: N_IDENT };
const have = { prompt: IDENT_ONLY ? want.prompt : 0, 'follow-up': IDENT_ONLY ? want['follow-up'] : 0, identifier: 0 };
const CONCURRENCY = 4;
const queue = [...queries];
while (queue.length) {
	// Each batch only takes what its strata still need; results land in sample order, so a re-run is stable.
	const batch = [];
	const taken = {};
	while (queue.length && batch.length < CONCURRENCY) {
		const q = queue.shift();
		if (have[q.stratum] + (taken[q.stratum] ?? 0) >= want[q.stratum]) { if (have[q.stratum] < want[q.stratum]) { queue.unshift(q); break; } continue; }
		taken[q.stratum] = (taken[q.stratum] ?? 0) + 1;
		batch.push(q);
	}
	const results = await Promise.all(batch.map(async (q) => {
		try {
			const ids = await pool(q);
			return { ids, relevant: ids.length ? await label(q, ids) : [] };
		} catch (e) { return { error: e.message }; }
	}));
	batch.forEach((q, i) => {
		const { ids, relevant, error } = results[i];
		if (error) { console.error(`  skipped: ${error}`); return; }
		if (relevant.length < 2) { dropped++; console.error(`  dropped ${q.stratum}: ${relevant.length} relevant of ${ids.length}`); return; }
		have[q.stratum]++;
		if (q.context) contexts[`q${String(rows.length + 1).padStart(3, '0')}`] = q.context;
		rows.push({ id: `q${String(rows.length + 1).padStart(3, '0')}`, query: q.query, project: q.project, relevant, stratum: q.stratum,
			notes: `pool ${ids.length} (fts+vec top ${POOL_DEPTH} + production pool), labelled by ${LABEL_MODEL} ${new Date().toISOString().slice(0, 10)}` });
		console.error(`  ${q.stratum} ${have[q.stratum]}/${want[q.stratum]}: ${relevant.length}/${ids.length} relevant`);
	});
}

if (!IDENT_ONLY && rows.length < 10) { console.error(`only ${rows.length} rows: corpus left unchanged`); process.exit(1); }
if (!IDENT_ONLY && existsSync(CORPUS)) {
	let v = 1;
	while (existsSync(`scripts/recall-eval-corpus.v${v}.jsonl`)) v++;
	copyFileSync(CORPUS, `scripts/recall-eval-corpus.v${v}.jsonl`);
}
if (!IDENT_ONLY) { mkdirSync('.flow', { recursive: true }); writeFileSync(CONTEXTS, JSON.stringify(contexts)); }
writeFileSync(CORPUS, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
console.error(`wrote ${rows.length} rows (${JSON.stringify(have)}); dropped ${dropped} with < 2 relevant`);

console.log('\nSpot-check sample:');
for (const r of shuffle([...rows]).slice(0, 10)) {
	console.log(`\n${r.id} [${r.stratum}] ${r.project}\n  Q: ${r.query.slice(0, 200).replace(/\s+/g, ' ')}`);
	for (const id of r.relevant.slice(0, 4)) console.log(`   + ${byId.get(id).title}`);
}
db.close();
rmSync(snap, { force: true });
