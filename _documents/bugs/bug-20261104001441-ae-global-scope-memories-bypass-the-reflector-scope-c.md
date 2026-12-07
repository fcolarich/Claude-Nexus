---
id: BUG-20261104001441-ae
title: Global-scope memories bypass the reflector scope clamp
status: fixed
date: 2026-11-04
links: []
tags: ["memory", "scope", "capture", "inbox:b0c92d02cb80"]
---

Live global scope holds 162 insights, 136 references and 46 decisions, kinds the reflector's global clamp (preference/correction/tool_quirk only) forbids. Either another write path (nexus_remember, distill/expand merges, imports) skips the clamp or these are old rows from before it. Cause not verified: query global-scope rows by created_at and source to tell the two apart.

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
