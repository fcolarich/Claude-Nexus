task-030: grow corpus to 50 queries, re-run both labels, final gate
Reviewer verdict: PASS (data/math independently verified)
Result: FAIL again (terminal, no further contingency) - fts/mrr flipped positive (+0.0157), NEW single-query regression in embedding/recall@5 (-0.0064, exact 69->68 drop out of 156)
Timestamp: 2026-08-24
Files: scripts/recall-eval-corpus.jsonl, scripts/recall-eval-results.json, .flow/tdd/retrieval-recall-indexing-20260821-1419/eval-verdict.md

FINAL USER DECISION (2026-08-24): SHIP. Overriding literal gate FAIL -- production-equivalent 'both' condition improved on all 3 metrics in both the 30q and 50q runs; the only regressions seen were single-query flips in non-production conditions (fts at 30q, embedding at 50q), consistent with corpus-size noise rather than a systematic FEAT-ae problem. Proceeding to task-031.
