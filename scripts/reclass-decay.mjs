#!/usr/bin/env node
/**
 * One-time reclass: live preference/convention memories -> decay_class 'stable'
 * (FEAT-20260924220817-75). Extraction, expansion and distill now force this via
 * decayFor(); this brings the existing corpus in line.
 *
 * DRY RUN BY DEFAULT. --apply snapshots the DB (VACUUM INTO) first, updates the rows,
 * then re-embeds them: the decay class is part of the embedding context header, so
 * their vectors go stale.
 *
 * Usage: node scripts/reclass-decay.mjs [--apply]   (run `npm run build` first)
 */
import { openDatabase } from '../dist/core/database.js';
import { reindexMemories } from '../dist/core/memory-reindex.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const apply = process.argv.includes('--apply');
const db = openDatabase();

const WHERE = `review_status = 'approved' AND superseded_by IS NULL
	AND memory_type IN ('preference', 'convention') AND decay_class != 'stable'`;

const byClass = db.prepare(`SELECT memory_type, decay_class, COUNT(*) AS c FROM memories WHERE ${WHERE} GROUP BY 1, 2 ORDER BY 1, 2`).all();
const total = byClass.reduce((n, r) => n + r.c, 0);
console.log(`Live preference/convention memories not yet stable: ${total}`);
for (const r of byClass) console.log(`  ${r.memory_type.padEnd(11)} ${r.decay_class.padEnd(15)} ${r.c}`);

if (!apply) {
	console.log('\nDRY RUN: nothing written. Re-run with --apply to reclass and re-embed.');
	process.exit(0);
}
if (total === 0) process.exit(0);

const snapshot = join(homedir(), '.claude', 'memories', `nexus.pre-reclass-decay-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
db.prepare(`VACUUM INTO ?`).run(snapshot);
console.log(`Snapshot: ${snapshot}`);

const changed = db.prepare(`UPDATE memories SET decay_class = 'stable', updated_at = datetime('now') WHERE ${WHERE}`).run().changes;
console.log(`Reclassed: ${changed}`);

const stats = await reindexMemories(db, {
	onProgress: (done, n) => { if (done % 50 === 0 || done === n) process.stdout.write(`\rRe-embedding ${done}/${n}`); },
});
console.log(`\nRe-embed: ${JSON.stringify(stats)}`);
db.close();
