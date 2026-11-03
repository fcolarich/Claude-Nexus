#!/usr/bin/env node
/**
 * Write side of the nexus archivist (scheduled task `nexus-archivist`).
 *
 *   node scripts/archivist-apply.mjs --list [--limit N]     print the oldest N pending inbox entries as JSON
 *   node scripts/archivist-apply.mjs <decision-file.json>   apply the agent's decisions
 *
 * The agent only decides; this script takes the run lock, enforces the allowed repos and
 * the git gates, writes through the project's own add-* scripts, commits locally
 * (never pushes), moves entries between lanes and retires the memories behind them.
 * Propose-only mode (capture.archivist_propose_only, default true) records proposals only.
 * Environment: LOCAL_MARKETPLACE (record scripts), UNITY_KNOWLEDGE_ROOT (KB Knowledge folder).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

process.env.NEXUS_NO_CAPTURE = '1';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i === -1 ? dflt : args[i + 1]; };
const dist = (p) => import(pathToFileURL(join(resolve(ROOT, argOf('--dist', 'dist')), p)).href);

const { getNexusConfig } = await dist('core/config.js');
const apply = await dist('capture/archive-apply.js');
const cfg = getNexusConfig().capture;
const inboxRoot = argOf('--inbox', cfg.inbox_dir);

if (args.includes('--list')) {
	const all = apply.listPending(inboxRoot, new Date(), undefined, undefined, cfg.archivist_propose_only);
	const limit = Number(argOf('--limit', 0)) || all.length;
	console.log(JSON.stringify(all.slice(0, limit), null, 1));
	console.error(`${all.length} pending, ${Math.min(limit, all.length)} listed, ${Math.max(0, all.length - limit)} remain after this batch`);
	process.exit(0);
}

const file = args.find((a) => !a.startsWith('--') && a !== argOf('--dist', null) && a !== argOf('--inbox', null));
if (!file) {
	console.error('usage: archivist-apply.mjs --list | <decision-file.json>');
	process.exit(2);
}

const { decisions, errors: rejected } = apply.parseDecisions(JSON.parse(readFileSync(file, 'utf8')));
for (const e of rejected) console.error(`REJECTED (not applied, entry stays pending): ${e}`);
const { openDatabase, initializeSchema } = await dist('core/database.js');
const db = openDatabase();
initializeSchema(db);
const kb = process.env.UNITY_KNOWLEDGE_ROOT ? dirname(resolve(process.env.UNITY_KNOWLEDGE_ROOT)) : undefined;

try {
	const report = await apply.applyDecisions({
		inboxRoot,
		decisions,
		allowedRepos: cfg.archivist_repos,
		writeOnlyRepos: cfg.archivist_write_only_repos,
		kbRepo: kb,
		proposeOnly: cfg.archivist_propose_only,
		writers: apply.defaultWriters(),
		db,
	});
	console.log(JSON.stringify({ ...report, log: undefined }, null, 1));
	for (const l of report.log) console.log(`- ${l}`);
} catch (err) {
	console.error(err.message);
	process.exit(err.name === 'ArchivistBusy' || err instanceof apply.ArchivistBusy ? 3 : 1);
} finally {
	db.close();
}
