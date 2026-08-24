# Database schema and migration framework

**Source**: src/core/database.ts

## Summary

This file defines Nexus's SQLite database initialization, schema versioning, and migration infrastructure. It opens a database at `~/.claude/memories/nexus.db`, applies pragmas for WAL mode (concurrent reads) and foreign key enforcement, and loads the sqlite-vec extension for vector search capabilities. The migration framework uses a numbered sequence of idempotent migrations stored in a `schema_version` table; each migration function checks the current version and runs pending migrations in order, recording success before proceeding. Migrations create core tables: `atoms` and `atom_links` (file-indexed knowledge artifacts); `memories` and `memory_links` (autonomous DB-owned memory engine); `sessions` and related tracking tables (session transcript management); `claims` (Phase 2 of structured memory, introduced in migration 15); and auxiliary tables for FTS5 full-text search (`atoms_fts`, `memories_fts`, `session_messages_fts`), vector embeddings (`atoms_vec`, `memories_vec`, `claims_vec` via sqlite-vec), and project tracking (`project_aliases`). Notable columns include `content_hash` on atoms and memories (present from baseline), `distilled_at` (migration 11, cursor for distill sweep progress), `claims_extracted_at` (migration 17, cursor for claim decomposition), `vcc_shrunk_at` and `vcc_shrunk_path` (migrations 10–12, session transcript compression tracking), and `identifiers` (migration 14, JSON array of code-like identifiers). Migrations are repair-safe: guarded ALTER TABLE statements catch pre-existing columns, and complex schema changes use foreign_keys=OFF + transaction + table recreation patterns to ensure idempotency. The file documents migration intent in comments but does not expose retrieval or recall logic.

## Key facts

- Database path is hardcoded to `~/.claude/memories/nexus.db` (line 7).
- Pragmas enable WAL mode for concurrent reads, foreign keys are ON, and busy_timeout is 30s (lines 24–26).
- sqlite-vec extension is loaded non-fatally; vector search is disabled if the extension fails to load (lines 29–33).
- Migration framework records every applied migration in `schema_version` table with version number, name, and applied_at timestamp (lines 80–94).
- `content_hash` column exists on both `atoms` and `memories` tables from baseline and is indexed (lines 118, 226, 467, 514).
- Migration 11 (`migrateDistillCursor`) adds `distilled_at` column to memories with index to track distill sweep progress; NULL means "never examined" (lines 554–556).
- Migration 14 (`migrateMemoryIdentifiers`) adds `identifiers` TEXT column (JSON array, default '[]') to memories for storing code-like identifiers extracted deterministically in code, never by model (lines 578–579).
- Migration 15 creates `claims` table with `memory_id`, `source_memory_id`, `fact`, `claim_type`, `identifiers`, `confidence`, validity windows (`valid_from`, `valid_until`, `expired_at`), and timestamps (lines 596–616).
- Migration 16 creates `claims_vec` virtual table for embeddings; comments note this is scoped to dedup cascade only, never queried by recall (lines 653–660, 675–686).
- Migration 17 adds `claims_extracted_at` cursor to memories; stamped BEFORE work and un-stamped only on backend failure, never on rejected extraction (lines 670–673).
- Vector search tables (atoms_vec, memories_vec, claims_vec) are all float[1024] and have DELETE triggers that cascade (lines 200, 520, 678).
- Migration 7 removes task support by dropping task-related columns and 'task' from atom_type CHECK; purges task rows; is append-only (idempotent even if called on already-taskfree DB) (lines 302–393).
- FTS5 tables (atoms_fts, memories_fts, session_messages_fts) maintain three-trigger update pattern: AFTER INSERT, AFTER DELETE, AFTER UPDATE (lines 180–195, 493–508, 727–732).
- migration_links.link_type CHECK extended in migration 15 to include 'same_as' (Neo4j-style pending-review dedup edge) and 'supersedes' (directional claim-graph-only) (lines 632–634).

## Open questions

- How is `content_hash` computed and by what caller? The schema stores it but the file does not define the hash algorithm.
- What determines which memories are candidates for `distilled_at` update? The cursor logic is described but the distill sweep's eligibility criteria are not stated.
- What will trigger actual claim-level dedup gate confirmation (confirmMemoryDuplicate) and how does the presence of claims change the flow of memory consolidation?
- How are `identifiers` populated on backfill for pre-migration-14 memories that already exist but have '[]' as default?
- Does the hash-based re-embed skip feature (FEAT-3d) use the existing `content_hash` column or require a new column, and if new, what is the migration plan?
- Is vector search required for the system to function, or is it truly optional when sqlite-vec fails to load?
- What is the relationship between migration 15's claims table and the existing memory dedup/consolidation logic; does consolidation now operate at claim level or still at memory level?
