/**
 * Memory data layer — CRUD, embedding, and similarity for the `memories` table.
 * The autonomous memory engine's store. Used by the Reflector (capture) and,
 * later, by recall.
 */
import Database from 'better-sqlite3';
import type { Memory, MemoryType, DecayClass, ReviewStatus, AtomScope, PromotionTarget } from './types.js';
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
    identifiers?: string[];
}
/** Content-addressed id — identical (type, body) collapses to one row. */
export declare function computeMemoryId(memory_type: string, body: string): string;
/** Row shape needed to compose embed input. Fully decoupled from content_hash (D-003). */
export type EmbedInputRow = {
    title: string;
    body: string;
    project: string | null;
    memory_type: string;
    decay_class: string;
};
/**
 * Single composition point for the text handed to the embedding model.
 * Prepends contextHeader(row) (truncated to HEADER_MAX_CHARS) to the
 * title+body doc (truncated to BODY_MAX_CHARS). Inverting embedInputHash's
 * stability under project/type/decay changes is the intentional migration
 * trigger for the corpus re-embed (D-018).
 */
export declare function buildEmbedInput(row: EmbedInputRow): string;
/**
 * Fixed header template (D-010): `project: <project> | type: <memory_type> | decay: <decay_class>`.
 * Pure function, never persisted to memories.body. When row.project is NULL the
 * entire `project: ...` segment plus its trailing " | " delimiter is omitted — never
 * emit the literal string "null", which would inject a null token into every global
 * memory's index. Migration 19's CTX_SQL must emit a byte-identical string (D-010).
 * Wired into buildEmbedInput above, which prepends this header to the title+body doc.
 */
export declare function contextHeader(row: EmbedInputRow): string;
/** sha256 hex of buildEmbedInput(row) — over the composed string, never per-field. */
export declare function embedInputHash(row: EmbedInputRow): string;
/**
 * Serialize a vector for a sqlite-vec BLOB column. better-sqlite3 will not bind
 * a Float32Array directly — it must be handed the raw bytes as a Buffer.
 */
export declare function vecToBlob(v: Float32Array): Buffer;
/** Unit-normalize a vector so L2 distance maps cleanly to cosine similarity. */
export declare function normalize(v: Float32Array): Float32Array;
/** Insert a memory. Returns inserted=false if the content-addressed id already exists. */
export declare function insertMemory(db: Database.Database, input: MemoryInput): {
    id: string;
    inserted: boolean;
};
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
export declare function rememberBatch(db: Database.Database, items: BatchMemoryItem[], embed?: (id: string) => Promise<boolean>): Promise<{
    results: BatchResult[];
}>;
export declare function getMemory(db: Database.Database, id: string): Memory | undefined;
export declare function listMemories(db: Database.Database, opts?: {
    review_status?: ReviewStatus;
    project?: string;
    memory_type?: MemoryType;
    scope?: AtomScope;
    includeSuperseded?: boolean;
    limit?: number;
}): Memory[];
/**
 * Reconfirm an existing memory — the Reflector saw it again this session.
 * Nudges confidence up and resets the decay clock.
 */
export declare function touchMemory(db: Database.Database, id: string): void;
/** Hard-delete a memory and its vector row. Returns false if the id was absent. */
export declare function deleteMemory(db: Database.Database, id: string): boolean;
/** Generate + store a normalized embedding for one memory. Returns false if embedding unavailable. */
export declare function embedMemory(db: Database.Database, id: string, embedFn?: (text: string) => Promise<Float32Array | null>): Promise<boolean>;
/** Embed every memory lacking a vector. Mirrors the atoms embedding pass. */
export declare function embedUnindexedMemories(db: Database.Database, embedFn?: (text: string) => Promise<Float32Array | null>): Promise<{
    embedded: number;
    skipped: number;
}>;
/** Reconfirm a memory — resets the decay clock and nudges confidence up. */
export declare function verifyMemory(db: Database.Database, id: string): boolean;
/** Record whether a recalled memory helped — feeds the help-rate ranking term. */
export declare function recordFeedback(db: Database.Database, id: string, helped: boolean): boolean;
/**
 * Find the most similar existing memory to a query vector (for dedup).
 * Expects a unit-normalized query vector; returns cosine similarity in [0,1].
 */
export declare function findSimilarMemory(db: Database.Database, queryVec: Float32Array, opts?: {
    scope?: AtomScope;
    project?: string | null;
    excludeId?: string;
    excludeSuperseded?: boolean;
    k?: number;
}): {
    memory: Memory;
    similarity: number;
} | null;
//# sourceMappingURL=memories.d.ts.map