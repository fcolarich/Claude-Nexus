---
id: BUG-20261224035610-ed
title: The embedding server rejects one memory, which stays without a vector
status: open
date: 2026-12-24
links: []
tags: ["embeddings", "inbox:e848294b79f5"]
---

A vector backfill through llama-swap embedded all memories except one, which the server rejected, so that memory cannot be found by vector search. The cause was not investigated; a text over the model's input limit is one thing to check. The backfill should name the memory and the server's answer.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
