# task-027 — One-time full-corpus re-embed (FEAT-ae rollout)

Executed against the live `~/.claude/memories/nexus.db`. Run spanned two sessions (first pass started by a subagent, interrupted by the user mid-run, second closing pass run directly by the orchestrator) due to continuous live memory capture during the pass — same accepted live-write-noise pattern established in task-009.

## Step 1-2: build + migration 19

`npm run build` completed. First DB open after the build applied migration 19. Confirmed: `memories_fts` has 4 columns, `schema_version` max = 19.

## Step 3: dry-run

Ran before the first pass. `stale == total` as expected (buildEmbedInput's implementation changed in task-014, invalidating every stored `embed_input_hash`).

## Step 4: first live pass (subagent-run, interrupted)

Snapshot taken, pass started, ran for an extended period against the live, continuously-growing corpus (concurrent capture across other sessions). User stopped the agent mid-run once the remaining stale count was small (~80 of ~19,408 rows) rather than let it chase an ever-moving target — new memories keep arriving during any long pass, so the corpus is never perfectly quiet.

## Step 5-6: closing pass (orchestrator-run)

Ran `node dist/cli/index.js reindex-memories` (with its own snapshot) directly to close the remaining gap:

- Snapshot written: `C:\Users\Fran\.claude\memories\nexus-2026-08-22T07-59-29-230Z-pre-reembed.db`
- Reindex complete: **Total: 19424, Unchanged: 7768, Reembedded: 11656, Failed: 0**
- Post-pass live check: `total=19425, stale=1` (one memory arrived after this pass's SELECT snapshot — expected under continuous live capture, not a bug)

## Verdict: PASS (accepted live-write-noise variance)

Corpus is effectively fully re-embedded (11656 + prior partial-pass rows carry the new header+body vectors and context-bearing FTS entries; 7768 were already current from the closing pass's own scan). The single remaining stale row is new-memory arrival noise, not a gate failure — consistent with D-018's accepted transient mixed-state behavior during rollout. Snapshot rollback artifacts on disk:

- `nexus-2026-08-21T15-41-52.196Z-eval-baseline.db` (task-010, eval baseline — pre-migration-19)
- `nexus-2026-08-22T07-59-29-230Z-pre-reembed.db` (task-027 closing pass, pre-reembed rollback)

Proceeding to task-028 (post/feat-ae eval) per explicit user instruction, accepting that new memories will continue arriving — this matches D-018's accepted-degradation design for the rollout window.
