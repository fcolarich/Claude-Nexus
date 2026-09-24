#!/usr/bin/env node
/**
 * Reranker comparison (FEAT-002). Scores the SAME candidate sets with several
 * llama.cpp /rerank endpoints and reports threshold-free ranking quality, so
 * models with different score scales compare fairly.
 *
 * Candidates per corpus query = the production prompt-recall pool (captured by
 * passing a rerankFn to recallByQuery, so pool construction is never
 * re-implemented here) plus every gold memory, so AUC can see gold that the
 * pool missed. recallByQuery writes recall_events — run it on a SNAPSHOT:
 *
 *   node -e "new (require('better-sqlite3'))(require('os').homedir()+'/.claude/memories/nexus.db',{readonly:true}).prepare(\"VACUUM INTO 'snap.db'\").run()"
 *   npm run build && node scripts/rerank-eval.mjs --db snap.db \
 *     --model current=http://127.0.0.1:8091/upstream/bge-reranker-v2-m3/rerank \
 *     --model qwen3=http://127.0.0.1:5812/rerank
 *
 * Metrics (per model, all gold / gold with body < 400 chars):
 *   auc   — share of (gold, non-gold) pairs within a query where gold scores higher
 *   r@5   — gold found in the top 5 of the reranked candidates / min(gold, 5)
 *   mrr   — mean reciprocal rank of the first gold hit
 *   ms    — p50 / p90 latency of one /rerank call over the production pool
 *
 * Gold labels are loose (see FEAT-20260924220817-24); compare models against
 * each other on this data, not against absolute targets.
 */

import { openDatabase } from '../dist/core/database.js';
import { recallByQuery } from '../dist/core/recall.js';
import { loadCorpus, resolveCorpus } from './recall-eval.mjs';

const SHORT = 400;

function parseArgs(argv) {
	const args = { models: [] };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--db') args.db = argv[++i];
		else if (argv[i] === '--model') {
			const [name, url] = argv[++i].split(/=(.+)/);
			args.models.push({ name, url });
		} else throw new Error(`unknown arg: ${argv[i]}`);
	}
	if (!args.db || args.models.length === 0) throw new Error('usage: --db <snapshot> --model name=url [--model ...]');
	return args;
}

async function score(url, query, documents) {
	const t0 = performance.now();
	const res = await fetch(url, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ query, documents }),
	});
	if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
	const j = await res.json();
	const out = new Array(documents.length).fill(-Infinity);
	for (const r of j.results) out[r.index] = r.relevance_score;
	return { scores: out, ms: performance.now() - t0 };
}

const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const db = openDatabase(args.db);
	const { rows } = resolveCorpus(db, loadCorpus('scripts/recall-eval-corpus.jsonl'));
	const byId = db.prepare(`SELECT id, body FROM memories WHERE id = ?`);
	const byBody = db.prepare(`SELECT id FROM memories WHERE body = ? AND superseded_by IS NULL`);

	// Build candidate sets once, shared by every model.
	const sets = [];
	for (const row of rows) {
		let pool = [];
		await recallByQuery(db, {
			project: row.project ?? '', query: row.query,
			rerankFn: async (_q, docs) => { pool = docs; return null; },
		});
		const ids = pool.map(b => byBody.get(b)?.id).filter(Boolean);
		const gold = new Set(row.relevant);
		const all = [...new Set([...ids, ...row.relevant])].map(id => byId.get(id));
		sets.push({ query: row.query, poolSize: pool.length, pool, docs: all, gold });
	}
	console.log(`${sets.length} queries, pool p50 ${pct(sets.map(s => s.poolSize), 0.5)}, candidates/query p50 ${pct(sets.map(s => s.docs.length), 0.5)}\n`);

	for (const m of args.models) {
		const acc = { all: { auc: [], r5: [], rr: [] }, short: { auc: [] } };
		const ms = [];
		for (const s of sets) {
			if (s.pool.length) ms.push((await score(m.url, s.query, s.pool)).ms);
			const { scores } = await score(m.url, s.query, s.docs.map(d => d.body));
			const items = s.docs.map((d, i) => ({ gold: s.gold.has(d.id), short: d.body.length < SHORT, s: scores[i] }));
			const neg = items.filter(x => !x.gold);
			for (const g of items.filter(x => x.gold)) {
				const wins = neg.filter(n => g.s > n.s).length + 0.5 * neg.filter(n => g.s === n.s).length;
				const auc = neg.length ? wins / neg.length : 1;
				acc.all.auc.push(auc);
				if (g.short) acc.short.auc.push(auc);
			}
			const ranked = [...items].sort((a, b) => b.s - a.s);
			const nGold = items.filter(x => x.gold).length;
			acc.all.r5.push(ranked.slice(0, 5).filter(x => x.gold).length / Math.min(nGold, 5));
			const first = ranked.findIndex(x => x.gold);
			acc.all.rr.push(first < 0 ? 0 : 1 / (first + 1));
		}
		const mean = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(3);
		console.log(`${m.name.padEnd(12)} auc ${mean(acc.all.auc)}  short-auc ${mean(acc.short.auc)} (n=${acc.short.auc.length})  r@5 ${mean(acc.all.r5)}  mrr ${mean(acc.all.rr)}  ms p50 ${pct(ms, 0.5).toFixed(0)} p90 ${pct(ms, 0.9).toFixed(0)}`);
	}
	db.close();
}

main().catch(err => { console.error(`rerank-eval failed: ${err.message}`); process.exit(1); });
