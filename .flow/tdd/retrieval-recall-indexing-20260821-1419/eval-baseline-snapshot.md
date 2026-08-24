# Eval baseline snapshot (pre-FEAT-ae)

Taken 2026-08-21, against the live DB while it is still on the FEAT-3d (current) build — before any FEAT-ae code exists or has opened the DB. This is the eval baseline, distinct from the CLI's own pre-embed snapshot (`snapshotBeforeReembed()` in `src/core/memory-reindex.ts`), which is taken later, after migration 19 has already applied, and remains the rollback artifact only.

## Snapshot

- **Absolute path:** `C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db`
- **Source live DB:** `C:\Users\Fran\.claude\memories\nexus.db`
- **Method:** `VACUUM INTO` run from a one-off node script against the live DB opened read-only with the current (FEAT-3d) `better-sqlite3` build, before `npm run build` or any FEAT-ae migration code existed in this worktree.

## Verification

|Check|Live DB|Snapshot|Match|
|-|-|-|-|
|`memories` row count|19344|19344|yes|
|max `schema_version.version`|18|18|yes (NOT 19 — confirmed pre-migration-19)|

`PRAGMA user_version` reads 0 on both (this project tracks schema state via the `schema_version` table, not the SQLite `user_version` pragma — `MAX(version)` from that table is the authoritative schema marker, confirmed 18/18 above).

## Usage

Every later eval task in this pipeline must read the snapshot path above rather than re-deriving it or using the CLI's pre-embed snapshot.

## Constraint until D-016 (post eval)

No `distill` or `consolidate` run may occur against the live DB between this snapshot (2026-08-21) and the post-FEAT-ae eval (D-016). Memory ids are content-addressed and survive a re-embed, but a merge (distill/consolidate) changes memory ids/content and would invalidate the id-level comparison the eval depends on.
