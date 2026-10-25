// Scratch: embeddinggemma vs mxbai re-test. See _gemma-retest-plan.md.
// node scripts/_gemma-retest.mjs build | retrieval <label> | pairs | score
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import fs from 'node:fs';
import os from 'node:os';

const T = 'C:/Fran/tmp-gemma';
const PER = 30;
const EP = 'http://127.0.0.1:8091/v1/embeddings';
const MAXC = 1402;
const DOC = 'title: none | text: ';
const QRY = 'task: search result | query: ';
const SIM = 'task: sentence similarity | query: ';
const open = (p, ro = true) => { const d = new Database(p, { readonly: ro }); sqliteVec.load(d); return d; };
const f3 = x => x.toFixed(3);

let throttled = 0;
async function embed(model, inputs) {
	const out = [];
	for (let i = 0; i < inputs.length; i += 32) {
		let res;
		for (let attempt = 0; attempt < 400; attempt++) {
			res = await fetch(EP, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input: inputs.slice(i, i + 32) }) });
			if (res.status !== 429) break;
			throttled++;
			await new Promise(r => setTimeout(r, 250)); // llama-swap concurrency limit, shared with other sessions
		}
		if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
		for (const d of (await res.json()).data.sort((a, b) => a.index - b.index)) out.push(d.embedding);
	}
	return out;
}
const unit = v => { const n = Math.hypot(...v); return Buffer.from(new Float32Array(v.map(x => x / n)).buffer); };

async function rebuild(db, table, rows, prefix) {
	const t0 = performance.now();
	const vecs = await embed('embeddinggemma', rows.map(r => prefix + r.text.slice(0, MAXC)));
	const secs = (performance.now() - t0) / 1000;
	db.exec(`DROP TABLE ${table}`);
	db.exec(`CREATE VIRTUAL TABLE ${table} USING vec0(embedding float[${vecs[0].length}])`);
	const ins = db.prepare(`INSERT INTO ${table}(rowid, embedding) VALUES (?, ?)`);
	db.transaction(() => rows.forEach((r, i) => ins.run(BigInt(r.rowid), unit(vecs[i]))))();
	console.log(`${table}: 429 retries so far ${throttled}; ${rows.length} vectors dim ${vecs[0].length} ${secs.toFixed(1)}s (${(rows.length / secs).toFixed(0)}/s)`);
}

async function build() {
	fs.mkdirSync(T, { recursive: true });
	const src = new Database(os.homedir() + '/.claude/memories/nexus.db', { readonly: true });
	fs.rmSync(`${T}/mxbai.db`, { force: true });
	src.prepare(`VACUUM INTO '${T}/mxbai.db'`).run();
	src.close();
	const mxw = open(`${T}/mxbai.db`, false);
	mxw.exec(`DELETE FROM memories_vec WHERE rowid IN (SELECT rowid FROM memories WHERE superseded_by IS NOT NULL)`);
	console.log('mxbai memories_vec rows after purge:', mxw.prepare(`SELECT count(*) n FROM memories_vec`).get().n);
	mxw.close();
	const { buildEmbedInput } = await import('../dist/core/memories.js');
	for (const [name, prefix, claims] of [['gemma-doc', DOC, false], ['gemma-sim', SIM, true]]) {
		fs.copyFileSync(`${T}/mxbai.db`, `${T}/${name}.db`);
		const db = open(`${T}/${name}.db`, false);
		const mem = db.prepare(`SELECT rowid, title, body, project, memory_type, decay_class FROM memories
			WHERE superseded_by IS NULL AND rowid IN (SELECT rowid FROM memories_vec)`).all()
			.map(r => ({ rowid: r.rowid, text: buildEmbedInput(r) }));
		await rebuild(db, 'memories_vec', mem, prefix);
		if (claims) {
			const cl = db.prepare(`SELECT rowid, fact AS text FROM claims WHERE rowid IN (SELECT rowid FROM claims_vec)`).all();
			await rebuild(db, 'claims_vec', cl, prefix);
		}
		db.close();
	}
}

async function claimsOnly() {
	const db = open(`${T}/gemma-sim.db`, false);
	const cl = db.prepare(`SELECT rowid, fact AS text FROM claims WHERE rowid IN (SELECT rowid FROM claims_vec)`).all();
	await rebuild(db, 'claims_vec', cl, SIM);
	db.close();
}

// ---- retrieval ----
const FLOORS = [0, 0.3, 0.4, 0.5, 0.55, 0.6, 0.65, 0.7];
async function retrieval(label) {
	const cfgs = { mxbai: ['mxbai.db', 'mxbai-embed-large', ''], 'mxbai-qp': ['mxbai.db', 'mxbai-embed-large', 'Represent this sentence for searching relevant passages: '], 'gemma-doc': ['gemma-doc.db', 'embeddinggemma', QRY], 'gemma-sim': ['gemma-sim.db', 'embeddinggemma', SIM] };
	const [dbFile, qModel, qPrefix] = cfgs[label];
	const realFetch = globalThis.fetch;
	const embedMs = [];
	let failures = 0;
	globalThis.fetch = async (url, init) => {
		if (String(url).endsWith('/v1/embeddings') && init?.body) {
			const b = JSON.parse(init.body);
			if (b.input !== 'warmup') { b.model = qModel; b.input = qPrefix + b.input; }
			const t0 = performance.now();
			const r = await realFetch(url, { ...init, body: JSON.stringify(b) });
			if (!r.ok) failures++;
			if (b.input !== 'warmup') embedMs.push(performance.now() - t0);
			return r;
		}
		return realFetch(url, init);
	};
	const { openDatabase } = await import('../dist/core/database.js');
	const { recallByQuery } = await import('../dist/core/recall.js');
	const { rerank } = await import('../dist/core/reranker.js');
	const { loadCorpus, resolveCorpus, runConditions } = await import('./recall-eval.mjs');
	const db = openDatabase(`${T}/${dbFile}`);
	const { rows } = resolveCorpus(db, loadCorpus('scripts/recall-eval-corpus.jsonl'));
	const byBody = db.prepare(`SELECT id FROM memories WHERE body = ? AND superseded_by IS NULL`);
	const per = [];
	for (const row of rows) {
		const c = await runConditions(db, row);
		if (failures) throw new Error('embedding failure in runConditions');
		const gold = new Set(row.relevant);
		const floors = {};
		for (const floor of FLOORS) {
			let pool = [];
			const r = await recallByQuery(db, {
				project: row.project ?? '', query: row.query, minSimilarity: floor,
				rerankFn: async (q, docs, thr) => { pool = docs; const out = await rerank(q, docs, thr); if (!out) failures++; return out; },
			});
			if (failures) throw new Error(`embedding/rerank failure on query: ${row.query.slice(0, 60)} floor ${floor}`);
			floors[floor] = { pool: pool.map(b => byBody.get(b)?.id).filter(Boolean), injected: r.items.map(i => i.memory.id), tokens: r.tokenEstimate };
		}
		per.push({ query: row.query, relevant: [...gold], embedding: c.embedding, both: c.both, floors });
	}
	embedMs.sort((a, b) => a - b);
	fs.writeFileSync(`${T}/retrieval-${label}.json`, JSON.stringify({ label, embedP50: embedMs[embedMs.length >> 1], embedP90: embedMs[Math.floor(embedMs.length * 0.9)], n: embedMs.length, per }));
	console.log(`${label}: ${per.length} queries, embed p50 ${embedMs[embedMs.length >> 1].toFixed(0)}ms`);
}

// ---- pairs ----
function knnPairs(db, table, k = 10, sourceMod = 1) { // sourceMod>1: only every Nth row is a query source (neighbours still come from the full table) to bound brute-force cost
	const kth = [];
	const knn = db.prepare(`SELECT rowid, distance FROM ${table} WHERE embedding MATCH ? AND k = ${k + 1}`);
	const m = new Map();
	for (const { rowid, embedding } of db.prepare(`SELECT rowid, embedding FROM ${table}${sourceMod > 1 ? ` WHERE rowid % ${sourceMod} = 0` : ""}`).all()) {
		const nb = knn.all(embedding);
		kth.push(1 - nb[nb.length - 1].distance ** 2 / 2);
		for (const r of nb) {
			if (r.rowid === rowid) continue;
			m.set(rowid < r.rowid ? `${rowid}-${r.rowid}` : `${r.rowid}-${rowid}`, 1 - r.distance * r.distance / 2);
		}
	}
	m.kth = kth;
	return m;
}
const ranked = m => [...m].sort((a, b) => b[1] - a[1]);
// Strata: ranks [0,N1) [N1,N2) ... where Nk = number of mxbai pairs at threshold k.
function strata(mx, thresholds) {
	const ns = thresholds.map(t => [...mx.values()].filter(c => c >= t).length);
	return { ns, edges: [0, ...ns] };
}
function sampleStrata(list, edges, per, rng) {
	const out = [];
	for (let s = 0; s < edges.length - 1; s++) {
		const slice = list.slice(edges[s], edges[s + 1]);
		const sh = [...slice];
		for (let i = sh.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [sh[i], sh[j]] = [sh[j], sh[i]]; }
		const pick = sh.slice(0, per);
		for (const [key, cos] of pick) out.push({ key, cos, stratum: s });
	}
	return out;
}
function rngSeed(seed) { return () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296; }

function pairs() {
	const rng = rngSeed(42);
	const sets = {};
	const mx = open(`${T}/mxbai.db`), gm = open(`${T}/gemma-sim.db`);
	const memText = db => { const q = db.prepare(`SELECT title, body, project FROM memories WHERE rowid = ?`); return r => { const m = q.get(r); return `[${m.project ?? 'global'}] ${m.title}\n${m.body}`.slice(0, 1400); }; };
	const memProj = mx.prepare(`SELECT project FROM memories WHERE rowid = ?`);
	const claimText = db => { const q = db.prepare(`SELECT fact FROM claims WHERE rowid = ?`); return r => q.get(r).fact; };
	const spec = [
		{ kind: 'memory', table: 'memories_vec', th: [0.92, 0.86, 0.70, 0.55], k: 20, text: memText(mx) },
		{ kind: 'claim', table: 'claims_vec', th: [0.98, 0.92, 0.78], k: 10, mod: 8, text: claimText(mx) },
	];
	const items = [], meta = {}, cross = {};
	for (const s of spec) {
		const pm = knnPairs(mx, s.table, s.k, s.mod), pg = knnPairs(gm, s.table, s.k, s.mod);
		const capShare = (m, t) => m.kth.filter(c => c >= t).length / m.kth.length;
		const { ns, edges } = strata(pm, s.th);
		const lm = ranked(pm), lg = ranked(pg);
		const rg = (l, i) => edges[i + 1] > edges[i] && l.length >= edges[i + 1] ? [l[edges[i + 1] - 1][1], l[edges[i]][1]] : null;
		const strataInfo = ns.map((n, i) => ({ stratum: i, n: edges[i + 1] - edges[i], mxCos: rg(lm, i), gmCos: rg(lg, i) }));
		meta[s.kind] = { thresholds: s.th, strataInfo, mxPairs: pm.size, gmPairs: pg.size, kCapShare: s.th.map(t => ({ t, mx: +capShare(pm, t).toFixed(3), gm: +capShare(pg, t).toFixed(3) })) };
		sets[s.kind] = { mx: new Map(sampleStrata(lm, edges, PER, rng).map(p => [p.key, p])), gm: new Map(sampleStrata(lg, edges, PER, rng).map(p => [p.key, p])) };
		const keys = new Set([...sets[s.kind].mx.keys(), ...sets[s.kind].gm.keys()]);
		for (const key of keys) {
			let [a, b] = key.split('-');
			if (rng() < 0.5) [a, b] = [b, a];
			items.push({ id: `${s.kind}:${key}`, kind: s.kind, a: s.text(a), b: s.text(b) });
			if (s.kind === 'memory') cross[key] = memProj.get(a).project !== memProj.get(b).project;
		}
		sets[s.kind].mxAll = pm; sets[s.kind].gmAll = pg;
	}
	// strata membership for scoring, stored without labels
	const membership = {};
	for (const kind of Object.keys(sets)) {
		membership[kind] = { mx: [...sets[kind].mx.values()], gm: [...sets[kind].gm.values()] };
	}
	// compaction upper bound: connected components over pairs >= mxbai 0.86 vs gemma count-matched
	const comp = (m, t) => {
		const parent = new Map();
		const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
		let merges = 0;
		for (const [k, c] of m) if (c >= t) {
			const [a, b] = k.split('-');
			if (!parent.has(a)) parent.set(a, a);
			if (!parent.has(b)) parent.set(b, b);
			const ra = find(a), rb = find(b);
			if (ra !== rb) { parent.set(ra, rb); merges++; }
		}
		return merges;
	};
	const memMx = sets.memory.mxAll, memGm = sets.memory.gmAll;
	meta.compaction = { mxbaiMerges086: comp(memMx, 0.86), mxbaiMerges070: comp(memMx, 0.70), liveMemories: mx.prepare(`SELECT count(*) n FROM memories_vec`).get().n };
	for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
	fs.writeFileSync(`${T}/pairs.json`, JSON.stringify(items.map(({ id, kind, a, b }) => ({ id, kind, a, b })), null, 1));
	fs.writeFileSync(`${T}/pairs-meta.json`, JSON.stringify({ meta, membership, cross }));
	console.log(`${items.length} pairs to label (memory ${items.filter(i => i.kind === 'memory').length}, claim ${items.filter(i => i.kind === 'claim').length})`, JSON.stringify(meta, null, 1));
}

// ---- score ----
function boot(diffs, n = 5000) {
	const rng = rngSeed(7), ms = [];
	for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(rng() * diffs.length)]; ms.push(s / diffs.length); }
	ms.sort((a, b) => a - b);
	return [ms[Math.floor(n * 0.025)], ms[Math.floor(n * 0.975)]];
}
const rAt = (ranked, rel, k) => rel.length ? ranked.slice(0, k).filter(x => rel.includes(x)).length / Math.min(rel.length, k) : 0;
const rr = (ranked, rel) => { const i = ranked.findIndex(x => rel.includes(x)); return i < 0 ? 0 : 1 / (i + 1); };

const load = l => JSON.parse(fs.readFileSync(`${T}/retrieval-${l}.json`, 'utf8'));
const range = r => r ? `${f3(r[0])}..${f3(r[1])}` : 'empty';

function score() {
	const labels = JSON.parse(fs.readFileSync(`${T}/labels.json`, 'utf8'));
	const { meta, membership, cross } = JSON.parse(fs.readFileSync(`${T}/pairs-meta.json`, 'utf8'));
	console.log('k-cap share (nodes whose k-th neighbour clears threshold; high = stratum capped by k):', JSON.stringify(meta.memory.kCapShare), JSON.stringify(meta.claim.kCapShare));
	for (const kind of ['memory', 'claim']) {
		console.log(`\n== ${kind} pairs: precision per count-matched stratum (n labelled ${Object.keys(labels).filter(k => k.startsWith(kind)).length}); positives: dup = ${kind === 'memory' ? 'duplicate' : 'same'}`);
		const pos = kind === 'memory' ? { dup: ['duplicate'], dupOv: ['duplicate', 'overlap'] } : { dup: ['same'], dupOv: ['same'] };
		for (const info of meta[kind].strataInfo) {
			const row = [`stratum ${info.stratum} size ${info.n} mx[${range(info.mxCos)}] gm[${range(info.gmCos)}]`];
			const est = {};
			for (const m of ['mx', 'gm']) {
				for (const sub of kind === 'memory' ? ['all', 'sameProject'] : ['all']) {
					const smp = membership[kind][m].filter(p => p.stratum === info.stratum && labels[`${kind}:${p.key}`] && (sub === 'all' || !cross[p.key]));
					const pr = ps => smp.length ? smp.filter(x => ps.includes(labels[`${kind}:${x.key}`])).length / smp.length : NaN;
					est[m + sub] = { p: pr(pos.dup), n: smp.length };
					row.push(`${m}/${sub}: dup ${f3(pr(pos.dup))} dup+ov ${f3(pr(pos.dupOv))} n=${smp.length} estTP ${(pr(pos.dup) * info.n).toFixed(0)}`);
				}
			}
			const d = est.gmall.p - est.mxall.p, se = Math.sqrt(est.gmall.p * (1 - est.gmall.p) / est.gmall.n + est.mxall.p * (1 - est.mxall.p) / est.mxall.n);
			row.push(`diff(gm-mx) ${f3(d)} +-${f3(1.96 * se)}`);
			console.log(row.join('\n   '));
		}
	}
	const mx = load('mxbai');
	console.log('\n== retrieval (paired, 95% bootstrap CI of arm - mxbai); descriptive, n queries =', mx.per.length);
	const arms = ['mxbai-qp', 'gemma-doc', 'gemma-sim'].filter(a => fs.existsSync(`${T}/retrieval-${a}.json`));
	for (const g of arms) {
		const gm = load(g);
		for (const cond of ['embedding', 'both']) for (const [name, fn] of [['R@5', q => rAt(q[cond], q.relevant, 5)], ['R@10', q => rAt(q[cond], q.relevant, 10)], ['MRR', q => rr(q[cond], q.relevant)]]) {
			const d = gm.per.map((q, i) => fn(q) - fn(mx.per[i]));
			const mean = d.reduce((a, b) => a + b, 0) / d.length, [lo, hi] = boot(d);
			console.log(`${g} ${cond} ${name}: mx ${f3(mx.per.reduce((a, q) => a + fn(q), 0) / mx.per.length)} arm ${f3(gm.per.reduce((a, q) => a + fn(q), 0) / gm.per.length)} diff ${f3(mean)} [${f3(lo)}, ${f3(hi)}]`);
		}
	}
	console.log('\n== production injection by floor (reranker live)');
	const stat = (r, fl, idx) => {
		let inj = 0, hit = 0, gold = 0, pool = 0, tok = 0;
		for (const i of idx) {
			const q = r.per[i], g = new Set(q.relevant), F = q.floors[fl];
			inj += F.injected.length; hit += F.injected.filter(x => g.has(x)).length; gold += Math.min(g.size, 5);
			pool += F.pool.filter(x => g.has(x)).length; tok += F.tokens;
		}
		const P = inj ? hit / inj : 0, R = gold ? hit / gold : 0;
		return { inj: inj / idx.length, P, R, poolR: pool / gold, tok: tok / idx.length, F1: P + R ? 2 * P * R / (P + R) : 0 };
	};
	const all = r => r.per.map((_, i) => i), even = r => all(r).filter(i => i % 2 === 0), odd = r => all(r).filter(i => i % 2 === 1);
	for (const [name, r] of [['mxbai', mx], ...arms.map(a => [a, load(a)])]) {
		console.log(`${name} (embed p50 ${r.embedP50.toFixed(0)}ms)`);
		const fls = Object.keys(r.per[0].floors);
		for (const fl of fls) { const x = stat(r, fl, all(r)); console.log(`  floor ${fl}: inj/q ${x.inj.toFixed(2)} P ${f3(x.P)} R ${f3(x.R)} F1 ${f3(x.F1)} poolR ${f3(x.poolR)} tok/q ${x.tok.toFixed(0)}`); }
		const cv = [[even(r), odd(r)], [odd(r), even(r)]].map(([tr, te]) => { const best = fls.reduce((b, fl) => stat(r, fl, tr).F1 > stat(r, b, tr).F1 ? fl : b, fls[0]); return { best, ...stat(r, best, te) }; });
		console.log(`  CV floor (pick on half, score on other): floors ${cv.map(c => c.best)} P ${f3((cv[0].P + cv[1].P) / 2)} R ${f3((cv[0].R + cv[1].R) / 2)} F1 ${f3((cv[0].F1 + cv[1].F1) / 2)}`);
	}
}

// Historical merges: superseded memories + their live survivors (same project), embedded with both models.
// Biased toward mxbai (found with mxbai thresholds); labelled strata are biased toward gemma. Report both.
async function hist() {
	const { buildEmbedInput } = await import('../dist/core/memories.js');
	const db = open(`${T}/mxbai.db`);
	const rows = db.prepare(`SELECT m.title mt, m.body mb, m.project mp, m.memory_type mty, m.decay_class mdc,
		t.title tt, t.body tb, t.project tp, t.memory_type tty, t.decay_class tdc
		FROM memories m JOIN memories t ON t.id = m.superseded_by WHERE t.superseded_by IS NULL AND m.project IS t.project ORDER BY random() LIMIT 400`).all();
	const mk = (r, pre) => [buildEmbedInput({ title: r.mt, body: r.mb, project: r.mp, memory_type: r.mty, decay_class: r.mdc }), buildEmbedInput({ title: r.tt, body: r.tb, project: r.tp, memory_type: r.tty, decay_class: r.tdc })].map(x => pre + x.slice(0, MAXC));
	const live = db.prepare(`SELECT title, body, project, memory_type, decay_class FROM memories WHERE superseded_by IS NULL AND rowid IN (SELECT rowid FROM memories_vec) ORDER BY random()`).all();
	const byProj = {};
	for (const m of live) (byProj[m.project] ??= []).push(m);
	const rnd = [];
	for (const g of Object.values(byProj)) for (let i = 0; i + 1 < g.length && rnd.length < 400; i += 2) rnd.push({ mt: g[i].title, mb: g[i].body, mp: g[i].project, mty: g[i].memory_type, mdc: g[i].decay_class, tt: g[i + 1].title, tb: g[i + 1].body, tp: g[i + 1].project, tty: g[i + 1].memory_type, tdc: g[i + 1].decay_class });
	const cosines = async (set, model, pre) => {
		const v = await embed(model, set.flatMap(r => mk(r, pre)));
		return set.map((_, i) => { const a = v[2 * i], b = v[2 * i + 1]; let d = 0, na = 0, nb = 0; for (let k = 0; k < a.length; k++) { d += a[k] * b[k]; na += a[k] ** 2; nb += b[k] ** 2; } return d / Math.sqrt(na * nb); });
	};
	const out = {};
	for (const [name, model, pre] of [['mxbai', 'mxbai-embed-large', ''], ['gemma-sim', 'embeddinggemma', SIM]]) out[name] = { merged: await cosines(rows, model, pre), random: await cosines(rnd, model, pre) };
	const frac = (a, t) => a.filter(c => c >= t).length / a.length;
	console.log(`historical merges n=${rows.length}, random same-project pairs n=${rnd.length}`);
	for (const t of [0.92, 0.86, 0.70]) {
		const fp = frac(out.mxbai.random, t);
		const srt = [...out['gemma-sim'].random].sort((a, b) => b - a);
		const gt = srt[Math.max(0, Math.round(fp * srt.length) - 1)] ?? 1;
		console.log(`mxbai ${t}: merged-recall ${f3(frac(out.mxbai.merged, t))} random-FP ${f3(fp)} | gemma ${f3(gt)} (FP-matched): merged-recall ${f3(frac(out['gemma-sim'].merged, gt))}`);
	}
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'build') await build();
else if (cmd === 'claims') await claimsOnly();
else if (cmd === 'retrieval') await retrieval(arg);
else if (cmd === 'pairs') pairs();
else if (cmd === 'score') score();
else if (cmd === 'hist') await hist();
else console.log('usage: build | retrieval <mxbai|gemma-doc|gemma-sim> | pairs | score');
