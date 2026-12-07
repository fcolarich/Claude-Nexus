import { describe, it, expect } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import { openDatabase, initializeSchema, LATEST_SCHEMA_VERSION, CTX_SQL } from './database.js';
import { contextHeader } from './memories.js';

function schemaVersion(db: DatabaseType.Database): number {
  const row = db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get() as { v: number | null };
  return row?.v ?? 0;
}

/** Prefer this over a version number: migration numbers shift as new ones land. */
function migrationApplied(db: DatabaseType.Database, name: string): boolean {
  return !!db.prepare(`SELECT name FROM schema_version WHERE name = ?`).get(name);
}

function tableExists(db: DatabaseType.Database, name: string): boolean {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

function columnExists(db: DatabaseType.Database, table: string, col: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === col);
}

describe('schema migrations', () => {
  it('brings a fresh DB to the latest version', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);

    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(tableExists(db, 'atoms')).toBe(true);
    expect(tableExists(db, 'memories')).toBe(true);
    expect(tableExists(db, 'memory_links')).toBe(true);
    expect(tableExists(db, 'memories_fts')).toBe(true);
    expect(columnExists(db, 'sessions', 'last_reflected_index')).toBe(true);
    expect(columnExists(db, 'memories', 'identifiers')).toBe(true);
    expect(tableExists(db, 'claims')).toBe(true);
    db.close();
  });

  it('migration v13: claims table has the design-doc schema', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);

    for (const col of [
      'id', 'memory_id', 'source_memory_id', 'fact', 'claim_type', 'identifiers',
      'confidence', 'valid_from', 'valid_until', 'recorded_at', 'expired_at', 'created_at',
    ]) {
      expect(columnExists(db, 'claims', col)).toBe(true);
    }
    db.close();
  });

  it('migration v15: memories.claims_extracted_at cursor column exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'memories', 'claims_extracted_at')).toBe(true);
    db.close();
  });

  it('migration v14: claims_vec table exists for the dedup cascade only', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(tableExists(db, 'claims_vec')).toBe(true);
    db.close();
  });

  it('migration v13: memory_links accepts same_as and supersedes link types', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);

    expect(() => db.prepare(
      `INSERT INTO memory_links (source_id, target_id, link_type, confidence) VALUES ('a', 'b', 'same_as', 0.9)`
    ).run()).not.toThrow();
    expect(() => db.prepare(
      `INSERT INTO memory_links (source_id, target_id, link_type, confidence) VALUES ('a', 'c', 'supersedes', 1.0)`
    ).run()).not.toThrow();
    // Existing link types must still work after the CHECK-constraint recreate.
    expect(() => db.prepare(
      `INSERT INTO memory_links (source_id, target_id, link_type, confidence) VALUES ('a', 'd', 'contradicts', 1.0)`
    ).run()).not.toThrow();
    db.close();
  });

  it('migration 6: sessions.cwd column exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'sessions', 'cwd')).toBe(true);
    db.close();
  });

  it('migration 6: atoms.linked_at column exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'atoms', 'linked_at')).toBe(true);
    db.close();
  });

  it('migration 6: memories.linked_at column exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'memories', 'linked_at')).toBe(true);
    db.close();
  });

  it("migration 6: source_type='project_doc' atom inserts without CHECK violation", () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => {
      db.prepare(`
        INSERT INTO atoms (id, title, body, atom_type, scope, source_path, source_type, content_hash)
        VALUES ('pd1', 'Test Doc', 'body', 'project_note', 'project', '/test/doc.md', 'project_doc', 'abc')
      `).run();
    }).not.toThrow();
    db.close();
  });

  it("migration 6: source_type='invalid_type' throws CHECK violation", () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => {
      db.prepare(`
        INSERT INTO atoms (id, title, body, atom_type, scope, source_path, source_type, content_hash)
        VALUES ('bad1', 'Bad', 'body', 'project_note', 'project', '/test/bad.md', 'invalid_type', 'xyz')
      `).run();
    }).toThrow();
    db.close();
  });

  it('is idempotent — re-init applies no migration twice', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const afterFirst = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    initializeSchema(db);
    const afterSecond = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;

    expect(afterSecond).toBe(afterFirst);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('imports legacy memory atoms into the memories table', () => {
    const db = openDatabase(':memory:');

    // Simulate a pre-versioning v1 DB: atoms populated, no schema_version table
    db.exec(`CREATE TABLE atoms (
      id            TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      body          TEXT NOT NULL,
      atom_type     TEXT NOT NULL CHECK(atom_type IN (
        'memory','agent','skill','plan','feedback','reference','project_note','architecture','task')),
      scope         TEXT NOT NULL DEFAULT 'project',
      source_path   TEXT NOT NULL,
      source_type   TEXT NOT NULL,
      project       TEXT,
      tags          TEXT NOT NULL DEFAULT '[]',
      content_hash  TEXT NOT NULL,
      frontmatter   TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
    const insert = db.prepare(
      `INSERT INTO atoms (id, title, body, atom_type, scope, source_path, source_type, project, content_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run('m1', 'Pref', 'body', 'memory', 'global', '/p/m.md', 'memory_file', 'proj', 'h1');
    insert.run('f1', 'Fix', 'body', 'feedback', 'project', '/p/f.md', 'memory_file', 'proj', 'h2');
    insert.run('a1', 'Arch', 'body', 'architecture', 'project', '/p/a.md', 'memory_file', 'proj', 'h3');
    insert.run('s1', 'Skill', 'body', 'skill', 'global', '/p/s.md', 'skill_def', null, 'h4');

    initializeSchema(db);

    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

    const mems = db.prepare(
      `SELECT id, memory_type, decay_class, review_status, confidence FROM memories ORDER BY id`
    ).all() as { id: string; memory_type: string; decay_class: string; review_status: string; confidence: number }[];

    expect(mems.length).toBe(3); // the skill atom is not a memory — not imported
    const byId = Object.fromEntries(mems.map((m) => [m.id, m]));
    expect(byId.m1.memory_type).toBe('insight');
    expect(byId.f1.memory_type).toBe('correction');
    expect(byId.a1.memory_type).toBe('decision');
    expect(byId.a1.decay_class).toBe('architecture');
    expect(byId.f1.decay_class).toBe('implementation');
    expect(byId.m1.review_status).toBe('approved');
    expect(byId.m1.confidence).toBe(0.6);

    // Legacy atoms remain in place — the indexer cut happens in a later phase
    expect((db.prepare(`SELECT COUNT(*) AS c FROM atoms`).get() as { c: number }).c).toBe(4);
    db.close();
  });

  it('migration v9: promotion_target and promoted_to columns exist after initializeSchema', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'memories', 'promotion_target')).toBe(true);
    expect(columnExists(db, 'memories', 'promoted_to')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v9: partial index idx_memories_promotion exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memories_promotion'`).get();
    expect(idx).toBeTruthy();
    db.close();
  });

  it('migration v9: promotion_target defaults to "none" for rows inserted without specifying it', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash)
      VALUES ('test-promo-default', 'Test', 'body', 'insight', 'hash-promo')
    `).run();
    const row = db.prepare(`SELECT promotion_target FROM memories WHERE id = 'test-promo-default'`).get() as { promotion_target: string };
    expect(row.promotion_target).toBe('none');
    db.close();
  });

  it('migration v9: promotion_target CHECK rejects invalid values', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => {
      db.prepare(`
        INSERT INTO memories (id, title, body, memory_type, content_hash, promotion_target)
        VALUES ('bad-promo', 'Bad', 'body', 'insight', 'hash-bad', 'invalid_target')
      `).run();
    }).toThrow();
    db.close();
  });

  it('migration v9: re-running initializeSchema is idempotent (schema_version row count unchanged)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const afterFirst = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    initializeSchema(db);
    const afterSecond = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    expect(afterSecond).toBe(afterFirst);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v10: vcc_shrunk_at column exists after initializeSchema', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'sessions', 'vcc_shrunk_at')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v10: running initializeSchema twice is idempotent (no throw, column queryable)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => initializeSchema(db)).not.toThrow();
    expect(columnExists(db, 'sessions', 'vcc_shrunk_at')).toBe(true);
    const row = db.prepare(`SELECT vcc_shrunk_at FROM sessions LIMIT 0`).all();
    expect(row).toEqual([]);
    db.close();
  });

  it('migration v11: distilled_at column + index exist and default to NULL', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'memories', 'distilled_at')).toBe(true);

    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash)
      VALUES ('test-distill-cursor', 'Test', 'body', 'insight', 'hash-distill')
    `).run();
    const row = db.prepare(`SELECT distilled_at FROM memories WHERE id = 'test-distill-cursor'`).get() as { distilled_at: string | null };
    expect(row.distilled_at).toBeNull();

    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memories_distilled_at'`).get();
    expect(idx).toBeTruthy();
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v11: running initializeSchema twice is idempotent (no throw, column queryable)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => initializeSchema(db)).not.toThrow();
    expect(db.prepare(`SELECT distilled_at FROM memories LIMIT 0`).all()).toEqual([]);
    db.close();
  });

  it('migration v12: vcc_shrunk_path column exists after initializeSchema', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'sessions', 'vcc_shrunk_path')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v12: vcc_shrunk_path defaults to NULL for existing rows', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO sessions (session_id, project, jsonl_path)
      VALUES ('test-vcc-shrunk-path-default', 'proj', '/tmp/test.jsonl')
    `).run();
    const row = db.prepare(`SELECT vcc_shrunk_path FROM sessions WHERE session_id = 'test-vcc-shrunk-path-default'`).get() as { vcc_shrunk_path: string | null };
    expect(row.vcc_shrunk_path).toBeNull();
    db.close();
  });

  it('migration v12: running initializeSchema twice is idempotent (no throw, column queryable)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(() => initializeSchema(db)).not.toThrow();
    expect(columnExists(db, 'sessions', 'vcc_shrunk_path')).toBe(true);
    const row = db.prepare(`SELECT vcc_shrunk_path FROM sessions LIMIT 0`).all();
    expect(row).toEqual([]);
    db.close();
  });

  it('migration v7 removes task support while preserving corpus-expansion columns', () => {
    const db = openDatabase(':memory:');

    // Seed a v6-shaped atoms table: has linked_at + project_doc + task columns,
    // and 'task' in the atom_type CHECK. No schema_version row (simulates pre-v7).
    db.exec(`CREATE TABLE atoms (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
      atom_type TEXT NOT NULL CHECK(atom_type IN (
        'memory','agent','skill','plan','feedback','reference','project_note','architecture','task')),
      scope TEXT NOT NULL DEFAULT 'project',
      source_path TEXT NOT NULL,
      source_type TEXT NOT NULL CHECK(source_type IN (
        'memory_file','agent_def','skill_def','plan_file','nexus_native','project_doc')),
      project TEXT, tags TEXT NOT NULL DEFAULT '[]', content_hash TEXT NOT NULL,
      frontmatter TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      linked_at TEXT, status TEXT, priority INTEGER, blocks TEXT, blocked_by TEXT,
      discovered_from TEXT, load_at_init INTEGER NOT NULL DEFAULT 0
    )`);
    const insert = db.prepare(
      `INSERT INTO atoms (id, title, body, atom_type, scope, source_path, source_type, project, content_hash, linked_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run('mem1', 'A memory', 'body', 'memory', 'project', '/p/m.md', 'memory_file', 'proj', 'h1', '2025-01-02T03:04:05Z', null);
    insert.run('doc1', 'A doc', 'body', 'reference', 'project', '/p/d.md', 'project_doc', 'proj', 'h2', null, null);
    insert.run('task1', 'A task', 'body', 'task', 'project', '/p/t.md', 'nexus_native', 'proj', 'h3', null, 'ready');

    initializeSchema(db);

    const cols = (db.prepare(`PRAGMA table_info(atoms)`).all() as { name: string }[]).map(c => c.name);
    // Task columns gone
    for (const taskCol of ['status', 'priority', 'blocks', 'blocked_by', 'discovered_from']) {
      expect(cols).not.toContain(taskCol);
    }
    // Corpus-expansion column preserved
    expect(cols).toContain('linked_at');

    // Task rows purged; non-task rows kept
    const taskCount = (db.prepare(`SELECT COUNT(*) AS c FROM atoms WHERE atom_type = 'task'`).get() as { c: number }).c;
    expect(taskCount).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS c FROM atoms WHERE id = 'mem1'`).get() as { c: number }).c).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS c FROM atoms WHERE id = 'doc1'`).get() as { c: number }).c).toBe(1);

    // linked_at value survived the rebuild
    const linkedAt = (db.prepare(`SELECT linked_at AS v FROM atoms WHERE id = 'mem1'`).get() as { v: string | null }).v;
    expect(linkedAt).toBe('2025-01-02T03:04:05Z');

    // project_doc still accepted by the CHECK after v7
    expect(() => db.prepare(
      `INSERT INTO atoms (id, title, body, atom_type, scope, source_path, source_type, content_hash)
       VALUES ('doc2','New doc','b','reference','project','/p/d2.md','project_doc','h4')`
    ).run()).not.toThrow();

    // idx_atoms_linked recreated
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_atoms_linked'`).get();
    expect(idx).toBeTruthy();

    // Schema fully migrated
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

    db.close();
  });

  it('migration v13: brings a fresh DB up through session_search_log table', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    expect(tableExists(db, 'session_search_log')).toBe(true);
    db.close();
  });

  it('migration v13: session_search_log accepts a valid row and rejects an invalid source', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);

    expect(() => {
      db.prepare(`
        INSERT INTO session_search_log (session_id, query, source, match_count)
        VALUES ('sess-1', 'needle', 'compacted', 3)
      `).run();
    }).not.toThrow();

    expect(() => {
      db.prepare(`
        INSERT INTO session_search_log (session_id, query, source, match_count)
        VALUES ('sess-1', 'needle', 'bogus', 0)
      `).run();
    }).toThrow();

    db.close();
  });

  it('migration v13: idx_session_search_log_session index exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_session_search_log_session'`).get();
    expect(idx).toBeTruthy();
    db.close();
  });

  it('migration v13: running initializeSchema twice is idempotent (no throw, table queryable, no duplicate schema_version rows)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const afterFirst = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    expect(() => initializeSchema(db)).not.toThrow();
    const afterSecond = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    expect(afterSecond).toBe(afterFirst);
    expect(db.prepare(`SELECT * FROM session_search_log LIMIT 0`).all()).toEqual([]);
    db.close();
  });

  it('recovers from a mid-array migration insert that shifted later version numbers', () => {
    // Reproduces the real bug: a DB whose schema_version rows were recorded
    // under the OLD numbering, before vcc-shrunk-path/session-search-log were
    // inserted at versions 12-13 and shifted everything after them down by two.
    const db = openDatabase(':memory:');
    db.exec(`
      CREATE TABLE schema_version (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    for (const [version, name] of [
      [1, 'baseline-v1-schema'], [2, 'memories-tables'], [3, 'session-reflection-cursor'],
      [4, 'import-legacy-memory-atoms'], [5, 'session-messages-fts'], [6, 'corpus-expansion'],
      [7, 'remove-task-support'], [8, 'project-aliases'], [9, 'promotion-classification'],
      [10, 'vcc-shrunk-at'], [11, 'distill-cursor'],
      [12, 'memory-identifiers'], [13, 'claims-table'], [14, 'claims-vec-dedup-only'],
      [15, 'claims-extraction-cursor'], [16, 'claims-vec-dedup-only'], [17, 'claims-extraction-cursor'],
      [18, 'embed-input-hash'], [19, 'memories-fts-context'],
    ] as [number, string][]) {
      db.prepare(`INSERT INTO schema_version (version, name) VALUES (?, ?)`).run(version, name);
    }
    // sessions must pre-exist for migrateVccShrunkPath's ALTER TABLE to apply —
    // every other migration is marked already-applied above, so none of them run.
    db.exec(`CREATE TABLE sessions (session_id TEXT PRIMARY KEY);`);

    initializeSchema(db);

    // The two migrations skipped under the old numbering must now have run.
    expect(tableExists(db, 'session_search_log')).toBe(true);
    expect(columnExists(db, 'sessions', 'vcc_shrunk_path')).toBe(true);
    db.close();
  });

  it('migration v30: session digest columns + FTS, session_messages_fts dropped', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    for (const col of ['digest', 'digest_index', 'digest_at']) {
      expect(columnExists(db, 'sessions', col)).toBe(true);
    }
    expect(tableExists(db, 'session_digest_fts')).toBe(true);
    expect(tableExists(db, 'session_messages_fts')).toBe(false);
    db.close();
  });

  it('migration v31: recall_events.prompt column exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'recall_events', 'prompt')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v18: embed_input_hash column exists after initializeSchema', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(columnExists(db, 'memories', 'embed_input_hash')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v18: idx_memories_embed_hash index exists', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memories_embed_hash'`).get();
    expect(idx).toBeTruthy();
    db.close();
  });

  it('migration v18: schema_version reaches at least 18', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(schemaVersion(db)).toBeGreaterThanOrEqual(18);
    db.close();
  });

  it('migration v18: running initializeSchema twice is idempotent (no throw, column queryable)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const afterFirst = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    expect(() => initializeSchema(db)).not.toThrow();
    const afterSecond = (db.prepare(`SELECT COUNT(*) AS c FROM schema_version`).get() as { c: number }).c;
    expect(afterSecond).toBe(afterFirst);
    expect(columnExists(db, 'memories', 'embed_input_hash')).toBe(true);
    const row = db.prepare(`SELECT embed_input_hash FROM memories LIMIT 0`).all();
    expect(row).toEqual([]);
    db.close();
  });

  it('migration v18: does not touch existing content_hash values', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash)
      VALUES ('test-embed-hash', 'Test', 'body', 'insight', 'stable-content-hash')
    `).run();

    initializeSchema(db);

    const row = db.prepare(`SELECT content_hash, embed_input_hash FROM memories WHERE id = 'test-embed-hash'`).get() as {
      content_hash: string;
      embed_input_hash: string | null;
    };
    expect(row.content_hash).toBe('stable-content-hash');
    expect(row.embed_input_hash).toBeNull();
    db.close();
  });

  it('migration v13: does not touch existing tables/data (sessions row survives)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO sessions (session_id, project, jsonl_path)
      VALUES ('test-v13-preserve', 'proj', '/tmp/test.jsonl')
    `).run();

    const before = (db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get() as { c: number }).c;
    initializeSchema(db);
    const after = (db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get() as { c: number }).c;
    expect(after).toBe(before);
    db.close();
  });

  it('migration v19: CTX_SQL is exported and produces the header expression used by the migration', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('test-v19-ctxsql', 'Title', 'Body', 'insight', 'hash-ctxsql', 'proj-z', 'api_contract')
    `).run();
    const row = db.prepare(`SELECT ${CTX_SQL('memories')} AS ctx FROM memories WHERE id = 'test-v19-ctxsql'`).get() as { ctx: string };
    expect(row.ctx).toBe('project: proj-z | type: insight | decay: api_contract');
    db.close();
  });

  it('migration v19: applied, and schema_version reaches the latest migration', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    expect(migrationApplied(db, 'memories-fts-context')).toBe(true);
    expect(schemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('migration v19: memories_fts has 4 columns with context last', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const cols = db.prepare(`PRAGMA table_info(memories_fts)`).all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual(['title', 'body', 'tags', 'context']);
    db.close();
  });

  it('migration v19: memories_fts DDL contains no content= (contentful, not external-content)', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='memories_fts'`).get() as { sql: string };
    expect(row.sql).not.toContain('content=');
    db.close();
  });

  it('migration v19: all three memories_fts triggers exist', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    for (const name of ['memories_ai', 'memories_ad', 'memories_au']) {
      const trig = db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND name=?`).get(name);
      expect(trig).toBeTruthy();
    }
    db.close();
  });

  it('migration v19: FTS row count equals memories row count after migration', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('test-v19-a', 'Title A', 'Body A', 'insight', 'hash-a', 'proj-a', 'stable')
    `).run();
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('test-v19-b', 'Title B', 'Body B', 'insight', 'hash-b', NULL, 'stable')
    `).run();

    const memCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories`).get() as { c: number }).c;
    const ftsCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories_fts`).get() as { c: number }).c;
    expect(ftsCount).toBe(memCount);
    db.close();
  });

  it('migration v19: CTX_SQL and contextHeader() emit byte-identical strings for the same rows (D-010)', () => {
    // Pins D-010's byte-identity claim — the one place a silent drift produces
    // a corpus that looks correct but is indexed differently from what was
    // embedded. CTX_SQL is imported (not re-typed) so this is a real pin, not
    // a copy that could drift alongside the thing it's meant to catch.
    //
    // memory_type and decay_class are both CHECK-constrained enums with no
    // unicode or `|` members, so those two fixture requirements are exercised
    // via the `project` field instead — the only free-text field CTX_SQL reads.
    const db = openDatabase(':memory:');
    initializeSchema(db);

    const fixtures: {
      id: string;
      project: string | null;
      memory_type: string;
      decay_class: string;
    }[] = [
      { id: 'test-v19-parity-populated', project: 'proj-alpha', memory_type: 'insight', decay_class: 'stable' },
      { id: 'test-v19-parity-null-project', project: null, memory_type: 'convention', decay_class: 'architecture' },
      { id: 'test-v19-parity-drive-colon', project: 'C--Fran-claude-nexus', memory_type: 'decision', decay_class: 'implementation' },
      { id: 'test-v19-parity-empty-project', project: '', memory_type: 'preference', decay_class: 'api_contract' },
      { id: 'test-v19-parity-unicode-project', project: 'café-π-项目', memory_type: 'reference', decay_class: 'stable' },
      { id: 'test-v19-parity-pipe-project', project: 'proj|with|pipe', memory_type: 'tool_quirk', decay_class: 'implementation' },
    ];

    const insert = db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES (@id, 'Title', 'Body', @memory_type, @content_hash, @project, @decay_class)
    `);
    for (const f of fixtures) {
      insert.run({ ...f, content_hash: `hash-${f.id}` });
    }

    const rows = db
      .prepare(`SELECT id, project, memory_type, decay_class, ${CTX_SQL('memories')} AS ctx FROM memories WHERE id LIKE 'test-v19-parity-%'`)
      .all() as { id: string; project: string | null; memory_type: string; decay_class: string; ctx: string }[];

    expect(rows.length).toBe(fixtures.length);
    for (const row of rows) {
      const expected = contextHeader({
        title: 'Title',
        body: 'Body',
        project: row.project,
        memory_type: row.memory_type,
        decay_class: row.decay_class,
      });
      expect(row.ctx).toBe(expected);
    }
    db.close();
  });

  it('migration v19: backfill INSERT…SELECT repopulates memories_fts from pre-existing memories rows with correct rowid alignment and context', () => {
    const db = openDatabase(':memory:');

    // Bring the DB to v19, then roll back to the pre-migration-19 (v18) FTS
    // shape so we can seed `memories` rows that exist BEFORE migration 19
    // runs — this is what exercises the `INSERT … SELECT` backfill line,
    // as opposed to rows created afterward which only ever flow through the
    // freshly-created memories_ai trigger.
    initializeSchema(db);
    db.exec(`DELETE FROM schema_version WHERE version = 19`);
    db.exec(`DROP TRIGGER IF EXISTS memories_ai`);
    db.exec(`DROP TRIGGER IF EXISTS memories_ad`);
    db.exec(`DROP TRIGGER IF EXISTS memories_au`);
    db.exec(`DROP TABLE IF EXISTS memories_fts`);
    db.exec(`
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        title, body, tags,
        content='memories',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END;

      CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
      END;

      CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, body, tags)
        VALUES ('delete', old.rowid, old.title, old.body, old.tags);
        INSERT INTO memories_fts(rowid, title, body, tags)
        VALUES (new.rowid, new.title, new.body, new.tags);
      END;
    `);

    // Seed memories BEFORE migration 19 runs (through the pre-v19 trigger).
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('pre-v19-a', 'Pre A', 'Body A', 'insight', 'hash-pre-a', 'proj-a', 'stable')
    `).run();
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('pre-v19-b', 'Pre B', 'Body B', 'insight', 'hash-pre-b', NULL, 'architecture')
    `).run();

    expect(migrationApplied(db, 'memories-fts-context')).toBe(false);
    const rowidA =(db.prepare(`SELECT rowid AS r FROM memories WHERE id = 'pre-v19-a'`).get() as { r: number }).r;
    const rowidB = (db.prepare(`SELECT rowid AS r FROM memories WHERE id = 'pre-v19-b'`).get() as { r: number }).r;

    // Run migration 19 against a memories table that already has data —
    // this is what exercises the INSERT…SELECT backfill line.
    initializeSchema(db);
    expect(migrationApplied(db, 'memories-fts-context')).toBe(true);

    const memCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories`).get() as { c: number }).c;
    const ftsCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories_fts`).get() as { c: number }).c;
    expect(ftsCount).toBe(memCount);

    const rowA = db.prepare(`SELECT title, body, context FROM memories_fts WHERE rowid = ?`).get(rowidA) as {
      title: string; body: string; context: string;
    };
    expect(rowA.title).toBe('Pre A');
    expect(rowA.body).toBe('Body A');
    expect(rowA.context).toBe('project: proj-a | type: insight | decay: stable');

    const rowB = db.prepare(`SELECT title, body, context FROM memories_fts WHERE rowid = ?`).get(rowidB) as {
      title: string; body: string; context: string;
    };
    expect(rowB.title).toBe('Pre B');
    expect(rowB.context).toBe('type: insight | decay: architecture');
    db.close();
  });

  it('migration v19: INSERT/UPDATE/DELETE through memories keep memories_fts in sync including context', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);

    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('test-v19-sync', 'Sync Title', 'Sync Body', 'insight', 'hash-sync', 'proj-x', 'stable')
    `).run();

    const rowid = (db.prepare(`SELECT rowid AS r FROM memories WHERE id = 'test-v19-sync'`).get() as { r: number }).r;
    let ftsRow = db.prepare(`SELECT title, body, tags, context FROM memories_fts WHERE rowid = ?`).get(rowid) as {
      title: string; body: string; tags: string; context: string;
    };
    expect(ftsRow.title).toBe('Sync Title');
    expect(ftsRow.context).toBe('project: proj-x | type: insight | decay: stable');

    db.prepare(`UPDATE memories SET title = 'Updated Title', decay_class = 'architecture' WHERE id = 'test-v19-sync'`).run();
    ftsRow = db.prepare(`SELECT title, body, tags, context FROM memories_fts WHERE rowid = ?`).get(rowid) as {
      title: string; body: string; tags: string; context: string;
    };
    expect(ftsRow.title).toBe('Updated Title');
    expect(ftsRow.context).toBe('project: proj-x | type: insight | decay: architecture');

    db.prepare(`DELETE FROM memories WHERE id = 'test-v19-sync'`).run();
    const afterDelete = db.prepare(`SELECT rowid FROM memories_fts WHERE rowid = ?`).get(rowid);
    expect(afterDelete).toBeUndefined();
    db.close();
  });

  it('migration v19: running migrations twice does not throw and counts still match', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`
      INSERT INTO memories (id, title, body, memory_type, content_hash, project, decay_class)
      VALUES ('test-v19-twice', 'Title', 'Body', 'insight', 'hash-twice', 'proj-y', 'stable')
    `).run();

    expect(() => initializeSchema(db)).not.toThrow();

    const memCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories`).get() as { c: number }).c;
    const ftsCount = (db.prepare(`SELECT COUNT(*) AS c FROM memories_fts`).get() as { c: number }).c;
    expect(ftsCount).toBe(memCount);
    db.close();
  });
});

describe('migration 32: records lane', () => {
  it('creates records + records_fts and widens recall_events.source to archive, keeping the supersede trigger', () => {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    db.prepare(`INSERT INTO records (id, project, kind, title, status, body, file_path, mtime, eligible) VALUES ('ADR-1', 'p', 'adr', 'Use sqlite', 'accepted', 'Decision text', '/x/adr-1.md', 1, 1)`).run();
    expect((db.prepare(`SELECT COUNT(*) n FROM records_fts WHERE records_fts MATCH 'sqlite'`).get() as { n: number }).n).toBe(1);
    db.prepare(`INSERT INTO recall_events (session_id, memory_id, source) VALUES ('s', 'ADR-1', 'archive')`).run();
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND name='recall_events_follow_supersede'`).get()).toBeTruthy();
    db.close();
  });
});
