#!/usr/bin/env node
/**
 * One-off repair: live memories carrying a claims_extracted_at marker but zero
 * claims. Older code stamped the marker before (or regardless of) the model
 * answer, so failed extractions looked "done" forever.
 *
 * Each such memory is decomposed again through settleMemoryClaims:
 *   claimed  gets its claims.
 *   removed  the model answered but the memory cannot be decomposed; it is marked
 *            review_status='rejected' and consolidate prunes it (--delete removes it now).
 *   retry    no answer from the backend; marker stays cleared, the memory stays live.
 *
 * DRY RUN BY DEFAULT (lists the targets, makes no model call). --apply takes a
 * VACUUM INTO snapshot first and prints its path, which is the rollback.
 *
 * --ids FILE settles exactly the memory ids listed in FILE (one per line, any live memory with no claims)
 * instead of the marker-without-claims set; use it to re-run memories restored from a snapshot.
 *
 * Usage: node scripts/settle-claimless.mjs [--apply] [--delete] [--limit N] [--ids FILE]
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../dist/core/database.js';
import { settleMemoryClaims } from '../dist/capture/claim-extract.js';
import { deleteMemory } from '../dist/core/memories.js';
import { callModel } from '../dist/core/llm.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const hardDelete = args.includes('--delete');
const limitIdx = args.indexOf('--limit');
const limit = limitIdx === -1 ? Infinity : Number(args[limitIdx + 1]);
const RETRY_ABORT = 5;

const db = openDatabase();
const idsIdx = args.indexOf('--ids');
const ids = idsIdx === -1 ? null : readFileSync(args[idsIdx + 1], 'utf8').split(/\s+/).filter(Boolean);
const targets = db.prepare(`
	SELECT id, title, body, memory_type, confidence FROM memories m
	WHERE superseded_by IS NULL AND review_status != 'rejected'
	  AND ${ids ? `id IN (${ids.map(() => '?').join(',')})` : 'claims_extracted_at IS NOT NULL'}
	  AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.memory_id = m.id)
	ORDER BY created_at ASC
`).all(...(ids ?? [])).slice(0, limit);

console.log(ids ? `${targets.length} of ${ids.length} listed memories are live with zero claims.` : `${targets.length} live memories are marked decomposed but have zero claims.`);
if (!apply) {
	for (const t of targets.slice(0, 15)) console.log(`  ${t.id}  (${t.memory_type}) ${t.title.slice(0, 80)}`);
	console.log('\nDRY RUN: nothing written. Re-run with --apply.');
	process.exit(0);
}

const snapshot = join(homedir(), '.claude', 'memories', `nexus.pre-settle-claimless-${Date.now()}.db`);
db.exec(`VACUUM INTO '${snapshot.replace(/\\/g, '/').replace(/'/g, "''")}'`);
console.log(`snapshot: ${snapshot}`);

const tally = { claimed: 0, removed: 0, retry: 0 };
let consecutiveRetry = 0;
for (const [i, m] of targets.entries()) {
	let outcome = await settleMemoryClaims(db, m, callModel);
	if (outcome === 'retry') outcome = await settleMemoryClaims(db, m, callModel);
	tally[outcome]++;
	if (outcome === 'removed' && hardDelete) deleteMemory(db, m.id);
	consecutiveRetry = outcome === 'retry' ? consecutiveRetry + 1 : 0;
	console.log(`[${i + 1}/${targets.length}] ${outcome}  ${m.id}  ${m.title.slice(0, 70)}`);
	if (consecutiveRetry >= RETRY_ABORT) {
		console.log('backend is not answering; stopping. The rest are untouched and can be re-run.');
		break;
	}
}
console.log(`\nclaimed ${tally.claimed}, removed ${tally.removed}${hardDelete ? ' (deleted)' : ' (rejected, consolidate prunes)'}, retry ${tally.retry}`);
