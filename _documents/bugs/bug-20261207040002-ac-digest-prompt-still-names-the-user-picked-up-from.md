---
id: BUG-20261207040002-ac
title: Digest prompt still names the user, picked up from folder paths
status: fixed
date: 2026-12-07
links: []
tags: ["digest", "privacy", "inbox:f2a087734f1c"]
---

About 1.5% of new digests (8 of 553) say "Fran's session..." despite the prompt rule to write 'the user'; the model takes the name from folder paths in the transcript. Suggested fix: a clearer example in the digest prompt (src/capture/digest.ts), or a deterministic post-pass replacing the account name.

Filed from capture entry (session 9f418f9e-5245-49ff-b4ca-f8e3658656a2).
