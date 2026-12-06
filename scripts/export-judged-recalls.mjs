#!/usr/bin/env node
/**
 * Export judged prompt-time recall events as labelled (prompt, memory, helped) jsonl, the
 * input for the eval-corpus refresh (FEAT-20260924220817-24).
 *
 *   node scripts/export-judged-recalls.mjs [--db PATH] [--out FILE]   (default out: judged-recalls.jsonl)
 *
 * helped=0 is a weak negative label (the memory may simply not have been needed).
 * Requires `npx tsc`.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const argOf = (n, d) => { const i = args.indexOf(n); return i === -1 ? d : args[i + 1]; };
const { openDatabase, initializeSchema } = await import(pathToFileURL(join(ROOT, 'dist', 'core/database.js')).href);

const db = openDatabase(argOf('--db', undefined));
initializeSchema(db);
const rows = db.prepare(`SELECT e.prompt, e.memory_id, m.title, m.body, e.helped, e.score, e.rank, m.project, e.ts
	FROM recall_events e JOIN memories m ON m.id = e.memory_id
	WHERE e.helped IS NOT NULL AND e.prompt IS NOT NULL ORDER BY e.ts`).all();
const out = argOf('--out', 'judged-recalls.jsonl');
writeFileSync(out, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
console.log(`wrote ${rows.length} events to ${out}`);
db.close();
