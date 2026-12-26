---
id: BUG-20261224035616-4f
title: min_score trial statistics include follow-up injections
status: fixed
date: 2026-12-24
links: []
tags: ["recall", "metrics", "inbox:4c48a6493d78"]
---

Since 528dfba short follow-up prompts also get recall. Their injections count in the `min_score` trial statistics although they are less precise (67% relevant against 81% for normal prompts), so the trial result is skewed. Leave them out or report them apart.

Filed from capture entry (session 13114fca-3ffc-4a40-a284-d87bdf645c71).
