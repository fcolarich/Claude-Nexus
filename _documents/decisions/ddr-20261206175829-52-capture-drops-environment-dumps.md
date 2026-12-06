---
id: DDR-20261206175829-52
title: Capture drops environment dumps
type: ddr
date: 2026-12-06
status: accepted
supersedes: null
tags: ["capture", "extraction", "routing", "inbox", "project-root"]
---

**Decision:** Capture does not record session environment or identity. The extractor prompt carries NEVER_RECORD_RULE (routing-policy.ts, also rendered into POLICY.md): never record the session's environment (OS, shell, working directory, model name or knowledge cutoff), the user's identity or contact details, or a summary of what the session did. Backing it, reflect() filters both memory candidates and route findings through the deterministic isEnvironmentDump (reflector.ts): true when title or body contains an email address (git@ remotes and URL userinfo like https://user@host are not counted) or the title matches 'session context' / 'session summary'. Matching candidates are dropped whole. scripts/purge-env-dumps.mjs retires existing live ones via retireMemory (dry-run by default, --apply snapshots via VACUUM INTO). Also: project-root.ts gains findGitRoot(cwd), which returns null outside a git repo (resolveGitProjectRoot is now findGitRoot(cwd) ?? cwd); reflect() uses it for the inbox repo, so capture from a non-git cwd (desktop side-session-notes local_<uuid> folders) routes inbox entries to _unassigned instead of a per-folder local_<uuid> repo.

**Alternatives:** Secret/PII redaction of captured text: not reintroduced. It was removed deliberately in the routing redesign (ADR-20261103100008-6f); this filter is not redaction, it drops whole candidates. For the inbox repo, keeping resolveGitProjectRoot, whose fallback to the raw cwd named the inbox repo after each non-git session folder.

**Reason:** 16 live memories were environment dumps (contained the user's email address or were titled '...Session Context...'). Non-git desktop side-session folders created one local_<uuid> inbox repo folder per session folder.
