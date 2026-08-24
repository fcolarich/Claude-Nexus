/**
 * FEAT-ae integration test — proves migration 18 (embed_input_hash sweep) and
 * migration 19 (memories_fts context column) compose over one lifecycle: the
 * same context header feeds both the embed input and the FTS index, and a
 * decay_class-only change now invalidates both (inverting the assertion
 * task-008's memory-reindex.integration.test.ts deliberately left as
 * "unchanged" at FEAT-3d, before buildEmbedInput consumed decay_class).
 * Kept in its own file so it does not collide with that FEAT-3d test.
 */
export {};
//# sourceMappingURL=fts-context.integration.test.d.ts.map