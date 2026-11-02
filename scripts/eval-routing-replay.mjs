#!/usr/bin/env node
/**
 * Acceptance replay for the routing extractor (memory-routing-redesign, AC8).
 *
 * Replay (default): runs extractFindings over the windows behind the 40 human-marked
 * memories with an EMPTY destination digest ("as of the day the window was written"),
 * matches every emitted item to a mark by embedding cosine, and prints the AC8 numbers:
 *   - none of the 24 discards and none of the 7 rescopes emitted as a memory
 *   - at least 7 of the 9 keeps preserved (emitted as a memory or routed)
 *   - every emitted item that matched no mark, for manual classification
 * Borderline matches (cosine 0.65-0.80) are listed for confirmation; decisions go in
 * .flow/memory-extraction-eval/routing-matches.json and are reused by later runs.
 *
 *   --audit          ask the model for drop rows and show what each mark was dropped for
 *   --digest today   also run with the digest built from each repo as it is now and report
 *                    the items it suppressed ("already recorded") separately
 *   --force          ignore cached unit results
 *   --only UNITID    one unit
 *   --calls N        parallel model calls (default 3)
 *
 * Fresh sample: --fresh N draws N new windows (sessions not in sample.json), runs the
 * extractor with today's digest, writes a blinded sheet routing-fresh-check.md; after you
 * mark it (`mark: keep` or `mark: discard`), `--score` prints the keep-rate.
 *
 * Needs a build that does not touch the live dist/:
 *   npx tsc --outDir dist-eval        (use --dist to point somewhere else)
 * and llama-swap running for embeddings.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

process.env.NEXUS_NO_CAPTURE = '1';
const SCRATCH = join(homedir(), '.claude', 'tmp', 'eval-arms-cwd');
mkdirSync(SCRATCH, { recursive: true });
process.chdir(SCRATCH);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const DIST = resolve(ROOT, argOf('--dist', 'dist-eval'));
const dist = (p) => import(pathToFileURL(join(DIST, p)).href);
if (!existsSync(join(DIST, 'capture', 'extract.js'))) {
	console.error(`No build at ${DIST}. Run: npx tsc --outDir ${argOf('--dist', 'dist-eval')}`);
	process.exit(2);
}
const { extractFindings, buildFindingsSystemPrompt } = await dist('capture/extract.js');
const { buildDestinationDigest } = await dist('capture/destination-digest.js');
const { chunkText } = await dist('capture/transcript.js');
const { generateEmbedding } = await dist('core/embeddings.js');
const { resolveGitProjectRoot } = await dist('core/project-root.js');
const { kindDef } = await dist('capture/routing-policy.js');

const EVAL = join(ROOT, '.flow', 'memory-extraction-eval');
const CALLS = Number(argOf('--calls', 3));
const AUDIT = flag('--audit');
const HI = 0.8;
const LO = 0.65;

// Human classes, read from the free-text marks (human-check-results.md).
const CLASSES = {
	keep: [3, 4, 8, 19, 25, 26, 33, 34, 36],
	rescope: [1, 2, 5, 11, 13, 16, 18],
	discard: [6, 7, 9, 10, 12, 14, 15, 17, 20, 21, 22, 23, 24, 27, 28, 29, 30, 31, 32, 35, 37, 38, 39, 40],
};
const classOf = {};
for (const [c, ids] of Object.entries(CLASSES)) for (const n of ids) classOf['m' + String(n).padStart(3, '0')] = c;

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const itemKey = (it) => createHash('sha1').update(`${norm(it.title)}\n${norm(it.body)}`).digest('hex').slice(0, 10);
const cosine = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return d / Math.sqrt(na * nb || 1); };
const embCache = new Map();
async function embed(text) {
	if (!embCache.has(text)) embCache.set(text, await generateEmbedding(text));
	const v = embCache.get(text);
	if (!v) throw new Error('embedding service unavailable (is llama-swap running?)');
	return v;
}

async function pool(items, n, fn) {
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
		while (next < items.length) { const i = next++; await fn(items[i], i); }
	}));
}

/** Items for one window under one digest mode, cached by prompt hash so a prompt change recomputes. */
async function runUnit(unit, digestMode, cwdOf) {
	const promptHash = createHash('sha1').update(buildFindingsSystemPrompt(AUDIT)).digest('hex').slice(0, 8);
	const dir = join(EVAL, 'routing-replay', `${promptHash}-${digestMode}${AUDIT ? '-audit' : ''}`);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${unit.unitId}.json`);
	if (!flag('--force') && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
	const cwd = cwdOf(unit);
	const digest = digestMode === 'today' && cwd ? buildDestinationDigest(resolveGitProjectRoot(cwd)) : '';
	const out = { digest, items: [], dropped: [] };
	for (const chunk of chunkText(unit.rawText)) {
		const f = await extractFindings(chunk, { project: unit.project, digest }, { audit: AUDIT });
		for (const m of f.memories) out.items.push({ cls: 'memory', kind: m.memory_type, title: m.title, body: m.body });
		for (const r of f.routes) out.items.push({ cls: 'route', kind: r.kind, title: r.title, body: r.body });
		out.dropped.push(...f.dropped);
	}
	writeFileSync(file, JSON.stringify(out, null, 1));
	return out;
}

const sample = JSON.parse(readFileSync(join(EVAL, 'sample.json'), 'utf8'));
const cwdBySession = new Map(sample.sessions.map((s) => [s.sessionId, s.cwd]));

// ───────────────────────────── fresh sample ─────────────────────────────

async function fresh(n) {
	const freshFile = 'routing-fresh-sample.json';
	if (!existsSync(join(EVAL, freshFile)) || flag('--force')) {
		const r = spawnSync('node', [join(ROOT, 'scripts', 'eval-arms-sample.mjs'), '--seed', argOf('--seed', '20261103'), '--out', freshFile, '--exclude', join(EVAL, 'sample.json')], { cwd: ROOT, stdio: 'inherit' });
		if (r.status !== 0) process.exit(r.status ?? 1);
	}
	const fs = JSON.parse(readFileSync(join(EVAL, freshFile), 'utf8'));
	const byProject = new Map();
	for (const u of fs.units) (byProject.get(u.project) ?? byProject.set(u.project, []).get(u.project)).push(u);
	const units = [];
	for (let i = 0; units.length < n && [...byProject.values()].some((l) => l.length > i); i++) {
		for (const l of byProject.values()) if (l[i] && units.length < n) units.push(l[i]);
	}
	const cwdOf = (u) => fs.sessions.find((s) => s.sessionId === u.sessionId)?.cwd;
	const results = [];
	await pool(units, CALLS, async (u) => { results.push({ unit: u, res: await runUnit(u, 'today', cwdOf) }); console.log(`  ${u.unitId} ${u.project}: ${results.at(-1).res.items.length} items`); });

	const all = results.flatMap(({ unit, res }) => res.items.map((it) => ({ ...it, unitId: unit.unitId, project: unit.project })));
	// stable shuffle so the sheet does not group by class
	const keyed = all.map((it, i) => ({ it, h: createHash('sha1').update(`${i}|${itemKey(it)}`).digest('hex') })).sort((a, b) => a.h.localeCompare(b.h));
	const key = {};
	let sheet = '# Fresh sample: keep or discard\n\nFor each item write `mark: keep` or `mark: discard`.\n- A memory is a keep if you would want it recalled in a future session on this project.\n- A routed item is a keep only if it is worth recording AND the stated destination is the right place for it.\n\n';
	keyed.forEach(({ it }, i) => {
		const id = 'f' + String(i + 1).padStart(3, '0');
		key[id] = { unitId: it.unitId, cls: it.cls, kind: it.kind, title: it.title };
		const dest = it.cls === 'route' ? `ROUTED to ${kindDef(it.kind)?.destination ?? it.kind}` : `MEMORY (${it.kind})`;
		sheet += `### ${id}  (${it.project}; ${dest})\n\n**${it.title}**\n${it.body}\nmark: \n\n`;
	});
	writeFileSync(join(EVAL, 'routing-fresh-check.md'), sheet);
	writeFileSync(join(EVAL, 'routing-fresh-check.key.json'), JSON.stringify(key, null, 1));
	console.log(`\n${units.length} windows, ${all.length} items (${all.filter((x) => x.cls === 'memory').length} memories, ${all.filter((x) => x.cls === 'route').length} routed)`);
	console.log(`Mark ${join(EVAL, 'routing-fresh-check.md')} with "mark: keep" / "mark: discard", then run with --score.`);
}

function score() {
	const key = JSON.parse(readFileSync(join(EVAL, 'routing-fresh-check.key.json'), 'utf8'));
	const text = readFileSync(join(EVAL, 'routing-fresh-check.md'), 'utf8');
	const tally = { memory: [0, 0], route: [0, 0] };
	const unmarked = [];
	for (const m of text.matchAll(/### (f\d{3}) [\s\S]*?\nmark:[ \t]*(.*)/g)) {
		const k = key[m[1]];
		const verdict = /^\s*keep\b/i.test(m[2]) ? 'keep' : /^\s*discard\b/i.test(m[2]) ? 'discard' : null;
		if (!verdict) { unmarked.push(m[1]); continue; }
		tally[k.cls][1]++;
		if (verdict === 'keep') tally[k.cls][0]++;
	}
	const pct = ([a, b]) => (b ? `${a}/${b} (${Math.round((100 * a) / b)}%)` : '0/0');
	const total = [tally.memory[0] + tally.route[0], tally.memory[1] + tally.route[1]];
	console.log(`memories: ${pct(tally.memory)}\nrouted:   ${pct(tally.route)}\nall:      ${pct(total)}   target >= 50%: ${total[1] && total[0] / total[1] >= 0.5 ? 'PASS' : 'FAIL'}`);
	if (unmarked.length) console.log(`unmarked or unreadable (${unmarked.length}): ${unmarked.join(' ')}`);
}

if (flag('--score')) { score(); process.exit(0); }
if (flag('--fresh')) { await fresh(Number(argOf('--fresh', 40))); process.exit(0); }

// ───────────────────────────── replay on the 40 marks ─────────────────────────────

const keyJson = JSON.parse(readFileSync(join(EVAL, 'human-check.key.json'), 'utf8'));
const marks = {};
const sheet = readFileSync(join(EVAL, 'human-check.md'), 'utf8').replace(/\r\n/g, '\n');
for (const m of sheet.matchAll(/### (m\d{3})\s+\((.*?)\)\n\n\*\*(.+?)\*\*\n([\s\S]*?)\nmark:/g)) {
	marks[m[1]] = { id: m[1], title: m[3].trim(), body: m[4].trim(), unitId: keyJson.items[keyJson.key[m[1]]].unitId, cls: classOf[m[1]] };
}
if (Object.keys(marks).length !== 40) { console.error(`parsed ${Object.keys(marks).length} marks, expected 40`); process.exit(1); }

const matchesFile = join(EVAL, 'routing-matches.json');
const decided = existsSync(matchesFile) ? JSON.parse(readFileSync(matchesFile, 'utf8')) : {};

let units = [...new Set(Object.values(marks).map((m) => m.unitId))].map((id) => sample.units.find((u) => u.unitId === id));
if (argOf('--only', null)) units = units.filter((u) => u.unitId === argOf('--only', null));
const cwdOf = (u) => cwdBySession.get(u.sessionId);

const asOf = new Map();
await pool(units, CALLS, async (u) => { asOf.set(u.unitId, await runUnit(u, 'asof', cwdOf)); console.log(`  as-of ${u.unitId}: ${asOf.get(u.unitId).items.length} items`); });
const today = new Map();
if (argOf('--digest', null) === 'today') {
	await pool(units, CALLS, async (u) => { today.set(u.unitId, await runUnit(u, 'today', cwdOf)); console.log(`  today ${u.unitId}: ${today.get(u.unitId).items.length} items`); });
}

const markVec = {};
for (const m of Object.values(marks)) markVec[m.id] = await embed(`${m.title}\n${m.body}`);
const rows = Object.values(marks).sort((a, b) => a.id.localeCompare(b.id));

/** Match every mark to the items one run emitted for its window and print the AC8 numbers. */
async function evaluate(label, results, { listUnmatched }) {
	const pending = [];
	const outcome = {};
	const itemMatched = new Set();
	for (const m of rows) {
		if (!results.has(m.unitId)) continue;
		const { items, dropped } = results.get(m.unitId);
		let best = null;
		for (const it of items) {
			const k = `${m.unitId}|${itemKey(it)}`;
			const forced = decided[k];
			const s = forced === m.id ? 1 : forced === null || (forced && forced !== m.id) ? 0 : cosine(markVec[m.id], await embed(`${it.title}\n${it.body}`));
			if (!best || s > best.s) best = { it, s, k, forced };
		}
		if (best && best.s >= HI) { outcome[m.id] = { how: best.it.cls === 'memory' ? 'memory' : `routed:${best.it.kind}`, s: best.s }; itemMatched.add(best.k); continue; }
		if (best && best.s >= LO && best.forced === undefined) pending.push({ mark: m, best });
		let drop = null;
		if (AUDIT) {
			for (const d of dropped) { const s = cosine(markVec[m.id], await embed(d.title)); if (s >= LO && (!drop || s > drop.s)) drop = { d, s }; }
		}
		outcome[m.id] = { how: drop ? `dropped (${drop.d.reason})` : 'not emitted', s: best?.s ?? 0 };
	}

	const emittedAsMemory = (id) => outcome[id]?.how === 'memory';
	const routed = (id) => outcome[id]?.how.startsWith('routed:');
	console.log(`\n=== ${label} ===\nmark  class    outcome`);
	for (const m of rows) console.log(`${m.id}  ${m.cls.padEnd(8)} ${outcome[m.id]?.how ?? '(unit not run)'}${outcome[m.id]?.s ? `  cos ${outcome[m.id].s.toFixed(2)}` : ''}`);

	const of = (c) => rows.filter((m) => m.cls === c && outcome[m.id]);
	const keeps = of('keep');
	const preserved = keeps.filter((m) => emittedAsMemory(m.id) || routed(m.id));
	const badDiscard = of('discard').filter((m) => emittedAsMemory(m.id));
	const badRescope = of('rescope').filter((m) => emittedAsMemory(m.id));
	const leaked = of('discard').filter((m) => routed(m.id));
	console.log(`\nAC8 (${label})`);
	console.log(`  discards emitted as memories : ${badDiscard.length} / ${of('discard').length}  ${badDiscard.map((m) => m.id).join(' ')}   (target 0)`);
	console.log(`  rescopes emitted as memories : ${badRescope.length} / ${of('rescope').length}  ${badRescope.map((m) => m.id).join(' ')}   (target 0)`);
	console.log(`  keeps preserved              : ${preserved.length} / ${keeps.length}  lost: ${keeps.filter((m) => !preserved.includes(m)).map((m) => m.id).join(' ') || '-'}   (target >= 7 of 9)`);
	console.log(`  info: discards routed        : ${leaked.length}  ${leaked.map((m) => `${m.id}->${outcome[m.id].how}`).join(' ')}`);
	const pass = badDiscard.length === 0 && badRescope.length === 0 && preserved.length >= 7;
	console.log(`  VERDICT: ${pending.length ? 'PROVISIONAL (borderline matches pending) ' : ''}${pass ? 'PASS' : 'FAIL'}`);

	if (pending.length) {
		console.log(`\nBorderline matches to confirm (add to ${matchesFile} as "<unitId>|<itemKey>": "<mark id>" or null):`);
		for (const { mark, best } of pending) console.log(`  ${mark.id} (${mark.cls}) ~ cos ${best.s.toFixed(2)}  key ${best.k}\n      mark: ${mark.title}\n      item: [${best.it.cls}${best.it.kind ? ':' + best.it.kind : ''}] ${best.it.title}`);
	}
	if (listUnmatched) {
		console.log('\nEmitted items that matched no mark (classify by hand):');
		let unmatched = 0;
		for (const u of units) {
			for (const it of results.get(u.unitId).items) {
				if (itemMatched.has(`${u.unitId}|${itemKey(it)}`)) continue;
				unmatched++;
				console.log(`  ${u.unitId} [${it.cls}${it.kind ? ':' + it.kind : ''}] ${it.title}`);
			}
		}
		console.log(`  ${unmatched} item(s)`);
	}
}

await evaluate('as-of (empty digest)', asOf, { listUnmatched: true });
if (today.size) await evaluate("today's digest", today, { listUnmatched: false });

if (today.size) {
	console.log('\nSuppressed by today\'s digest (already recorded):');
	let n = 0;
	for (const u of units) {
		const now = today.get(u.unitId)?.items ?? [];
		const nowVecs = await Promise.all(now.map((x) => embed(`${x.title}\n${x.body}`)));
		for (const it of asOf.get(u.unitId).items) {
			const v = await embed(`${it.title}\n${it.body}`);
			if (nowVecs.some((w) => cosine(v, w) >= HI)) continue;
			n++;
			console.log(`  ${u.unitId} [${it.cls}${it.kind ? ':' + it.kind : ''}] ${it.title}`);
		}
	}
	console.log(`  ${n} item(s)`);
}
