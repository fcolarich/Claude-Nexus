#!/usr/bin/env node
/**
 * One-off sweep of the existing memory backlog into the routing pipeline.
 *
 *   node scripts/route-backlog.mjs [--limit N] [--project SLUG] [--batch 20] [--calls 3]
 *       Plan mode (default). Classifies up to N unclassified live memories (flagged first) with
 *       capture_model, clusters route findings per repo and kind, and writes
 *       .flow/routing-backlog/plan.jsonl. Resumable: verdicts are cached in classified.jsonl,
 *       a row whose content changed is classified again. Prints expected entry counts per kind
 *       and how many archivist runs the entries need. Changes nothing in the DB or the inbox.
 *   node scripts/route-backlog.mjs --show 40
 *       Print a random sample of the plan for review before applying.
 *   node scripts/route-backlog.mjs --apply
 *       Applies plan.jsonl verbatim (no model calls): writes inbox entries (source backlog,
 *       memory_ids), retires drop-class memories, stamps routed_at on the rest. Refuses when a
 *       planned row changed since the plan.
 *
 * Needs a build of this tree (dist, or --dist dist-eval).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

process.env.NEXUS_NO_CAPTURE = '1';
const SCRATCH = join(homedir(), '.claude', 'tmp', 'eval-arms-cwd');
mkdirSync(SCRATCH, { recursive: true });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const argOf = (n, d) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const dist = (p) => import(pathToFileURL(join(resolve(ROOT, argOf('--dist', 'dist')), p)).href);

const STATE = join(ROOT, '.flow', 'routing-backlog');
mkdirSync(STATE, { recursive: true });
const PLAN = join(STATE, 'plan.jsonl');
const CACHE = join(STATE, 'classified.jsonl');

const rb = await dist('core/route-backlog.js');
const { openDatabase, initializeSchema } = await dist('core/database.js');
const db = openDatabase();
initializeSchema(db);

function readCache() {
	const map = new Map();
	if (existsSync(CACHE)) for (const l of readFileSync(CACHE, 'utf8').split('\n').filter(Boolean)) { const o = JSON.parse(l); map.set(o.id, o); }
	return map;
}

// Agent review mode: hand out disjoint batches, apply the reviewer's verdicts. A drop verdict only
// marks the memory reviewed (routed_at). Memories carried into an inbox entry are retired (restorable from memories_retired).
const BATCHES = join(STATE, 'batches');
const claimed = () => {
	const ids = new Set();
	if (existsSync(BATCHES)) for (const f of readdirSync(BATCHES)) if (f.endsWith('.rows.json')) for (const r of JSON.parse(readFileSync(join(BATCHES, f), 'utf8'))) ids.add(r.id);
	return ids;
};

try {
	if (flag('--next')) {
		mkdirSync(BATCHES, { recursive: true });
		const rows = rb.selectBacklog(db, { limit: Number(argOf('--next', 50)), skip: claimed() });
		if (!rows.length) { console.log('NONE'); }
		else {
			const name = `b-${Date.now()}-${process.pid}`;
			writeFileSync(join(BATCHES, `${name}.rows.json`), JSON.stringify(rows));
			writeFileSync(join(BATCHES, `${name}.prompt.md`), `${rb.CLASSIFY_SYSTEM}\n\n---\n\n${rb.buildClassifyPrompt(rows)}\n`);
			console.log(join(BATCHES, `${name}.prompt.md`));
		}
	} else if (flag('--apply-verdicts')) {
		const prompt = argOf('--apply-verdicts');
		const base = prompt.replace(/\.prompt\.md$/, '');
		const rows = JSON.parse(readFileSync(`${base}.rows.json`, 'utf8'));
		const verdicts = rb.parseVerdicts(readFileSync(`${base}.verdicts.json`, 'utf8'), rows)
			.map((v) => (v.action === 'drop' ? { id: v.id, action: 'keep', reason: `reviewed, drop suggested: ${v.reason}` } : v));
		const { resolveGitProjectRoot } = await dist('core/project-root.js');
		const sessionCwd = db.prepare('SELECT cwd FROM sessions WHERE session_id = ?');
		const repoOf = (row) => {
			const cwd = row.source_session_id ? sessionCwd.get(row.source_session_id)?.cwd : null;
			if (!cwd) return { repo: '_unassigned', repo_path: '', project_slug: row.project ?? '' };
			const repo_path = resolveGitProjectRoot(cwd);
			return { repo: basename(repo_path), repo_path, project_slug: row.project ?? '' };
		};
		const plan = rb.buildPlan(rows, verdicts, repoOf);
		const drops = rb.parseVerdicts(readFileSync(`${base}.verdicts.json`, 'utf8'), rows).filter((v) => v.action === 'drop').length;
		console.log(`${verdicts.length}/${rows.length} verdicts (${drops} drop suggestions, not retired)`, JSON.stringify(rb.summarizePlan(plan)));
		console.log(JSON.stringify(rb.applyPlan(db, plan)));
		const { retireMemory } = await dist('core/retire.js');
		let moved = 0;
		for (const it of plan.items) if (it.type === 'route') for (const id of it.memory_ids) moved += retireMemory(db, id, 'backlog-routed', `moved to an inbox entry: ${it.kind}`).retired.length;
		console.log(`retired ${moved} memories now carried by inbox entries`);
		mkdirSync(join(BATCHES, 'done'), { recursive: true });
		for (const ext of ['prompt.md', 'rows.json', 'verdicts.json']) renameSync(`${base}.${ext}`, join(BATCHES, 'done', basename(`${base}.${ext}`)));
		console.log(`${rows.length - verdicts.length} rows without a valid verdict stay unreviewed`);
	} else if (flag('--apply')) {
		if (!existsSync(PLAN)) throw new Error('no plan.jsonl: run plan mode first');
		const plan = rb.planFromJsonl(readFileSync(PLAN, 'utf8'));
		console.log('applying', JSON.stringify(rb.summarizePlan(plan)));
		console.log(JSON.stringify(rb.applyPlan(db, plan)));
	} else if (flag('--show')) {
		const plan = rb.planFromJsonl(readFileSync(PLAN, 'utf8'));
		const n = Number(argOf('--show', 40));
		const pool = [...plan.items];
		const pick = [];
		while (pick.length < n && pool.length) pick.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
		for (const it of pick) console.log(it.type === 'route' ? `ROUTE ${it.kind} [${it.repo}] ${it.title}\n   ${it.body.slice(0, 300)}\n   from ${it.memory_ids.length} memor${it.memory_ids.length === 1 ? 'y' : 'ies'}` : it.type === 'drop' ? `DROP ${it.id}: ${it.reason}` : `KEEP ${it.id}`);
	} else {
		const { callModelStrict } = await dist('core/llm.js');
		const { getNexusConfig } = await dist('core/config.js');
		const { resolveGitProjectRoot } = await dist('core/project-root.js');
		const model = getNexusConfig().extraction.capture_model;
		const cache = readCache();
		const sigOk = (r) => cache.get(r.id)?.sig === r.sig;
		const all = rb.selectBacklog(db, { project: argOf('--project', undefined) });
		const todo = all.filter((r) => !sigOk(r)).slice(0, Number(argOf('--limit', 200)));
		const size = Number(argOf('--batch', 20));
		const batches = [];
		for (let i = 0; i < todo.length; i += size) batches.push(todo.slice(i, i + size));
		console.log(`${all.length} live unrouted memories, ${all.length - all.filter((r) => !sigOk(r)).length} already classified, classifying ${todo.length} in ${batches.length} batch(es)`);

		let next = 0;
		await Promise.all(Array.from({ length: Math.min(Number(argOf('--calls', 3)), batches.length) }, async () => {
			while (next < batches.length) {
				const batch = batches[next++];
				try {
					const verdicts = rb.parseVerdicts(await callModelStrict(rb.CLASSIFY_SYSTEM, rb.buildClassifyPrompt(batch), model), batch);
					const sigById = new Map(batch.map((r) => [r.id, r.sig]));
					for (const v of verdicts) appendFileSync(CACHE, JSON.stringify({ ...v, sig: sigById.get(v.id) }) + '\n');
					console.log(`  batch ${next}/${batches.length}: ${verdicts.length}/${batch.length} classified`);
				} catch (err) {
					console.log(`  batch ${next}/${batches.length} failed: ${err.message}`);
				}
			}
		}));

		const fresh = readCache();
		const rows = all.filter((r) => fresh.get(r.id)?.sig === r.sig);
		const sessionCwd = db.prepare('SELECT cwd FROM sessions WHERE session_id = ?');
		const repoOf = (row) => {
			const cwd = row.source_session_id ? sessionCwd.get(row.source_session_id)?.cwd : null;
			if (!cwd) return { repo: '_unassigned', repo_path: '', project_slug: row.project ?? '' };
			const repo_path = resolveGitProjectRoot(cwd);
			return { repo: basename(repo_path), repo_path, project_slug: row.project ?? '' };
		};
		const plan = rb.buildPlan(rows, rows.map((r) => { const { sig, ...v } = fresh.get(r.id); return v; }), repoOf);
		writeFileSync(PLAN, rb.planToJsonl(plan));
		const s = rb.summarizePlan(plan);
		console.log(`\nplan written: ${PLAN}`);
		console.log(`${s.memories} memories classified: ${s.entries} inbox entries (${Object.entries(s.byKind).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}), ${s.drops} to retire, ${s.keeps} stay as memories`);
		console.log(`archivist runs needed for the entries: ${s.archivistRuns}`);
		console.log(`${all.length - rows.length} live memories still unclassified; run again to continue. Review with --show 40, then --apply.`);
	}
} catch (err) {
	console.error(err.message);
	process.exitCode = 1;
} finally {
	db.close();
}
