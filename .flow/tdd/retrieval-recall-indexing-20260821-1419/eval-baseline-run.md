# Baseline eval run (pre-FEAT-ae)

Run against the eval baseline snapshot (see `eval-baseline-snapshot.md`), before the corpus
re-embed and before any FEAT-ae migration/re-embed code has touched the live DB. Measures the
pre-change state: body-only vectors AND the pre-migration-19 three-column FTS index.

## Commands run

1. `node scripts/recall-eval.mjs --self-test` — passed both before and after the fixes below
   (metric math only, does not open a DB).
2. `node scripts/recall-eval.mjs --db "C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db" --label baseline`
   — the real run whose results are recorded below.

## Fixes required to `scripts/recall-eval.mjs` during this task (out-of-scope decisions, both approved)

Two blocking issues surfaced on the first real `--db` run; both required editing
`scripts/recall-eval.mjs`, which was not originally in task-026's file scope. Both fixes were
raised as `needs_decision` and approved by the coordinator before being applied.

1. **Missing sqlite-vec extension load.** The script opened the DB with plain
   `new Database(args.db, { readonly: true })` and never loaded the `sqlite-vec` extension
   before querying the `memories_vec` vec0 virtual table, unlike `src/core/database.ts`'s
   `getDb()`. First run failed outright: `recall-eval failed: no such module: vec0`. Fixed by
   adding a non-fatal `sqliteVec.load(db)` right after the readonly `Database` open, mirroring
   `getDb()`'s try/catch pattern.

2. **Degenerate FTS query construction.** After fix #1, the `fts` condition returned an exact
   flat 0.0 (recall_at_5, recall_at_10, mrr, hits all zero) across all 30 queries — the sanity
   check this task requires ("a flat 0.0 in any condition means the query path is broken, not
   that retrieval is bad"). Root cause: `runFtsCondition` used production's
   `sanitizeFts5Query` (`src/core/search.ts`), which quotes every token and lets FTS5's
   implicit AND between quoted phrases apply. The eval corpus is 13-20 word natural-language
   questions (e.g. "In this project, what conventions should I follow for..."); ANDing every
   token — including stopwords like "in"/"this"/"what" — means no memory in the corpus ever
   satisfies all of them. Confirmed the FTS index itself was healthy (`MATCH 'shaders'` alone
   returned 724 hits) before concluding this was a query-construction defect, not a data
   problem.

   Per the coordinator's decision, production's `sanitizeFts5Query` was **not** touched (its
   AND-of-all-tokens behavior is intentional for production's short real-user queries and has
   been flagged separately as its own follow-up investigation, out of this pipeline's scope).
   Instead, `scripts/recall-eval.mjs` now has its own local, eval-only sanitizer
   (`localFtsSanitize`): strips a stopword list, then joins the remaining content tokens with
   OR instead of AND. This is documented in-file as deliberately different from production's
   sanitizer and not to be reused outside this eval script.

Both fixes are confined to `scripts/recall-eval.mjs`. No production source file
(`src/core/*.ts`) was modified.

## Sanity checks (per task-026)

|Check|Result|
|-|-|
|`queries == 30`|yes (30)|
|`embedding` condition non-zero|yes (recall_at_5 0.309, recall_at_10 0.351)|
|`fts` condition non-zero|yes (recall_at_5 0.330, recall_at_10 0.371) — degenerate 0.0 only before the `localFtsSanitize` fix above|
|`both` condition non-zero|yes (recall_at_5 0.351, recall_at_10 0.402)|
|`both` ≥ max(`embedding`, `fts`) individually|yes — hybrid fusion improves over either single condition on both recall_at_5 and recall_at_10, as expected|
|Snapshot mtime unchanged after run|yes — `2026-08-21 17:42:08.466169700 +0200` before and after every run (self-test does not open a DB; both real `--db` runs, pre- and post-fix, left the file's mtime untouched — confirms read-only open, no migration applied)|

## Result: `baseline` block

```json
{
  "db": "C:/Users/Fran/.claude/memories/nexus-2026-08-21T15-41-52.196Z-eval-baseline.db",
  "ran_at": "2026-08-21T21:33:27.258Z",
  "queries": 30,
  "conditions": {
    "embedding": {
      "recall_at_5": 0.30927835051546393,
      "recall_at_10": 0.35051546391752575,
      "mrr": 0.7325396825396825,
      "hits_at_5": 30,
      "hits_at_10": 34
    },
    "fts": {
      "recall_at_5": 0.32989690721649484,
      "recall_at_10": 0.3711340206185567,
      "mrr": 0.7566666666666665,
      "hits_at_5": 32,
      "hits_at_10": 36
    },
    "both": {
      "recall_at_5": 0.35051546391752575,
      "recall_at_10": 0.4020618556701031,
      "mrr": 0.7872222222222223,
      "hits_at_5": 34,
      "hits_at_10": 39
    }
  }
}
```

Written to `scripts/recall-eval-results.json` under the `"baseline"` key (merge-write — the
`"feat-ae"` key, when it exists later, will not clobber this).

## Constraint compliance

No `distill` or `consolidate` run against the live DB during this task (D-016). This run opened
only the read-only snapshot at
`C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db`, never
`nexus.db`.
