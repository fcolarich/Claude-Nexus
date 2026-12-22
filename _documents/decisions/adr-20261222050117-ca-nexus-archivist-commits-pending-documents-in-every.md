---
id: ADR-20261222050117-ca
title: nexus-archivist commits pending documents in every repo and stops deferring on repo state
type: adr
date: 2026-12-22
status: accepted
supersedes: null
partially_supersedes: ["ADR-20261103095103-5c"]
tags: ["nexus-archivist", "git"]
---

**Decision:** Each apply run first commits every pending document (_documents/**/*.md and _documents/records.db) in each allowed repo, when it is on its default branch with no merge in progress. Otherwise filings and bug updates are written without committing instead of being deferred. Git-ignored documents are never forced in. The write-only list is now empty. Unity KB behaviour is unchanged.

**Alternatives:** Keep repos write-only (records pile up uncommitted); keep the dirty-file gate (entries defer whenever another session left records uncommitted); commit on whatever branch is checked out (puts archivist commits into feature branches).

**Reason:** The user asked for document changes (new bugs, ADRs, etc) to be committed in all folders, and only document changes.
