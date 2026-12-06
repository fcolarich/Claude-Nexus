#!/usr/bin/env node
/**
 * Replay shouldSkipRecall over judged prompt-time recall events (needs recall_events.prompt,
 * see backfill-recall-prompts.mjs) and report, per rule, how many helped=1 vs helped=0 events
 * (and distinct prompts) each rule would suppress.
 *
 *   node scripts/measure-recall-gate.mjs --db PATH [--examples 3]
 *
 * Caveats: stored prompts are truncated to ~300 chars, and only prompts that passed the
 * live min_words gate and produced an injection are in the ledger.
 */
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const dist = (p) => import(pathToFileURL(join(ROOT, 'dist', p)).href);
const { openDatabase, initializeSchema } = await dist('core/database.js');
const { shouldSkipRecall, RECALL_GATE_RULES } = await dist('core/recall-gate.js');

const db = openDatabase(argOf('--db', undefined));
initializeSchema(db);
const rows = db.prepare(`SELECT prompt, helped FROM recall_events WHERE source='prompt' AND helped IS NOT NULL AND prompt IS NOT NULL`).all();
const nEx = Number(argOf('--examples', 3));

const tally = () => ({ h1: 0, h0: 0, p1: new Set(), p0: new Set(), ex: [] });
const first = new Map(RECALL_GATE_RULES.map(([n]) => [n, tally()]));
const alone = new Map(RECALL_GATE_RULES.map(([n]) => [n, tally()]));
const all = tally();
let H1 = 0, H0 = 0;
const add = (t, r) => { if (r.helped) { t.h1++; t.p1.add(r.prompt); } else { t.h0++; t.p0.add(r.prompt); } if (t.ex.length < nEx && !t.ex.includes(r.prompt)) t.ex.push(r.prompt); };
for (const r of rows) {
	r.helped ? H1++ : H0++;
	const reason = shouldSkipRecall(r.prompt);
	if (reason) { add(first.get(reason), r); add(all, r); }
	for (const [n, fn] of RECALL_GATE_RULES) if (fn(r.prompt.trim())) add(alone.get(n), r);
}
const pct = (n, d) => (d ? (100 * n / d).toFixed(1) : '0.0') + '%';
console.log(`judged events=${rows.length} helped=${H1} not_helped=${H0} base_help_rate=${pct(H1, rows.length)}`);
const line = (name, t) => console.log(`${name.padEnd(18)} helped=${String(t.h1).padStart(4)} (${pct(t.h1, H1)})  not_helped=${String(t.h0).padStart(4)} (${pct(t.h0, H0)})  distinct_prompts helped=${t.p1.size} not=${t.p0.size}`);
console.log('-- first-match attribution');
for (const [n, t] of first) line(n, t);
line('TOTAL', all);
console.log('-- each rule alone');
for (const [n, t] of alone) line(n, t);
console.log('-- examples (first-match)');
for (const [n, t] of first) for (const e of t.ex) console.log(`  ${n}: ${JSON.stringify(e.slice(0, 100))}`);
db.close();
