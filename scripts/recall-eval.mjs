#!/usr/bin/env node
/**
 * Recall eval runner — three retrieval conditions (D-014, D-016, task-024).
 *
 * CRITICAL: never open the DB under test with getDb() or anything that runs
 * the migration framework. The baseline snapshot is a pre-migration-19
 * database; opening it with a FEAT-ae build would apply migration 19 and
 * destroy the baseline in place, mid-eval. This failure is silent — the only
 * symptom is the baseline's FTS suddenly having four columns instead of two.
 * Every DB handle in this file is `new Database(path, { readonly: true })`.
 *
 * The three conditions run DIRECTLY against the DB rather than through
 * recallByQuery: that keeps the reranker provably out of the loop (D-016)
 * without depending on a rerank toggle that may not exist, and it works
 * unchanged against both FTS schemas because the FTS query text
 * (`memories_fts MATCH @q`) is identical in both.
 *
 * Queries are embedded RAW — never contextualized (D-014). Only document
 * embedding gets the context-header treatment in FEAT-ae; `generateEmbedding`
 * receives `row.query` verbatim here, same as production's query path.
 *
 * Same filters apply in all three conditions and both runs, so any deviation
 * from production's real `scopeClause` semantics cancels out of the
 * comparison rather than skewing it:
 *   review_status = 'approved' AND superseded_by IS NULL
 *   (project = ? OR project IS NULL)   -- only when the corpus row has a project
 * This is a deliberate approximation, not the full production scopeClause
 * (which also branches on scope='global'/'shared' etc.) — see impl-spec.md
 * "Two clarifications the architecture leaves implicit", point 2.
 *
 * CLI:
 *   node scripts/recall-eval.mjs --db <path> --label <name> [--out scripts/recall-eval-results.json]
 *   node scripts/recall-eval.mjs --self-test
 *
 * Metrics per condition: recall_at_5, recall_at_10, mrr, plus raw hits_at_5
 * and hits_at_10 (micro-averaged numerators — hits_at_k / total_relevant ==
 * recall_at_k — kept alongside the rate so single-query noise stays visible).
 * MRR is the mean over queries of 1/(rank of first relevant hit within the
 * TOP_K-length ranked list), 0 if no relevant id appears in that list.
 *
 * Results are written to --out as { "<label>": {...} }, merged by label —
 * the existing file is read first so the baseline entry survives a
 * subsequent feat-ae write (and vice versa). Both labels end up in one file.
 *
 * `--self-test` runs the metric functions over a hardcoded synthetic ranking
 * with hand-computed expected values and exits non-zero on any mismatch.
 * This script lives outside the vitest src/ tree (operational one-off, two
 * runs) so this is the whole test story for the metric math — run it before
 * both real runs.
 */

import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { generateEmbedding, ensureEmbeddingModelReady } from '../dist/core/embeddings.js';
import { trigramFallbackQuery } from '../dist/core/search.js';

// Matches hybridSearchMemories's RRF constant (src/core/search.ts).
const RRF_K = 60;

// Retrieval depth. Covers recall@5, recall@10, and MRR (task-025 scores off
// this same list — "0 if none in the returned list" bounds MRR to TOP_K).
const TOP_K = 10;

// KNN LIMIT must over-fetch before the scope filter narrows it, same idea as
// hybridSearchMemories's vec query — a raw top-TOP_K KNN result can be
// entirely filtered out by review_status/project and leave nothing.
const VEC_OVERFETCH_FACTOR = 10;

/**
 * Load and validate the eval corpus JSONL.
 * A row with < 2 relevant ids is rejected at load — Recall@k over a
 * single-item gold set is 0 or 1, pure variance (D-016).
 */
export function loadCorpus(path) {
	const lines = readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
	const rows = lines.map((l) => JSON.parse(l));
	for (const row of rows) {
		if (!Array.isArray(row.relevant) || row.relevant.length < 2) {
			throw new Error(`corpus row ${row.id} has fewer than 2 relevant ids — rejected at load`);
		}
	}
	return rows;
}

/**
 * Map each `relevant` id to the live memory that now holds it. Distill and
 * consolidate supersede memories constantly — by 2026-09-24, 61 of the
 * corpus's 156 gold ids were superseded and 14 deleted, leaving 24 of 50
 * queries scorable. Following `superseded_by` keeps the gold set pointed at
 * the merged survivor. Deleted ids are dropped; a row left with < 2 ids is
 * dropped too (D-016). Returns the usable rows plus counts for the log.
 */
export function resolveCorpus(db, rows) {
	const stmt = db.prepare(`SELECT superseded_by FROM memories WHERE id = ?`);
	const resolve = (id) => {
		const seen = new Set();
		while (id && !seen.has(id)) {
			seen.add(id);
			const row = stmt.get(id);
			if (!row) return null;
			if (!row.superseded_by) return id;
			id = row.superseded_by;
		}
		return null;
	};
	let followed = 0;
	let missing = 0;
	const usable = [];
	for (const row of rows) {
		const ids = new Set();
		for (const id of row.relevant) {
			const live = resolve(id);
			if (live === null) missing++;
			else { if (live !== id) followed++; ids.add(live); }
		}
		if (ids.size >= 2) usable.push({ ...row, relevant: [...ids] });
	}
	return { rows: usable, followed, missing, dropped: rows.length - usable.length };
}

/**
 * Same scope filter for all three conditions and both runs (see file header).
 * `colPrefix` lets callers qualify columns for a joined query (e.g. "m").
 * Returns positional-param SQL + params, consistent with the rest of the
 * codebase's `?`-placeholder convention (search.ts).
 */
function scopeFilter(row, colPrefix = '') {
	const col = (name) => (colPrefix ? `${colPrefix}.${name}` : name);
	let sql = `${col('review_status')} = 'approved' AND ${col('superseded_by')} IS NULL`;
	const params = [];
	if (row.project) {
		sql += ` AND (${col('project')} = ? OR ${col('project')} IS NULL)`;
		params.push(row.project);
	}
	return { sql, params };
}

/**
 * `embedding` condition: memories_vec KNN by cosine distance, filtered and
 * truncated to TOP_K. Query is embedded raw (D-014).
 */
export async function runEmbeddingCondition(db, row) {
	const vec = await generateEmbedding(row.query);
	if (vec === null) {
		throw new Error(`embedding model unreachable for query ${row.id} — aborting before any write`);
	}

	const vecRows = db.prepare(`
		SELECT rowid, distance FROM memories_vec
		WHERE embedding MATCH json(?)
		ORDER BY distance
		LIMIT ?
	`).all(JSON.stringify(Array.from(vec)), TOP_K * VEC_OVERFETCH_FACTOR);

	const { sql: filterSql, params: filterParams } = scopeFilter(row);
	const lookup = db.prepare(`SELECT id FROM memories WHERE rowid = ? AND ${filterSql}`);

	const ids = [];
	for (const r of vecRows) {
		const m = lookup.get(r.rowid, ...filterParams);
		if (m) ids.push(m.id);
		if (ids.length >= TOP_K) break;
	}
	return ids;
}

// Common English stopwords + question-frame filler words that recur across
// the eval corpus's "In this project, what/how/why..." phrasing (task-024).
// Stripped before FTS matching — see localFtsSanitize for why.
const FTS_STOPWORDS = new Set([
	'a', 'an', 'the', 'in', 'on', 'at', 'to', 'of', 'for', 'and', 'or', 'but',
	'is', 'are', 'was', 'were', 'be', 'been', 'being', 'this', 'that', 'these',
	'those', 'i', 'we', 'you', 'it', 'do', 'does', 'did', 'should', 'would',
	'could', 'can', 'will', 'what', 'which', 'who', 'whom', 'how', 'why',
	'when', 'where', 'given', 'follow', 'following',
]);

/**
 * Eval-only FTS query sanitizer — deliberately NOT sanitizeFts5Query
 * (src/core/search.ts). Production's sanitizer quotes every token and relies
 * on FTS5's implicit AND between quoted phrases, which optimizes for
 * precision on short (2-5 word) real user queries. This eval's corpus is
 * 13-20 word natural-language questions (task-024) — ANDing every token,
 * including stopwords like "in"/"this"/"what", means zero memories ever
 * satisfy every token, producing a flat 0.0 across all 30 queries that
 * measures nothing (confirmed: the FTS index itself is populated and
 * matches fine on individual content words).
 *
 * This local sanitizer strips stopwords and joins the remaining content
 * tokens with OR, trading production's precision-first behavior for an
 * actual BM25-ranked signal this eval can compare against the
 * embedding/both conditions. Do not reuse this for production code paths —
 * the AND-of-all-tokens behavior in sanitizeFts5Query is intentional there
 * and has been flagged separately as its own follow-up investigation,
 * out of this pipeline's scope.
 */
export function localFtsSanitize(raw) {
	const trimmed = raw.trim();
	if (!trimmed) return '""';
	const tokens = trimmed
		.split(/\s+/)
		.map((t) => t.replace(/[^\w*]/g, ''))
		.filter(Boolean)
		.filter((t) => !FTS_STOPWORDS.has(t.toLowerCase()));
	if (tokens.length === 0) return '""';
	return tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

/**
 * `fts` condition: memories_fts BM25 rank, same filters applied directly in
 * SQL (a real join, unlike the KNN over-fetch-then-filter above).
 */
export function runFtsCondition(db, row) {
	const { sql: filterSql, params: filterParams } = scopeFilter(row, 'm');
	const rows = db.prepare(`
		SELECT m.id FROM memories_fts f
		JOIN memories m ON m.rowid = f.rowid
		WHERE memories_fts MATCH ? AND ${filterSql}
		ORDER BY bm25(memories_fts, 5, 1, 1, 1)
		LIMIT ?
	`).all(localFtsSanitize(row.query), ...filterParams, TOP_K);
	return rows.map((r) => r.id);
}

/**
 * `tri` condition: the trigram index production fuses in for code-like tokens
 * (recall.ts). Empty when the query has no such token, exactly as in production.
 */
export function runTriCondition(db, row) {
	const q = trigramFallbackQuery(db, row.query);
	if (!q) return [];
	const { sql: filterSql, params: filterParams } = scopeFilter(row, 'm');
	return db.prepare(`
		SELECT m.id FROM memories_tri t
		JOIN memories m ON m.rowid = t.rowid
		WHERE memories_tri MATCH ? AND ${filterSql}
		ORDER BY t.rank
		LIMIT ?
	`).all(q, ...filterParams, TOP_K).map((r) => r.id);
}

/**
 * Reciprocal Rank Fusion of two ranked id lists. Score = sum over lists of
 * 1/(RRF_K + rank), rank 1-indexed; absent from a list contributes 0.
 * Mirrors src/core/rrf.ts's rrfFuse, reimplemented here over string memory
 * ids (rrfFuse operates on numeric ids for the production hybrid-search
 * integer-remap path, which this standalone script has no reason to carry).
 */
function fuseByRRF(rankedLists, k = RRF_K) {
	const scores = new Map();
	for (const list of rankedLists) {
		list.forEach((id, i) => {
			const rank = i + 1;
			scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
		});
	}
	return Array.from(scores.entries())
		.sort((a, b) => b[1] - a[1])
		.map(([id]) => id);
}

/**
 * `both` condition: RRF fusion of the fts and embedding ranked lists. FTS
 * first, matching production (recall.ts) — list order breaks RRF ties, and
 * swapping it alone moved MRR by 0.05 on this corpus.
 */
export async function runBothCondition(db, row, embeddingIds, ftsIds, triIds = []) {
	const fused = fuseByRRF(triIds.length ? [ftsIds, embeddingIds, triIds] : [ftsIds, embeddingIds]);
	return fused.slice(0, TOP_K);
}

/** Run all three conditions for one corpus row. */
export async function runConditions(db, row) {
	const embeddingIds = await runEmbeddingCondition(db, row);
	const ftsIds = runFtsCondition(db, row);
	const triIds = runTriCondition(db, row);
	const bothIds = await runBothCondition(db, row, embeddingIds, ftsIds, triIds);
	return { embedding: embeddingIds, fts: ftsIds, tri: triIds, both: bothIds };
}

/**
 * Count of `relevant` ids present in the top-k of `rankedIds`. Raw count,
 * not a rate — the numerator behind recall_at_k.
 */
export function countHits(rankedIds, relevantIds, k) {
	const relevantSet = new Set(relevantIds);
	let count = 0;
	for (const id of rankedIds.slice(0, k)) {
		if (relevantSet.has(id)) count++;
	}
	return count;
}

/**
 * 1/(1-indexed rank of first relevant hit) within `rankedIds`, 0 if none of
 * `relevantIds` appears in the list at all.
 */
export function reciprocalRank(rankedIds, relevantIds) {
	const relevantSet = new Set(relevantIds);
	for (let i = 0; i < rankedIds.length; i++) {
		if (relevantSet.has(rankedIds[i])) return 1 / (i + 1);
	}
	return 0;
}

/**
 * Score one condition across the whole corpus. `queryResults` is an array of
 * `{ relevant, ranked }` pairs (one per corpus row). recall_at_5/10 are
 * micro-averaged (sum of hits / sum of relevant ids) so they equal
 * hits_at_k / total_relevant exactly — the raw counts and the rates always
 * agree. mrr is macro-averaged (mean over queries), per its definition.
 */
export function scoreCondition(queryResults) {
	let hitsAt5 = 0;
	let hitsAt10 = 0;
	let totalRelevant = 0;
	let mrrSum = 0;
	for (const { relevant, ranked } of queryResults) {
		hitsAt5 += countHits(ranked, relevant, 5);
		hitsAt10 += countHits(ranked, relevant, 10);
		totalRelevant += relevant.length;
		mrrSum += reciprocalRank(ranked, relevant);
	}
	const n = queryResults.length;
	return {
		recall_at_5: totalRelevant ? hitsAt5 / totalRelevant : 0,
		recall_at_10: totalRelevant ? hitsAt10 / totalRelevant : 0,
		mrr: n ? mrrSum / n : 0,
		hits_at_5: hitsAt5,
		hits_at_10: hitsAt10,
	};
}

/**
 * Merge-write: read the existing results file (init'd to `{}`), set only
 * `label`'s key, write back. Keeps baseline and feat-ae in one file without
 * either run clobbering the other.
 */
export function writeResults(outPath, label, entry) {
	let existing = {};
	if (existsSync(outPath)) {
		const raw = readFileSync(outPath, 'utf8').trim();
		existing = raw ? JSON.parse(raw) : {};
	}
	existing[label] = entry;
	writeFileSync(outPath, JSON.stringify(existing, null, 2) + '\n');
}

/**
 * Hardcoded synthetic ranking with hand-computed expected values. Relevant
 * ids are placed deliberately at the k=5 and k=10 boundaries so an
 * off-by-one in the slice(0, k) cutoff (either direction) changes a hit
 * count and fails the self-test — a corpus with no boundary hits would let
 * `slice(0, k + 1)` or `slice(0, k - 1)` pass silently.
 *
 * Query 1: relevant = [a, b, c, e] (4 relevant ids)
 *   ranked = [x, a, y, b, z, c, w, v, u, t, e] (11 long)
 *   top5 = [x, a, y, b, z] -> hits a, b -> hits@5 = 2 ("c" at rank 6 must NOT count)
 *   top10 = ranks 1-10 -> adds "c" at rank 6 -> hits@10 = 3 ("e" at rank 11 must NOT count)
 *   first hit "a" at rank 2 -> reciprocal rank = 1/2
 *
 * Query 2: relevant = [p, q] (2 relevant ids)
 *   ranked = [p, m, n, o, l, k, j, i, h, q] (10 long)
 *   top5 = [p, m, n, o, l] -> hits p -> hits@5 = 1
 *   top10 = full list -> "q" at rank 10 (the inclusive boundary) must count -> hits@10 = 2
 *   first hit "p" at rank 1 -> reciprocal rank = 1
 *
 * Aggregate over both queries:
 *   total_relevant = 4 + 2 = 6
 *   hits_at_5 = 2 + 1 = 3    -> recall_at_5 = 3/6 = 0.5
 *   hits_at_10 = 3 + 2 = 5   -> recall_at_10 = 5/6
 *   mrr = mean(1/2, 1) = 0.75
 */
function selfTest() {
	const queryResults = [
		{ relevant: ['a', 'b', 'c', 'e'], ranked: ['x', 'a', 'y', 'b', 'z', 'c', 'w', 'v', 'u', 't', 'e'] },
		{ relevant: ['p', 'q'], ranked: ['p', 'm', 'n', 'o', 'l', 'k', 'j', 'i', 'h', 'q'] },
	];
	const expected = { recall_at_5: 3 / 6, recall_at_10: 5 / 6, mrr: 0.75, hits_at_5: 3, hits_at_10: 5 };
	const actual = scoreCondition(queryResults);

	const mismatches = Object.keys(expected).filter((k) => actual[k] !== expected[k]);
	if (mismatches.length > 0) {
		console.error('self-test FAILED');
		console.error('expected:', expected);
		console.error('actual:  ', actual);
		console.error('mismatched keys:', mismatches);
		process.exit(1);
	}
	console.error('self-test passed:', actual);

	// resolveCorpus: a -> b -> c (live), d deleted, e live; row 2 collapses to one id.
	const db = new Database(':memory:');
	db.prepare(`CREATE TABLE memories (id TEXT PRIMARY KEY, superseded_by TEXT)`).run();
	for (const [id, sup] of [['a', 'b'], ['b', 'c'], ['c', null], ['e', null]]) {
		db.prepare(`INSERT INTO memories VALUES (?, ?)`).run(id, sup);
	}
	const r = resolveCorpus(db, [
		{ id: 'q1', relevant: ['a', 'd', 'e'] },
		{ id: 'q2', relevant: ['a', 'c'] },
	]);
	db.close();
	const ok = r.rows.length === 1 && r.rows[0].relevant.join() === 'c,e'
		&& r.followed === 2 && r.missing === 1 && r.dropped === 1;
	if (!ok) {
		console.error('resolveCorpus self-test FAILED:', JSON.stringify(r));
		process.exit(1);
	}
	console.error('resolveCorpus self-test passed');
}

function parseArgs(argv) {
	const args = { out: 'scripts/recall-eval-results.json' };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--self-test') args.selfTest = true;
		else if (a === '--db') args.db = argv[++i];
		else if (a === '--label') args.label = argv[++i];
		else if (a === '--out') args.out = argv[++i];
		else throw new Error(`unknown arg: ${a}`);
	}
	if (args.selfTest) return args;
	if (!args.db) throw new Error('--db <path> is required');
	if (!args.label) throw new Error('--label <name> is required');
	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));

	if (args.selfTest) {
		selfTest();
		return;
	}

	const ready = await ensureEmbeddingModelReady();
	if (!ready) {
		console.error('embedding model unreachable — aborting before writing anything');
		process.exit(1);
	}

	// readonly: true — never getDb(), never migrations (see file header).
	const db = new Database(args.db, { readonly: true });

	// Load sqlite-vec extension for vector search (mirrors src/core/database.ts's
	// getDb(), non-fatal if unavailable — readonly connection, no schema/migration risk).
	try {
		sqliteVec.load(db);
	} catch (err) {
		console.warn('[recall-eval] sqlite-vec failed to load — vector search disabled:', err.message);
	}
	let corpus;
	try {
		const resolved = resolveCorpus(db, loadCorpus('scripts/recall-eval-corpus.jsonl'));
		// Follow-ups are searched with the previous turn in production; bare, they only add noise here.
		corpus = resolved.rows.filter((r) => r.stratum !== 'follow-up');
		console.error(`corpus: ${corpus.length} usable rows (${resolved.followed} ids followed to a successor, ${resolved.missing} deleted, ${resolved.dropped} rows dropped)`);

		const perQuery = [];
		for (const row of corpus) {
			perQuery.push({ id: row.id, stratum: row.stratum, relevant: row.relevant, conditions: await runConditions(db, row) });
		}

		const conditions = {};
		for (const cond of ['embedding', 'fts', 'tri', 'both']) {
			conditions[cond] = scoreCondition(
				perQuery.map((q) => ({ relevant: q.relevant, ranked: q.conditions[cond] })),
			);
		}

		const entry = {
			db: args.db,
			ran_at: new Date().toISOString(),
			queries: perQuery.length,
			conditions,
		};
		writeResults(args.out, args.label, entry);

		console.error(`ok: ran ${perQuery.length} queries against ${args.db} (label=${args.label}), wrote ${args.out}`);
		console.error(JSON.stringify(entry, null, 2));
	} finally {
		db.close();
	}
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	main().catch((err) => {
		console.error(`recall-eval failed: ${err.message}`);
		process.exit(1);
	});
}
