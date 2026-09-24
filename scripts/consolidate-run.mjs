/**
 * Run one consolidateMemories pass (embed backfill, prune rejected, merge
 * near-duplicates through the claim-level gate, govern by help-rate) against
 * the current dist/ build.
 *
 * Exists for the same reason as distill-sweep.mjs: the shared daemon pins
 * whatever build it started with, and a consolidate routed through it blocks
 * every later daemon call on consolidateChain until it finishes.
 *
 * Usage: node scripts/consolidate-run.mjs
 */

import { openDatabase, initializeSchema } from '../dist/core/database.js';
import { consolidateMemories } from '../dist/core/consolidate.js';

const db = openDatabase();
initializeSchema(db);
const stamp = () => new Date().toISOString().slice(11, 19);
const live = () => db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NULL`).get().n;

const before = live();
const t0 = Date.now();
console.log(`[${stamp()}] consolidate: ${before} live memories`);
const r = await consolidateMemories(db);
console.log(
	`[${stamp()}] consolidate done in ${Math.round((Date.now() - t0) / 1000)}s: ` +
	`embedded=${r.embedded} merged=${r.merged} pruned=${r.pruned} demoted=${r.demoted} ` +
	`reinforced=${r.reinforced} contradictions=${r.contradictionsFlagged}/${r.contradictionPairsChecked} ` +
	`live ${before} -> ${live()}`
);
db.close();
