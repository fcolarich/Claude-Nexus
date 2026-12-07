---
id: BUG-20261207035121-e9
title: Memories from desktop side sessions land in side-session-notes junk project slugs
status: fixed
date: 2026-12-07
links: ["BUG-20261207034856-33"]
tags: ["project-resolution", "inbox:84388165191f"]
---

13 memories sit in project buckets named C--Users-Fran-AppData-Local-Claude-Data-...-side-session-notes-local-*. The git-root resolution fix changed inbox routing only, not memory project slug derivation, so a side session whose cwd is an app-data scratch folder gets its own slug. Expected: no project (global/unassigned) or the parent session's project. Fix in slug derivation (src/core/project-root.ts) and migrate the existing buckets.

Filed from capture entry (session 6f17e6fc-a772-422b-ad04-a10cf3e4108d).
