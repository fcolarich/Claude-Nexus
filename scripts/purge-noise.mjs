#!/usr/bin/env node
/**
 * Shrink the corpus by removing material Nexus should never have stored, in
 * three groups that are reviewed and applied INDEPENDENTLY. Sibling of
 * purge-origin.mjs, which classifies by transcript origin; this one works on
 * what the rows actually are.
 *
 *   books   live memories whose source session ran in a book/vault directory
 *           (exclude.cwd_patterns). Location alone is NOT grounds for deletion:
 *           reading a programming book yields real engineering conventions
 *           ("prefer Task<T> over ValueTask<T>") alongside prose notes. Each
 *           candidate is classified by content, in batches, by one sequential
 *           model pass — a stable system prompt across calls keeps the prompt
 *           cache warm and costs ~1 call per BATCH_SIZE memories.
 *
 *   docs    atoms with source_type='project_doc': every markdown file under
 *           every cwd ever seen, including things like GitHub Desktop's app
 *           resources. uber-db indexes real projects already, so this is
 *           storage, embedding and KNN cost spent duplicating another tool.
 *
 *   rescope NOT a delete. Live global memories whose type the capture clamp no
 *           longer allows as global (only preference/correction/tool_quirk
 *           are), moved back to the project they came from. Globals with no
 *           resolvable project are left alone and reported — deleting those
 *           needs a content judgement this script does not make.
 *
 * FAILS CLOSED: anything that cannot be classified with certainty is reported
 * and KEPT. DRY RUN BY DEFAULT; --apply takes a VACUUM INTO snapshot first and
 * prints its path, which is the rollback.
 *
 *   node scripts/purge-noise.mjs                        # report all groups
 *   node scripts/purge-noise.mjs --group books          # report one group
 *   node scripts/purge-noise.mjs --group books --apply
 *   node scripts/purge-noise.mjs --group books --sample 20
 */

// openDatabase, not raw better-sqlite3: deleting a memory fires the
// memories_vec triggers, which need the sqlite-vec extension loaded.
import { openDatabase } from '../dist/core/database.js';
import { getNexusConfig } from '../dist/core/config.js';
import { resolveProjectSlug } from '../dist/core/project-root.js';
import { callModel, parseJsonLoose } from '../dist/core/llm.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const groupIdx = args.indexOf('--group');
const group = groupIdx === -1 ? 'all' : args[groupIdx + 1];
const sampleIdx = args.indexOf('--sample');
const sampleSize = sampleIdx === -1 ? 8 : Number(args[sampleIdx + 1]);

const GROUPS = ['books', 'docs', 'rescope'];
if (group !== 'all' && !GROUPS.includes(group)) {
  console.error(`[purge-noise] unknown group '${group}' — expected one of ${GROUPS.join(', ')} or all`);
  process.exit(1);
}

/** Types still allowed to be global — mirrors GLOBAL_ELIGIBLE_TYPES in reflector.ts. */
const GLOBAL_OK = new Set(['preference', 'correction', 'tool_quirk']);

/** Memories per classification call. One call per batch, run sequentially. */
const BATCH_SIZE = 20;
const BODY_CHARS = 400;

/**
 * Constant across every batch so the prompt cache stays warm — the whole
 * reason this runs as one sequential pass instead of parallel workers.
 */
const CLASSIFY_SYSTEM = [
  'You are pruning a software engineer\'s memory database. Each item was captured while the user read a book or worked in a notes vault.',
  '',
  'KEEP an item if it states a reusable technical fact: an API or language behaviour, a library or framework pattern, a performance characteristic, a tooling quirk, a concrete engineering convention. Keep it even if it came from a book.',
  '',
  'DELETE an item if it is prose, philosophy, career or business advice, psychology, self-help, a summary of a book\'s narrative or argument, a definition of a non-technical concept, or a note about the reading/extraction process itself.',
  '',
  'Respond with strict JSON only: an array of {"id": string, "verdict": "keep" | "delete"}, exactly one entry per item given, no other text.',
].join('\n');

async function classifyBatch(items) {
  const user = items
    .map((m) => `id: ${m.id}\ntype: ${m.memory_type}\ntitle: ${m.title}\nbody: ${(m.body ?? '').slice(0, BODY_CHARS)}`)
    .join('\n---\n');

  const parsed = parseJsonLoose(await callModel(CLASSIFY_SYSTEM, user));
  const verdicts = new Map();
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (entry && typeof entry.id === 'string' && (entry.verdict === 'keep' || entry.verdict === 'delete')) {
        verdicts.set(entry.id, entry.verdict);
      }
    }
  }
  return verdicts;
}

/**
 * Sequential batched pass. Fails CLOSED per item: anything the model did not
 * rule on — malformed reply, dropped id, failed call — is kept.
 */
async function classifyBooks(rows) {
  const keep = [];
  const remove = [];
  const unjudged = [];

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    let verdicts = new Map();
    try {
      verdicts = await classifyBatch(batch);
    } catch (err) {
      console.warn(`[books] batch ${i / BATCH_SIZE + 1} failed, keeping all: ${err?.message ?? err}`);
    }
    for (const m of batch) {
      const v = verdicts.get(m.id);
      if (v === 'delete') remove.push(m);
      else if (v === 'keep') keep.push(m);
      else unjudged.push(m);
    }
    console.log(`[books] classified ${Math.min(i + BATCH_SIZE, rows.length)}/${rows.length} — keep ${keep.length}, delete ${remove.length}, unjudged ${unjudged.length}`);
  }
  return { keep, remove, unjudged };
}

const db = openDatabase();
const patterns = (getNexusConfig().exclude.cwd_patterns ?? []).map((p) => p.toLowerCase());

const report = { generatedAt: new Date().toISOString(), apply, groups: {} };
const show = (rows) => rows.slice(0, sampleSize).forEach((r) =>
  console.log(`    - [${r.memory_type ?? r.atom_type}] ${(r.title ?? '').slice(0, 88)}`));

// ── books ────────────────────────────────────────────────────────────
// A memory qualifies only if its session's cwd is KNOWN and matches. A NULL
// cwd is not a match: path.resolve('')-style empty-string fallbacks are how a
// purge script deletes the wrong rows.
function collectBooks() {
  if (patterns.length === 0) return [];
  const where = patterns.map(() => `lower(s.cwd) LIKE ?`).join(' OR ');
  return db.prepare(`
    SELECT m.id, m.title, m.body, m.memory_type, m.scope, s.cwd
    FROM memories m
    JOIN sessions s ON s.session_id = m.source_session_id
    WHERE m.superseded_by IS NULL AND s.cwd IS NOT NULL AND (${where})
  `).all(...patterns.map((p) => `%${p}%`));
}

// ── docs ─────────────────────────────────────────────────────────────
function collectDocs() {
  return db.prepare(
    `SELECT id, title, atom_type FROM atoms WHERE source_type = 'project_doc'`
  ).all();
}

// ── rescope ──────────────────────────────────────────────────────────
function collectRescope() {
  const globals = db.prepare(`
    SELECT m.id, m.title, m.memory_type, m.project AS mem_project, s.cwd
    FROM memories m
    LEFT JOIN sessions s ON s.session_id = m.source_session_id
    WHERE m.superseded_by IS NULL AND m.scope = 'global'
  `).all();

  const movable = [];
  const unresolved = [];
  for (const row of globals) {
    if (GLOBAL_OK.has(row.memory_type)) continue;
    let project = row.mem_project ?? null;
    if (!project && row.cwd) {
      try { project = resolveProjectSlug(row.cwd) ?? null; } catch { project = null; }
    }
    if (project) movable.push({ ...row, project });
    else unresolved.push(row);
  }
  return { movable, unresolved };
}

function snapshot() {
  const dir = join(homedir(), '.claude', 'memories');
  const path = join(dir, `nexus.pre-purge-noise-${new Date().toISOString().slice(0, 19).replace(/[:T-]/g, '')}.db`);
  db.prepare('VACUUM INTO ?').run(path);
  console.log(`[purge-noise] snapshot: ${path}`);
  return path;
}

const want = (g) => group === 'all' || group === g;
let snapshotTaken = false;
const ensureSnapshot = () => { if (!snapshotTaken) { snapshot(); snapshotTaken = true; } };

if (want('books')) {
  const rows = collectBooks();
  console.log(`\n[books] ${rows.length} live memories from book/vault directories`);
  console.log(`  patterns: ${patterns.join(', ') || '(none configured)'}`);
  console.log(`  classifying by content in ${Math.ceil(rows.length / BATCH_SIZE)} batch(es) of ${BATCH_SIZE}…`);

  const { keep, remove, unjudged } = await classifyBooks(rows);

  console.log(`\n[books] KEEP ${keep.length} (technical):`);
  show(keep);
  console.log(`[books] DELETE ${remove.length} (prose//philosophy/process):`);
  show(remove);
  if (unjudged.length > 0) {
    console.log(`[books] UNJUDGED ${unjudged.length} — kept, the model did not rule on these`);
    show(unjudged);
  }
  report.groups.books = {
    total: rows.length, keep: keep.length, delete: remove.length, unjudged: unjudged.length,
    deleteIds: remove.map((r) => r.id),
    deleteTitles: remove.map((r) => r.title),
  };

  if (apply && remove.length > 0) {
    ensureSnapshot();
    const del = db.prepare(`DELETE FROM memories WHERE id = ?`);
    db.transaction(() => { for (const r of remove) del.run(r.id); })();
    console.log(`[books] deleted ${remove.length}, kept ${keep.length + unjudged.length}`);
  }
}

if (want('docs')) {
  const rows = collectDocs();
  console.log(`\n[docs] ${rows.length} project_doc atoms (uber-db already indexes these repos)`);
  show(rows);
  report.groups.docs = { count: rows.length };

  if (apply && rows.length > 0) {
    ensureSnapshot();
    db.transaction(() => {
      db.prepare(`DELETE FROM atoms WHERE source_type = 'project_doc'`).run();
    })();
    console.log(`[docs] deleted ${rows.length} — run VACUUM to reclaim the file space`);
  }
}

if (want('rescope')) {
  const { movable, unresolved } = collectRescope();
  console.log(`\n[rescope] ${movable.length} global memories move back to their project`);
  show(movable);
  console.log(`[rescope] ${unresolved.length} global memories have no resolvable project — KEPT, review by hand`);
  show(unresolved);
  report.groups.rescope = {
    movable: movable.length,
    unresolved: unresolved.length,
    unresolvedIds: unresolved.map((r) => r.id),
  };

  if (apply && movable.length > 0) {
    ensureSnapshot();
    const upd = db.prepare(`UPDATE memories SET scope = 'project', project = ?, updated_at = datetime('now') WHERE id = ?`);
    db.transaction(() => { for (const r of movable) upd.run(r.project, r.id); })();
    console.log(`[rescope] re-scoped ${movable.length}`);
    console.log('[rescope] run `nexus reindex` afterwards: scope/project feed the embedding context header');
  }
}

try {
  mkdirSync('.flow', { recursive: true });
  writeFileSync('.flow/purge-noise-report.json', JSON.stringify(report, null, 2));
  console.log('\n[purge-noise] report: .flow/purge-noise-report.json');
} catch { /* reporting is best-effort */ }

if (!apply) console.log('[purge-noise] dry run — pass --apply (with --group) to write');
db.close();
