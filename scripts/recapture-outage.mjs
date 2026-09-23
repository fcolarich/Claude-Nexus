#!/usr/bin/env node
/**
 * Re-capture sessions whose cursor advanced during the 2026-09 extraction
 * outage (expired `claude` CLI login -> callModel returned '' -> extract
 * returned [] -> reflect() advanced last_reflected_index anyway).
 *
 * Targets are deliberately narrow: a session qualifies only if its cursor
 * moved, it produced ZERO memories, its transcript is still on disk, and it
 * was touched inside the outage window. That combination does not occur in
 * healthy operation.
 *
 * Dry-run by default. --apply resets each cursor to 0 and runs the reflector
 * once per session, sequentially (the per-session lock would reject overlap,
 * and serial runs keep model load predictable).
 *
 *   node scripts/recapture-outage.mjs                 # report only
 *   node scripts/recapture-outage.mjs --apply         # re-capture all
 *   node scripts/recapture-outage.mjs --apply --retry-failed   # sessions whose last run errored
 *   node scripts/recapture-outage.mjs --apply --limit 10
 *   node scripts/recapture-outage.mjs --since 2026-09-08
 */

import { spawn } from 'node:child_process';
import { statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import Database from 'better-sqlite3';

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(here, '..', 'dist', 'capture', 'runner.js');
const DB_PATH = join(homedir(), '.claude', 'memories', 'nexus.db');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const limitArg = args.indexOf('--limit');
const limit = limitArg >= 0 ? Number(args[limitArg + 1]) : Infinity;
const sinceArg = args.indexOf('--since');
const since = Date.parse(sinceArg >= 0 ? args[sinceArg + 1] : '2026-09-08');
// A failed run holds the cursor at 0, which the default selection skips.
const retryFailed = args.includes('--retry-failed');

if (!existsSync(RUNNER)) {
  console.error(`[recapture] runner not found at ${RUNNER} — run npm run build first`);
  process.exit(1);
}

const db = new Database(DB_PATH);

const candidates = db.prepare(`
  SELECT s.session_id, s.project, s.cwd, s.jsonl_path, s.last_reflected_index
  FROM sessions s
  WHERE ${retryFailed ? 's.last_reflect_error IS NOT NULL' : 's.last_reflected_index > 0'}
    AND (SELECT COUNT(*) FROM memories m WHERE m.source_session_id = s.session_id) = 0
  ORDER BY s.last_reflected_index DESC
`).all().filter((r) => {
  try {
    return existsSync(r.jsonl_path) && statSync(r.jsonl_path).mtimeMs >= since;
  } catch {
    return false;
  }
});

const targets = candidates.slice(0, limit);
const totalLines = targets.reduce((n, r) => n + r.last_reflected_index, 0);

console.log(`[recapture] ${candidates.length} affected session(s) since ${new Date(since).toISOString().slice(0, 10)}`);
console.log(`[recapture] processing ${targets.length}, ~${totalLines} skipped transcript lines`);

if (!apply) {
  console.log('[recapture] dry run — pass --apply to reset cursors and re-extract');
  db.close();
  process.exit(0);
}

const resetCursor = db.prepare(
  `UPDATE sessions SET last_reflected_index = 0, last_reflect_error = NULL, reflecting_until = NULL WHERE session_id = ?`
);

function runReflector(row) {
  return new Promise((resolve) => {
    // SessionEnd forces past the new-lines throttle: these sessions are over,
    // so there is no later firing to wait for.
    const child = spawn(process.execPath, [RUNNER, row.session_id, row.jsonl_path, row.cwd ?? '', 'SessionEnd'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('exit', (code) => resolve(code ?? 0));
    child.on('error', () => resolve(1));
  });
}

let done = 0;
let failed = 0;
for (const row of targets) {
  resetCursor.run(row.session_id);
  const code = await runReflector(row);
  if (code !== 0) failed++;
  done++;
  const after = db.prepare(
    `SELECT COUNT(*) AS c FROM memories WHERE source_session_id = ?`
  ).get(row.session_id).c;
  console.log(`[recapture] ${done}/${targets.length} ${row.session_id.slice(0, 8)} project=${row.project ?? '-'} memories=${after}`);
}

const recovered = db.prepare(`
  SELECT COUNT(*) AS c FROM memories
  WHERE source_session_id IN (${targets.map(() => '?').join(',') || "''"})
`).get(...targets.map((r) => r.session_id)).c;

console.log(`[recapture] done — ${done} session(s), ${failed} runner failure(s), ${recovered} memories recovered`);
db.close();
