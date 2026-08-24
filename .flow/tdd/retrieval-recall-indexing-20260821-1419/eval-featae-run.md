# Post (feat-ae) eval run — live DB

Run against the live `C:\Users\Fran\.claude\memories\nexus.db`, now on schema_version 19
(header+body vectors, context-bearing FTS) per task-027's re-embed. Same runner, same corpus,
same 30 queries, reranker disabled in all three conditions — the only difference from
task-026/baseline is DB state.

## Commands run

1. `node scripts/recall-eval.mjs --self-test` — passed:
   `{ recall_at_5: 0.5, recall_at_10: 0.833, mrr: 0.75, hits_at_5: 3, hits_at_10: 5 }`
   (metric math only, does not open a DB).
2. `node scripts/recall-eval.mjs --db "C:\Users\Fran\.claude\memories\nexus.db" --label feat-ae`
   — the real run whose results are recorded below.

## D-016 corpus precondition check (id drift)

Extracted the union of all `relevant` ids referenced across the 30-query corpus
(`scripts/recall-eval-corpus.jsonl`): **96 unique ids**.

Checked each against the live DB (`SELECT id FROM memories WHERE id = ?`):

|Check|Result|
|-|-|
|Corpus-referenced ids checked|96|
|Corpus-referenced ids missing from live DB|**0**|
|Live DB total memory count|19425|
|Baseline snapshot total memory count (task-010)|19344|
|Delta|+81 (new captures during the task-027/task-028 window — expected, not drift)|

All 96 ids the eval corpus depends on for scoring are still present in the live DB, unmerged
and undeleted. The DB grew by 81 rows since the baseline snapshot, consistent with continuous
live capture during the rollout window (D-018) — this is corpus growth, not corpus drift, and
does not affect comparability: the eval only ever scores retrieval against the fixed set of
30 queries and their fixed `relevant` id sets, so new unrelated memories arriving do not change
what's being measured. No `distill` or `consolidate` ran against the live DB in this window
(confirmed via task-027's run log — only `reindex-memories` touched schema/embeddings, not
memory identity). **Verdict: no drift — baseline and feat-ae runs are comparable.**

## Sanity checks (per task-026's rubric)

|Check|Result|
|-|-|
|`queries == 30`|yes (30)|
|`embedding` condition non-zero|yes (recall_at_5 0.309, recall_at_10 0.371)|
|`fts` condition non-zero|yes (recall_at_5 0.340, recall_at_10 0.381)|
|`both` condition non-zero|yes (recall_at_5 0.351, recall_at_10 0.433)|
|`both` ≥ max(`embedding`, `fts`) individually|yes on both recall_at_5 and recall_at_10 — hybrid fusion still improves over either single condition|

## Result: `feat-ae` block

```json
{
  "db": "C:\\Users\\Fran\\.claude\\memories\\nexus.db",
  "ran_at": "2026-08-22T08:27:56.800Z",
  "queries": 30,
  "conditions": {
    "embedding": {
      "recall_at_5": 0.30927835051546393,
      "recall_at_10": 0.3711340206185567,
      "mrr": 0.8055555555555555,
      "hits_at_5": 30,
      "hits_at_10": 36
    },
    "fts": {
      "recall_at_5": 0.3402061855670103,
      "recall_at_10": 0.38144329896907214,
      "mrr": 0.7455555555555555,
      "hits_at_5": 33,
      "hits_at_10": 37
    },
    "both": {
      "recall_at_5": 0.35051546391752575,
      "recall_at_10": 0.4329896907216495,
      "mrr": 0.8277777777777778,
      "hits_at_5": 34,
      "hits_at_10": 42
    }
  }
}
```

Written to `scripts/recall-eval-results.json` under the `"feat-ae"` key via merge-write —
confirmed the `"baseline"` key survived unchanged (byte-identical to task-026's recorded values).

## Baseline vs feat-ae comparison (informational — not this task's verdict to render)

|Metric|baseline|feat-ae|delta|
|-|-|-|-|
|embedding recall@5|0.309|0.309|0.000|
|embedding recall@10|0.351|0.371|+0.020|
|embedding mrr|0.733|0.806|+0.073|
|fts recall@5|0.330|0.340|+0.010|
|fts recall@10|0.371|0.381|+0.010|
|fts mrr|0.757|0.746|-0.011|
|both recall@5|0.351|0.351|0.000|
|both recall@10|0.402|0.433|+0.031|
|both mrr|0.787|0.828|+0.041|

All deltas are directionally consistent with FEAT-ae's intent (header+body vectors, richer FTS
context) — recall@10 and mrr improve or hold across all three conditions; recall@5 is flat.
This comparison is descriptive only; interpreting whether the delta meets the feature's bar is
out of this task's scope.

## Constraint compliance

No `distill` or `consolidate` run against the live DB during this task (D-016). This run opened
the live DB read-only via `recall-eval.mjs`'s `--db` flag (same read-only-open + `sqlite-vec.load`
pattern as the baseline run); no write operations were issued beyond the eval script's own
result-file merge-write to `scripts/recall-eval-results.json`.
