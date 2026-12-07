---
id: BUG-20261207040001-4c
title: Digests stored while llama-swap was down never get an embedding
status: fixed
date: 2026-12-07
links: ["cf21adea"]
tags: ["digest", "embeddings", "inbox:6ecd12936a0a"]
---

When llama-swap is down during `nexus digest`, the digest is stored without a session_digest_vec row (46 sessions), so it is found by keyword search only. The nightly sweep reselects only sessions whose transcript changed, so nothing re-embeds them. Add a step that embeds digests with no vector row.

Filed from capture entry (session 9f418f9e-5245-49ff-b4ca-f8e3658656a2).
