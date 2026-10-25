---
name: project_cwd_slug_resolution
description: nexus_distill's cwd-to-scope resolution is weaker than nexus_backfill/nexus_search's cwd resolution — a known design inconsistency, not necessarily a bug to re-flag every time.
metadata:
  type: project
---

`src/core/distill.ts` `resolveScope(opts)` derives a project slug from `opts.cwd` via
`resolveProjectSlug(cwd)` (src/core/project-root.ts) alone — pure git-root-resolved slugging, no
DB lookup.

Other cwd-accepting MCP tools in `src/mcp/server.ts` (`nexus_backfill`, `nexus_search`) use the
local `resolveProjectFromCwd(cwd)` wrapper instead, which tries `resolveProjectSlug` first, then
falls back to a lowercased last-path-segment short name IF that short name is a known project slug
in the `atoms`/`sessions` tables. That fallback rescues projects whose stored slug doesn't match
the git-root-derived form.

**Why this exists:** `nexus_distill`'s architecture.md (feature/nexus-distill-chunking, merged
2026-07-24) explicitly specified using `resolveProjectSlug` directly, matching tasks.json's literal
wording. The architecture doc's "Open Questions" section incorrectly asserted this achieves parity
with nexus_backfill's helper — it does not; nexus_backfill uses the richer wrapper. This was
reviewed and passed as spec-compliant (tasks.json is authoritative), but flagged as a known gap:
callers passing `cwd` to `nexus_distill` for a project only known by short-name slug in the DB will
silently get an empty-scope run (clean zero result, no error) rather than the fallback resolution
nexus_backfill/nexus_search would apply.

**How to apply:** If this comes up again — e.g., someone reports `nexus_distill` finding 0 eligible
memories for a project cwd where `nexus_backfill`/`nexus_search` work fine — this is the known
cause. Consider recommending `resolveProjectFromCwd` be extracted/reused in distill.ts, but that's
a follow-up, not something the original branch was required to fix.
