/**
 * Retire dead-weight memories (never helped, never recalled, stale unreviewed)
 * via retireMemory, so every retirement is restorable from memories_retired.
 *
 * DRY RUN BY DEFAULT. Pass --apply to write; a VACUUM INTO snapshot is taken
 * first and its path printed, which is the rollback.
 *
 * Usage: node scripts/retire-dead-weight.mjs [--apply]
 */

import { openDatabase } from '../dist/core/database.js';
import { findDeadWeight, retireDeadWeight } from '../dist/core/governance.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const apply = process.argv.slice(2).includes('--apply');
const db = openDatabase();

const found = findDeadWeight(db);
for (const reason of ['never_helped', 'unreviewed']) {
	const rows = found.filter((r) => r.reason === reason);
	console.log(`\n${reason}: ${rows.length}`);
	for (const r of rows.slice(0, 20)) console.log(`  ${r.id}  ${r.title}`);
	if (rows.length > 20) console.log(`  ... ${rows.length - 20} more`);
}

if (!apply) {
	console.log('\ndry run, nothing changed. Pass --apply to retire.');
	process.exit(0);
}

// VACUUM INTO rather than a file copy: WAL means recent commits may not be in
// the .db file yet, so copying it would snapshot a stale database.
const snapshot = join(homedir(), '.claude', 'memories', `nexus.pre-dead-weight-${Date.now()}.db`);
db.exec(`VACUUM INTO '${snapshot.replace(/\\/g, '/').replace(/'/g, "''")}'`);
console.log(`\nsnapshot: ${snapshot}`);

const res = retireDeadWeight(db);
console.log(`retired ${res.ids.length}: ${res.neverHelped} never_helped, ${res.unreviewed} unreviewed`);
