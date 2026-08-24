/**
 * FEAT-ae integration test — proves migration 18 (embed_input_hash sweep) and
 * migration 19 (memories_fts context column) compose over one lifecycle: the
 * same context header feeds both the embed input and the FTS index, and a
 * decay_class-only change now invalidates both (inverting the assertion
 * task-008's memory-reindex.integration.test.ts deliberately left as
 * "unchanged" at FEAT-3d, before buildEmbedInput consumed decay_class).
 * Kept in its own file so it does not collide with that FEAT-3d test.
 */
import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema, LATEST_SCHEMA_VERSION } from './database.js';
import { insertMemory, embedMemory, contextHeader } from './memories.js';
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
    const received = [];
    const fn = async (text) => {
        received.push(text);
        return new Float32Array(1024).fill(0.1);
    };
    return { fn, received };
}
describe('FEAT-ae integration: migrations 18+19 compose, header flows to both indexes', () => {
    it('runs the full cycle over a temp DB with a stub embedFn', async () => {
        // 1. Init a fresh DB through the normal migration entrypoint.
        const db = openDatabase(':memory:');
        initializeSchema(db);
        expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(19);
        const schemaVersion = db.prepare(`SELECT MAX(version) AS v FROM schema_version`).get();
        expect(schemaVersion.v).toBeGreaterThanOrEqual(19);
        const ftsCols = db.prepare(`PRAGMA table_info(memories_fts)`).all();
        expect(ftsCols).toHaveLength(4);
        expect(ftsCols.map((c) => c.name)).toEqual(['title', 'body', 'tags', 'context']);
        // 2. Insert memories across projects (including project NULL), memory_types, decay_classes.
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
        const ftsRowFor = (id) => {
            const rowid = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(id).rowid;
            return db.prepare(`SELECT context FROM memories_fts WHERE rowid = ?`).get(rowid);
        };
        expect(ftsRowFor(a.id).context).toBe('project: proj-1 | type: decision | decay: stable');
        expect(ftsRowFor(b.id).context).toBe('project: proj-2 | type: preference | decay: architecture');
        expect(ftsRowFor(c.id).context.length).toBeGreaterThan(0);
        expect(ftsRowFor(c.id).context.startsWith('type:')).toBe(true);
        // 3. embedMemory each; the stub must receive contextHeader(row) + "\n\n" + doc.
        const seed = stubEmbedFn();
        for (const { id, row } of [
            { id: a.id, row: { title: 'A', body: 'body a', project: 'proj-1', memory_type: 'decision', decay_class: 'stable' } },
            { id: b.id, row: { title: 'B', body: 'body b', project: 'proj-2', memory_type: 'preference', decay_class: 'architecture' } },
            { id: c.id, row: { title: 'C', body: 'body c', project: null, memory_type: 'insight', decay_class: 'implementation' } },
        ]) {
            expect(await embedMemory(db, id, seed.fn)).toBe(true);
            const text = seed.received[seed.received.length - 1];
            expect(text.startsWith(`${contextHeader(row)}\n\n`)).toBe(true);
        }
        // 4. decay_class-only change, no body change. The memories_au trigger must
        // re-derive `context` in FTS immediately (no sweep needed) AND the stored
        // embed_input_hash must go stale so reindexMemories re-embeds exactly this
        // row — the inversion of task-008's FEAT-3d assertion.
        db.prepare(`UPDATE memories SET decay_class = 'stable' WHERE id = ?`).run(b.id);
        expect(ftsRowFor(b.id).context).toBe('project: proj-2 | type: preference | decay: stable');
        const sweep = stubEmbedFn();
        const stats = await reindexMemories(db, { embedFn: sweep.fn });
        expect(stats).toEqual({ total: 3, unchanged: 2, reembedded: 1, failed: 0 });
        expect(sweep.received).toHaveLength(1);
        expect(sweep.received[0].startsWith(`${contextHeader({ title: 'B', body: 'body b', project: 'proj-2', memory_type: 'preference', decay_class: 'stable' })}\n\n`)).toBe(true);
        // 5. Delete a memory; its FTS row must be gone (contentful DELETE idiom).
        const cRowid = db.prepare(`SELECT rowid FROM memories WHERE id = ?`).get(c.id).rowid;
        db.prepare(`DELETE FROM memories WHERE id = ?`).run(c.id);
        const afterDelete = db.prepare(`SELECT rowid FROM memories_fts WHERE rowid = ?`).get(cRowid);
        expect(afterDelete).toBeUndefined();
        db.close();
    });
});
//# sourceMappingURL=fts-context.integration.test.js.map