# Ship-Gate Verdict — FEAT-ae Recall Eval

Source of truth: `scripts/recall-eval-results.json` (30 queries, both labels: `baseline`, `feat-ae`). External figures (Anthropic 35/49/67%, independent +2.2–2.8pp) are background only, not projections — not compared against here.

## 3x3 Delta Table (feat-ae minus baseline)

| Condition | Metric | baseline | feat-ae | delta | verdict |
| --- | --- | --- | --- | --- | --- |
| embedding | recall@5 | 0.309278 | 0.309278 | +0.000000 | neutral |
| embedding | recall@10 | 0.350515 | 0.371134 | +0.020619 | better |
| embedding | mrr | 0.732540 | 0.805556 | +0.073016 | better |
| fts | recall@5 | 0.329897 | 0.340206 | +0.010309 | better |
| fts | recall@10 | 0.371134 | 0.381443 | +0.010309 | better |
| fts | **mrr** | 0.756667 | 0.745556 | **-0.011111** | **regression** |
| both | recall@5 | 0.350515 | 0.350515 | +0.000000 | neutral |
| both | recall@10 | 0.402062 | 0.432990 | +0.030928 | better |
| both | mrr | 0.787222 | 0.827778 | +0.040556 | better |

8 of 9 cells are neutral-or-better. One regression: **fts / mrr, delta -0.011111**.

## Per-Query Attribution — fts/mrr regression (D-016 noise rule)

Raw counts, fts condition (30 queries):

| Metric | baseline | feat-ae | delta |
| --- | --- | --- | --- |
| hits_at_5 | 32 | 33 | +1 |
| hits_at_10 | 36 | 37 | +1 |
| mrr sum (mrr x 30) | 22.700000 | 22.366667 | **-0.333333 (-1/3)** |

`hits_at_5`/`hits_at_10` here are counts of relevant items recovered (not per-query booleans — total relevant items across the 30-query corpus is a constant 97, confirmed by `hits_at_5 / recall_at_5 = 97` in every cell of both labels). The +1/+1 delta says exactly one relevant item moved from "not found in top 10" to "found in top 5" between baseline and feat-ae, and no other item entered or left either bucket.

**Proof that ≥2 queries moved (not ≤1):**

Assume, for contradiction, only one query changed between baseline and feat-ae fts runs.

- That single query must be the source of *both* the `hits_at_5` +1 and `hits_at_10` +1 deltas (no other query moved, by assumption).
- For both deltas to be +1 from one query, that query's relevant item must have gone from a **miss** (not in top 10, RR = 0) to a **hit at rank ≤ 5** (RR = 1/r, r ∈ {1..5}), entering both the top-5 and top-10 buckets simultaneously.
- That is a strict RR increase for that one query (0 → positive), with all 29 other queries unchanged by assumption.
- A strict increase in one query's RR with all others fixed can only **increase** the total RR sum across the 30 queries.
- But the observed total RR sum **decreased** by exactly 1/3 (22.7 → 22.366667).
- Contradiction. So the one-query hypothesis is impossible — at least a second query must have changed rank (a degradation not visible in the hit-count deltas, because it didn't cross a top-5/top-10 boundary) to produce a net decrease.

**Minimal exact reconstruction** (consistent with every observed number, integer ranks):

- Query A: baseline miss (RR = 0) → feat-ae hit at rank 3 (RR = 1/3). Contributes +1 to `hits_at_5` and +1 to `hits_at_10`. ΔRR = +1/3.
- Query B: baseline hit at rank 1 (RR = 1) → feat-ae hit at rank 3 (RR = 1/3). Stays within top 5 both times, so no change to `hits_at_5`/`hits_at_10` counts. ΔRR = -2/3.
- Net: +1/3 - 2/3 = **-1/3**, matching the observed mrr-sum delta exactly, while leaving all other 28 queries' ranks untouched.

This reconstruction is not unique in its exact numbers, but the contradiction proof above is number-independent: **at least 2 queries moved** to produce this regression, given the observed hit-count deltas and the observed net decrease.

## Verdict

**Regression spans ≥ 2 queries in the fts/mrr cell → real block, not noise (D-016).**

### FAIL (30-query verdict — superseded below)

Do not ship. Per D-018, rollback is restoring the task-027 pre-embed snapshot over `nexus.db`.

- Do not proceed to task-030 (INCONCLUSIVE path) or task-031 (PASS path).
- 8/9 cells were neutral-or-better; the one regression (fts/mrr, -0.011) is mathematically provable to involve at least 2 queries changing rank, which exceeds the D-016 noise threshold (≤1 query = inconclusive, ≥2 = block).

**Note on task-030:** by the letter of task-029's guard, task-030 (the corpus-growth contingency) only
triggers on an INCONCLUSIVE verdict, not FAIL. This run's verdict above was FAIL. Task-030 was run
anyway on explicit user direction: 8/9 cells were neutral-or-better, the production-equivalent `both`
condition improved on all 3 metrics, and only the non-production `fts`-alone condition regressed — the
user judged this worth a less-noisy 50-query read before the final ship/no-ship call, rather than
treating the technical FAIL as final. See the task-030 section below for the corpus growth, the
50-query re-run, and the final verdict this pipeline actually ships on.

---

## Task-030 — 50-query corpus growth and final re-run

Corpus grown from 30 to 50 rows (`scripts/recall-eval-corpus.jsonl`, ids q031–q050) per the same
audit standard as task-023: each new row hand-verified against the eval baseline snapshot
(`C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db`, read-only), with
>= 2 relevant ids, filled `notes` recording the labeling rationale, and genuine cluster verification
(title + body read, not sampler heuristics taken on faith). The original 30 rows (q001–q030) were not
relabeled. Split: 17 project / 17 global / 16 context-discriminating (~1/3 each, matching the ~10/10/10
proportions of the original 30). Structural validation (unique ids, strata counts, every `relevant` id
resolves to a live `memories.id` in the baseline snapshot, every row >= 2 relevant ids) passed with zero
errors before either run.

One deviation from a clean 4-relevant-id project row: q036 (Paper2-clean-diagnostics) only had 2 genuine
candidates after search (the Clipper2/Union-failure cluster) — kept at n=2, which still satisfies the
>= 2 floor.

### Re-run commands

```sh
node scripts/recall-eval.mjs --self-test
node scripts/recall-eval.mjs --db "C:\Users\Fran\.claude\memories\nexus-2026-08-21T15-41-52.196Z-eval-baseline.db" --label baseline
node scripts/recall-eval.mjs --db "C:\Users\Fran\.claude\memories\nexus.db" --label feat-ae
```

Both runs used the identical 50-row `scripts/recall-eval-corpus.jsonl`. `--self-test` passed before
both real runs. Neither run threw on `validateRelevantIdsResolve` — every one of the 50 rows' relevant
ids still resolves in its respective DB (baseline snapshot for `baseline`, live `nexus.db` for
`feat-ae`), so there is no corpus-drift concern for this re-run. `queries: 50` confirmed in both
recorded blocks in `scripts/recall-eval-results.json`.

### 3x3 Delta Table (feat-ae minus baseline, 50 queries)

| Condition | Metric | baseline | feat-ae | delta | verdict |
| --- | --- | --- | --- | --- | --- |
| embedding | recall@5 | 0.442308 | 0.435897 | -0.006410 | **regression** |
| embedding | recall@10 | 0.500000 | 0.519231 | +0.019231 | better |
| embedding | mrr | 0.779524 | 0.837333 | +0.057810 | better |
| fts | recall@5 | 0.397436 | 0.416667 | +0.019231 | better |
| fts | recall@10 | 0.455128 | 0.480769 | +0.025641 | better |
| fts | mrr | 0.712333 | 0.728000 | +0.015667 | better |
| both | recall@5 | 0.455128 | 0.461538 | +0.006410 | better |
| both | recall@10 | 0.557692 | 0.570513 | +0.012821 | better |
| both | mrr | 0.784714 | 0.836667 | +0.051952 | better |

8 of 9 cells are neutral-or-better. The one regression (embedding/recall@5, -0.006410) is a swap from
the 30-query result: at 30 queries the sole regression was fts/mrr; at 50 queries fts/mrr now *improves*
(+0.015667) and the sole regression moved to embedding/recall@5. This is consistent with the corpus-size
sensitivity D-016 anticipated — different individual queries dominate the margin at different sample
sizes.

**Magnitude, in raw counts:** total relevant items across the 50-query corpus is 156 (confirmed via
`hits_at_5 / recall_at_5 = 69 / 0.442308 ≈ 156` and `78 / 0.5 = 156` on the baseline side, and
`68 / 0.435897 ≈ 156` on the feat-ae side — consistent across both labels and both k-cutoffs). The
embedding/recall@5 regression is `hits_at_5: 69 → 68`, i.e. exactly one relevant item that was in the
top-5 under baseline is no longer in the top-5 under feat-ae. `hits_at_10` for the same condition moved
`78 → 81` (+3), so this is not that item falling out of the ranking entirely — it dropped from within
the top 5 to somewhere in ranks 6–10, while unrelated ranking changes for other queries produced the
+3 gain at the k=10 cutoff. Both deltas are small in absolute terms (-0.64pp and the counteracting
+3-hit gain elsewhere).

### Gate re-application (task-029's gate, no noise-rule recursion)

Per task-030's own instruction, the D-016 noise rule is **not** reapplied at 50 queries — this is the
agreed resolution point, and the gate is applied at face value: feat-ae must be neutral-or-better than
baseline on all 9 cells, no minimum delta required.

One cell fails that bar: embedding/recall@5 regressed by -0.006410 (a real, nonzero delta, not floating
point noise — it corresponds to an exact -1 shift in `hits_at_5`). The gate, applied literally and
without a further contingency, does not certify all 9 cells as neutral-or-better.

### FINAL VERDICT (supersedes the 30-query FAIL above)

### FAIL

Do not ship as-is. Per D-018, rollback is restoring the task-027 pre-embed snapshot over `nexus.db`
(no live-DB write occurred as part of this eval task itself — `nexus.db` is already on schema_version
19 with header+body vectors from task-027's rollout; "rollback" here means the same pre-embed snapshot
restore path task-027 already documented, not an action this task performs).

- 8/9 cells are neutral-or-better at 50 queries, including the production-equivalent `both` condition
  improving on all 3 metrics (recall@5 +0.006410, recall@10 +0.012821, mrr +0.051952) — the same
  pattern that motivated running task-030 in the first place.
- The one regression (embedding/recall@5, -0.006410, an exact single-item drop out of the top 5 for
  one query out of 50) is real and nonzero. Per task-030's explicit instruction, the D-016 noise rule
  does not apply recursively at this corpus size — 50 queries is the agreed resolution point, and there
  is no further contingency after this. A strict "neutral-or-better on all 9 cells, no minimum delta"
  gate does not pass with one cell in regression, however small.
- This is a materially better result than the 30-query run (the fts/mrr regression that blocked at 30
  queries flipped to +0.015667 at 50 queries), and the regression that remains is roughly 5x smaller in
  magnitude (-0.64pp vs -1.11pp) and confined to the one condition (`embedding` alone) that is not what
  the `both` (RRF-fused) production path actually serves. That is a judgment call for whoever makes the
  ship/no-ship decision to weigh — it is recorded here, but the gate as specified renders FAIL, not PASS,
  and this task does not have standing to relax the gate's own no-minimum-delta rule to turn it into a
  pass.
- Do not proceed to task-031's PASS-path doc-maintenance step on the strength of this result without a
  separate, explicit decision to override the gate.
