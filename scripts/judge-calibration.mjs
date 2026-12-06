#!/usr/bin/env node
/**
 * Calibrate the recall "helped" judge (src/capture/feedback-judge.ts) against human labels.
 *
 *   node scripts/judge-calibration.mjs --sheet [--db PATH] [--seed 1] [--n 40] [--out .flow/judge-calibration]
 *   node scripts/judge-calibration.mjs --score [--out .flow/judge-calibration]
 *
 * --db must be a snapshot with recall_events.prompt filled (snapshot-db.mjs, then
 * backfill-recall-prompts.mjs --apply). Requires `npx tsc` (imports dist/).
 *
 * The judge sees the last <=60k-char chunk of the condensed whole-session transcript plus the
 * memory title/body, and returns only a boolean (no confidence). The sheet shows the prompt, the
 * memory and the assistant turn that followed the prompt; the key holds the verdicts.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

// ── score math (exported for tests) ──────────────────────────────────

/** pairs: [human 0/1, judge 0/1]. Returns confusion with human as rows. */
export function confusion(pairs) {
	const c = { tp: 0, fp: 0, fn: 0, tn: 0 }; // positive = helped; tp: both helped; fp: judge helped, human not
	for (const [h, j] of pairs) {
		if (h && j) c.tp++; else if (!h && j) c.fp++; else if (h && !j) c.fn++; else c.tn++;
	}
	return c;
}

export function accuracy(pairs) {
	return pairs.length ? pairs.filter(([h, j]) => h === j).length / pairs.length : NaN;
}

export function cohenKappa(pairs) {
	const n = pairs.length;
	if (!n) return NaN;
	const { tp, fp, fn, tn } = confusion(pairs);
	const po = (tp + tn) / n;
	const pe = ((tp + fn) * (tp + fp) + (fp + tn) * (fn + tn)) / (n * n);
	return pe === 1 ? NaN : (po - pe) / (1 - pe);
}

/** probs: P(judge says helped) in [0,1]; labels: human 0/1. Rank-sum AUROC with tie handling. */
export function auroc(probs, labels) {
	let pos = 0, neg = 0, wins = 0;
	for (let i = 0; i < probs.length; i++) {
		if (!labels[i]) continue;
		pos++;
		for (let k = 0; k < probs.length; k++) {
			if (labels[k]) continue;
			wins += probs[i] > probs[k] ? 1 : probs[i] === probs[k] ? 0.5 : 0;
		}
	}
	neg = labels.length - pos;
	return pos && neg ? wins / (pos * neg) : NaN;
}

/** Expected calibration error of P(helped) vs the human label, equal-width bins. */
export function ece(probs, labels, bins = 10) {
	const n = probs.length;
	if (!n) return NaN;
	const b = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
	for (let i = 0; i < n; i++) {
		const k = Math.min(bins - 1, Math.floor(probs[i] * bins));
		b[k].n++; b[k].p += probs[i]; b[k].y += labels[i];
	}
	return b.reduce((s, x) => s + (x.n ? (x.n / n) * Math.abs(x.p / x.n - x.y / x.n) : 0), 0);
}

/** Parse "### <id> ... mark: x" blocks. Returns Map id -> 'helped' | 'not' | '?' | ''. */
export function parseMarks(md) {
	const marks = new Map();
	for (const block of md.split(/^### /m).slice(1)) {
		const id = /^(\S+)/.exec(block)?.[1];
		const m = /^mark:[ \t]*(.*)$/im.exec(block);
		if (!id || !m) continue;
		const v = m[1].trim().toLowerCase();
		marks.set(id, v === 'helped' || v === 'yes' ? 'helped' : v === 'not' || v === 'no' ? 'not' : v.startsWith('?') ? '?' : '');
	}
	return marks;
}

// ── sampling ─────────────────────────────────────────────────────────

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function shuffle(arr, rnd) {
	const a = arr.slice();
	for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
	return a;
}

/** Round-robin across projects (random order), random event within a project, max `cap` per session. */
export function pickSpread(events, want, sessionCount, cap, rnd, accept) {
	const byProject = new Map();
	for (const e of shuffle(events, rnd)) {
		if (!byProject.has(e.project)) byProject.set(e.project, []);
		byProject.get(e.project).push(e);
	}
	const queues = shuffle([...byProject.values()], rnd);
	const picked = [];
	while (picked.length < want && queues.some((q) => q.length)) {
		for (const q of queues) {
			if (picked.length >= want) break;
			while (q.length) {
				const e = q.shift();
				if ((sessionCount.get(e.session_id) ?? 0) >= cap) continue;
				const extra = accept(e);
				if (!extra) continue;
				sessionCount.set(e.session_id, (sessionCount.get(e.session_id) ?? 0) + 1);
				picked.push({ ...e, ...extra });
				break;
			}
		}
	}
	return picked;
}

// ── transcript helpers ───────────────────────────────────────────────

const RESP_CHARS = 1500;

function findTranscript(sid, recorded, state) {
	if (recorded && existsSync(recorded)) return recorded;
	if (!state.scanned) {
		state.scanned = new Map();
		const root = join(homedir(), '.claude', 'projects');
		for (const d of readdirSync(root)) {
			const dir = join(root, d);
			if (!statSync(dir).isDirectory()) continue;
			for (const f of readdirSync(dir)) if (f.endsWith('.jsonl')) state.scanned.set(f.slice(0, -6), join(dir, f));
		}
	}
	return state.scanned.get(sid) ?? null;
}

/** Assistant text (+ terse tool calls) between the prompt and the next user prompt. */
function responseAfter(path, promptTs, nextTs) {
	const out = [];
	for (const line of readFileSync(path, 'utf-8').split('\n')) {
		if (!line.includes('"assistant"')) continue;
		let e;
		try { e = JSON.parse(line); } catch { continue; }
		if (e.type !== 'assistant' || e.isSidechain) continue;
		const ts = Date.parse(e.timestamp ?? '');
		if (Number.isNaN(ts) || ts < promptTs || ts >= nextTs) continue;
		const c = e.message?.content;
		if (typeof c === 'string') { out.push(c); continue; }
		if (!Array.isArray(c)) continue;
		for (const b of c) {
			if (b?.type === 'text' && b.text?.trim()) out.push(b.text.trim());
			else if (b?.type === 'tool_use') out.push(`[tool ${b.name}: ${JSON.stringify(b.input ?? {}).slice(0, 100)}]`);
		}
	}
	const t = out.join('\n');
	return t.length > RESP_CHARS ? t.slice(0, RESP_CHARS) + ' [...truncated]' : t;
}

// ── main ─────────────────────────────────────────────────────────────

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

async function sheet(args, argOf) {
	const dbPath = argOf('--db', undefined);
	const seed = Number(argOf('--seed', 1));
	const n = Number(argOf('--n', 40));
	const outDir = resolve(argOf('--out', join(ROOT, '.flow', 'judge-calibration')));
	const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);
	const { openDatabase, initializeSchema } = await dist('core/database.js');
	const { extractUserPrompts } = await dist('capture/transcript.js');
	const db = openDatabase(dbPath);
	initializeSchema(db);

	const rows = db.prepare(`
		SELECT e.id, e.session_id, e.ts, e.judged_at, e.helped, e.prompt, e.memory_id, s.project, s.jsonl_path,
		       m.title, m.body
		FROM recall_events e
		JOIN sessions s ON s.session_id = e.session_id
		JOIN memories m ON m.id = e.memory_id
		WHERE e.source = 'prompt' AND e.helped IS NOT NULL AND e.prompt IS NOT NULL AND length(e.prompt) >= 10
		  AND e.prompt NOT LIKE '<task-notification%' AND e.prompt NOT LIKE '<cross-session%'`).all();

	const rnd = mulberry32(seed);
	const state = {};
	const promptCache = new Map();
	const sessionCount = new Map();
	const accept = (e) => {
		const path = findTranscript(e.session_id, e.jsonl_path, state);
		if (!path) return null;
		if (!promptCache.has(path)) promptCache.set(path, extractUserPrompts(path));
		const prompts = promptCache.get(path);
		const t = Date.parse(e.ts.replace(' ', 'T') + 'Z');
		let idx = -1;
		for (let i = 0; i < prompts.length; i++) { if (prompts[i].ts <= t + 15000) idx = i; else break; }
		if (idx < 0) return null;
		const resp = responseAfter(path, prompts[idx].ts, prompts[idx + 1]?.ts ?? Infinity);
		if (resp.length < 20) return null;
		return { path, promptTs: prompts[idx].ts, resp };
	};

	const half = Math.floor(n / 2);
	const helped = pickSpread(rows.filter((r) => r.helped === 1), half, sessionCount, 2, rnd, accept);
	const not = pickSpread(rows.filter((r) => r.helped === 0), n - half, sessionCount, 2, rnd, accept);
	const items = shuffle([...helped, ...not], rnd);

	const key = {};
	const lines = [
		'# Judge calibration: did the recalled memory help?',
		'',
		'For each item write `mark: helped` or `mark: not` (or `?` if you cannot tell).',
		'- helped: the memory content was used by the assistant, or would have changed what the assistant did in the turn shown.',
		'- not: the memory was irrelevant, ignored, or the assistant would have done the same without it.',
		'- Judge only from the prompt, the memory and the assistant turn that followed. The response is an excerpt (~1500 chars), so absence of use in the excerpt is weak evidence.',
		'',
	];
	items.forEach((e, i) => {
		const id = `j${String(i + 1).padStart(3, '0')}`;
		key[id] = {
			event_id: e.id, judge_helped: e.helped, judge_confidence: null,
			project: e.project, session_id: e.session_id, memory_id: e.memory_id,
			judged_at: e.judged_at,
			prompt_to_judged_min: Math.round((Date.parse(e.judged_at.replace(' ', 'T') + 'Z') - e.promptTs) / 60000),
		};
		lines.push(
			`### ${id}  (${e.project})`, '',
			`**User prompt:** ${e.prompt}`, '',
			`**Injected memory:** ${e.title}`, e.body.length > 1200 ? e.body.slice(0, 1200) + ' [...]' : e.body, '',
			'**Assistant response (excerpt):**', '```', e.resp, '```',
			'mark: ', '',
		);
	});

	mkdirSync(outDir, { recursive: true });
	writeFileSync(join(outDir, 'sheet.md'), lines.join('\n'));
	writeFileSync(join(outDir, 'key.json'), JSON.stringify({ seed, judge_has_confidence: false, items: key }, null, 2) + '\n');
	const projects = new Set(items.map((e) => e.project));
	const sessions = new Set(items.map((e) => e.session_id));
	console.log(`sheet: ${items.length} items (${helped.length} helped, ${not.length} not), ${projects.size} projects, ${sessions.size} sessions, seed ${seed}`);
	const gaps = Object.values(key).map((k) => k.prompt_to_judged_min).sort((a, b) => a - b);
	console.log(`prompt->judged gap (min): median ${gaps[gaps.length >> 1]}, max ${gaps.at(-1)}`);
	console.log(`wrote ${join(outDir, 'sheet.md')} and key.json`);
	db.close();
}

function score(argOf) {
	const outDir = resolve(argOf('--out', join(ROOT, '.flow', 'judge-calibration')));
	const key = JSON.parse(readFileSync(join(outDir, 'key.json'), 'utf-8'));
	const marks = parseMarks(readFileSync(join(outDir, 'sheet.md'), 'utf-8'));
	const rows = [];
	let skipped = 0;
	for (const [id, k] of Object.entries(key.items)) {
		const m = marks.get(id);
		if (m !== 'helped' && m !== 'not') { skipped++; continue; }
		rows.push({ id, project: k.project, human: m === 'helped' ? 1 : 0, judge: k.judge_helped, conf: k.judge_confidence });
	}
	const report = (label, rs) => {
		const pairs = rs.map((r) => [r.human, r.judge]);
		const c = confusion(pairs);
		console.log(`${label}: n=${rs.length} accuracy=${accuracy(pairs).toFixed(3)} kappa=${cohenKappa(pairs).toFixed(3)}  (rows human, cols judge) human helped: judge helped=${c.tp} not=${c.fn} | human not: judge helped=${c.fp} not=${c.tn}`);
	};
	console.log(`labelled ${rows.length}, skipped ${skipped} (blank or ?)`);
	if (!rows.length) return;
	report('overall', rows);
	for (const p of new Set(rows.map((r) => r.project))) report(`  ${p}`, rows.filter((r) => r.project === p));
	const withConf = rows.filter((r) => typeof r.conf === 'number');
	if (withConf.length === rows.length) {
		const probs = rows.map((r) => (r.judge ? r.conf : 1 - r.conf));
		const labels = rows.map((r) => r.human);
		console.log(`ECE=${ece(probs, labels).toFixed(3)} AUROC=${auroc(probs, labels).toFixed(3)}`);
	} else console.log('judge stores no confidence: ECE/AUROC not computed');
}

if (isMain) {
	const args = process.argv.slice(2);
	const argOf = (nm, d) => { const i = args.indexOf(nm); return i === -1 ? d : args[i + 1]; };
	if (args.includes('--score')) score(argOf); else await sheet(args, argOf);
}
