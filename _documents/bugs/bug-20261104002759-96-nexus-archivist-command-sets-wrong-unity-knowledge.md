---
id: BUG-20261104002759-96
title: nexus-archivist command sets wrong UNITY_KNOWLEDGE_ROOT
status: fixed
date: 2026-11-04
links: []
tags: ["archivist", "plugin", "inbox:fce4ac2aa4a8"]
---

The /claude-nexus:nexus-archivist command text (plugins/claude-nexus/commands/nexus-archivist.md line 9) tells the run to set UNITY_KNOWLEDGE_ROOT to C:\Fran\_Unity\RumbleUnityKnowledge. The writer derives the KB repo from its dirname, so the value must be the Knowledge subfolder (...\RumbleUnityKnowledge\Knowledge). With the repo root, every Unity KB entry defers with 'not a git repository'. Fix: change the value in the command and plugin skill text.

Filed from capture entry (session 1e60ae5d-4dbe-4580-89ae-b60310bb8379).
