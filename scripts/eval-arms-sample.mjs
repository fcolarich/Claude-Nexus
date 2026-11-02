#!/usr/bin/env node
/**
 * Sampler for the extraction-arms experiment. Replays sessions from the four
 * projects as the reflector would see them (incremental windows of at least
 * RUNNER_MIN_NEW_LINES new lines, cut at turn boundaries) and writes
 * .flow/memory-extraction-eval/sample.json with the raw and VCC text per unit.
 *
 * Usage: node scripts/eval-arms-sample.mjs [--seed N] [--per-session 3] [--dry] [--out FILE] [--exclude SAMPLE.json]
 * --out writes a different file (default sample.json); --exclude skips sessions already in another sample.
 * Needs a fresh `npx tsc` (imports from dist/).
 */

import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { readTranscriptWindow, chunkText } from '../dist/capture/transcript.js';
import { classifyOrigin } from '../dist/capture/origin.js';
import { compactWindowLines } from '../dist/capture/vcc-bridge.js';
import { redactSecrets } from '../dist/capture/secrets.js';
import { getNexusConfig } from '../dist/core/config.js';

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const SEED = Number(argOf('--seed', 20261102));
const PER_SESSION = Number(argOf('--per-session', 3));
const dry = args.includes('--dry');
const OUT_FILE = argOf('--out', 'sample.json');
const EXCLUDE = argOf('--exclude', null);
const excludedSessions = new Set(EXCLUDE ? JSON.parse(readFileSync(EXCLUDE, 'utf8')).sessions.map((s) => s.sessionId) : []);

const MIN_NEW_LINES = 150;
const MIN_USER_TURNS = Number(argOf("--min-turns", 5));
const MIN_TEXT_CHARS = 6000;
const PER_GROUP = { recent: 2, old: 3 };
// Huey's project folder has no sessions before 2026-10-26 and Lands of Old before 2026-10-10, so "old" starts in early October.
const OLD_FROM = Date.parse(argOf('--old-from', '2026-10-01') + 'T00:00:00Z');
const OLD_TO = Date.parse(argOf('--old-to', '2026-10-21') + 'T23:59:59Z');
const RECENT_FROM = Date.now() - 7 * 86_400_000;

const PROJECTS = [
	{ name: 'Into the Endless Sea', slug: 'C--Fran-IntoTheEndlessSea' },
	{ name: 'LLM_Workflow_Optimization', slug: 'C--Fran-LLM-Workflow-Optimization' },
	{ name: 'Lands of Old', slug: 'C--Fran-lands-of-old' },
	{ name: 'Huey Games', slug: 'C--Huey-Everything-is-Crab' },
];

function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = rng(SEED);
const shuffle = (xs) => {
	const a = [...xs];
	for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
	return a;
};

const isPromptTurn = (e) => {
	if (e.type !== 'user' || e.isMeta || e.isSidechain) return false;
	const c = e.message?.content;
	if (typeof c === 'string') return c.trim().length > 0;
	if (!Array.isArray(c)) return false;
	return c.some((b) => b?.type === 'text' && b.text?.trim()) && !c.some((b) => b?.type === 'tool_result');
};

/** One pass over the file: line list, turn-start indices, start time, cwd. */
function scan(file) {
	const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
	const turnStarts = [];
	let start = null;
	let cwd = null;
	for (let i = 0; i < lines.length; i++) {
		let e;
		try { e = JSON.parse(lines[i]); } catch { continue; }
		if (start === null && e.timestamp) start = Date.parse(e.timestamp);
		if (!cwd && e.cwd) cwd = e.cwd;
		if (isPromptTurn(e)) turnStarts.push(i);
	}
	return { lines, turnStarts, start, cwd };
}

/** Window boundaries as the reflector would produce them: at least MIN_NEW_LINES new lines, cut where a user prompt begins. */
function windowBounds({ lines, turnStarts }) {
	const out = [];
	let from = 0;
	for (;;) {
		const cut = turnStarts.find((t) => t >= from + MIN_NEW_LINES);
		const end = cut ?? lines.length;
		if (end - from < MIN_NEW_LINES) break;
		out.push([from, end]);
		if (cut === undefined) break;
		from = cut;
	}
	return out;
}

function tryUnit(scanned, [from, end], tmp) {
	const file = join(tmp, 'w.jsonl');
	writeFileSync(file, scanned.lines.slice(0, end).join('\n') + '\n');
	const w = readTranscriptWindow(file, from);
	if (!w.hasSignal || w.chunks.length !== 1 || w.text.length < MIN_TEXT_CHARS) return null;
	const raw = redactSecrets(w.text, 'strict').text;
	let vcc = null;
	const c = compactWindowLines(w.rawLines, { timeoutMs: 10_000 });
	if (c.ok && c.text) {
		const t = redactSecrets(c.text, 'strict').text;
		if (chunkText(t).length === 1) vcc = t;
	}
	return { from, end, newLines: w.newLines, rawText: raw, vccText: vcc };
}

const excludeCfg = getNexusConfig().exclude;
// Sessions with a production memory that later helped come first: they are the only ground truth for helped-recall.
const ndb = new Database(join(homedir(), '.claude', 'memories', 'nexus.db'), { readonly: true, fileMustExist: true });
const helpedStmt = ndb.prepare('SELECT 1 FROM recall_events r JOIN memories m ON m.id = r.memory_id WHERE m.source_session_id = ? AND r.helped = 1 LIMIT 1');
const hasHelped = (file) => (helpedStmt.get(file.split(/[\\/]/).pop().replace(/\.jsonl$/, '')) ? 1 : 0);
const tmp = mkdtempSync(join(tmpdir(), 'eval-arms-sample-'));
const sessions = [];
const units = [];
const shortfalls = [];

try {
	for (const proj of PROJECTS) {
		// Sessions started in a subfolder (plugins, worktrees, Assets/...) live in their own slug dir but belong to the project.
		const root = join(homedir(), '.claude', 'projects');
		const dirs = readdirSync(root, { withFileTypes: true })
			.filter((d) => d.isDirectory() && (d.name === proj.slug || d.name.startsWith(proj.slug + '-')) && !d.name.includes('experiments-review-ab'))
			.map((d) => join(root, d.name));
		const files = dirs.flatMap((dir) => readdirSync(dir, { withFileTypes: true })
			.filter((d) => d.isFile() && d.name.endsWith('.jsonl') && !d.name.endsWith('.vcc-shrunk.jsonl'))
			.map((d) => join(dir, d.name)));

		const scanned = [];
		for (const f of files) {
			if (statSync(f).size < 20_000) continue;
			const s = scan(f);
			if (s.start === null || s.turnStarts.length < MIN_USER_TURNS) continue;
			if (excludedSessions.has(f.split(/[\\/]/).pop().replace(/\.jsonl$/, ''))) continue;
			const group = s.start >= RECENT_FROM ? 'recent' : s.start >= OLD_FROM && s.start <= OLD_TO ? 'old' : null;
			if (group) scanned.push({ file: f, group, ...s });
		}
		console.log(`${proj.name}: ${files.length} files in ${dirs.length} dirs, eligible recent ${scanned.filter((s) => s.group === 'recent').length}, old ${scanned.filter((s) => s.group === 'old').length}`);

		const used = new Set();
		const take = (group, want) => {
			const pool = shuffle(scanned.filter((s) => s.group === group && !used.has(s.file))).sort((a, b) => hasHelped(b.file) - hasHelped(a.file));
			let taken = 0;
			for (const s of pool) {
				if (taken >= want) break;
				// production passes the env through; NEXUS_NO_CAPTURE must not short-circuit the sampler
				if (classifyOrigin(s.file, s.cwd ?? 'unknown-cwd', excludeCfg, {}).excluded) continue;
				const found = [];
				for (const b of shuffle(windowBounds(s))) {
					if (found.length >= PER_SESSION) break;
					const u = tryUnit(s, b, tmp);
					if (u) found.push(u);
				}
				if (found.length === 0) continue;
				taken++;
				used.add(s.file);
				const sessionId = s.file.split(/[\\/]/).pop().replace(/\.jsonl$/, '');
				sessions.push({ helped: !!hasHelped(s.file), project: proj.name, slug: proj.slug, group, sessionId, file: s.file, start: new Date(s.start).toISOString(), userTurns: s.turnStarts.length, cwd: s.cwd, units: found.length });
				for (const u of found.sort((a, b) => a.from - b.from)) {
					units.push({ unitId: `${sessionId.slice(0, 8)}-${u.from}`, project: proj.name, slug: proj.slug, group, sessionId, fromIndex: u.from, endIndex: u.end, newLines: u.newLines, rawChars: u.rawText.length, vccChars: u.vccText?.length ?? null, rawText: u.rawText, vccText: u.vccText });
				}
			}
			return taken;
		};
		let total = 0;
		for (const group of ['recent', 'old']) {
			const got = take(group, PER_GROUP[group]);
			total += got;
			if (got < PER_GROUP[group]) shortfalls.push(`${proj.name} ${group}: wanted ${PER_GROUP[group]}, got ${got}`);
		}
		// A thin stratum is refilled from the other one so every project still contributes 5 sessions.
		for (const group of ['recent', 'old']) {
			if (total < PER_GROUP.recent + PER_GROUP.old) total += take(group, PER_GROUP.recent + PER_GROUP.old - total);
		}
	}
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(`${sessions.length} sessions, ${units.length} units (${units.filter((u) => u.vccText).length} with a VCC variant)`);
for (const proj of PROJECTS) {
	for (const group of ['recent', 'old']) {
		const ss = sessions.filter((s) => s.project === proj.name && s.group === group);
		console.log(`  ${proj.name.padEnd(28)} ${group.padEnd(6)} sessions ${ss.length}, units ${units.filter((u) => u.project === proj.name && u.group === group).length}`);
	}
}
for (const s of shortfalls) console.log(`  SHORTFALL ${s}`);
const sizes = units.map((u) => u.rawChars).sort((a, b) => a - b);
if (sizes.length) console.log(`raw chars: min ${sizes[0]}, median ${sizes[Math.floor(sizes.length / 2)]}, max ${sizes[sizes.length - 1]}`);

if (dry) {
	console.log('DRY: sample.json not written.');
} else {
	const outDir = join(process.cwd(), '.flow', 'memory-extraction-eval');
	mkdirSync(outDir, { recursive: true });
	writeFileSync(join(outDir, OUT_FILE), JSON.stringify({ seed: SEED, generatedAt: new Date().toISOString(), shortfalls, sessions, units }, null, 1));
	console.log(`wrote ${join(outDir, OUT_FILE)}`);
}
