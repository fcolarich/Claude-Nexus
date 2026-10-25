---
name: feedback_truncated_diffs
description: When a supplied diff is elided/summarized, read the real files on disk instead of trusting the summary before verdicting.
metadata:
  type: feedback
---

Feature-review prompts sometimes supply a diff that is truncated with a paraphrased comment like
"... (additional tests for X, Y, Z — full suite covers all acceptance criteria)" instead of actual
diff content. Do not treat that paraphrase as evidence — it is exactly the "trusting the
implementer's checkpoint block" red flag the verification gate warns about.

**Why:** In the claude-nexus repo the reviewer runs with a real filesystem checkout available via
the Read tool (the branch under review is the actual working tree, not just a diff blob). Reading
the real file closes the gap the truncated diff leaves and lets every checklist item actually pass
the IDENTIFY/RUN/READ/VERIFY gate instead of being skipped.

**How to apply:** Before verdicting, if any test file or source file in the diff was shown with
elisions, Read the full file directly (absolute path under the repo) and re-check the specific
assertions/behavior in question. Only fall back to diff-only reasoning if Read is unavailable or
the repo isn't checked out to the reviewed branch.
