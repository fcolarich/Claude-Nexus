/**
 * Bulk re-embed sweep — recomputes embed_input_hash per memory and re-embeds
 * only rows whose hash is stale or missing a memories_vec row. Sequential,
 * per-row autocommit (D-013): never wraps the loop in one transaction, or a
 * long write lock would block live recallByQuery for the pass's duration.
 */

import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { embedMemory, embedInputHash, type EmbedInputRow } from './memories.js';
import { ensureEmbeddingModelReady, generateEmbedding } from './embeddings.js';

export interface MemoryReindexStats {
	total: number;
	unchanged: number; // hash matched AND a memories_vec row exists
	reembedded: number;
	failed: number; // embed model returned null; hash left untouched so the row retries
}

type ReindexRow = EmbedInputRow & { id: string; rowid: number; embed_input_hash: string | null };

export async function reindexMemories(
	db: Database.Database,
	opts: {
		force?: boolean;
		limit?: number;
		onProgress?: (done: number, total: number) => void;
		embedFn?: (text: string) => Promise<Float32Array | null>;
		ensureReadyFn?: () => Promise<boolean>;
	} = {}
): Promise<MemoryReindexStats> {
	const embedFn = opts.embedFn ?? generateEmbedding;
	// An injected embedFn has no dependency on llama-swap, so only the real
	// embedder gets the real readiness probe by default.
	const ensureReadyFn = opts.ensureReadyFn
		?? (embedFn === generateEmbedding ? ensureEmbeddingModelReady : async () => true);

	const stats: MemoryReindexStats = { total: 0, unchanged: 0, reembedded: 0, failed: 0 };

	// memories_vec is a virtual table created only when the vec0 extension is
	// available (see database.ts). If it's absent, there is nothing safe to
	// touch — bail out with zeroed stats rather than reading/writing memories.
	const vecTableExists = !!db
		.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories_vec'`)
		.get();
	if (!vecTableExists) {
		return stats;
	}

	const rows = db.prepare(`
		SELECT rowid, id, title, body, project, memory_type, decay_class, embed_input_hash
		FROM memories
		WHERE superseded_by IS NULL
		ORDER BY rowid
	`).all() as ReindexRow[];

	// `total` is always the full corpus size, regardless of opts.limit — it's
	// what "done" means for the whole sweep. `done`/opts.limit below cap how
	// many rows THIS invocation processes, i.e. one batch of a resumable sweep.
	stats.total = rows.length;

	// Warm up the model once before the bulk pass — waits for cold load rather
	// than flooding the loop with per-row failures while Ollama loads the model.
	const ready = await ensureReadyFn();
	if (!ready) {
		console.warn('[reindexMemories] embedding model unavailable, skipping');
		stats.failed = stats.total;
		return stats;
	}

	let done = 0;
	for (const row of rows) {
		if (opts.limit !== undefined && done >= opts.limit) {
			break;
		}

		const currentHash = embedInputHash(row);
		const hasVector = !!db.prepare(`SELECT 1 FROM memories_vec WHERE rowid = ?`).get(row.rowid);

		// A hash match alone is not proof of an indexed vector. force skips
		// both checks entirely — an operator escape hatch to re-embed everything.
		if (!opts.force && row.embed_input_hash === currentHash && hasVector) {
			stats.unchanged++;
		} else {
			// Delete the stale vector before embedding, so an interrupted row is
			// unambiguously stale rather than holding a vector that disagrees
			// with a written hash.
			db.prepare(`DELETE FROM memories_vec WHERE rowid = ?`).run(row.rowid);
			if (await embedMemory(db, row.id, embedFn)) {
				stats.reembedded++;
			} else {
				stats.failed++;
			}
		}

		done++;
		opts.onProgress?.(done, stats.total);
	}

	return stats;
}

/**
 * Snapshots the DB via VACUUM INTO before a destructive re-embed pass (D-015).
 * Refuses to overwrite an existing target — that would silently run a
 * destructive pass with no rollback. Returns the absolute snapshot path.
 */
export function snapshotBeforeReembed(db: Database.Database, dbPath: string): string {
	const dir = dirname(resolve(dbPath));
	// toISOString() contains ':' and '.', both illegal in a Windows path and
	// fatal to VACUUM INTO — replace them before composing the filename.
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const snapshotPath = join(dir, `nexus-${stamp}-pre-reembed.db`);

	if (existsSync(snapshotPath)) {
		throw new Error(`snapshotBeforeReembed: target already exists: ${snapshotPath}`);
	}

	const escaped = snapshotPath.replace(/\\/g, '/').replace(/'/g, "''");
	db.exec(`VACUUM INTO '${escaped}'`);

	return snapshotPath;
}
