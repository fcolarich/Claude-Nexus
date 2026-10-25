---
name: branch-naming
description: How to derive the tasks.json branch name from a /tdd flow session id
metadata:
  type: feedback
---

In the `/tdd` flow, the `branch` field in tasks.json is derived from the session id by stripping
the trailing `-YYYYMMDD-HHMM` timestamp and prefixing `feature/`.

Example: session `capture-recall-hardening-20260721-2257` → branch `feature/capture-recall-hardening`.

**Why:** The parent flow passes a session id (feature-slug + timestamp) as the working dir name;
the branch must be the stable feature slug without the run timestamp, so re-runs of the same
feature map to one branch. The user flagged this as a hard constraint on a prior run.

**How to apply:** When emitting tasks.json, take the session/dir slug, drop the final
`-<8 digits>-<4 digits>` timestamp segment, prefix `feature/`. Do not invent a shorter name.
