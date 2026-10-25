---
name: feedback-test-execution-windows
description: How implementer agents should run tests on this Windows machine
metadata:
  type: feedback
---

Implementer sub-agents lack PowerShell access (only Read/Edit/Write/Bash tools). The Bash tool here is Git Bash, not WSL — `/mnt/c/...` does not exist and errors with "No such file or directory".

**Why:** Confirmed 2026-08-07 — `ls /mnt/c/` fails, `wslpath` is not found. Forward-slash Windows paths (`C:/Fran/claude-nexus`) work fine in Git Bash and are what npx/vitest expect.

**How to apply:** When verifying tests during TDD, use `cd "C:/Fran/claude-nexus" && npx vitest run src/...` (forward slashes, drive-letter form) — not `/mnt/c/...`.
