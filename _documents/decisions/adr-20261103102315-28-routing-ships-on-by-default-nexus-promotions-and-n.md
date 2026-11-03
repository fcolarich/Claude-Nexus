---
id: ADR-20261103102315-28
title: Routing ships on by default; nexus_promotions and nexus_mark_promoted are removed
type: adr
date: 2026-11-03
status: accepted
supersedes: ADR-016
tags: ["capture", "routing", "mcp", "rollout"]
---

**Decision:** capture.routing defaults to on (extraction_models.yaml and the code default), not off as the routing ADR (ADR-20261103095103-5c) states; NEXUS_ROUTING=off restores the legacy flow and vitest sets it for the legacy reflect tests. That ADR also says the apply script redacts; it does not, see ADR-20261103100008-6f. The nexus_promotions and nexus_mark_promoted MCP tools of ADR-016 and core/promotions.ts are removed, so ADR-016 no longer describes the code. The nexus-archivist scheduled task exists and stays in propose-only mode (capture.archivist_propose_only: true), so with routing on, entries accumulate in C:\Fran\_Inboxes and nothing is filed or retired until that flag is switched off.

**Alternatives:** Keep routing off until the fresh-sample marking passes 50% (the original plan; the user chose to ship it on). Leave ADR-016 as accepted (rejected: it documents tools that no longer exist).

**Reason:** The user decided routing can be on by default. Propose-only mode and the inbox lanes keep the effect reversible: no memory is retired and no repo is written until the user turns propose-only off after sampling the proposals.
