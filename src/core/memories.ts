/**
 * Memory data layer — CRUD, embedding, and similarity for the `memories` table.
 * The autonomous memory engine's store. Used by the Reflector (capture) and,
 * later, by recall.
 */

import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import type { Memory, MemoryType, DecayClass, ReviewStatus, AtomScope, PromotionTarget } from './types.js';

/** Kinds that hold in every project; capture clamps any other kind's global claim to its project. */
export const GLOBAL_ELIGIBLE_TYPES = new Set<string>(['preference', 'correction', 'tool_quirk']);

/** Merges (distill, capture-time expand) let the model pick scope; a kind that may not be global keeps the scope it came from. */
export function clampGlobalScope(scope: AtomScope, type: MemoryType, fallback: AtomScope): AtomScope {
  return scope === 'global' && !GLOBAL_ELIGIBLE_TYPES.has(type) ? fallback : scope;
}
import { generateEmbedding, ensureEmbeddingModelReady } from './embeddings.js';
import { extractIdentifiers } from './identifiers.js';
import { recordDeleteVersion, recordMemoryVersion } from './memory-versions.js';
import { getNexusConfig } from './config.js';

export interface MemoryInput {
  title: string;
  body: string;
  memory_type: MemoryType;
  scope: AtomScope;
  project: string | null;
  confidence: number;
  decay_class: DecayClass;
  review_status: ReviewStatus;
  source_session_id: string | null;
  discovered_from: string | null;
  tags: string[];
  promotion_target: PromotionTarget;
  load_at_init?: boolean;
  // Pre-computed identifier set (e.g. a set-union across a merge's sources —
  // src/core/distill.ts). When omitted, insertMemory extracts deterministically
  // from title+body itself. Callers never generate this list with a model.
  identifiers?: string[];
  stale_after?: string | null;
  verbatim?: string | null;
  from_correction?: boolean | number;
}

export const VERBATIM_MAX_CHARS = 400;

/** Distinct verbatims joined for a merge survivor, bounded so repeated merges cannot grow without limit. */
export function mergeVerbatims(...vs: (string | null | undefined)[]): string | null {
  const distinct = [...new Set(vs.filter((v): v is string => !!v && !!v.trim()).map(v => v.trim()))];
  if (distinct.length === 0) return null;
  return distinct.join(' / ').slice(0, VERBATIM_MAX_CHARS * 2);
}

/** ISO timestamp, or null when absent or unparseable â€” a bad date must never silently expire a memory. */
export function normalizeStaleAfter(v: string | null | undefined): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Earliest stale_after of a merge's sources: the survivor must not outlive any time-bound source. */
export function earliestStale(...ds: (string | null | undefined)[]): string | null {
  const set = ds.filter((d): d is string => !!d).sort();
  return set[0] ?? null;
}

/** Content-addressed id — identical (type, body) collapses to one row. */
export function computeMemoryId(memory_type: string, body: string): string {
  return createHash('sha256').update(`${memory_type}\n${body.trim()}`).digest('hex').slice(0, 16);
}

function contentHash(body: string): string {
  return createHash('sha256').update(body.trim()).digest('hex');
}

/** Row shape needed to compose embed input. Fully decoupled from content_hash (D-003). */
export type EmbedInputRow = { title: string; body: string; project: string | null; memory_type: string; decay_class: string };

// Separate header/body budgets (D-008, D-011) — never collapse into one slice
// over the composed string. A single slice would let a long project slug eat
// into body budget, changing embedded content and destroying the eval's
// ability to attribute a delta to the header alone.
const HEADER_MAX_CHARS = 200; // longest realistic slug + labels is ~120
const BODY_MAX_CHARS = 1200; // UNCHANGED from today (additive constants held per task-011's gate)

// Plain .slice() truncates on UTF-16 code units, which can split a surrogate
// pair (e.g. mid-emoji) and corrupt the string. If the slice ends on an
// unpaired high surrogate (no low surrogate follows, because it was cut off),
// drop that trailing code unit.
function sliceAtCodePointBoundary(s: string, maxChars: number): string {
  const sliced = s.slice(0, maxChars);
  const last = sliced.charCodeAt(sliced.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) return sliced.slice(0, -1);
  return sliced;
}

/**
 * Single composition point for the text handed to the embedding model.
 * Prepends contextHeader(row) (truncated to HEADER_MAX_CHARS) to the
 * title+body doc (truncated to BODY_MAX_CHARS). Inverting embedInputHash's
 * stability under project/type/decay changes is the intentional migration
 * trigger for the corpus re-embed (D-018).
 */
export function buildEmbedInput(row: EmbedInputRow): string {
  const header = sliceAtCodePointBoundary(contextHeader(row), HEADER_MAX_CHARS);
  const doc = sliceAtCodePointBoundary(`${row.title}\n${row.body}`, BODY_MAX_CHARS);
  return header ? `${header}\n\n${doc}` : doc;
}

/**
 * Fixed header template (D-010): `project: <project> | type: <memory_type> | decay: <decay_class>`.
 * Pure function, never persisted to memories.body. When row.project is NULL the
 * entire `project: ...` segment plus its trailing " | " delimiter is omitted — never
 * emit the literal string "null", which would inject a null token into every global
 * memory's index. Migration 19's CTX_SQL must emit a byte-identical string (D-010).
 * Wired into buildEmbedInput above, which prepends this header to the title+body doc.
 */
export function contextHeader(row: EmbedInputRow): string {
  const projectSegment = row.project === null ? '' : `project: ${row.project} | `;
  return `${projectSegment}type: ${row.memory_type} | decay: ${row.decay_class}`;
}

/** sha256 hex of buildEmbedInput(row) — over the composed string, never per-field. */
export function embedInputHash(row: EmbedInputRow): string {
  return createHash('sha256').update(buildEmbedInput(row)).digest('hex');
}

/**
 * Serialize a vector for a sqlite-vec BLOB column. better-sqlite3 will not bind
 * a Float32Array directly — it must be handed the raw bytes as a Buffer.
 */
export function vecToBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

/** Unit-normalize a vector so L2 distance maps cleanly to cosine similarity. */
export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const mag = Math.sqrt(sum);
  if (mag === 0) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / mag;
  return out;
}

function rowToMemory(row: Record<string, unknown>): Memory {
  return {
    ...(row as unknown as Memory),
    tags: JSON.parse((row.tags as string) || '[]'),
    identifiers: JSON.parse((row.identifiers as string) || '[]'),
  };
}

/** Insert a memory. Returns inserted=false if the content-addressed id already exists. */
export function insertMemory(db: Database.Database, input: MemoryInput): { id: string; inserted: boolean } {
  const id = computeMemoryId(input.memory_type, input.body);
  // Deterministic, code-only extraction — never a model. Callers that already
  // computed a set-union (distill.ts, on merge) pass identifiers explicitly so
  // that union is preserved rather than overwritten by a fresh extraction that
  // only sees the merged body's own text.
  const identifiers = input.identifiers ?? extractIdentifiers(`${input.title}\n${input.body}`);
  const res = db.prepare(`
    INSERT OR IGNORE INTO memories
      (id, title, body, memory_type, scope, project, confidence, decay_class,
       review_status, promotion_target, source_session_id, discovered_from, tags, content_hash, load_at_init, identifiers, stale_after, verbatim, from_correction)
    VALUES
      (@id, @title, @body, @memory_type, @scope, @project, @confidence, @decay_class,
       @review_status, @promotion_target, @source_session_id, @discovered_from, @tags, @content_hash, @load_at_init, @identifiers, @stale_after, @verbatim, @from_correction)
  `).run({
    id,
    title: input.title,
    body: input.body,
    memory_type: input.memory_type,
    scope: input.scope,
    project: input.project,
    confidence: input.confidence,
    decay_class: input.decay_class,
    review_status: input.review_status,
    promotion_target: input.promotion_target,
    source_session_id: input.source_session_id,
    discovered_from: input.discovered_from,
    tags: JSON.stringify(input.tags),
    content_hash: contentHash(input.body),
    load_at_init: input.load_at_init ? 1 : 0,
    identifiers: JSON.stringify(identifiers),
    stale_after: normalizeStaleAfter(input.stale_after),
    verbatim: input.verbatim?.trim() ? input.verbatim.trim().slice(0, VERBATIM_MAX_CHARS * 2) : null,
    from_correction: input.from_correction || input.verbatim ? 1 : 0,
  });
  return { id, inserted: res.changes > 0 };
}

/** One fully-resolved item for a batch write (defaults already merged by the caller). */
export type BatchMemoryItem = MemoryInput;

/** Per-item outcome of a batch write. */
export interface BatchResult {
	index: number;
	id?: string;
	status: 'written' | 'duplicate' | 'error';
	reason?: string;
}

/**
 * Batch-insert memories in ONE transaction (single fsync) with per-item
 * try/catch — a throwing item is recorded as status:'error' and does NOT abort
 * the rest. Embedding runs best-effort AFTER commit (outside the transaction).
 * `embed` is injectable for tests; defaults to embedMemory against this db.
 */
export async function rememberBatch(
	db: Database.Database,
	items: BatchMemoryItem[],
	embed: (id: string) => Promise<boolean> = (id) => embedMemory(db, id),
): Promise<{ results: BatchResult[] }> {
	const results: BatchResult[] = new Array(items.length);

	db.transaction(() => {
		items.forEach((input, index) => {
			try {
				const { id, inserted } = insertMemory(db, input);
				results[index] = { index, id, status: inserted ? 'written' : 'duplicate' };
			} catch (err) {
				results[index] = { index, status: 'error', reason: err instanceof Error ? err.message : String(err) };
			}
		});
	})();

	// Best-effort embed for every newly-written id, after the txn commits.
	await Promise.all(
		results
			.filter((r) => r.status === 'written' && r.id)
			.map((r) => embed(r.id!).catch(() => false)),
	);

	return { results };
}

export function getMemory(db: Database.Database, id: string): Memory | undefined {
  const row = db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return row ? rowToMemory(row) : undefined;
}

export function listMemories(
  db: Database.Database,
  opts?: { review_status?: ReviewStatus; project?: string; memory_type?: MemoryType; scope?: AtomScope; includeSuperseded?: boolean; limit?: number }
): Memory[] {
  let sql = `SELECT * FROM memories WHERE 1=1`;
  const params: unknown[] = [];
  if (opts?.review_status) { sql += ` AND review_status = ?`; params.push(opts.review_status); }
  if (opts?.project) { sql += ` AND project = ?`; params.push(opts.project); }
  if (opts?.memory_type) { sql += ` AND memory_type = ?`; params.push(opts.memory_type); }
  if (opts?.scope) { sql += ` AND scope = ?`; params.push(opts.scope); }
  if (!opts?.includeSuperseded) sql += ` AND superseded_by IS NULL`;
  sql += ` ORDER BY confidence DESC, updated_at DESC`;
  if (opts?.limit) { sql += ` LIMIT ?`; params.push(opts.limit); }
  return (db.prepare(sql).all(...params) as Record<string, unknown>[]).map(rowToMemory);
}

/**
 * Reconfirm an existing memory — the Reflector saw it again this session.
 * Nudges confidence up and resets the decay clock.
 */
export function touchMemory(db: Database.Database, id: string): void {
  db.prepare(`
    UPDATE memories
    SET confidence = MIN(1.0, confidence + 0.05),
        last_verified_at = datetime('now'),
        updated_at = datetime('now')
    WHERE id = ?
  `).run(id);
}

/** Edit title/body/tags in place and log the text change. Returns false if the id was absent. */
export function editMemory(
  db: Database.Database, id: string, edit: { title?: string; body?: string; tags?: string[] }, actor: string,
): boolean {
  const old = db.prepare(`SELECT title, body FROM memories WHERE id = ?`).get(id) as { title: string; body: string } | undefined;
  if (!old) return false;
  db.transaction(() => {
    recordMemoryVersion(db, {
      memoryId: id, oldTitle: old.title, oldBody: old.body,
      newTitle: edit.title ?? old.title, newBody: edit.body ?? old.body, reason: 'edit', actor,
    });
    db.prepare(`
      UPDATE memories SET
        title = COALESCE(@title, title),
        body = COALESCE(@body, body),
        tags = COALESCE(@tags, tags),
        updated_at = datetime('now')
      WHERE id = @id
    `).run({ id, title: edit.title ?? null, body: edit.body ?? null, tags: edit.tags ? JSON.stringify(edit.tags) : null });
  })();
  return true;
}

/** Hard-delete a memory and its vector row. Returns false if the id was absent. */
export function deleteMemory(db: Database.Database, id: string, actor = 'deleteMemory'): boolean {
  const row = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(id) as { rowid: number } | undefined;
  if (!row) return false;
  db.transaction(() => {
    recordDeleteVersion(db, id, 'edit:delete', actor);
    try { db.prepare(`DELETE FROM memories_vec WHERE rowid = ?`).run(row.rowid); } catch { /* vec table absent */ }
    db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
  })();
  return true;
}

/** Generate + store a normalized embedding for one memory. Returns false if embedding unavailable. */
export async function embedMemory(
  db: Database.Database,
  id: string,
  embedFn: (text: string) => Promise<Float32Array | null> = generateEmbedding
): Promise<boolean> {
  const row = db.prepare(`SELECT rowid, title, body, project, memory_type, decay_class FROM memories WHERE id = ?`).get(id) as
    | { rowid: number; title: string; body: string; project: string | null; memory_type: string; decay_class: string }
    | undefined;
  if (!row) return false;

  const vec = await embedFn(buildEmbedInput(row));
  if (!vec) return false; // no hash write — row stays stale, retries next pass

  try {
    // sqlite-vec rejects a bound parameter for the rowid primary key — it must
    // be a SQL literal. row.rowid is a SQLite integer, so interpolation is safe.
    db.prepare(`DELETE FROM memories_vec WHERE rowid = ?`).run(row.rowid);
    db.prepare(`INSERT INTO memories_vec(rowid, embedding) VALUES (${row.rowid}, ?)`).run(vecToBlob(normalize(vec)));
    // Hash is written only after the vector INSERT succeeds — never mark a row
    // hash-current without a vector behind it (D-003, D-008).
    db.prepare(`UPDATE memories SET embed_input_hash = ? WHERE id = ?`).run(embedInputHash(row), id);
    return true;
  } catch {
    return false; // memories_vec absent (sqlite-vec not loaded)
  }
}

/** Embed every memory lacking a vector. Mirrors the atoms embedding pass. */
export async function embedUnindexedMemories(
  db: Database.Database,
  embedFn: (text: string) => Promise<Float32Array | null> = generateEmbedding
): Promise<{ embedded: number; skipped: number }> {
  const tableExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories_vec'`
  ).get();
  if (!tableExists) return { embedded: 0, skipped: 0 };

  const rows = db.prepare(`
    SELECT id FROM memories
    WHERE superseded_by IS NULL AND rowid NOT IN (SELECT rowid FROM memories_vec)
  `).all() as { id: string }[];
  if (rows.length === 0) return { embedded: 0, skipped: 0 };

  // Warm up the model once before the bulk pass — waits for cold load rather
  // than flooding the loop with 500s while llama-swap loads the model. Only for
  // the real embedder: an injected embedFn has no dependency on llama-swap.
  if (embedFn === generateEmbedding) {
    const ready = await ensureEmbeddingModelReady();
    if (!ready) {
      console.warn('[embedUnindexedMemories] embedding model unavailable, skipping');
      return { embedded: 0, skipped: rows.length };
    }
  }

  let embedded = 0;
  let skipped = 0;
  for (const { id } of rows) {
    if (await embedMemory(db, id, embedFn)) embedded++;
    else {
      skipped++;
      console.warn(`[embedUnindexedMemories] no vector for memory ${id}`);
    }
  }
  return { embedded, skipped };
}

/** Reconfirm a memory — resets the decay clock and nudges confidence up. */
export function verifyMemory(db: Database.Database, id: string): boolean {
  const res = db.prepare(`
    UPDATE memories
    SET last_verified_at = datetime('now'),
        confidence = MIN(1.0, confidence + 0.1),
        updated_at = datetime('now')
    WHERE id = ?
  `).run(id);
  return res.changes > 0;
}

/**
 * Record whether a recalled memory helped — feeds the help-rate ranking term.
 * A helpful verdict also resets the decay clock: the memory was just shown to
 * be correct and useful, which is what reconfirmation means.
 */
export function recordFeedback(db: Database.Database, id: string, helped: boolean): boolean {
  const res = db.prepare(`
    UPDATE memories
    SET use_count = use_count + 1,
        help_count = help_count + @helped,
        confidence = MIN(1.0, confidence + @bump),
        last_verified_at = CASE WHEN @helped = 1 THEN datetime('now') ELSE last_verified_at END,
        updated_at = datetime('now')
    WHERE id = @id
  `).run({ helped: helped ? 1 : 0, id, bump: helped ? getNexusConfig().remember.helped_bump : 0 });
  return res.changes > 0;
}

/**
 * Find the most similar existing memory to a query vector (for dedup).
 * Expects a unit-normalized query vector; returns cosine similarity in [0,1].
 */
export function findSimilarMemory(
  db: Database.Database,
  queryVec: Float32Array,
  opts?: { scope?: AtomScope; project?: string | null; excludeId?: string; excludeSuperseded?: boolean; k?: number }
): { memory: Memory; similarity: number } | null {
  const tableExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories_vec'`
  ).get();
  if (!tableExists) return null;

  let rows: { rowid: number; distance: number }[];
  try {
    rows = db.prepare(`
      SELECT rowid, distance FROM memories_vec
      WHERE embedding MATCH json(?)
      ORDER BY distance
      LIMIT ?
    `).all(JSON.stringify(Array.from(queryVec)), opts?.k ?? 10) as { rowid: number; distance: number }[];
  } catch {
    return null;
  }

  for (const r of rows) {
    const row = db.prepare(`SELECT * FROM memories WHERE rowid = ?`).get(r.rowid) as Record<string, unknown> | undefined;
    if (!row) continue;
    const mem = rowToMemory(row);
    if (opts?.excludeId && mem.id === opts.excludeId) continue;
    if (opts?.excludeSuperseded && mem.superseded_by) continue;
    if (opts?.scope && mem.scope !== opts.scope) continue;
    if (opts?.project !== undefined && mem.project !== opts.project) continue;
    // Unit vectors: L2 distance d -> cosine similarity = 1 - d^2/2
    const similarity = Math.max(0, Math.min(1, 1 - (r.distance * r.distance) / 2));
    return { memory: mem, similarity };
  }
  return null;
}
