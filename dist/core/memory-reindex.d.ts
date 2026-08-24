/**
 * Bulk re-embed sweep — recomputes embed_input_hash per memory and re-embeds
 * only rows whose hash is stale or missing a memories_vec row. Sequential,
 * per-row autocommit (D-013): never wraps the loop in one transaction, or a
 * long write lock would block live recallByQuery for the pass's duration.
 */
import Database from 'better-sqlite3';
export interface MemoryReindexStats {
    total: number;
    unchanged: number;
    reembedded: number;
    failed: number;
}
export declare function reindexMemories(db: Database.Database, opts?: {
    force?: boolean;
    limit?: number;
    onProgress?: (done: number, total: number) => void;
    embedFn?: (text: string) => Promise<Float32Array | null>;
    ensureReadyFn?: () => Promise<boolean>;
}): Promise<MemoryReindexStats>;
/**
 * Snapshots the DB via VACUUM INTO before a destructive re-embed pass (D-015).
 * Refuses to overwrite an existing target — that would silently run a
 * destructive pass with no rollback. Returns the absolute snapshot path.
 */
export declare function snapshotBeforeReembed(db: Database.Database, dbPath: string): string;
//# sourceMappingURL=memory-reindex.d.ts.map