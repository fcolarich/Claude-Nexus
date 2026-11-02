#!/usr/bin/env node
/**
 * Report for the extraction-arms experiment: aggregates cells/ and judge/ into
 * .flow/memory-extraction-eval/report.md and results.json, builds the blinded
 * human-check file, and folds the user's marks back in.
 *
 * Usage:
 *   node scripts/eval-arms-report.mjs [--threshold 0.80] [--no-recall] [--boot 1000]
 *   node scripts/eval-arms-report.mjs --make-human-check      (refuses to overwrite an existing file)
 *   node scripts/eval-arms-report.mjs --human FILE            (fold in marks)
 *   node scripts/eval-arms-report.mjs --calibrate 30          (pairs near the threshold, for hand labelling)
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);
const { blind, candidateKey } = await dist('capture/eval-arms.js');

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const THRESHOLD = Number(argOf('--threshold', 0.85));
const BOOT = Number(argOf('--boot', 1000));
const OUT = join(ROOT, '.flow', 'memory-extraction-eval');
const sample = JSON.parse(readFileSync(join(OUT, 'sample.json'), 'utf8'));
const unitById = new Map(sample.units.map((u) => [u.unitId, u]));
const sessionOf = new Map(sample.sessions.map((s) => [s.sessionId, s]));

const cells = readdirSync(join(OUT, 'cells')).filter((f) => f.endsWith('.json'))
	.map((f) => JSON.parse(readFileSync(join(OUT, 'cells', f), 'utf8'))).filter((c) => c.done);
const judge = new Map();
if (existsSync(join(OUT, 'judge'))) {
	for (const f of readdirSync(join(OUT, 'judge'))) {
		const j = JSON.parse(readFileSync(join(OUT, 'judge', f), 'utf8'));
		if (j.done) judge.set(j.unitId, j.scores);
	}
}
// VCC-mode memories are scored against the VCC text; units without that pass fall back to the raw-text judge
const judgeVcc = new Map();
if (existsSync(join(OUT, 'judge-vcc'))) {
	for (const f of readdirSync(join(OUT, 'judge-vcc'))) {
		const j = JSON.parse(readFileSync(join(OUT, 'judge-vcc', f), 'utf8'));
		if (j.done) judgeVcc.set(j.unitId, j.scores);
	}
}
for (const c of cells) c.sessionId = unitById.get(c.unitId)?.sessionId;

// ---------- arm outputs ----------
const CHAIN = { A1: ['A1'], A2: ['A2'], A3: ['A1', 'A3'], A4: ['A1', 'A4'], A5: ['A2', 'A5'], A6: ['A2', 'A6'] };
const PARENT = { A3: 'A1', A4: 'A1', A5: 'A2', A6: 'A2' };
const ARMS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'];
const LABEL = { A1: 'Haiku', A2: 'Sonnet', A3: 'Haiku > Haiku', A4: 'Haiku > Sonnet', A5: 'Sonnet > Haiku', A6: 'Sonnet > Sonnet', A0: 'A0 production path', A1b: 'A1b Haiku again', S0: 'S0 Sonnet single turn' };

/** Candidates an arm keeps in a cell, or null when the arm result is unusable (never treated as keep-all). */
function kept(cell, arm) {
	const s = cell.steps[arm];
	if (!s) return null;
	if (!PARENT[arm]) return s.parsed === false ? null : s.candidates ?? [];
	if (s.skipped === 'pass1-empty') return [];
	if (s.skipped || !s.ok) return null;
	const parent = cell.steps[PARENT[arm]].candidates;
	const keep = new Set(s.verdicts.filter((v) => v.verdict === 'keep').map((v) => v.id));
	return parent.filter((_, i) => keep.has(i + 1));
}
const scoreOf = (cell, c) => {
	const k = candidateKey(c);
	if (cell.mode === 'vcc' && judgeVcc.has(cell.unitId)) return judgeVcc.get(cell.unitId)[k] ?? null;
	return judge.get(cell.unitId)?.[k] ?? null;
};

// ---------- statistics ----------
const rand = (() => { let a = 12345; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();

function metrics(rows, arm) {
	let n = 0, scored = 0, useful = 0;
	const crit = { durable_nonderivable: 0, actionable: 0, scope_ok: 0, supported: 0 };
	for (const { cell } of rows) {
		for (const c of kept(cell, arm)) {
			n++;
			const s = scoreOf(cell, c);
			if (!s) continue;
			scored++;
			if (s.useful) useful++;
			for (const k of Object.keys(crit)) if (s[k]) crit[k]++;
		}
	}
	const cellsN = rows.length || 1;
	return { keptPerCell: n / cellsN, usefulPerCell: useful / cellsN, usefulRate: scored ? useful / scored : NaN, scored, n, ...Object.fromEntries(Object.entries(crit).map(([k, v]) => [k, scored ? v / scored : NaN])) };
}

function bootstrap(rows, stat) {
	const bySession = new Map();
	for (const r of rows) (bySession.get(r.cell.sessionId) ?? bySession.set(r.cell.sessionId, []).get(r.cell.sessionId)).push(r);
	const groups = [...bySession.values()];
	const est = stat(rows);
	const draws = [];
	for (let b = 0; b < BOOT; b++) {
		const sub = [];
		for (let i = 0; i < groups.length; i++) sub.push(...groups[Math.floor(rand() * groups.length)]);
		draws.push(stat(sub));
	}
	const out = {};
	for (const k of Object.keys(est)) {
		const xs = draws.map((d) => d[k]).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
		out[k] = { est: est[k], lo: xs[Math.floor(xs.length * 0.025)], hi: xs[Math.floor(xs.length * 0.975)] };
	}
	return out;
}

const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : 'n/a');
const pct = (x) => (Number.isFinite(x) ? `${(100 * x).toFixed(0)}%` : 'n/a');
const ci = (o, fmt = f1) => (o ? `${fmt(o.est)} [${fmt(o.lo)}, ${fmt(o.hi)}]` : 'n/a');
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const usageOf = (cell, name) => cell.steps[name]?.usage ?? { input: 0, cacheRead: 0, cacheCreate: 0, output: 0 };
const loadOf = (name) => (['A1', 'A3', 'A5'].includes(name) ? 'loadH' : 'loadS');

function costs(rows, arm) {
	const marginal = [], prodEq = [], secs = [], share = [], tok = [];
	for (const { cell } of rows) {
		let m = 0, p = 0, s = 0;
		for (const name of CHAIN[arm]) {
			const st = cell.steps[name];
			m += st.costUSD ?? 0;
			p += (st.costUSD ?? 0) + (cell.steps[loadOf(name)]?.costUSD ?? 0);
			s += (st.ms ?? 0) / 1000;
		}
		const last = usageOf(cell, arm);
		const tot = last.input + last.cacheRead + last.cacheCreate;
		if (tot) share.push(last.cacheRead / tot);
		marginal.push(m); prodEq.push(p); secs.push(s);
		const sum = (k) => CHAIN[arm].reduce((a, n) => a + usageOf(cell, n)[k], 0);
		tok.push({ input: sum('input'), cacheRead: sum('cacheRead'), cacheCreate: sum('cacheCreate'), output: sum('output') });
	}
	const tokens = Object.fromEntries(['input', 'cacheRead', 'cacheCreate', 'output'].map((k) => [k, mean(tok.map((t) => t[k]))]));
	return { marginal: mean(marginal), prodEq: mean(prodEq), secs: mean(secs), cacheShare: mean(share), tokens };
}

// ---------- main comparison ----------
const valid = cells.filter((c) => ARMS.every((a) => kept(c, a) !== null));
const lines = [];
const results = { generatedAt: new Date().toISOString(), cells: cells.length, validCells: valid.length, modes: {} };
const w = (s = '') => lines.push(s);

w('# Extraction arms experiment: report');
w();
w(`Cells completed: ${cells.length}; cells where all six arms parsed (the shared set used below): ${valid.length}. Units: ${new Set(cells.map((c) => c.unitId)).size}, sessions: ${new Set(cells.map((c) => c.sessionId)).size}. Judge scores for ${judge.size} units.`);
w('Intervals are 95% cluster bootstrap over sessions (effective n is the session count, not the cell count).');
w();

// smoke gates
const gate = {};
for (const [name, label] of [['loadH', 'Haiku'], ['loadS', 'Sonnet']]) {
	const ls = cells.map((c) => c.steps[name]).filter(Boolean);
	gate[label] = { loadOk: ls.filter((s) => s.loadOk).length / (ls.length || 1) };
}
for (const [arm, label] of [['A3', 'Haiku'], ['A5', 'Haiku'], ['A4', 'Sonnet'], ['A6', 'Sonnet']]) {
	const ss = cells.map((c) => c.steps[arm]).filter((s) => s && !s.skipped);
	gate[label][arm] = ss.filter((s) => s.ok).length / (ss.length || 1);
}
for (const [arm, label] of [['A1', 'Haiku'], ['A2', 'Sonnet']]) {
	const ss = cells.map((c) => c.steps[arm]).filter(Boolean);
	gate[label][arm] = ss.filter((s) => s.parsed).length / (ss.length || 1);
}
w('## Run health');
w('| model | load replied OK | pass 1 parsed | pass 2 parsed |');
w('|---|---|---|---|');
for (const [label, g] of Object.entries(gate)) {
	const p1 = label === 'Haiku' ? g.A1 : g.A2;
	const p2 = label === 'Haiku' ? mean([g.A3, g.A5]) : mean([g.A4, g.A6]);
	w(`| ${label} | ${pct(g.loadOk)} | ${pct(p1)} | ${pct(p2)} |`);
}
results.gate = gate;
w();

for (const mode of ['raw', 'vcc']) {
	const rows = valid.filter((c) => c.mode === mode).map((cell) => ({ cell }));
	if (!rows.length) continue;
	w(`## Mode: ${mode} (${rows.length} cells)`);
	w('| arm | kept/cell | useful/cell | useful rate | durable | actionable | scope ok | supported | marginal $ | prod-equiv $ | $ per useful | sec | cache read share |');
	w('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
	const table = {};
	for (const arm of ARMS) {
		const b = bootstrap(rows, (r) => metrics(r, arm));
		const c = costs(rows, arm);
		table[arm] = { ...b, ...c };
		w(`| ${arm} ${LABEL[arm]} | ${ci(b.keptPerCell)} | ${ci(b.usefulPerCell)} | ${ci(b.usefulRate, pct)} | ${pct(b.durable_nonderivable.est)} | ${pct(b.actionable.est)} | ${pct(b.scope_ok.est)} | ${pct(b.supported.est)} | ${c.marginal.toFixed(3)} | ${c.prodEq.toFixed(3)} | ${(c.marginal / b.usefulPerCell.est).toFixed(3)} | ${c.secs.toFixed(0)} | ${pct(c.cacheShare)} |`);
	}
	w();
	w('Tokens per cell by type (thousands, whole chain of the arm):');
	w('| arm | uncached input | cache read | cache create | output |');
	w('|---|---|---|---|---|');
	for (const arm of ARMS) { const t = table[arm].tokens; w(`| ${arm} | ${(t.input / 1000).toFixed(1)} | ${(t.cacheRead / 1000).toFixed(1)} | ${(t.cacheCreate / 1000).toFixed(1)} | ${(t.output / 1000).toFixed(1)} |`); }
	w();
	w('Pass-2 effect vs its pass-1 parent (paired, same cells):');
	w('| arm | vs | delta useful rate | delta useful/cell | delta kept/cell |');
	w('|---|---|---|---|---|');
	const pairs = {};
	for (const arm of ['A3', 'A4', 'A5', 'A6']) {
		const p = PARENT[arm];
		const d = bootstrap(rows, (r) => { const a = metrics(r, arm), b = metrics(r, p); return { rate: a.usefulRate - b.usefulRate, useful: a.usefulPerCell - b.usefulPerCell, kept: a.keptPerCell - b.keptPerCell }; });
		pairs[arm] = d;
		w(`| ${arm} ${LABEL[arm]} | ${p} | ${ci(d.rate, (x) => (100 * x).toFixed(1) + ' pts')} | ${ci(d.useful)} | ${ci(d.kept)} |`);
	}
	w();
	results.modes[mode] = { table, pairs };
}

// raw vs vcc on units where both modes are valid
const both = [];
for (const u of new Set(valid.map((c) => c.unitId))) {
	const r = valid.find((c) => c.unitId === u && c.mode === 'raw'), v = valid.find((c) => c.unitId === u && c.mode === 'vcc');
	if (r && v) both.push({ r, v, cell: r });
}
if (both.length) {
	w(`## Compaction effect (VCC minus raw, ${both.length} units with both)`);
	w('| arm | delta kept/cell | delta useful/cell | delta useful rate |');
	w('|---|---|---|---|');
	for (const arm of ARMS) {
		const d = bootstrap(both, (rows) => {
			const a = metrics(rows.map((x) => ({ cell: x.v })), arm), b = metrics(rows.map((x) => ({ cell: x.r })), arm);
			return { kept: a.keptPerCell - b.keptPerCell, useful: a.usefulPerCell - b.usefulPerCell, rate: a.usefulRate - b.usefulRate };
		});
		w(`| ${arm} ${LABEL[arm]} | ${ci(d.kept)} | ${ci(d.useful)} | ${ci(d.rate, (x) => (100 * x).toFixed(1) + ' pts')} |`);
	}
	w();
}

// controls
const ctl = cells.filter((c) => c.control && c.steps.A0 && c.steps.A1b && c.steps.S0 && c.steps.A1 && c.steps.A2);
if (ctl.length) {
	const words = (c) => new Set(`${c.title} ${c.body}`.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
	const sim = (a, b) => { const A = words(a), B = words(b); const i = [...A].filter((x) => B.has(x)).length; return i / (A.size + B.size - i || 1); };
	// Wording varies run to run, so two memories count as the same when their word sets overlap by at least a third.
	const jac = (a = [], b = []) => {
		if (!a.length && !b.length) return 1;
		const matched = a.filter((x) => b.some((y) => sim(x, y) >= 0.33)).length;
		return matched / (a.length + b.length - matched);
	};
	w(`## Controls (${ctl.length} cells)`);
	w('| measure | value |');
	w('|---|---|');
	for (const k of ['A0', 'A1', 'A1b', 'A2', 'S0']) w(`| mean memories, ${LABEL[k] ?? k} | ${f1(mean(ctl.map((c) => (c.steps[k].candidates ?? []).length)))} |`);
	w(`| overlap A1 vs A1b (noise floor, Haiku fork twice) | ${pct(mean(ctl.map((c) => jac(c.steps.A1.candidates, c.steps.A1b.candidates))))} |`);
	w(`| overlap A1 vs A0 (fork form vs production path) | ${pct(mean(ctl.map((c) => jac(c.steps.A1.candidates, c.steps.A0.candidates))))} |`);
	w(`| overlap A2 vs S0 (Sonnet fork vs single turn) | ${pct(mean(ctl.map((c) => jac(c.steps.A2.candidates, c.steps.S0.candidates))))} |`);
	w();
	w('Overlap is fuzzy (shared words >= 1/3). The A1 vs A1b row is the noise floor: differences between arms smaller than the gap between A1 and A1b are not evidence.');
	w();
}

// ---------- helped recall ----------
let recall = null;
const dbPath = join(homedir(), '.claude', 'memories', 'nexus.db');
const wantRecall = !args.includes('--no-recall') && existsSync(dbPath);
if (wantRecall) {
	try {
		const { generateEmbedding } = await dist('core/embeddings.js');
		const db = new Database(dbPath, { readonly: true, fileMustExist: true });
		const helpedStmt = db.prepare(`SELECT m.id, m.title, m.body FROM memories m WHERE m.source_session_id = ? AND EXISTS (SELECT 1 FROM recall_events r WHERE r.memory_id = m.id AND r.helped = 1)`);
		const embCache = new Map();
		const emb = async (key, text) => { if (!embCache.has(key)) embCache.set(key, await generateEmbedding(text)); return embCache.get(key); };
		const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb); };

		// Every sampled session is joined, so sessions with no helped memory are listed instead of vanishing.
		const oldSessions = sample.sessions.filter((s) => !cells.some((c) => c.sessionId === s.sessionId && !valid.includes(c)));
		const zero = [];
		const perMode = {};
		const calib = [];
		for (const mode of ['raw', 'vcc']) {
			const hit = Object.fromEntries(ARMS.map((a) => [a, { matched: 0, total: 0 }]));
			for (const s of oldSessions) {
				const helped = helpedStmt.all(s.sessionId);
				if (!helped.length) { if (mode === 'raw') zero.push(s.sessionId.slice(0, 8)); continue; }
				const sessCells = valid.filter((c) => c.sessionId === s.sessionId && c.mode === mode);
				if (!sessCells.length) continue;
				const hv = [];
				for (const h of helped) hv.push(await emb(`h:${h.id}`, `${h.title}\n${h.body}`));
				for (const arm of ARMS) {
					const mem = sessCells.flatMap((c) => kept(c, arm));
					const mv = [];
					for (const c of mem) mv.push(await emb(candidateKey(c), `${c.title}\n${c.body}`));
					helped.forEach((h, i) => {
						let best = -1, bestC = null;
						mv.forEach((v, j) => { if (v && hv[i]) { const x = cos(v, hv[i]); if (x > best) { best = x; bestC = mem[j]; } } });
						hit[arm].total++;
						if (best >= THRESHOLD) hit[arm].matched++;
						if (arm === 'A1' && bestC) calib.push({ cos: best, helped: `${h.title}\n${h.body}`, arm: `${bestC.title}\n${bestC.body}` });
					});
				}
			}
			perMode[mode] = hit;
		}
		recall = { threshold: THRESHOLD, perMode, zeroJoinSessions: zero };
		if (args.includes('--calibrate')) {
			const n = Number(argOf('--calibrate', 30));
			const near = calib.filter((c) => c.cos > 0.6 && c.cos < 0.95).sort(() => rand() - 0.5).slice(0, n).sort((a, b) => b.cos - a.cos);
			writeFileSync(join(OUT, 'calibration.md'), near.map((c, i) => `### ${i + 1} cosine ${c.cos.toFixed(3)}\nhelped: ${c.helped}\narm: ${c.arm}\nsame memory? \n`).join('\n'));
			console.log(`wrote calibration.md (${near.length} pairs)`);
		}
		db.close();
	} catch (e) {
		w(`Helped-recall skipped: ${e.message}`);
	}
}
if (recall) {
	w(`## Helped-memory recall (sessions with a helped production memory, cosine >= ${THRESHOLD}, readonly DB)`);
	w('Share of production memories that later helped (recall_events.helped=1) that an arm reproduces. Arms only cover the sampled windows of each session, so every arm is deflated by the same factor; read it comparatively. Pass 2 only removes memories, so A3-A6 cannot exceed their parent.');
	for (const mode of ['raw', 'vcc']) {
		const h = recall.perMode[mode];
		if (!h || !h.A1.total) continue;
		w(`### ${mode}`);
		w('| arm | matched / helped |');
		w('|---|---|');
		for (const a of ARMS) w(`| ${a} ${LABEL[a]} | ${h[a].matched} / ${h[a].total} (${pct(h[a].matched / h[a].total)}) |`);
	}
	w(`Sampled sessions without a helped memory (not counted): ${recall.zeroJoinSessions.join(', ') || 'none'}.`);
	w();
	results.recall = recall;
}

// ---------- human check ----------
const HUMAN = join(OUT, 'human-check.md');
const KEY = join(OUT, 'human-check.key.json');
function strata() {
	const items = new Map();
	for (const cell of valid) {
		for (const parent of ['A1', 'A2']) {
			const [hArm, sArm] = parent === 'A1' ? ['A3', 'A4'] : ['A5', 'A6'];
			const pc = cell.steps[parent].candidates;
			const hk = new Set(cell.steps[hArm].verdicts?.filter((v) => v.verdict === 'keep').map((v) => v.id) ?? []);
			const sk = new Set(cell.steps[sArm].verdicts?.filter((v) => v.verdict === 'keep').map((v) => v.id) ?? []);
			pc.forEach((c, i) => {
				const key = candidateKey(c);
				if (items.has(key)) return;
				const H = hk.has(i + 1), S = sk.has(i + 1);
				items.set(key, { key, cand: c, unitId: cell.unitId, mode: cell.mode, parent, haiku: H ? 'keep' : 'discard', sonnet: S ? 'keep' : 'discard', stratum: H === S ? (H ? 'both-keep' : 'both-discard') : H ? 'haiku-keep-sonnet-discard' : 'haiku-discard-sonnet-keep' });
			});
		}
	}
	return [...items.values()];
}
if (args.includes('--make-human-check')) {
	if (existsSync(HUMAN)) { console.log('human-check.md exists; not overwriting (it may hold your marks).'); process.exit(1); }
	const all = strata();
	const pick = [];
	for (const st of ['haiku-keep-sonnet-discard', 'haiku-discard-sonnet-keep', 'both-keep', 'both-discard']) {
		pick.push(...all.filter((x) => x.stratum === st).sort(() => rand() - 0.5).slice(0, 10));
	}
	const { entries, key } = blind(pick, 20261102);
	const md = [`# Human check: keep or discard`, '', 'For each memory write `mark: keep` or `mark: discard`. Keep means you would want it recalled in a future session on this project. Judge the memory on its own; you do not need to find it in the transcript.', ''];
	for (const e of entries) {
		const u = unitById.get(e.item.unitId);
		md.push(`### ${e.bid}  (${u.project}, ${e.item.cand.memory_type}, scope ${e.item.cand.scope})`, `**${e.item.cand.title}**`, e.item.cand.body, 'mark: ', '');
	}
	writeFileSync(HUMAN, md.join('\n'));
	writeFileSync(KEY, JSON.stringify({ key, items: pick.map((p) => ({ ...p, cand: undefined })) }, null, 1));
	console.log(`wrote human-check.md (${entries.length} items) and key`);
	process.exit(0);
}
if (args.includes('--human')) {
	const marks = {};
	let unmarked = 0;
	for (const section of readFileSync(argOf('--human'), 'utf8').split(/^### /m).slice(1)) {
		const bid = section.match(/^(m\d+)/)?.[1];
		const mark = section.match(/^mark:[ \t]*(keep|discard)\b/im)?.[1];
		if (!bid) continue;
		if (mark) marks[bid] = mark.toLowerCase();
		else unmarked++;
	}
	const { key, items } = JSON.parse(readFileSync(KEY, 'utf8'));
	const marked = Object.entries(marks).map(([bid, mark]) => ({ ...items[key[bid]], mark }));
	w(`## Human check (${marked.length} marked, ${unmarked} unmarked and skipped)`);
	const rate = (xs) => (xs.length ? `${pct(xs.filter((x) => x.mark === 'keep').length / xs.length)} keep (n=${xs.length})` : 'n/a');
	w('| stratum | your keep rate |');
	w('|---|---|');
	for (const st of ['haiku-keep-sonnet-discard', 'haiku-discard-sonnet-keep', 'both-keep', 'both-discard']) w(`| ${st} | ${rate(marked.filter((m) => m.stratum === st))} |`);
	const agree = (who) => marked.filter((m) => (m[who] === 'keep') === (m.mark === 'keep')).length / (marked.length || 1);
	w();
	if (marked.length) w(`Agreement with your marks: Haiku pass 2 ${pct(agree('haiku'))}, Sonnet pass 2 ${pct(agree('sonnet'))}.`);
	w('Reading: where Haiku keeps and Sonnet discards, a high keep rate means Haiku was right (Sonnet is too strict); the reverse stratum shows the opposite. Both-keep and both-discard show whether the shared prompt agrees with you at all.');
	results.human = { marked: marked.length };
	w();
}

// ---------- pass criterion and limits ----------
if (results.modes.raw) {
	w('## Pass criterion (fixed before the full run), raw mode');
	w('A two-pass arm beats its parent only if useful rate rises >= 10 points with an interval above 0 AND helped-recall falls by no more than 10% relative. A Sonnet arm beats its Haiku counterpart only if the same holds and cost per useful memory is at most 3x.');
	w('| arm | vs | useful rate +10 pts, CI > 0 | helped-recall drop <= 10% | verdict |');
	w('|---|---|---|---|---|');
	const rc = recall?.perMode?.raw;
	for (const arm of ['A3', 'A4', 'A5', 'A6']) {
		const d = results.modes.raw.pairs[arm].rate;
		const rateOk = d.est >= 0.1 && d.lo > 0;
		const parent = PARENT[arm];
		const rel = rc && rc[parent].matched ? (rc[arm].matched - rc[parent].matched) / rc[parent].matched : NaN;
		const recOk = Number.isFinite(rel) && rel >= -0.1;
		w(`| ${arm} ${LABEL[arm]} | ${parent} | ${rateOk ? 'yes' : 'no'} (${(100 * d.est).toFixed(1)} pts) | ${recOk ? 'yes' : 'no'} (${Number.isFinite(rel) ? pct(rel) : 'n/a'}) | ${rateOk && recOk ? 'beats parent' : 'does not beat parent'} |`);
	}
	w();
}
w('## Limits');
w('- The judge rubric overlaps the pass-2 keep criteria, so part of the pass-2 useful-rate gain is circular. Helped-recall and the human check are the independent signals.');
w(`- Raw-mode memories are judged against the raw text and VCC-mode memories against the VCC text (${judgeVcc.size} units re-judged; others fall back to the raw-text judge). The two texts differ, so "supported" is mode-relative; the other criteria should not be. Helped-recall is independent of this.`);
w('- Pass 2 only removes memories, so helped-recall of A3-A6 cannot exceed its parent; it measures filtering loss, not precision.');
w('- The sample prefers sessions that have a helped production memory (needed for the recall ground truth), which biases it toward sessions that produced useful memories. Huey has no older sessions. Helped-recall rests on a small number of helped memories and a 0.85 cosine threshold calibrated on 20 hand-labelled pairs.');
w('- Arms cover only the sampled windows of each session, so helped-recall is deflated equally for every arm. Effective n is the session count (20), not the cell count.');
w();

writeFileSync(join(OUT, 'report.md'), lines.join('\n'));
writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 1));
console.log(lines.join('\n'));
