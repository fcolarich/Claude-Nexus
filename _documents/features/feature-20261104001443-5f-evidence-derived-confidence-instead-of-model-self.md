---
id: FEAT-20261104001443-5f
title: Evidence-derived confidence instead of model self-report
status: implemented
date: 2026-11-04
links: ["PROP-20261019-221533", "DDR-20261206214835-1c"]
tags: ["confidence", "capture", "review-gate", "inbox:7d539195e979"]
---

Needs research: model self-assigned confidence is uninformative. 88.5% of live memories have confidence >= 0.85, so about 93% pass the 0.85 auto-approve gate, and recall rate is non-monotonic in confidence. Derive confidence from evidence instead: user-stated, repeated across sessions, helped in recall feedback. Open: weights, and how it interacts with the review gate (FEAT-016) and help-rate governance (FEAT-012).

Filed from capture entry (session 68449c0b-9043-41a2-b4ff-845349767549).
