#!/usr/bin/env node
/**
 * Cell runner for the extraction-arms experiment.
 *
 * A cell is one (unit, mode) with mode raw|vcc. Per cell: one neutral load of the
 * session text per model, then every arm is a fork of that load, so the session
 * prefix is cached once per model:
 *   A1 Haiku alone, A2 Sonnet alone,
 *   A3 Haiku pass 2 over A1, A4 Sonnet pass 2 over A1, A5 Haiku pass 2 over A2, A6 Sonnet pass 2 over A2.
 * Control units (every 4th) also run A0 (real extractMemories path), A1b (second
 * Haiku fork, noise baseline) and S0 (Sonnet single turn).
 *
 * One JSON per cell under .flow/memory-extraction-eval/cells/, written after every
 * call; rerun resumes. Aborts after 5 consecutive failed cells.
 *
 * Usage: node scripts/eval-arms-run.mjs [--smoke 3] [--cells 2] [--calls 4] [--only UNITID]
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

process.env.NEXUS_NO_CAPTURE = '1';
const SCRATCH = join(homedir(), '.claude', 'tmp', 'eval-arms-cwd');
mkdirSync(SCRATCH, { recursive: true });
process.chdir(SCRATCH);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);
const { SYSTEM_PROMPT, EXTRACT_INSTRUCTION, buildTranscriptBlock, parseCandidates, refineCandidates, extractMemories } = await dist('capture/extract.js');
const { buildPass2Prompt, parsePass2Verdicts, forkCall, sessionFilePath, deleteSessionFiles, NEUTRAL_SYSTEM, buildForkExtractTurn } = await dist('capture/eval-arms.js');
const { parseJsonLoose } = await dist('core/llm.js');

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const SMOKE = Number(argOf('--smoke', 0));
const CELL_CONCURRENCY = Number(argOf('--cells', 2));
const CALL_CONCURRENCY = Number(argOf('--calls', 4));
const ONLY = argOf('--only', null);

const H = 'claude-haiku-4-5-20251001';
const S = 'claude-sonnet-5-5';
const OUT = join(ROOT, '.flow', 'memory-extraction-eval');
const CELLS_DIR = join(OUT, 'cells');
mkdirSync(CELLS_DIR, { recursive: true });

const sample = JSON.parse(readFileSync(join(OUT, 'sample.json'), 'utf8'));
const controlIds = new Set(sample.units.filter((_, i) => i % 4 === 0).map((u) => u.unitId));

let cells = sample.units.flatMap((u) => [
	{ unit: u, mode: 'raw', control: controlIds.has(u.unitId) },
	...(u.vccText ? [{ unit: u, mode: 'vcc', control: controlIds.has(u.unitId) }] : []),
]);
if (ONLY) cells = cells.filter((c) => c.unit.unitId === ONLY);
if (SMOKE) {
	const seen = new Set();
	const chosen = [];
	for (const u of sample.units) {
		if (!controlIds.has(u.unitId) || seen.has(u.project) || !u.vccText) continue;
		seen.add(u.project);
		chosen.push(u.unitId);
		if (chosen.length >= SMOKE) break;
	}
	cells = cells.filter((c) => chosen.includes(c.unit.unitId));
}

function semaphore(n) {
	let active = 0;
	const queue = [];
	const pump = () => {
		while (active < n && queue.length) {
			const { fn, resolve: ok, reject } = queue.shift();
			active++;
			fn().then(ok, reject).finally(() => { active--; pump(); });
		}
	};
	return (fn) => new Promise((ok, reject) => { queue.push({ fn, resolve: ok, reject }); pump(); });
}
const limitCall = semaphore(CALL_CONCURRENCY);

async function call(prompt, opts) {
	return limitCall(async () => {
		try {
			return await forkCall(prompt, { cwd: SCRATCH, system: NEUTRAL_SYSTEM, ...opts });
		} catch (e) {
			return await forkCall(prompt, { cwd: SCRATCH, system: NEUTRAL_SYSTEM, ...opts });
		}
	});
}

const slim = (r) => ({ text: r.text, usage: r.usage, costUSD: r.costUSD, ms: r.ms });

function parsePass1(text) {
	const parsed = parseJsonLoose(text);
	const isArray = Array.isArray(parsed);
	return { parsed: isArray, candidates: isArray ? refineCandidates(parseCandidates(text)) : [] };
}

async function runCell({ unit, mode, control }) {
	const file = join(CELLS_DIR, `${unit.unitId}.${mode}.json`);
	const cell = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { unitId: unit.unitId, mode, project: unit.project, group: unit.group, control, chars: 0, steps: {}, flags: [], done: false };
	if (cell.done) return 'skipped';
	const text = mode === 'raw' ? unit.rawText : unit.vccText;
	cell.chars = text.length;
	const save = () => writeFileSync(file, JSON.stringify(cell, null, 1));
	const step = async (name, fn) => {
		if (cell.steps[name]) return cell.steps[name];
		cell.steps[name] = await fn();
		save();
		return cell.steps[name];
	};
	const sessions = [];
	const ctx = { project: unit.slug };
	const loadPrompt = `${buildTranscriptBlock(text, ctx)}\n\nReply with the single word OK.`;

	try {
		const reuse = (name) => {
			const s = cell.steps[name];
			return s?.sessionId && existsSync(sessionFilePath(SCRATCH, s.sessionId));
		};
		const load = async (name, model) => {
			if (cell.steps[name] && !reuse(name)) delete cell.steps[name];
			const s = await step(name, async () => {
				const r = await call(loadPrompt, { model });
				return { ...slim(r), sessionId: r.sessionId, loadOk: /\bok\b/i.test(r.text) && r.text.length < 200 };
			});
			sessions.push(s.sessionId);
			if (!s.loadOk && !cell.flags.includes(`${name}-reply-not-ok`)) cell.flags.push(`${name}-reply-not-ok`);
			return s;
		};
		const [hLoad, sLoad] = await Promise.all([load('loadH', H), load('loadS', S)]);

		const pass1 = async (name, model, loadStep) => step(name, async () => {
			const r = await call(buildForkExtractTurn(), { model, resume: loadStep.sessionId });
			sessions.push(r.sessionId);
			return { model, ...slim(r), ...parsePass1(r.text) };
		});
		const [a1, a2] = await Promise.all([pass1('A1', H, hLoad), pass1('A2', S, sLoad)]);

		const pass2 = async (name, model, loadStep, parent, parentStep) => step(name, async () => {
			if (!parentStep.parsed) return { model, parent, skipped: 'pass1-unparsed' };
			if (parentStep.candidates.length === 0) return { model, parent, skipped: 'pass1-empty' };
			const r = await call(buildPass2Prompt(parentStep.candidates), { model, resume: loadStep.sessionId });
			sessions.push(r.sessionId);
			return { model, parent, n: parentStep.candidates.length, ...slim(r), ...parsePass2Verdicts(r.text, parentStep.candidates.length) };
		});
		await Promise.all([
			pass2('A3', H, hLoad, 'A1', a1),
			pass2('A4', S, sLoad, 'A1', a1),
			pass2('A5', H, hLoad, 'A2', a2),
			pass2('A6', S, sLoad, 'A2', a2),
		]);

		if (control) {
			await Promise.all([
				step('A0', async () => {
					const t0 = Date.now();
					const candidates = await extractMemories(text, ctx);
					return { model: H, candidates, ms: Date.now() - t0 };
				}),
				step('A1b', async () => {
					const r = await call(buildForkExtractTurn(), { model: H, resume: hLoad.sessionId });
					sessions.push(r.sessionId);
					return { model: H, ...slim(r), ...parsePass1(r.text) };
				}),
				step('S0', async () => {
					const r = await call(`${buildTranscriptBlock(text, ctx)}\n\n${EXTRACT_INSTRUCTION}`, { model: S, system: SYSTEM_PROMPT });
					sessions.push(r.sessionId);
					return { model: S, ...slim(r), ...parsePass1(r.text) };
				}),
			]);
		}
		cell.done = true;
		save();
		return 'done';
	} catch (e) {
		cell.error = String(e?.message ?? e);
		save();
		return 'failed';
	} finally {
		if (cell.done) deleteSessionFiles(SCRATCH, sessions.filter(Boolean));
	}
}

console.log(`${cells.length} cells${SMOKE ? ' (smoke)' : ''}, cell concurrency ${CELL_CONCURRENCY}, call concurrency ${CALL_CONCURRENCY}`);
let next = 0;
let consecutiveFailed = 0;
let aborted = false;
const tally = { done: 0, failed: 0, skipped: 0 };
const t0 = Date.now();

const worker = async () => {
	while (!aborted && next < cells.length) {
		const c = cells[next++];
		const r = await runCell(c);
		tally[r]++;
		consecutiveFailed = r === 'failed' ? consecutiveFailed + 1 : r === 'done' ? 0 : consecutiveFailed;
		console.log(`[${next}/${cells.length}] ${r.padEnd(7)} ${c.unit.unitId}.${c.mode} ${c.unit.project} ${Math.round((Date.now() - t0) / 1000)}s`);
		if (consecutiveFailed >= 5) { aborted = true; console.log('5 consecutive failed cells, stopping. Rerun resumes.'); }
	}
};
await Promise.all(Array.from({ length: CELL_CONCURRENCY }, worker));

console.log(`done ${tally.done}, failed ${tally.failed}, skipped ${tally.skipped}`);
if (!aborted && tally.failed === 0) rmSync(join(homedir(), '.claude', 'projects', SCRATCH.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true, force: true });
process.exit(aborted || tally.failed ? 1 : 0);
