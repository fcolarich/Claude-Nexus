---
id: DDR-20261019225703-8b
title: Memories retire on evidence: never-helped floor, dead file refs, model-resolved contradictions
type: ddr
date: 2026-10-19
status: accepted
supersedes: DDR-005
tags: ["governance", "contradiction", "decay", "retirement"]
---

**Decision:** consolidateMemories now (1) floors confidence to 0.1 for memories with >=3 judged recalls and 0 helped (each nexus_verify adds 0.1 back; only verdicts recorded after the memory was created count; re-applied only after new not-helped verdicts), (2) halves confidence once for project memories whose every referenced file is gone from the repo (git ls-files suffix match), (3) after a confirmed contradiction, asks the model a second, separate question: is one side outdated? On 1 or 2 it supersedes that side (supersedes link); on none both stay live and flagged.

**Alternatives:** Flag-only contradictions (DDR-005): conflicts piled up unresolved. Auto-superseding on the conflict verdict alone: rejected, the false-positive concern from DDR-005 still holds. Superseding dead-ref memories: rejected, a failure or decision about deleted code can still matter. Usage-based retirement without judgements: non-use is not irrelevance, recall is query-driven.

**Reason:** Live corpus is 4142 memories; nothing retired a memory that stopped being true. 23 memories had >=3 judgements and never helped. A dry run of the dead-ref check on the live DB flagged 61 memories, mostly renamed doc trees and deleted scripts.
