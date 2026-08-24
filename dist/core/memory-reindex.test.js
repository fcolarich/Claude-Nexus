import { describe, it, expect, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, embedMemory } from './memories.js';
import { reindexMemories, snapshotBeforeReembed } from './memory-reindex.js';
function freshDb() {
    const db = openDatabase(':memory:');
    initializeSchema(db);
    return db;
}
const baseMem = {
    memory_type: 'decision', scope: 'project', project: 'p', confidence: 0.8,
    decay_class: 'stable', review_status: 'approved',
    source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none',
};
function stubEmbedFn() {
    let calls = 0;
    const fn = async (_text) => {
        calls++;
        return new Float32Array(1024).fill(0.1);
    };
    return { fn, count: () => calls };
}
describe('reindexMemories', () => {
    it('reports unchanged with zero stub invocations when every row is already current', async () => {
        const db = freshDb();
        const a = insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const b = insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const seed = stubEmbedFn();
        await embedMemory(db, a.id, seed.fn);
        await embedMemory(db, b.id, seed.fn);
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: stub.fn });
        expect(stats).toEqual({ total: 2, unchanged: 2, reembedded: 0, failed: 0 });
        expect(stub.count()).toBe(0);
        db.close();
    });
    it('re-embeds exactly the one row whose body changed', async () => {
        const db = freshDb();
        const a = insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const b = insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const seed = stubEmbedFn();
        await embedMemory(db, a.id, seed.fn);
        await embedMemory(db, b.id, seed.fn);
        db.prepare(`UPDATE memories SET body = ? WHERE id = ?`).run('body a changed', a.id);
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: stub.fn });
        expect(stats).toEqual({ total: 2, unchanged: 1, reembedded: 1, failed: 0 });
        expect(stub.count()).toBe(1);
        db.close();
    });
    it('treats a NULL embed_input_hash as stale and re-embeds it', async () => {
        const db = freshDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: stub.fn });
        expect(stats).toEqual({ total: 1, unchanged: 0, reembedded: 1, failed: 0 });
        expect(stub.count()).toBe(1);
        db.close();
    });
    it('counts a row as stale when the hash matches but memories_vec has no row for it', async () => {
        const db = freshDb();
        const a = insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const seed = stubEmbedFn();
        await embedMemory(db, a.id, seed.fn);
        const row = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(a.id);
        db.prepare(`DELETE FROM memories_vec WHERE rowid = ?`).run(row.rowid);
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: stub.fn });
        expect(stats).toEqual({ total: 1, unchanged: 0, reembedded: 1, failed: 0 });
        expect(stub.count()).toBe(1);
        db.close();
    });
    it('counts a failure without aborting the pass, leaving the hash untouched', async () => {
        const db = freshDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const failFn = async (_text) => null;
        const stats = await reindexMemories(db, { embedFn: failFn });
        expect(stats).toEqual({ total: 2, unchanged: 0, reembedded: 0, failed: 2 });
        const rows = db.prepare(`SELECT embed_input_hash FROM memories`).all();
        expect(rows.every((r) => r.embed_input_hash === null)).toBe(true);
        db.close();
    });
    it('force: true re-embeds every row even when hashes and vectors are current', async () => {
        const db = freshDb();
        const a = insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const b = insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const seed = stubEmbedFn();
        await embedMemory(db, a.id, seed.fn);
        await embedMemory(db, b.id, seed.fn);
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { force: true, embedFn: stub.fn });
        expect(stats).toEqual({ total: 2, unchanged: 0, reembedded: 2, failed: 0 });
        expect(stub.count()).toBe(2);
        db.close();
    });
    it('limit caps rows processed, not total reported for the corpus', async () => {
        const db = freshDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        insertMemory(db, { ...baseMem, title: 'C', body: 'body c' });
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { limit: 2, embedFn: stub.fn });
        expect(stats.total).toBe(3);
        expect(stats.reembedded).toBe(2);
        expect(stub.count()).toBe(2);
        db.close();
    });
    it('invokes onProgress once per processed row', async () => {
        const db = freshDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const calls = [];
        const stub = stubEmbedFn();
        await reindexMemories(db, { embedFn: stub.fn, onProgress: (done, total) => calls.push([done, total]) });
        expect(calls).toEqual([[1, 2], [2, 2]]);
        db.close();
    });
    it('when the embedding model is not ready, warns and marks every row failed without deleting vectors', async () => {
        const db = freshDb();
        const a = insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const seed = stubEmbedFn();
        await embedMemory(db, a.id, seed.fn);
        const row = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(a.id);
        const before = db.prepare(`SELECT 1 FROM memories_vec WHERE rowid = ?`).get(row.rowid);
        expect(before).toBeTruthy();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, {
            embedFn: stub.fn,
            ensureReadyFn: async () => false,
        });
        expect(stats).toEqual({ total: 1, unchanged: 0, reembedded: 0, failed: 1 });
        expect(stub.count()).toBe(0);
        expect(warnSpy).toHaveBeenCalled();
        const after = db.prepare(`SELECT 1 FROM memories_vec WHERE rowid = ?`).get(row.rowid);
        expect(after).toBeTruthy();
        warnSpy.mockRestore();
        db.close();
    });
    it('returns zeroed stats without touching anything when memories_vec is absent', async () => {
        const db = freshDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        db.exec(`DROP TABLE memories_vec`);
        const stub = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: stub.fn });
        expect(stats).toEqual({ total: 0, unchanged: 0, reembedded: 0, failed: 0 });
        expect(stub.count()).toBe(0);
        db.close();
    });
});
describe('snapshotBeforeReembed', () => {
    let tmpDir;
    afterEach(() => {
        if (tmpDir)
            rmSync(tmpDir, { recursive: true, force: true });
    });
    function fileDb() {
        tmpDir = mkdtempSync(join(tmpdir(), 'nexus-reindex-'));
        const dbPath = join(tmpDir, 'nexus.db');
        const db = openDatabase(dbPath);
        initializeSchema(db);
        return { db, dbPath };
    }
    it('produces an openable DB whose memories row count matches the source', () => {
        const { db, dbPath } = fileDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        insertMemory(db, { ...baseMem, title: 'B', body: 'body b' });
        const snapshotPath = snapshotBeforeReembed(db, dbPath);
        const snapshot = new Database(snapshotPath, { readonly: true });
        const { count } = snapshot.prepare(`SELECT COUNT(*) as count FROM memories`).get();
        expect(count).toBe(2);
        snapshot.close();
        db.close();
    });
    it('throws when the target snapshot path already exists', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-21T12:00:00.000Z'));
            const { db, dbPath } = fileDb();
            insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
            const first = snapshotBeforeReembed(db, dbPath);
            expect(() => snapshotBeforeReembed(db, dbPath)).toThrow();
            // second call happened at the identical frozen timestamp, so it hit
            // the same path as the first — confirms both calls agree on naming.
            expect(first).toContain('2026-08-21');
            db.close();
        }
        finally {
            vi.useRealTimers();
        }
    });
    it('returns a path containing no colon', () => {
        const { db, dbPath } = fileDb();
        insertMemory(db, { ...baseMem, title: 'A', body: 'body a' });
        const snapshotPath = snapshotBeforeReembed(db, dbPath);
        const basename = snapshotPath.split(/[\\/]/).pop();
        expect(basename.includes(':')).toBe(false);
        db.close();
    });
});
//# sourceMappingURL=memory-reindex.test.js.map