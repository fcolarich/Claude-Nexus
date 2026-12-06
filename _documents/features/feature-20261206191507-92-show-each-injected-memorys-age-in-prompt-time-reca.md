---
id: FEAT-20261206191507-92
title: Show each injected memory's age in prompt-time recall
status: implemented
date: 2026-12-06
links: ["PROP-20261013-011926", "src/core/recall.ts", "DDR-20261206192957-8d"]
tags: ["recall", "injection"]
---

Render how old each injected memory is (for example 'recorded 94d ago', from created_at or last reconfirmation) in the <nexus-recalled-memory> block, so the model can discount stale facts itself. No scoring change; decay ranking stays as is. Source: PROP-20261013-011926 (Date plus staleness nudge instead of always-search).
