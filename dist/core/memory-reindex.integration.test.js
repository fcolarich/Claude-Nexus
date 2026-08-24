/**
 * FEAT-3d lifecycle integration test — the automated form of design.md's
 * success criteria SC1 and SC2 (migration + embed + mutate + sweep
 * interacting), which no single unit test can express. Unit-level branch
 * coverage for reindexMemories itself lives in memory-reindex.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema, LATEST_SCHEMA_VERSION } from './database.js';
import { insertMemory, embedMemory } from './memories.js';
import { reindexMemories } from './memory-reindex.js';
const baseMem = {
    scope: 'project',
    confidence: 0.8,
    review_status: 'approved',
    source_session_id: null,
    discovered_from: null,
    tags: [],
    promotion_target: 'none',
};
function stubEmbedFn() {
    let calls = 0;
    const fn = async (_text) => {
        calls++;
        return new Float32Array(1024).fill(0.1);
    };
    return { fn, count: () => calls };
}
describe('FEAT-3d lifecycle: migration + embed + mutate + sweep', () => {
    it('runs the full cycle described by design.md SC1/SC2', async () => {
        // 1. Init a fresh DB through the normal migration entrypoint.
        const db = openDatabase(':memory:');
        initializeSchema(db);
        expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(18);
        const schemaVersion = db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get();
        expect(schemaVersion.v).toBeGreaterThanOrEqual(18);
        const cols = db.prepare(`PRAGMA table_info(memories)`).all();
        expect(cols.some((c) => c.name === 'embed_input_hash')).toBe(true);
        // 2. Insert several memories across projects, memory_types, decay_classes.
        const seed = stubEmbedFn();
        const a = insertMemory(db, {
            ...baseMem, title: 'A', body: 'body a', project: 'proj-1',
            memory_type: 'decision', decay_class: 'stable',
        });
        const b = insertMemory(db, {
            ...baseMem, title: 'B', body: 'body b', project: 'proj-2',
            memory_type: 'preference', decay_class: 'architecture',
        });
        const c = insertMemory(db, {
            ...baseMem, title: 'C', body: 'body c', project: null,
            memory_type: 'insight', decay_class: 'implementation',
        });
        for (const id of [a.id, b.id, c.id]) {
            expect(await embedMemory(db, id, seed.fn)).toBe(true);
        }
        const hashes = db.prepare(`SELECT embed_input_hash FROM memories`).all();
        expect(hashes.length).toBe(3);
        expect(hashes.every((r) => r.embed_input_hash !== null)).toBe(true);
        // 3. A sweep over an unchanged corpus reports everything unchanged, with
        // zero stub invocations — buildEmbedInput's identity behaviour holds.
        const sweep1 = stubEmbedFn();
        const stats1 = await reindexMemories(db, { embedFn: sweep1.fn });
        expect(stats1).toEqual({ total: 3, unchanged: 3, reembedded: 0, failed: 0 });
        expect(sweep1.count()).toBe(0);
        // 4a. decay_class alone changes, body untouched. FEAT-ae's contextHeader
        // (memories.ts) prepends project/type/decay to buildEmbedInput, so a
        // decay_class-only change now invalidates embed_input_hash — one reembed.
        db.prepare(`UPDATE memories SET decay_class = 'stable' WHERE id = ?`).run(b.id);
        const sweep2 = stubEmbedFn();
        const stats2 = await reindexMemories(db, { embedFn: sweep2.fn });
        expect(stats2).toEqual({ total: 3, unchanged: 2, reembedded: 1, failed: 0 });
        expect(sweep2.count()).toBe(1);
        // 4b. Now a body change on a different row — exactly one reembed.
        db.prepare(`UPDATE memories SET body = ? WHERE id = ?`).run('body c changed', c.id);
        const sweep3 = stubEmbedFn();
        const stats3 = await reindexMemories(db, { embedFn: sweep3.fn });
        expect(stats3).toEqual({ total: 3, unchanged: 2, reembedded: 1, failed: 0 });
        expect(sweep3.count()).toBe(1);
        // 5. Naturally go stale via a body-hash mismatch (same mechanism as 4b),
        // this time on `a` — then make the stub fail that one row's embed.
        db.prepare(`UPDATE memories SET body = ? WHERE id = ?`).run('body a changed', a.id);
        const rowAHashBefore = db.prepare(`SELECT embed_input_hash FROM memories WHERE id = ?`).get(a.id).embed_input_hash;
        const failFn = async (_text) => null;
        const sweep4 = await reindexMemories(db, { embedFn: failFn });
        // Only `a` is stale; the other two rows remain unchanged.
        expect(sweep4).toEqual({ total: 3, unchanged: 2, reembedded: 0, failed: 1 });
        const rowAAfter = db.prepare(`SELECT embed_input_hash FROM memories WHERE id = ?`).get(a.id);
        // Failed row's hash is left untouched (never marked current without a vector) — still stale.
        expect(rowAAfter.embed_input_hash).toBe(rowAHashBefore);
        // A second sweep, with a working stub, retries only the still-stale row.
        const sweep5 = stubEmbedFn();
        const stats5 = await reindexMemories(db, { embedFn: sweep5.fn });
        expect(stats5).toEqual({ total: 3, unchanged: 2, reembedded: 1, failed: 0 });
        expect(sweep5.count()).toBe(1);
        db.close();
    });
});
//# sourceMappingURL=memory-reindex.integration.test.js.map