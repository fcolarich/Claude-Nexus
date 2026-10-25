# embeddinggemma vs mxbai: re-test plan (scratch, 2026-10-04)

Claim under test: "replace mxbai with embeddinggemma everywhere; better recall, faster, only cost is re-embedding".
Prior session (local_dbe52f36, 2026-09-24) said: hold off. This re-test checks that verdict on today's DB (4.5k live memories, 41.7k claims; both changed since).
Revised after an Opus 5.5 review (10 must-fix items applied, see bottom).

## Flaws in the prior run, fixed here
1. Same cosine floor (0.55) for both models. Now: floor sweep per model, floor chosen by cross-validation (pick on half the queries, score on the other half).
2. Point estimates on a small corpus. Now: paired bootstrap CIs, reported as descriptive only. Expect ~24 usable queries of 50 (resolveCorpus drops rows whose gold was superseded).
3. Reranker not captured. Now: pre-rerank pool gold recall + final injected set, live bge reranker; any embedding/rerank failure aborts the run.
4. Gemma prompt layout. One vector must serve retrieval AND dedup, so `gemma-sim` (symmetric `task: sentence similarity` both sides) is the only deployable candidate. `gemma-doc` (asymmetric prompts) is retrieval-only, kept as the upper bound for retrieval. mxbai also gets a prompted arm (`mxbai-qp`) so "prompting wins" is separable from "gemma wins".
5. Count-matched pair-set overlap (18-42%) is not quality. Now: blind Opus 5.5 labels on pairs sampled from each model's count-matched strata, precision per stratum with CI on the difference.

## Biases, named
- Strata: the DB was already consolidated/distilled at mxbai thresholds, so mxbai's top strata hold pairs its pipeline refused to merge; gemma's hold duplicates mxbai never surfaced. Tilts toward gemma.
- Historical merges (`hist`): positives were found with mxbai thresholds. Tilts toward mxbai. Reported next to the strata result as the opposing bound; thresholds matched on random same-project pair false-positive rate, not pair counts.
- Gold labels came from sampler candidates (likely mxbai retrieval), loose. Tilts toward mxbai.
- Labeller sees 1400 chars; embeddings see up to 1402 plus header.

## Phases (VACUUM INTO snapshots in C:/Fran/tmp-gemma; live DB never written)
- build: mxbai.db (superseded vectors purged, count asserted), gemma-doc.db, gemma-sim.db (memories_vec + claims_vec re-embedded). Wall time and vectors/s = real re-embed cost.
- retrieval x4 arms (mxbai, mxbai-qp, gemma-doc, gemma-sim): embedding-only, FTS+embedding, production recallByQuery floors 0..0.7.
- pairs: kNN pairs (memories k=20, claims k=10), strata by mxbai thresholds (memories 0.92/0.86/0.70/0.55; claims 0.98/0.92/0.78), 30 pairs per stratum per model, Fisher-Yates sampling, a/b order randomised, k-cap share reported per threshold (strata capped by k are flagged, not trusted), cross-project pairs tagged (production dedup is project-scoped, so same-project results are the ones that count).
- label: Opus 5.5 subagents, blind to model and cosine, 20% double-labelled for agreement.
- hist: 400 historical merges + 400 random same-project pairs, both models.
- score: precision per stratum (all / same-project), est TP from stratum size, diff CI; retrieval tables; compaction upper bound (union-find merges at 0.86/0.70).

## Decision rules (declared before running)
- Primary retrieval metric: production injection F1 at CV-selected floor. Embedding-only R@5/R@10/MRR are descriptive, no significance claims (forking paths).
- Dedup transfer safe only if gemma-sim same-project precision(dup) in strata 0-1 is not lower than mxbai by more than the CI half-width AND hist FP-matched merged-recall is within 0.10 of mxbai. Otherwise thresholds need labelled re-tuning.
- Compaction-first: report saved re-embed seconds (= merges x measured per-vector time); no opinion beyond the number.

## Non-goals
VRAM (per-process GPU memory unreadable here). No config/schema change, no live DB write. Invalidated claims stay in claims_vec for both models (symmetric).
