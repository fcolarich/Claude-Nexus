/**
 * Retire live memories that are environment dumps (see isEnvironmentDump in
 * src/capture/reflector.ts): an email address or a "session context/summary" title.
 * Retired through retireMemory, so each is restorable.
 *
 * DRY RUN BY DEFAULT. --apply takes a VACUUM INTO snapshot first and prints its path.
 *
 * Usage: node scripts/purge-env-dumps.mjs [--apply]
 */

import { openDatabase } from '../dist/core/database.js';
import { isEnvironmentDump } from '../dist/capture/reflector.js';
import { retireMemory } from '../dist/core/retire.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const apply = process.argv.includes('--apply');
const db = openDatabase();

const rows = db.prepare(`SELECT id, title, body FROM memories WHERE superseded_by IS NULL`).all();
const doomed = rows.filter((r) => isEnvironmentDump(r));

for (const r of doomed) console.log(`${r.id}  ${r.title}`);
console.log(`\n${doomed.length} of ${rows.length} live memories are environment dumps`);

if (!apply) {
	console.log('dry run; pass --apply to retire them');
	process.exit(0);
}

// VACUUM INTO, not a file copy: WAL means the .db file alone may be stale.
const snapshot = join(homedir(), '.claude', 'memories', `nexus.pre-env-purge-${Date.now()}.db`);
db.exec(`VACUUM INTO '${snapshot.replace(/\\/g, '/').replace(/'/g, "''")}'`);
console.log(`snapshot: ${snapshot}`);

let retired = 0;
for (const r of doomed) retired += retireMemory(db, r.id, 'env-dump', 'environment dump').retired.length;
console.log(`retired ${retired}`);
