---
id: BUG-20261213040243-10
title: Capture files findings about another repo under the session cwd repo
status: fixed
date: 2026-12-13
links: []
tags: ["capture", "routing", "inbox", "inbox:capture-routes-by-cwd-k7q2xm"]
---

src/capture/reflector.ts:231 routes every inbox entry to findGitRoot(opts.cwd). A session started in one repo that reviews another repo's code files its findings under the wrong repo. Seen: review A/B experiment sessions in LLM_Workflow_Optimization/experiments/review-ab-unity reviewed lands-of-old diffs, and capture wrote 19 lands-of-old Unity bugs into the LLM_Workflow_Optimization inbox (moved by hand on 2026-12-13). Those sessions never touched lands-of-old through file tools, so a touched-files heuristic would not catch it. Fix options: have extractFindings return the repo or file paths a bug/feature is about and resolve them against known repos (falling back to cwd), or mark such findings _unassigned. Distinct from BUG-20261207034856-33 (non-git cwd).

Filed from agent entry (session 89f9e664-709e-4c48-bb0f-56783a59c551).
