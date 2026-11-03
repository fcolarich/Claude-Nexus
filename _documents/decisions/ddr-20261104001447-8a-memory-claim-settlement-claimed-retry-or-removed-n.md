---
id: DDR-20261104001447-8a
title: Memory claim settlement: claimed, retry or removed, never marked with none
type: ddr
date: 2026-11-04
status: accepted
supersedes: null
tags: ["claims", "decompose", "invariants", "inbox:60cbcb7627f6"]
---

**Decision:** A memory gets claims_extracted_at only through settleMemoryClaims. Backend no-answer (timeout or empty reply) yields 'retry' and the marker stays clear. A model answer that decomposes to nothing yields 'removed': review_status becomes 'rejected' (consolidate prunes it) and the marker is cleared. Only a real decomposition yields 'claimed'. Invariant: a memory never ends with zero claims and a set marker.

**Alternatives:** Stamp the marker before or regardless of the model answer (the old behaviour). Keep memories with zero claims in the corpus and tolerate them downstream. Retry undecomposable memories indefinitely.

**Reason:** The old paths stamped the marker regardless of the answer, so failed extractions looked finished forever and were never retried. A memory that cannot be decomposed carries no recallable fact, so removing it from the corpus is correct; a transient backend failure is not evidence about the memory and must be retried.

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
