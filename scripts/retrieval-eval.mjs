#!/usr/bin/env node
/**
 * Production-path retrieval eval. Runs the real recallByQuery (embedding, FTS, trigram,
 * fusion, reranker, quality weighting) over the eval corpus and compares fusion variants
 * through its fuseFn hook, so pool construction is never re-implemented here.
 *
 * Per variant and stratum:
 *   pool_recall — gold found among the candidates handed to the reranker (pool = limit*3)
 *   top3_recall — gold found in what would be injected / total gold
 *   hit_top3    — share of queries with at least one gold memory injected
 *   mrr         — mean reciprocal rank of the first gold hit in the injected order
 *
 * recallByQuery writes recall_events: run on a SNAPSHOT.
 *   node -e "const D=require('better-sqlite3');new D(require('os').homedir()+'/.claude/memories/nexus.db',{readonly:true}).prepare(\"VACUUM INTO 'snap.db'\").run()"
 *   npm run build && node scripts/retrieval-eval.mjs --db snap.db [--out scripts/retrieval-eval-results.json]
 */
import { openDatabase } from '../dist/core/database.js';
import { recallByQuery } from '../dist/core/recall.js';
import { rerank } from '../dist/core/reranker.js';
import { rrfFuse } from '../dist/core/rrf.js';
import { loadCorpus, resolveCorpus } from './recall-eval.mjs';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const dbPath = arg('db');
if (!dbPath) throw new Error('--db <snapshot> is required');
const outPath = arg('out', 'scripts/retrieval-eval-results.json');

const asRanked = (ids) => ids.map((id, i) => ({ id, score: 1 / (60 + i + 1) }));
const withTri = (lists, base) => (lists.tri.length ? [...base, lists.tri] : base);

const VARIANTS = {
	current: {},
	'vector-only': { fuse: (l) => asRanked(l.vec) },
	'fts-only': { fuse: (l) => asRanked(l.fts) },
	'vector-x2': { fuse: (l) => rrfFuse(withTri(l, [l.fts, l.vec, l.vec])) },
	'fts-top5': { fuse: (l) => rrfFuse(withTri(l, [l.fts.slice(0, 5), l.vec])) },
	// Reranker score floor: how many in-pool gold memories does it throw away?
	'thr-0.15': { threshold: 0.15 },
	'thr-0.10': { threshold: 0.1 },
	'thr-0.05': { threshold: 0.05 },
	'thr-0.00': { threshold: 0 },
	// recall.* knob variants: both knobs are set explicitly so they do not depend on the yaml
	'knobs-off': { cfg: { diversity_cosine: 0, lane_weighting: 'off' } },
	'diversity-0.88': { cfg: { diversity_cosine: 0.88, lane_weighting: 'off' } },
	'lane-on': { cfg: { diversity_cosine: 0, lane_weighting: 'on' } },
	'both-on': { cfg: { diversity_cosine: 0.88, lane_weighting: 'on' } },
};
const ONLY = arg('variants'); // comma list to run a subset

const db = openDatabase(dbPath);
const { rows } = resolveCorpus(db, loadCorpus('scripts/recall-eval-corpus.jsonl'));
const byBody = db.prepare(`SELECT id FROM memories WHERE body = ? AND superseded_by IS NULL`);
const thresholdCfg = (await import('../dist/core/config.js')).getNexusConfig().reranker.threshold;

const recallCfg = (await import('../dist/core/config.js')).getNexusConfig().recall;
const recallCfgDefaults = { ...recallCfg };

async function run(row, { fuse: fuseFn, threshold = thresholdCfg, cfg } = {}) {
	Object.assign(recallCfg, recallCfgDefaults, cfg);
	let pool = [];
	const result = await recallByQuery(db, {
		project: row.project ?? '', query: row.query, fuseFn,
		rerankFn: async (q, docs) => { pool = docs; return rerank(q, docs, threshold); },
	});
	const poolIds = new Set(pool.map((b) => byBody.get(b)?.id).filter(Boolean));
	return { poolIds, finalIds: result.items.map((i) => i.memory.id) };
}

const stats = {};
for (const [name, variant] of Object.entries(VARIANTS)) {
	if (ONLY && !ONLY.split(',').includes(name)) continue;
	const acc = {};
	for (const row of rows) {
		const gold = new Set(row.relevant);
		const { poolIds, finalIds } = await run(row, variant);
		for (const key of ['all', row.stratum]) {
			const a = (acc[key] ??= { n: 0, gold: 0, poolHits: 0, finalHits: 0, anyHit: 0, rr: 0, poolSize: 0, empty: 0, poolHasGold: 0, poolHasGoldHit: 0, injected: 0 });
			a.injected += finalIds.length;
			a.n++;
			if (finalIds.length === 0) a.empty++;
			const inPool = [...gold].some((g) => poolIds.has(g));
			if (inPool) { a.poolHasGold++; if (finalIds.some((id) => gold.has(id))) a.poolHasGoldHit++; }
			a.gold += gold.size;
			a.poolHits += [...gold].filter((g) => poolIds.has(g)).length;
			a.poolSize += poolIds.size;
			const hits = finalIds.filter((id) => gold.has(id));
			a.finalHits += hits.length;
			if (hits.length) a.anyHit++;
			const first = finalIds.findIndex((id) => gold.has(id));
			if (first >= 0) a.rr += 1 / (first + 1);
		}
	}
	stats[name] = Object.fromEntries(Object.entries(acc).map(([k, a]) => [k, {
		queries: a.n,
		pool_recall: +(a.poolHits / a.gold).toFixed(3),
		top3_recall: +(a.finalHits / a.gold).toFixed(3),
		hit_top3: +(a.anyHit / a.n).toFixed(3),
		mrr: +(a.rr / a.n).toFixed(3),
		avg_pool: +(a.poolSize / a.n).toFixed(1),
		avg_injected: +(a.injected / a.n).toFixed(2),
		precision: +(a.finalHits / Math.max(1, a.injected)).toFixed(3),
		empty_final: +(a.empty / a.n).toFixed(3),
		rerank_keeps_gold: +(a.poolHasGoldHit / Math.max(1, a.poolHasGold)).toFixed(3),
	}]));
	console.error(`${name} done`);
}

writeFileSync(outPath, JSON.stringify({ ran_at: new Date().toISOString(), db: dbPath, variants: stats }, null, 2));
const strata = [...new Set(Object.values(stats).flatMap((s) => Object.keys(s)))];
for (const st of strata) {
	console.log(`\n== ${st} ==`);
	console.log('variant'.padEnd(13), 'pool_rec', 'top3_rec', 'hit_top3', 'mrr  ', 'avg_pool', 'empty', 'rr_keeps', 'inj', 'prec');
	for (const [name, s] of Object.entries(stats)) {
		const m = s[st];
		if (m) console.log(name.padEnd(13), String(m.pool_recall).padEnd(8), String(m.top3_recall).padEnd(8), String(m.hit_top3).padEnd(8), String(m.mrr).padEnd(5), String(m.avg_pool).padEnd(8), String(m.empty_final).padEnd(5), String(m.rerank_keeps_gold).padEnd(8), String(m.avg_injected).padEnd(4), m.precision);
	}
}
db.close();
