import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import * as sqliteVec from 'sqlite-vec';

const NEXUS_DIR = join(homedir(), '.claude', 'memories');
const DB_PATH = join(NEXUS_DIR, 'nexus.db');

export function getDbPath(): string {
  return DB_PATH;
}

export function openDatabase(dbPath?: string): Database.Database {
  const path = dbPath ?? DB_PATH;
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const db = new Database(path);

  // WAL mode for concurrent reads (dashboard + MCP server)
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 30000');

  // Load sqlite-vec extension for vector search (non-fatal if unavailable)
  try {
    sqliteVec.load(db);
  } catch (err) {
    console.warn('[claude-nexus] sqlite-vec failed to load — vector search disabled:', (err as Error).message);
  }

  return db;
}

// ── Migration framework ──────────────────────────────────────────────
//
// Every schema change is a numbered migration. `schema_version` records which
// have run, keyed by NAME (not version number) — a migration inserted in the
// middle of MIGRATIONS shifts every later version number, but a DB that already
// recorded those later numbers under their old names must still pick up the
// newly-inserted one. Migrations must be idempotent (IF NOT EXISTS / guarded
// ALTER) so a partial failure followed by a retry is safe — the row is only
// recorded on success.

interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline-v1-schema', up: migrateBaseline },
  { version: 2, name: 'memories-tables', up: migrateMemories },
  { version: 3, name: 'session-reflection-cursor', up: migrateReflectionCursor },
  { version: 4, name: 'import-legacy-memory-atoms', up: migrateImportLegacyMemories },
  { version: 5, name: 'session-messages-fts', up: migrateSessionMessagesFts },
  { version: 6, name: 'corpus-expansion', up: migrateCorpusExpansion },
  { version: 7, name: 'remove-task-support', up: migrateRemoveTaskSupport },
  { version: 8, name: 'project-aliases', up: migrateProjectAliases },
  { version: 9, name: 'promotion-classification', up: migratePromotionClassification },
  { version: 10, name: 'vcc-shrunk-at', up: migrateVccShrunkAt },
  { version: 11, name: 'distill-cursor', up: migrateDistillCursor },
  { version: 12, name: 'vcc-shrunk-path', up: migrateVccShrunkPath },
  { version: 13, name: 'session-search-log', up: migrateSessionSearchLog },
  { version: 14, name: 'memory-identifiers', up: migrateMemoryIdentifiers },
  { version: 15, name: 'claims-table', up: migrateClaimsTable },
  { version: 16, name: 'claims-vec-dedup-only', up: migrateClaimsVec },
  { version: 17, name: 'claims-extraction-cursor', up: migrateClaimsExtractionCursor },
  { version: 18, name: 'embed-input-hash', up: migrateEmbedInputHash },
  { version: 19, name: 'memories-fts-context', up: migrateMemoriesFtsContext },
  { version: 20, name: 'session-reflect-status', up: migrateSessionReflectStatus },
  { version: 21, name: 'recall-events', up: migrateRecallEvents },
  { version: 22, name: 'purge-superseded-vectors', up: migratePurgeSupersededVectors },
  { version: 23, name: 'session-reflect-lock', up: migrateSessionReflectLock },
  { version: 24, name: 'memories-trigram-fts', up: migrateMemoriesTrigramFts },
  { version: 25, name: 'repair-projectless-project-scope', up: migrateRepairProjectlessScope },
  // embedUnindexedMemories re-embedded superseded rows after 22 ran (fixed), so purge again.
  { version: 26, name: 'repurge-superseded-vectors', up: migratePurgeSupersededVectors },
  { version: 27, name: 'memories-retired', up: migrateMemoriesRetired },
  { version: 28, name: 'memory-versions', up: migrateMemoryVersions },
  { version: 29, name: 'memory-stale-after-verbatim', up: migrateStaleAfterVerbatim },
  { version: 30, name: 'session-digest', up: migrateSessionDigest },
  { version: 31, name: 'recall-events-prompt', up: migrateRecallEventsPrompt },
  { version: 32, name: 'records-lane', up: migrateRecordsLane },
  { version: 33, name: 'session-drain-failed-at', up: migrateDrainFailedAt },
];

// ── Migration 33: drain backoff (BUG-20261208035004-24) ──────────────
// When capture-alert.ts's drain last failed to re-capture a session held on an
// account error. The drain backs off such a session instead of paying for its
// whole held window again after every successful extraction.
function migrateDrainFailedAt(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN drain_failed_at TEXT`); } catch {}
}

// ── Migration 32: project records lane (FEAT-065) ─────────────────────
// Mirror of each repo's _documents/{decisions,bugs,features,notes}/*.md, synced
// by core/records.ts, so prompt recall can inject one relevant record. The md
// files stay the source of truth; this is a rebuildable index. recall_events is
// rebuilt only to widen its source CHECK to 'archive' (record injections).

function migrateRecordsLane(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS records (
      id         TEXT NOT NULL,
      project    TEXT NOT NULL,
      kind       TEXT NOT NULL,
      title      TEXT NOT NULL,
      status     TEXT,
      supersedes TEXT,
      body       TEXT NOT NULL,
      file_path  TEXT NOT NULL UNIQUE,
      mtime      REAL NOT NULL,
      eligible   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_records_project ON records(project);
    CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
      title, body, content='records', content_rowid='rowid', tokenize='porter unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
      INSERT INTO records_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
    END;
    CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE OF title, body ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
      INSERT INTO records_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
    END;
  `);

  const ev = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='recall_events'`).get() as { sql: string } | undefined;
  if (!ev || ev.sql.includes(`'archive'`)) return;
  // The supersede trigger names recall_events in its body; drop it first so the
  // rename below is not rejected for referencing a missing table.
  db.exec(`
    DROP TRIGGER IF EXISTS recall_events_follow_supersede;
    CREATE TABLE recall_events_new (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      memory_id  TEXT NOT NULL,
      ts         TEXT NOT NULL DEFAULT (datetime('now')),
      source     TEXT NOT NULL CHECK(source IN ('prompt', 'mcp', 'archive')),
      rank       INTEGER,
      score      REAL,
      helped     INTEGER,
      judged_at  TEXT,
      prompt     TEXT
    );
    INSERT INTO recall_events_new (id, session_id, memory_id, ts, source, rank, score, helped, judged_at, prompt)
      SELECT id, session_id, memory_id, ts, source, rank, score, helped, judged_at, prompt FROM recall_events;
    DROP TABLE recall_events;
    ALTER TABLE recall_events_new RENAME TO recall_events;
    CREATE INDEX IF NOT EXISTS idx_recall_events_memory ON recall_events(memory_id);
    CREATE INDEX IF NOT EXISTS idx_recall_events_pending ON recall_events(session_id, memory_id) WHERE helped IS NULL;
    CREATE INDEX IF NOT EXISTS idx_recall_events_ts ON recall_events(ts);
  `);
  if (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`).get()) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS recall_events_follow_supersede
      AFTER UPDATE OF superseded_by ON memories
      WHEN NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL
      BEGIN
        UPDATE recall_events SET memory_id = NEW.superseded_by WHERE memory_id = OLD.id;
      END;
    `);
  }
}

// ── Migration 31: prompt text on recall_events ─────────────────────────
// Redacted + truncated prompt (see redactPrompt in recall-events.ts) that triggered the
// injection; makes each judged event a labelled (query, memory, helped) example.

function migrateRecallEventsPrompt(db: Database.Database): void {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='recall_events'`).get()) return;
  try { db.exec(`ALTER TABLE recall_events ADD COLUMN prompt TEXT`); } catch {}
}

// ── Migration 30: rolling session digest ─────────────────────────────
// One Haiku paragraph per session, searchable across sessions. digest_index is
// its own transcript cursor (independent of last_reflected_index). The vec table
// is keyed by sessions.rowid. session_messages_fts is dropped: it was rebuilt
// only at web-server start and covered 1,465 of 25k sessions.

function migrateSessionDigest(db: Database.Database): void {
  if (db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'`).get()) {
    for (const col of ['digest TEXT', 'digest_index INTEGER NOT NULL DEFAULT 0', 'digest_at TEXT']) {
      try { db.exec(`ALTER TABLE sessions ADD COLUMN ${col}`); } catch {}
    }
  }
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_digest_fts USING fts5(
      session_id UNINDEXED, project UNINDEXED, digest,
      tokenize='porter unicode61'
    );
    DROP TABLE IF EXISTS session_messages_fts;
  `);
  try { db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS session_digest_vec USING vec0(embedding float[1024])`); } catch {}
}

// ── Migration 29: stale_after expiry + verbatim user corrections ──────
// stale_after: absolute ISO end date for a time-bound fact (NULL = never).
// verbatim / from_correction: the user's own words and a flag that keeps them through merges.

function migrateStaleAfterVerbatim(db: Database.Database): void {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`).get()) return;
  for (const col of ['stale_after TEXT', 'verbatim TEXT', 'from_correction INTEGER NOT NULL DEFAULT 0']) {
    try { db.exec(`ALTER TABLE memories ADD COLUMN ${col}`); } catch {}
  }
}

// ── Migration 28: memory version log ─────────────────────────────────
// Append-only. No foreign key on purpose: deleting a memory must not cascade
// into its history. Nothing in the codebase updates or deletes these rows.

function migrateMemoryVersions(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_versions (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id  TEXT NOT NULL,
      old_title  TEXT,
      old_body   TEXT,
      new_title  TEXT,
      new_body   TEXT,
      reason     TEXT NOT NULL,
      actor      TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_versions_memory ON memory_versions(memory_id, created_at);
  `);
}

// ── Migration 27: retired memories ───────────────────────────────────
// A retired memory leaves `memories` (so no recall/search query has to learn a
// new filter) and waits here as a JSON row until its retention ends. unit_id is
// the live row the chain was retired under; chain_order restores parents first.
// routed_at is the backlog sweep's cursor, the same shape as distilled_at.

function migrateMemoriesRetired(db: Database.Database): void {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`).get()) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories_retired (
      id             TEXT PRIMARY KEY,
      unit_id        TEXT NOT NULL,
      chain_order    INTEGER NOT NULL,
      project        TEXT,
      retired_at     TEXT NOT NULL,
      retired_to     TEXT,
      retired_reason TEXT,
      row_json       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_retired_unit ON memories_retired(unit_id);
    CREATE INDEX IF NOT EXISTS idx_memories_retired_at ON memories_retired(retired_at);
  `);
  try { db.exec(`ALTER TABLE memories ADD COLUMN routed_at TEXT`); } catch {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_routed_at ON memories(routed_at)`);
}

// ── Migration 25: project-scoped memories with no project ────────────
// Distill merges of global memories stored the model's scope "project" with
// project NULL, which no recall path can match. All 296 found descend from
// global/shared sources, so they return to global.

function migrateRepairProjectlessScope(db: Database.Database): void {
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`).get()) return;
  db.exec(`UPDATE memories SET scope = 'global' WHERE scope = 'project' AND project IS NULL`);
}

// ── Migration 22: drop vectors of superseded memories ────────────────
// KNN searches memories_vec and filters afterwards, so dead vectors crowd
// live memories out of the top-k: 13,876 of 19,571 vectors belonged to
// superseded rows, and a 30-neighbour search routinely returned 1-2 live
// hits. Purge them once, then keep them out with a trigger.

function migratePurgeSupersededVectors(db: Database.Database): void {
  try {
    db.exec(`
      DELETE FROM memories_vec
      WHERE rowid IN (SELECT rowid FROM memories WHERE superseded_by IS NOT NULL);

      CREATE TRIGGER IF NOT EXISTS memories_vec_drop_superseded
      AFTER UPDATE OF superseded_by ON memories
      WHEN NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL
      BEGIN
        DELETE FROM memories_vec WHERE rowid = OLD.rowid;
      END;
    `);
  } catch { /* memories_vec absent — sqlite-vec not loaded on this machine */ }
}

// ── Migration 23: reflect lock ───────────────────────────────────────
// Lease held by the runner currently reflecting this session. Stop fires
// after every assistant turn, so overlapping runners were paying for the
// same Haiku call twice and racing each other's cursor writes.

function migrateSessionReflectLock(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN reflecting_until TEXT`); } catch {}
}

// ── Migration 24: trigram FTS over live memories ─────────────────────
// Porter tokens can't match inside identifiers ("sanitizeFts5" never hits
// "sanitizeFts5Query"). This substring index is queried only for code-like
// tokens the porter index misses (search.ts trigramFallbackQuery).
// Contentless and live-rows-only: ~10 MB instead of ~70 MB for a full copy.

function migrateMemoriesTrigramFts(db: Database.Database): void {
  // Same skipped-`memories` case as migrateRecallEvents.
  if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`).get()) return;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_tri USING fts5(
      title, body,
      content='', contentless_delete=1,
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS memories_tri_ai AFTER INSERT ON memories
    WHEN NEW.superseded_by IS NULL
    BEGIN
      INSERT INTO memories_tri(rowid, title, body) VALUES (NEW.rowid, NEW.title, NEW.body);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_tri_ad AFTER DELETE ON memories BEGIN
      DELETE FROM memories_tri WHERE rowid = OLD.rowid;
    END;

    CREATE TRIGGER IF NOT EXISTS memories_tri_au AFTER UPDATE OF title, body, superseded_by ON memories BEGIN
      DELETE FROM memories_tri WHERE rowid = OLD.rowid;
      INSERT INTO memories_tri(rowid, title, body)
      SELECT NEW.rowid, NEW.title, NEW.body WHERE NEW.superseded_by IS NULL;
    END;

    DELETE FROM memories_tri;
    INSERT INTO memories_tri(rowid, title, body)
    SELECT rowid, title, body FROM memories WHERE superseded_by IS NULL;
  `);
}

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const appliedNames = new Set(
    (db.prepare(`SELECT name FROM schema_version`).all() as { name: string }[]).map((r) => r.name)
  );
  // ON CONFLICT(version) because a version number can already be taken by a
  // stale row from before a mid-array insert renumbered everything after it —
  // that row's content already ran under its old name, so it's fine to relabel.
  const record = db.prepare(`
    INSERT INTO schema_version (version, name) VALUES (?, ?)
    ON CONFLICT(version) DO UPDATE SET name = excluded.name, applied_at = datetime('now')
  `);

  // BEGIN IMMEDIATE takes SQLite's cross-process write lock, so every caller
  // (web, MCP degraded mode, CLI, scripts) is serialized, not just the daemon's
  // withSchemaLock; the applied check is repeated under the lock because another
  // process may have run the migration while this one waited.
  const isApplied = db.prepare(`SELECT 1 FROM schema_version WHERE name = ?`);
  for (const m of MIGRATIONS) {
    if (appliedNames.has(m.name)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!isApplied.get(m.name)) {
        m.up(db);
        record.run(m.version, m.name);
      }
      db.exec('COMMIT');
    } catch (err) {
      if (db.inTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }
}

// ── Migration 1: baseline v1 schema ──────────────────────────────────
// Builds the v1 schema on a fresh DB; brings a pre-versioning DB current.
// Every statement is idempotent.

function migrateBaseline(db: Database.Database): void {
  db.exec(`
    -- Atoms: file-indexed knowledge artifacts (agents, skills, plans, tasks, notes)
    CREATE TABLE IF NOT EXISTS atoms (
      id            TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      body          TEXT NOT NULL,
      atom_type     TEXT NOT NULL CHECK(atom_type IN (
        'memory', 'agent', 'skill', 'plan', 'feedback', 'reference', 'project_note', 'architecture', 'task'
      )),
      scope         TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global', 'shared', 'project')),
      source_path   TEXT NOT NULL,
      source_type   TEXT NOT NULL CHECK(source_type IN (
        'memory_file', 'agent_def', 'skill_def', 'plan_file', 'nexus_native'
      )),
      project       TEXT,
      tags          TEXT NOT NULL DEFAULT '[]',
      content_hash  TEXT NOT NULL,
      frontmatter   TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
      status        TEXT,
      priority      INTEGER,
      blocks        TEXT,
      blocked_by    TEXT,
      discovered_from TEXT,
      load_at_init  INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS atom_links (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id   TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      target_id   TEXT NOT NULL REFERENCES atoms(id) ON DELETE CASCADE,
      link_type   TEXT NOT NULL CHECK(link_type IN (
        'references', 'extends', 'refines', 'contradicts', 'supports', 'duplicates', 'related'
      )),
      confidence  REAL NOT NULL DEFAULT 1.0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(source_id, target_id, link_type)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      session_id      TEXT PRIMARY KEY,
      project         TEXT NOT NULL,
      git_branch      TEXT,
      slug            TEXT,
      jsonl_path      TEXT NOT NULL,
      started_at      TEXT,
      last_active     TEXT,
      status          TEXT NOT NULL DEFAULT 'dead' CHECK(status IN (
        'active', 'waiting_input', 'processing', 'idle', 'dead'
      )),
      input_tokens    INTEGER DEFAULT 0,
      output_tokens   INTEGER DEFAULT 0,
      estimated_cost  REAL DEFAULT 0.0,
      subagent_count  INTEGER DEFAULT 0,
      summary         TEXT,
      message_count   INTEGER DEFAULT 0,
      title           TEXT,
      custom_title    TEXT
    );

    CREATE TABLE IF NOT EXISTS diagnostics (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      type        TEXT NOT NULL CHECK(type IN ('broken_reference', 'missing_frontmatter', 'duplicate', 'orphan', 'stale')),
      atom_id     TEXT REFERENCES atoms(id) ON DELETE CASCADE,
      source_path TEXT,
      message     TEXT NOT NULL,
      details     TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS atoms_fts USING fts5(
      title, body, tags,
      content='atoms',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS atoms_ai AFTER INSERT ON atoms BEGIN
      INSERT INTO atoms_fts(rowid, title, body, tags)
      VALUES (new.rowid, new.title, new.body, new.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS atoms_ad AFTER DELETE ON atoms BEGIN
      INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS atoms_au AFTER UPDATE ON atoms BEGIN
      INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      INSERT INTO atoms_fts(rowid, title, body, tags)
      VALUES (new.rowid, new.title, new.body, new.tags);
    END;
  `);

  // Vector search table — created separately because vec0 may not be loaded
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS atoms_vec USING vec0(embedding float[1024])`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS atoms_vec_ad AFTER DELETE ON atoms BEGIN
        DELETE FROM atoms_vec WHERE rowid = old.rowid;
      END;
    `);
  } catch (err) {
    console.warn('[claude-nexus] Could not create atoms_vec table — vector search disabled:', (err as Error).message);
  }

  // Bring pre-versioning databases current (all guarded / idempotent)
  try { db.exec(`ALTER TABLE sessions ADD COLUMN title TEXT`); } catch {}
  try { db.exec(`ALTER TABLE sessions ADD COLUMN custom_title TEXT`); } catch {}
  migrateTaskSupport(db);
  migrateCoworkSupport(db);
  migrateLoadAtInit(db);

  // One-time FTS rebuild to clear any stale entries from prior versions.
  // Triggers keep it in sync afterwards, so this no longer runs every startup.
  try { db.exec(`INSERT INTO atoms_fts(atoms_fts) VALUES('rebuild')`); } catch {}

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_atoms_project ON atoms(project);
    CREATE INDEX IF NOT EXISTS idx_atoms_type ON atoms(atom_type);
    CREATE INDEX IF NOT EXISTS idx_atoms_scope ON atoms(scope);
    CREATE INDEX IF NOT EXISTS idx_atoms_source ON atoms(source_path);
    CREATE INDEX IF NOT EXISTS idx_atoms_hash ON atoms(content_hash);
    CREATE INDEX IF NOT EXISTS idx_links_source ON atom_links(source_id);
    CREATE INDEX IF NOT EXISTS idx_links_target ON atom_links(target_id);
    CREATE INDEX IF NOT EXISTS idx_links_type ON atom_links(link_type);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    CREATE INDEX IF NOT EXISTS idx_diagnostics_type ON diagnostics(type);
  `);
}

function migrateTaskSupport(db: Database.Database): void {
  const schemaRow = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='atoms'`
  ).get() as { sql: string } | undefined;

  if (!schemaRow) return;

  if (!schemaRow.sql.includes("'task'")) {
    // Recreate atoms table to add 'task' to the CHECK constraint
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE atoms_new (
          id            TEXT PRIMARY KEY,
          title         TEXT NOT NULL,
          body          TEXT NOT NULL,
          atom_type     TEXT NOT NULL CHECK(atom_type IN (
            'memory', 'agent', 'skill', 'plan', 'feedback', 'reference', 'project_note', 'architecture', 'task'
          )),
          scope         TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global', 'shared', 'project')),
          source_path   TEXT NOT NULL,
          source_type   TEXT NOT NULL CHECK(source_type IN (
            'memory_file', 'agent_def', 'skill_def', 'plan_file', 'nexus_native'
          )),
          project       TEXT,
          tags          TEXT NOT NULL DEFAULT '[]',
          content_hash  TEXT NOT NULL,
          frontmatter   TEXT,
          created_at    TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
          status        TEXT,
          priority      INTEGER,
          blocks        TEXT,
          blocked_by    TEXT,
          discovered_from TEXT
        )`);

        db.exec(`INSERT INTO atoms_new
          (id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at)
          SELECT id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at
          FROM atoms`);

        db.exec(`DROP TRIGGER IF EXISTS atoms_ai`);
        db.exec(`DROP TRIGGER IF EXISTS atoms_ad`);
        db.exec(`DROP TRIGGER IF EXISTS atoms_au`);
        db.exec(`DROP TABLE IF EXISTS atoms_fts`);
        db.exec(`DROP TABLE atoms`);
        db.exec(`ALTER TABLE atoms_new RENAME TO atoms`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  } else {
    try { db.exec(`ALTER TABLE atoms ADD COLUMN status TEXT`); } catch {}
    try { db.exec(`ALTER TABLE atoms ADD COLUMN priority INTEGER`); } catch {}
    try { db.exec(`ALTER TABLE atoms ADD COLUMN blocks TEXT`); } catch {}
    try { db.exec(`ALTER TABLE atoms ADD COLUMN blocked_by TEXT`); } catch {}
    try { db.exec(`ALTER TABLE atoms ADD COLUMN discovered_from TEXT`); } catch {}
  }
}

// ── Migration 7: remove task support ─────────────────────────────────
// Drops the five task columns (status, priority, blocks, blocked_by,
// discovered_from) from atoms, removes 'task' from the atom_type CHECK, and
// purges task rows. Append-only: earlier migrations that added task support are
// left intact; this converges fresh and existing DBs to the task-free shape.
function migrateRemoveTaskSupport(db: Database.Database): void {
  const schemaRow = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='atoms'`
  ).get() as { sql: string } | undefined;

  if (!schemaRow) return;
  // Idempotent: if already task-free, nothing to do.
  if (!schemaRow.sql.includes("'task'") && !schemaRow.sql.includes('blocked_by')) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE atoms_new (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL,
        body          TEXT NOT NULL,
        atom_type     TEXT NOT NULL CHECK(atom_type IN (
          'memory', 'agent', 'skill', 'plan', 'feedback', 'reference', 'project_note', 'architecture'
        )),
        scope         TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global', 'shared', 'project')),
        source_path   TEXT NOT NULL,
        source_type   TEXT NOT NULL CHECK(source_type IN (
          'memory_file', 'agent_def', 'skill_def', 'plan_file', 'nexus_native', 'project_doc'
        )),
        project       TEXT,
        tags          TEXT NOT NULL DEFAULT '[]',
        content_hash  TEXT NOT NULL,
        frontmatter   TEXT,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
        linked_at     TEXT,
        load_at_init  INTEGER NOT NULL DEFAULT 0
      )`);

      // Copy every non-task atom; task rows are purged by exclusion.
      db.exec(`INSERT INTO atoms_new
        (id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at, linked_at, load_at_init)
        SELECT id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at, linked_at, load_at_init
        FROM atoms WHERE atom_type != 'task'`);

      db.exec(`DROP TRIGGER IF EXISTS atoms_ai`);
      db.exec(`DROP TRIGGER IF EXISTS atoms_ad`);
      db.exec(`DROP TRIGGER IF EXISTS atoms_au`);
      db.exec(`DROP TRIGGER IF EXISTS atoms_vec_ad`);
      db.exec(`DROP TABLE IF EXISTS atoms_fts`);
      db.exec(`DROP TABLE atoms`);
      db.exec(`ALTER TABLE atoms_new RENAME TO atoms`);

      // Recreate FTS mirror + sync triggers (dropped with the old table).
      db.exec(`CREATE VIRTUAL TABLE atoms_fts USING fts5(
        title, body, tags,
        content='atoms',
        content_rowid='rowid',
        tokenize='porter unicode61'
      )`);
      db.exec(`CREATE TRIGGER atoms_ai AFTER INSERT ON atoms BEGIN
        INSERT INTO atoms_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END`);
      db.exec(`CREATE TRIGGER atoms_ad AFTER DELETE ON atoms BEGIN
        INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      END`);
      db.exec(`CREATE TRIGGER atoms_au AFTER UPDATE ON atoms BEGIN
        INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
        INSERT INTO atoms_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END`);
      db.exec(`INSERT INTO atoms_fts(atoms_fts) VALUES('rebuild')`);

      // Recreate atom indexes (dropped with the old table).
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_project ON atoms(project)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_type ON atoms(atom_type)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_scope ON atoms(scope)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_source ON atoms(source_path)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_hash ON atoms(content_hash)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_linked ON atoms(linked_at)`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }

  // Recreate the vec-delete trigger and clear stale vectors (rowids changed).
  // Guarded: vec0 may be unavailable.
  try {
    db.exec(`DELETE FROM atoms_vec`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS atoms_vec_ad AFTER DELETE ON atoms BEGIN
      DELETE FROM atoms_vec WHERE rowid = old.rowid;
    END`);
  } catch { /* vector search disabled — embeddings rebuild on next reindex */ }
}

// ── Migration 8: project aliases ─────────────────────────────────────
// Records project slugs that were folded into a canonical slug by the
// git-root project-resolution merge (see src/capture/project-migrate.ts).

function migrateProjectAliases(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_aliases (
      alias_slug     TEXT PRIMARY KEY,
      canonical_slug TEXT NOT NULL,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function migrateSessionSearchLog(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_search_log (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id   TEXT NOT NULL,
      query        TEXT NOT NULL,
      source       TEXT NOT NULL CHECK(source IN ('compacted', 'full', 'none')),
      match_count  INTEGER NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_session_search_log_session ON session_search_log(session_id, created_at DESC);
  `);
}

function migratePromotionClassification(db: Database.Database): void {
  try { db.exec(`ALTER TABLE memories ADD COLUMN promotion_target TEXT NOT NULL DEFAULT 'none' CHECK(promotion_target IN ('none','adr','ddr','best_practice','recipe','note'))`); } catch {}
  try { db.exec(`ALTER TABLE memories ADD COLUMN promoted_to TEXT`); } catch {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_promotion ON memories(promotion_target) WHERE promotion_target != 'none'`);
}

function migrateCoworkSupport(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN is_cowork INTEGER DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE sessions ADD COLUMN workspace_id TEXT`); } catch {}
  try { db.exec(`ALTER TABLE sessions ADD COLUMN participant_id TEXT`); } catch {}
}

function migrateLoadAtInit(db: Database.Database): void {
  try { db.exec(`ALTER TABLE atoms ADD COLUMN load_at_init INTEGER NOT NULL DEFAULT 0`); } catch {}
}

// ── Migration 2: memories tables ─────────────────────────────────────
// The autonomous memory engine's core. Memories are DB-owned (written by the
// Reflector), distinct from `atoms` which mirror on-disk file artifacts.

function migrateMemories(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id                TEXT PRIMARY KEY,
      title             TEXT NOT NULL,
      body              TEXT NOT NULL,
      memory_type       TEXT NOT NULL CHECK(memory_type IN (
        'preference', 'convention', 'failure', 'correction', 'decision',
        'insight', 'tool_quirk', 'reference', 'handoff'
      )),
      scope             TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global', 'shared', 'project')),
      project           TEXT,
      confidence        REAL NOT NULL DEFAULT 0.6,
      decay_class       TEXT NOT NULL DEFAULT 'implementation' CHECK(decay_class IN (
        'stable', 'architecture', 'api_contract', 'implementation'
      )),
      last_verified_at  TEXT NOT NULL DEFAULT (datetime('now')),
      use_count         INTEGER NOT NULL DEFAULT 0,
      help_count        INTEGER NOT NULL DEFAULT 0,
      source_session_id TEXT,
      discovered_from   TEXT,
      superseded_by     TEXT REFERENCES memories(id) ON DELETE SET NULL,
      review_status     TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending', 'approved', 'rejected')),
      tags              TEXT NOT NULL DEFAULT '[]',
      content_hash      TEXT NOT NULL,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
      load_at_init      INTEGER NOT NULL DEFAULT 0
    );

    -- Links spanning memories and atoms. No FK: target may live in either table.
    CREATE TABLE IF NOT EXISTS memory_links (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id   TEXT NOT NULL,
      target_id   TEXT NOT NULL,
      link_type   TEXT NOT NULL CHECK(link_type IN (
        'references', 'extends', 'refines', 'contradicts', 'supports', 'duplicates', 'related'
      )),
      confidence  REAL NOT NULL DEFAULT 1.0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(source_id, target_id, link_type)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      title, body, tags,
      content='memories',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, title, body, tags)
      VALUES (new.rowid, new.title, new.body, new.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, title, body, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.tags);
    END;

    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, title, body, tags)
      VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      INSERT INTO memories_fts(rowid, title, body, tags)
      VALUES (new.rowid, new.title, new.body, new.tags);
    END;

    CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
    CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type);
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
    CREATE INDEX IF NOT EXISTS idx_memories_review ON memories(review_status);
    CREATE INDEX IF NOT EXISTS idx_memories_hash ON memories(content_hash);
    CREATE INDEX IF NOT EXISTS idx_memory_links_source ON memory_links(source_id);
    CREATE INDEX IF NOT EXISTS idx_memory_links_target ON memory_links(target_id);
  `);

  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(embedding float[1024])`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS memories_vec_ad AFTER DELETE ON memories BEGIN
        DELETE FROM memories_vec WHERE rowid = old.rowid;
      END;
    `);
  } catch (err) {
    console.warn('[claude-nexus] Could not create memories_vec table — vector search disabled:', (err as Error).message);
  }
}

// ── Migration 3: session reflection cursor ───────────────────────────
// Tracks how far the Reflector has processed each session's transcript.

function migrateReflectionCursor(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN last_reflected_index INTEGER NOT NULL DEFAULT 0`); } catch {}
}

// ── Migration 10: vcc_shrunk_at ──────────────────────────────────────
// ISO timestamp set when the raw session JSONL was last overwritten with
// vcc_compact output (inline shrink in reflect() or the cold-session backfill
// script). NULL = never shrunk — a safe backfill target.

function migrateVccShrunkAt(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN vcc_shrunk_at TEXT`); } catch {}
}

// ── Migration 11: distill cursor ─────────────────────────────────────
// Timestamp of the last distill run that pulled this memory into its candidate
// pool. NULL = never examined. src/core/distill.ts selects candidates with
// `distilled_at IS NULL` (optionally `OR distilled_at < :since`), so successive
// runs advance through the eligible set instead of re-pulling the same
// top-`limit` window forever. Survives restarts; needs no caller-passed offset.

function migrateDistillCursor(db: Database.Database): void {
  try { db.exec(`ALTER TABLE memories ADD COLUMN distilled_at TEXT`); } catch {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_distilled_at ON memories(distilled_at)`);
}

// ── Migration 12: vcc_shrunk_path ────────────────────────────────────
// Filesystem path to a parallel-compacted copy of the session JSONL. Nothing
// writes it any more (auto-compaction removed); search_session still reads
// the 376 copies already on disk. NULL = no copy.

function migrateVccShrunkPath(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN vcc_shrunk_path TEXT`); } catch {}
}

// ── Migration 20: reflect status ─────────────────────────────────────
// last_reflect_ok_at: when extraction last SUCCEEDED for this session (an
// empty-but-valid result counts). last_reflect_error: the message from the
// most recent failure, cleared on the next success. Together they make a
// capture outage visible in nexus_health instead of silent (2026-09).

function migrateSessionReflectStatus(db: Database.Database): void {
  try { db.exec(`ALTER TABLE sessions ADD COLUMN last_reflect_ok_at TEXT`); } catch {}
  try { db.exec(`ALTER TABLE sessions ADD COLUMN last_reflect_error TEXT`); } catch {}
}

// ── Migration 21: recall_events ──────────────────────────────────────
// One row per memory actually injected, plus the judge's verdict. The
// durable ledger behind hit rate and help-rate ranking — see
// core/recall-events.ts. No FK on memory_id: a distilled-away memory's
// history is repointed at its survivor, not deleted.

function migrateRecallEvents(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      memory_id  TEXT NOT NULL,
      ts         TEXT NOT NULL DEFAULT (datetime('now')),
      source     TEXT NOT NULL CHECK(source IN ('prompt', 'mcp')),
      rank       INTEGER,
      score      REAL,
      helped     INTEGER,
      judged_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recall_events_memory ON recall_events(memory_id);
    CREATE INDEX IF NOT EXISTS idx_recall_events_pending ON recall_events(session_id, memory_id) WHERE helped IS NULL;
    CREATE INDEX IF NOT EXISTS idx_recall_events_ts ON recall_events(ts);

  `);

  // The trigger needs `memories`, which a DB with mis-numbered schema_version
  // rows can have skipped (see the mid-array-insert recovery path). The
  // ledger above is still useful without it, so don't fail the whole run.
  const hasMemories = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`
  ).get();
  if (!hasMemories) return;

  db.exec(`
    -- Distill and consolidate supersede memories constantly (58% of every id
    -- ever injected is already superseded). Repointing in a trigger keeps the
    -- history attached to the survivor no matter which code path merges them.
    CREATE TRIGGER IF NOT EXISTS recall_events_follow_supersede
    AFTER UPDATE OF superseded_by ON memories
    WHEN NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL
    BEGIN
      UPDATE recall_events SET memory_id = NEW.superseded_by WHERE memory_id = OLD.id;
    END;
  `);
}

// ── Migration 14: memory identifiers ─────────────────────────────────
// First-class carrier for code-like identifiers (file paths, script names,
// config keys, CLI flags, CONST_NAMES, versions — see src/core/identifiers.ts),
// extracted deterministically in code, never by a model. Phase 1 of
// _documents/design-structured-memory.md: consolidation set-unions this column
// across a merge's sources instead of relying on the merged prose to carry
// every identifier verbatim, which measured 16.7% loss (adr-018, source-1.md
// in the design-doc worktree). JSON array, default '[]' so pre-migration rows
// read as "not yet backfilled" rather than NULL.

function migrateMemoryIdentifiers(db: Database.Database): void {
  try { db.exec(`ALTER TABLE memories ADD COLUMN identifiers TEXT DEFAULT '[]'`); } catch {}
}

// ── Migration 15: claims table + edge taxonomy ───────────────────────
// Phase 2 of _documents/design-structured-memory.md (design worktree). Claims
// are the unit of consolidation truth beneath a memory; memory stays the unit
// of retrieval (no FTS/vec changes here — see the design doc). Claim text is
// immutable once written: consolidation may only ADD, LINK, or MARK INVALID
// (`valid_until`/`expired_at`), never rewrite `fact`.
//
// memory_links.link_type CHECK is extended with `same_as` (Neo4j-style
// pending-review dedup edge) and `supersedes` (directional, claim-graph-only —
// replaces Graphiti's fact-rewrite-on-invalidation, which this design
// explicitly rejects; see DDR-20260808153555-7a). SQLite has no ALTER-CHECK,
// so the table is recreated — same pattern as migrateRemoveTaskSupport /
// migrateCorpusExpansion above.

function migrateClaimsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS claims (
      id                TEXT PRIMARY KEY,
      memory_id         TEXT NOT NULL,
      source_memory_id  TEXT NOT NULL,
      fact              TEXT NOT NULL,
      claim_type        TEXT NOT NULL,
      identifiers       TEXT NOT NULL DEFAULT '[]',
      confidence        REAL NOT NULL DEFAULT 0.6,
      valid_from        TEXT NOT NULL DEFAULT (datetime('now')),
      valid_until       TEXT,
      recorded_at       TEXT NOT NULL DEFAULT (datetime('now')),
      expired_at        TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_claims_memory ON claims(memory_id);
    CREATE INDEX IF NOT EXISTS idx_claims_source_memory ON claims(source_memory_id);
    CREATE INDEX IF NOT EXISTS idx_claims_type ON claims(claim_type);
    CREATE INDEX IF NOT EXISTS idx_claims_valid_until ON claims(valid_until);
  `);

  const schemaRow = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_links'`
  ).get() as { sql: string } | undefined;
  if (!schemaRow) return;
  if (schemaRow.sql.includes("'same_as'")) return; // already migrated

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE memory_links_new (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id   TEXT NOT NULL,
          target_id   TEXT NOT NULL,
          link_type   TEXT NOT NULL CHECK(link_type IN (
            'references', 'extends', 'refines', 'contradicts', 'supports', 'duplicates', 'related',
            'same_as', 'supersedes'
          )),
          confidence  REAL NOT NULL DEFAULT 1.0,
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(source_id, target_id, link_type)
        );
        INSERT INTO memory_links_new (id, source_id, target_id, link_type, confidence, created_at)
          SELECT id, source_id, target_id, link_type, confidence, created_at FROM memory_links;
        DROP TABLE memory_links;
        ALTER TABLE memory_links_new RENAME TO memory_links;
        CREATE INDEX IF NOT EXISTS idx_memory_links_source ON memory_links(source_id);
        CREATE INDEX IF NOT EXISTS idx_memory_links_target ON memory_links(target_id);
      `);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// ── Migration 16: claims_vec (dedup cascade ONLY) ────────────────────
// Deliberately narrow scope: this table exists to give the dedup cascade
// (src/core/claim-dedup.ts) a semantic-similarity signal beyond fuzzy string
// matching. It is NEVER queried by recall.ts / nexus_search — "memory stays
// the unit of retrieval through Phase 2" (design doc) constrains the
// query-return interface, not internal consolidation-time signals, so this
// does not pre-decide the Phase 3 claim-vs-memory retrieval fork. Same
// vec0/1024-dim/drop-on-delete pattern as memories_vec.

// ── Migration 17: claims extraction cursor ───────────────────────────
// Mirrors migrateDistillCursor's distilled_at pattern exactly: a memory is a
// candidate for claim decomposition only while claims_extracted_at IS NULL
// (optionally `OR < :since`). Stamped BEFORE work (crash safety) and
// un-stamped only on genuine backend failure — never on a rejected
// extraction, which stamps normally so a full sweep terminates instead of
// retrying the same ~1.7% baseline reject rate forever.

function migrateClaimsExtractionCursor(db: Database.Database): void {
  try { db.exec(`ALTER TABLE memories ADD COLUMN claims_extracted_at TEXT`); } catch {}
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_claims_extracted_at ON memories(claims_extracted_at)`);
}

// ── Migration 18: embed_input_hash ───────────────────────────────────
// Hash of the exact text last passed to the embedding model for a memory
// (`buildEmbedInput(row)` — see src/core/memories.ts). Fully decoupled from
// content_hash (body-only, set once at INSERT, untouched here). NULL means
// "never embedded" / "stale" — reindexMemories (src/core/memory-reindex.ts)
// treats a NULL or mismatched hash as work to do. Kept alongside its index
// even though the rollout is otherwise deferred to FEAT-ae — a prior
// architecture pass proposed dropping the index and was overruled.

function migrateEmbedInputHash(db: Database.Database): void {
  const cols = db.prepare(`PRAGMA table_info(memories)`).all() as { name: string }[];
  if (!cols.some((c) => c.name === 'embed_input_hash')) {
    db.exec(`ALTER TABLE memories ADD COLUMN embed_input_hash TEXT`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_embed_hash ON memories(embed_input_hash)`);
}

function migrateClaimsVec(db: Database.Database): void {
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS claims_vec USING vec0(embedding float[1024])`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS claims_vec_ad AFTER DELETE ON claims BEGIN
        DELETE FROM claims_vec WHERE rowid = old.rowid;
      END;
    `);
  } catch (err) {
    console.warn('[claude-nexus] Could not create claims_vec table — claim dedup embeddings disabled:', (err as Error).message);
  }
}

// ── Migration 4: import legacy memory atoms ──────────────────────────
// One-time copy of v1 knowledge atoms (memory/feedback/architecture) into the
// `memories` table. Source atoms are left in place — the indexer cut happens in
// a later phase once readers consume `memories`. Idempotent via INSERT OR IGNORE.

function migrateImportLegacyMemories(db: Database.Database): void {
  const atomsExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='atoms'`
  ).get();
  if (!atomsExists) return;

  db.transaction(() => {
    db.exec(`
      INSERT OR IGNORE INTO memories
        (id, title, body, memory_type, scope, project, confidence, decay_class,
         last_verified_at, use_count, help_count, source_session_id, discovered_from,
         superseded_by, review_status, tags, content_hash, created_at, updated_at, load_at_init)
      SELECT
        id, title, body,
        CASE atom_type
          WHEN 'feedback'     THEN 'correction'
          WHEN 'architecture' THEN 'decision'
          ELSE 'insight'
        END,
        scope, project, 0.6,
        CASE atom_type WHEN 'architecture' THEN 'architecture' ELSE 'implementation' END,
        updated_at, 0, 0, NULL, discovered_from,
        NULL, 'approved', tags, content_hash, created_at, updated_at, load_at_init
      FROM atoms
      WHERE atom_type IN ('memory', 'feedback', 'architecture');
    `);
  })();
}

// ── Migration 5: session-messages FTS ────────────────────────────────
// Full-text index over raw session message text. A user-facing feature
// (search past sessions in the dashboard) — never fed to the LLM.

function migrateSessionMessagesFts(db: Database.Database): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
      session_id, role, text,
      tokenize='porter unicode61'
    );
  `);
}

// ── Migration 6: corpus expansion ────────────────────────────────────
// Adds linked_at to atoms and memories (for hybrid linking skip guard),
// cwd to sessions (for project doc discovery), and extends atoms.source_type
// CHECK to include 'project_doc'. The atoms table requires a full recreate
// to extend the CHECK constraint — uses foreign_keys=OFF + transaction pattern.

function migrateCorpusExpansion(db: Database.Database): void {
  // Guarded ALTER TABLE for memories.linked_at
  try { db.exec(`ALTER TABLE memories ADD COLUMN linked_at TEXT`); } catch {}

  // Guarded ALTER TABLE for sessions.cwd
  try { db.exec(`ALTER TABLE sessions ADD COLUMN cwd TEXT`); } catch {}

  // Full recreate of atoms table to extend source_type CHECK and add linked_at
  const schemaRow = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='table' AND name='atoms'`
  ).get() as { sql: string } | undefined;

  if (!schemaRow) return;

  const needsRecreate = !schemaRow.sql.includes("'project_doc'");
  const needsLinkedAt = !schemaRow.sql.includes('linked_at');

  if (needsRecreate || needsLinkedAt) {
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE atoms_new (
          id            TEXT PRIMARY KEY,
          title         TEXT NOT NULL,
          body          TEXT NOT NULL,
          atom_type     TEXT NOT NULL CHECK(atom_type IN (
            'memory', 'agent', 'skill', 'plan', 'feedback', 'reference', 'project_note', 'architecture', 'task'
          )),
          scope         TEXT NOT NULL DEFAULT 'project' CHECK(scope IN ('global', 'shared', 'project')),
          source_path   TEXT NOT NULL,
          source_type   TEXT NOT NULL CHECK(source_type IN (
            'memory_file', 'agent_def', 'skill_def', 'plan_file', 'nexus_native', 'project_doc'
          )),
          project       TEXT,
          tags          TEXT NOT NULL DEFAULT '[]',
          content_hash  TEXT NOT NULL,
          frontmatter   TEXT,
          created_at    TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
          linked_at     TEXT,
          status        TEXT,
          priority      INTEGER,
          blocks        TEXT,
          blocked_by    TEXT,
          discovered_from TEXT,
          load_at_init  INTEGER NOT NULL DEFAULT 0
        )`);

        db.exec(`INSERT INTO atoms_new
          (id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at, status, priority, blocks, blocked_by, discovered_from, load_at_init)
          SELECT id, title, body, atom_type, scope, source_path, source_type, project, tags, content_hash, frontmatter, created_at, updated_at, status, priority, blocks, blocked_by, discovered_from, load_at_init
          FROM atoms`);

        db.exec(`DROP TRIGGER IF EXISTS atoms_ai`);
        db.exec(`DROP TRIGGER IF EXISTS atoms_ad`);
        db.exec(`DROP TRIGGER IF EXISTS atoms_au`);
        db.exec(`DROP TRIGGER IF EXISTS atoms_vec_ad`);
        db.exec(`DROP TABLE IF EXISTS atoms_fts`);
        db.exec(`DROP TABLE IF EXISTS atoms_vec`);
        db.exec(`DROP TABLE atoms`);
        db.exec(`ALTER TABLE atoms_new RENAME TO atoms`);
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }

    // Recreate FTS and vec tables (dropped above)
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS atoms_fts USING fts5(
        title, body, tags,
        content='atoms',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS atoms_ai AFTER INSERT ON atoms BEGIN
        INSERT INTO atoms_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS atoms_ad AFTER DELETE ON atoms BEGIN
        INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      END;

      CREATE TRIGGER IF NOT EXISTS atoms_au AFTER UPDATE ON atoms BEGIN
        INSERT INTO atoms_fts(atoms_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
        INSERT INTO atoms_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END;
    `);

    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS atoms_vec USING vec0(embedding float[1024])`);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS atoms_vec_ad AFTER DELETE ON atoms BEGIN
          DELETE FROM atoms_vec WHERE rowid = old.rowid;
        END;
      `);
    } catch {
      // sqlite-vec not loaded — non-fatal
    }

    try { db.exec(`INSERT INTO atoms_fts(atoms_fts) VALUES('rebuild')`); } catch {}
  } else {
    // Table already has project_doc and linked_at — add linked_at column if still missing
    try { db.exec(`ALTER TABLE atoms ADD COLUMN linked_at TEXT`); } catch {}
  }

  // Index on linked_at for efficient skip-guard queries
  db.exec(`CREATE INDEX IF NOT EXISTS idx_atoms_linked ON atoms(linked_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_linked ON memories(linked_at)`);
}

// ── Migration 19: memories_fts as a contentful table with a context column ──
// Ships with FEAT-ae, not with migration 18 (D-005). `memories_fts` becomes a
// contentful (not external-content) FTS5 table so the indexed text can diverge
// from `memories.body` — the `context` column carries a short header
// (project/type/decay) that improves recall without polluting the reranker
// input (D-006) or user-visible snippets (D-009: `context` stays last so
// `snippet(memories_fts, 1, …)` keeps resolving to `body`).
//
// CTX_SQL is the single source of truth for the header expression — it must
// stay byte-identical to `contextHeader()` in memories.ts (D-010).
export const CTX_SQL = (t: string): string =>
  `trim(coalesce('project: ' || ${t}.project || ' | ', '') || 'type: ' || ${t}.memory_type || ' | ' || 'decay: ' || ${t}.decay_class)`;

function migrateMemoriesFtsContext(db: Database.Database): void {
  // Triggers must drop before the table — dropping the table first leaves
  // triggers pointing at nothing.
  db.exec(`DROP TRIGGER IF EXISTS memories_ai`);
  db.exec(`DROP TRIGGER IF EXISTS memories_ad`);
  db.exec(`DROP TRIGGER IF EXISTS memories_au`);
  db.exec(`DROP TABLE IF EXISTS memories_fts`);

  db.exec(`
    CREATE VIRTUAL TABLE memories_fts USING fts5(
      title, body, tags, context,
      tokenize='porter unicode61'
    );

    CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, title, body, tags, context)
      VALUES (new.rowid, new.title, new.body, new.tags, ${CTX_SQL('new')});
    END;

    CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
      DELETE FROM memories_fts WHERE rowid = old.rowid;
    END;

    CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
      DELETE FROM memories_fts WHERE rowid = old.rowid;
      INSERT INTO memories_fts(rowid, title, body, tags, context)
      VALUES (new.rowid, new.title, new.body, new.tags, ${CTX_SQL('new')});
    END;
  `);

  db.exec(`
    INSERT INTO memories_fts(rowid, title, body, tags, context)
    SELECT rowid, title, body, tags, ${CTX_SQL('memories')} FROM memories
  `);
}
