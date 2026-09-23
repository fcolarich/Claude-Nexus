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
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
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
const BATCH_SIZE = 40;
const BODY_CHARS = 400;

/**
 * Constant across every batch so the prompt cache stays warm — the whole
 * reason this runs as one sequential pass instead of parallel workers.
 */
const CLASSIFY_SYSTEM = [
  'You are pruning a software engineer\'s memory database. Most items record their software work; some were captured while they read books or worked in a notes vault, and those are the noise being removed.',
  '',
  'Anything about the user\'s own projects, code, tools, workflows, infrastructure or working preferences is KEEP.',
  '',
  'KEEP an item if it states a reusable technical fact: an API or language behaviour, a library or framework pattern, a performance characteristic, a tooling quirk, a concrete engineering convention. Keep it even if it came from a book.',
  '',
  'DELETE an item if it is prose, philosophy, career or business advice, psychology, self-help, a summary of a book\'s narrative or argument, a definition of a non-technical concept, or a note about the reading/extraction process itself.',
  '',
  'Respond with strict JSON only: an array of {"id": string, "verdict": "keep" | "delete"}, exactly one entry per item given, no other text.',
].join('\n');

/**
 * Second opinion on the first pass's deletes only. The first pass alone
 * flagged ~8% engineering items (agent design, tool references, project
 * indexes) as prose; a delete now needs both passes to agree.
 */
const CONFIRM_SYSTEM = [
  'Each item below was flagged for deletion from a software engineer\'s memory database as non-technical book or notes content. Your job is to catch wrong flags.',
  '',
  'Answer "keep" if the item says ANYTHING concrete about software, code, AI agents or LLMs, tools, repositories, data formats, build or test practice, or the user\'s own projects and workflows — even if it is phrased as general advice.',
  '',
  'Answer "delete" only if the item is purely about business, marketing, careers, psychology, leadership, creativity, philosophy, law, or the narrative of a book.',
  '',
  'Respond with strict JSON only: an array of {"id": string, "verdict": "keep" | "delete"}, exactly one entry per item given, no other text.',
].join('\n');

/**
 * Third pass for items the confirm pass rescued. CONFIRM_SYSTEM's "the user's
 * own workflows" also kept the book/encyclopedia extraction pipeline's notes,
 * which are exactly what this purge targets — so name them.
 */
const RESCUE_SYSTEM = [
  'Each item below is from a software engineer\'s memory database. They are removing everything that came from reading books, including their book/encyclopedia extraction pipeline.',
  '',
  'Answer "delete" if the item is (a) about extracting books into encyclopedia entries — entry formats, substance thresholds, categories, grading, fabrication checks, which chapters yielded entries — or (b) the content of a book: business, management, project-management theory, psychology, careers, ethics, policy, law.',
  '',
  'Answer "keep" if it is about software engineering, testing, debugging, git, AI agents or tools, memory systems, game or Unity development, or research on developer tools — even when phrased as general advice. Also keep MEMORY/Memory Index files.',
  '',
  'Respond with strict JSON only: an array of {"id": string, "verdict": "keep" | "delete"}, exactly one entry per item given, no other text.',
].join('\n');

async function classifyBatch(items, system = CLASSIFY_SYSTEM) {
  const user = items
    .map((m) => `id: ${m.id}\ntype: ${m.memory_type}\ntitle: ${m.title}\nbody: ${(m.body ?? '').slice(0, BODY_CHARS)}`)
    .join('\n---\n');

  const parsed = parseJsonLoose(await callModel(system, user));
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
async function classifyBooks(rows, { firstPass = true, confirmSystem = CONFIRM_SYSTEM } = {}) {
  const keep = [];
  const remove = firstPass ? [] : [...rows];
  const unjudged = [];

  for (let i = 0; firstPass && i < rows.length; i += BATCH_SIZE) {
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

  const confirmed = [];
  for (let i = 0; i < remove.length; i += BATCH_SIZE) {
    const batch = remove.slice(i, i + BATCH_SIZE);
    let verdicts = new Map();
    try {
      verdicts = await classifyBatch(batch, confirmSystem);
    } catch (err) {
      console.warn(`[books] confirm batch ${i / BATCH_SIZE + 1} failed, keeping all: ${err?.message ?? err}`);
    }
    for (const m of batch) {
      const v = verdicts.get(m.id);
      if (v === 'delete') confirmed.push(m);
      else if (v === 'keep') keep.push(m);
      else unjudged.push(m);
    }
    console.log(`[books] confirmed ${Math.min(i + BATCH_SIZE, remove.length)}/${remove.length} — delete ${confirmed.length}`);
  }
  return { keep, remove: confirmed, unjudged };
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
  // --all: book prose also arrived from non-book cwds and cwd-less sessions,
  // so the path filter alone misses it. Content classification decides.
  if (args.includes('--all')) {
    return db.prepare(`
      SELECT m.id, m.title, m.body, m.memory_type, m.scope, s.cwd
      FROM memories m LEFT JOIN sessions s ON s.session_id = m.source_session_id
      WHERE m.superseded_by IS NULL
    `).all();
  }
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
// --snapshot <path>: reuse a rollback point taken by an earlier, rolled-back run
// instead of writing another full copy — matters when the disk is the problem.
const reuseIdx = args.indexOf('--snapshot');
if (reuseIdx !== -1) {
  const reused = args[reuseIdx + 1];
  if (!reused || !existsSync(reused)) {
    console.error(`[purge-noise] --snapshot ${reused ?? ''} does not exist`);
    process.exit(1);
  }
  console.log(`[purge-noise] reusing snapshot: ${reused}`);
  snapshotTaken = true;
}
const ensureSnapshot = () => { if (!snapshotTaken) { snapshot(); snapshotTaken = true; } };

if (want('books')) {
  const rows = collectBooks();
  console.log(`\n[books] ${rows.length} live memories from book/vault directories`);
  console.log(`  patterns: ${patterns.join(', ') || '(none configured)'}`);
  console.log(`  classifying by content in ${Math.ceil(rows.length / BATCH_SIZE)} batch(es) of ${BATCH_SIZE}…`);

  // --from-report: apply the verdicts a reviewed dry run already paid for,
  // restricted to rows that are still live candidates.
  let verdicts;
  if (args.includes('--from-report')) {
    const ids = new Set(JSON.parse(readFileSync('.flow/purge-noise-report.json', 'utf8')).groups?.books?.deleteIds ?? []);
    const remove = rows.filter((r) => ids.has(r.id));
    verdicts = { keep: rows.filter((r) => !ids.has(r.id)), remove, unjudged: [] };
    console.log(`  using reviewed report: ${ids.size} delete verdicts, ${remove.length} still live`);
  } else if (args.includes('--rescued')) {
    // First-pass deletes the confirm pass overturned (saved reports from those runs).
    const read = (f) => JSON.parse(readFileSync(f, 'utf8')).groups.books.deleteIds;
    const confirmed = new Set(read('.flow/purge-books-confirmed.json'));
    const ids = new Set(read('.flow/purge-books-firstpass.json').filter((id) => !confirmed.has(id)));
    const flagged = rows.filter((r) => ids.has(r.id));
    console.log(`  rescue pass: ${flagged.length} items the confirm pass kept`);
    verdicts = await classifyBooks(flagged, { firstPass: false, confirmSystem: RESCUE_SYSTEM });
  } else if (args.includes('--confirm-report')) {
    // Re-judge only a previous dry run's first-pass deletes.
    const ids = new Set(JSON.parse(readFileSync('.flow/purge-noise-report.json', 'utf8')).groups?.books?.deleteIds ?? []);
    const flagged = rows.filter((r) => ids.has(r.id));
    console.log(`  confirm pass only: ${flagged.length} flagged by the earlier first pass`);
    verdicts = await classifyBooks(flagged, { firstPass: false });
  } else {
    verdicts = await classifyBooks(rows);
  }
  const { keep, remove, unjudged } = verdicts;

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
    // Row-at-a-time triggers are the wrong tool for 86k rows: atoms_ad issues
    // one FTS 'delete' each, and atoms_vec_ad errors outright on atoms that
    // were never embedded. Drop both, bulk-delete, rebuild the external-content
    // FTS index from the survivors, and restore the triggers from their own SQL.
    const triggers = db.prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('atoms_ad', 'atoms_vec_ad')`
    ).all();
    // FK cascade is per parent row, and diagnostics.atom_id has no index: 86k
    // full scans of a 100k-row table. Delete the children set-based instead.
    // foreign_keys can only change outside a transaction.
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      const docIds = `SELECT id FROM atoms WHERE source_type = 'project_doc'`;
      db.prepare(`DELETE FROM diagnostics WHERE atom_id IN (${docIds})`).run();
      db.prepare(`DELETE FROM atom_links WHERE source_id IN (${docIds}) OR target_id IN (${docIds})`).run();
      for (const t of triggers) db.exec(`DROP TRIGGER ${t.name}`);
      const vecIds = db.prepare(
        `SELECT a.rowid AS id FROM atoms a JOIN atoms_vec_rowids v ON v.rowid = a.rowid WHERE a.source_type = 'project_doc'`
      ).all();
      const delVec = db.prepare(`DELETE FROM atoms_vec WHERE rowid = ?`);
      for (const { id } of vecIds) delVec.run(id);
      db.prepare(`DELETE FROM atoms WHERE source_type = 'project_doc'`).run();
      db.exec(`INSERT INTO atoms_fts(atoms_fts) VALUES ('rebuild')`);
      for (const t of triggers) db.exec(t.sql);
    })();
    db.pragma('foreign_keys = ON');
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
