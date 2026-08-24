task-014: buildEmbedInput prepends context header, separate 200/1200 budgets
Reviewer verdict: PASS (Claude sonnet, after 2 revision rounds)
Gemini verdict: PASS (after fix; originally NEEDS_REVISION on 1402>1400 overflow + surrogate-pair blockers)
Timestamp: 2026-08-21
Files: src/core/memories.ts, src/core/memories.test.ts, src/core/embeddings.ts, src/core/embeddings.test.ts
