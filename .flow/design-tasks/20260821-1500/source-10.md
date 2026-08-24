# Source 10 — Web search: external contextual-retrieval benchmark evidence beyond Anthropic's post

Source: `WebSearch` query "contextual retrieval embedding RAG benchmark 2026 short text chunks context header prepend evaluation"

## Key facts

- Contextual RAG (chunk + LLM-generated context summary at index time, vs. embedding chunks in isolation) is now a broadly cited pattern beyond Anthropic's original post — described in multiple 2026 sources as helping "disambiguate semantically similar fragments" and improving fine-grained query-to-content matching.

- One cited figure, independent of Anthropic's post: contextual retrieval improves **dense retrieval by +2.8pp Recall@5** and **hybrid retrieval by +2.2pp**, from prepending LLM-generated context summaries at indexing time. This is a materially smaller effect size than Anthropic's headline 35–67% *failure-reduction* figures — the two are not directly comparable metrics (percentage-point Recall@5 gain vs. percentage reduction in retrieval failures), but it is independent directional evidence that the effect, while real, may be far more modest than the headline numbers suggest, especially outside Anthropic's specific benchmark setup.

- Multiple 2026 RAG-benchmark sources emphasize that reported gains from contextual-retrieval techniques are benchmark- and corpus-dependent (chunk length, domain, embedding model), reinforcing FEAT-ae's own caveat that Nexus-specific validation (step 3) is required before trusting any external magnitude as a projection for Nexus's short, typed, already-structured memory records — which are a different regime (already atomic, typed, short) than the long-document chunking scenarios most contextual-retrieval benchmarks (including Anthropic's) were built around.

- No source found directly benchmarking contextual-retrieval-style prepending on short, already-atomic/typed records (Nexus's actual shape) as opposed to arbitrary document chunks — this is a genuine evidence gap, not just an Anthropic-specific caveat. Anthropic's technique was designed for chunks pulled out of long documents, which lose surrounding context by construction; Nexus memories are already short, self-contained, typed records, so the mechanism's core justification (recovering lost document context) may transfer only partially.

## Open questions raised

- Given Nexus memories are already short/typed/atomic (unlike the long-document chunks Anthropic's technique targets), is the marginal benefit of a context header prepend likely to be smaller than the general literature suggests? Should the design doc explicitly frame FEAT-ae's expected effect size as "unknown, possibly modest" pending step 3, rather than implicitly anchoring on the 35–67% figures even as an upper bound?
- Should the evaluation plan (step 3) include a **Recall@k / MRR-style metric on a held-out query set**, in addition to or instead of qualitative recall-quality spot checks, to get a comparable number to the wider literature (+2.2–2.8pp Recall@5 range) rather than just "better or worse than baseline"?
