---
name: test-scoping
description: Don't force tests onto config/glue/migration tasks; reserve full rigor for gates guarding silent output corruption
metadata:
  type: feedback
---

# Test scoping for migration work

For transport/config migrations in this repo, do NOT assign test coverage to config
changes, YAML edits, endpoint/parsing swaps, or one-off CLI-arg patches in separate
cloned repos. Keep those low risk with no new test files. Reserve real test rigor
(TDD, unit tests, negative controls) for the one component that guards a silent
output-corruption class.

**Why:** These are glue/migration tasks whose failures are loud — a wrong endpoint
throws on the first call, so a test adds ceremony without information. The failures
worth testing are the ones that produce well-formed, correctly-typed, plausible-looking
output that no type check or HTTP status can catch. In the model-coresidency feature
that was `scripts/verify-model-parity.mjs`: a wrong `--pooling` value yields valid
1024-dim vectors with shifted geometry, and the damage gets written permanently into
`memories_vec`. The user framed this in design.md's Non-goals as "add tests only where
genuinely useful (e.g. if a parsing/branching bug class is easy to hit silently)".

**How to apply:** When planning, ask per component "would a failure here be loud or
silent?" Loud → verify in situ via the existing cutover/verification tasks, no test
file. Silent → test-first, and add a **negative control** proving the gate actually
fails on corrupted input. A gate that always passes is worse than no gate because it
manufactures false confidence. The carve-out is narrow: one component, not a category.

Related: [[branch-naming]]
