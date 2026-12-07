---
id: BUG-20261104034651-dd
title: initializeSchema callers bypass withSchemaLock
status: fixed
date: 2026-11-04
links: []
tags: ["schema", "migrations", "concurrency", "inbox:b76e242b4540"]
---

withSchemaLock wraps only the daemon's initializeSchema call (src/daemon-server.ts:296). src/web/server.ts:38, the MCP degraded-mode fallback (src/mcp/server.ts:37), src/cli/index.ts (several commands) and scripts such as route-backlog.mjs, archivist-apply.mjs, distill-sweep.mjs and consolidate-run.mjs call initializeSchema(db) without it, and the migration loop is not one transaction. Two processes starting on an old schema can run migrations concurrently. Fix: take the lock inside initializeSchema, or run the migration loop under BEGIN IMMEDIATE.

Filed from backlog entry.
