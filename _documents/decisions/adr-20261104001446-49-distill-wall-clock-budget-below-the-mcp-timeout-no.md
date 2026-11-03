---
id: ADR-20261104001446-49
title: Distill wall-clock budget below the MCP timeout; no silent in-process fallback
type: adr
date: 2026-11-04
status: accepted
supersedes: null
tags: ["distill", "daemon", "timeouts", "inbox:0b077c32230d"]
---

**Decision:** daemon.distill_budget_ms (default 600000) stops nexus_distill between candidates and returns a partial result. The client timeout is the budget plus 180s, so it fires well before the 1800s MCP timeout. The MCP server no longer silently re-runs distill in-process when the daemon call fails. The daemon cancels the run on client disconnect, and dry runs skip the distillChain queue.

**Alternatives:** Keep the old 1800s daemon timeout equal to the MCP timeout, which is the behaviour being replaced. Keep the silent in-process re-run on daemon failure, which doubles the work and hides the failure. Let orphaned runs finish after the client disconnects, which was the old behaviour and queued later calls behind them.

**Reason:** With the daemon timeout equal to the MCP timeout, failures surfaced only as the MCP timeout and hid the real error. Orphaned runs kept holding the distillChain queue, so later calls waited behind work nobody was reading.

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
