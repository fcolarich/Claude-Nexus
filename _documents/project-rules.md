# Project rules

Rules for working in this project. Filed by the nexus archivist; read before changing how files are handled or formatted.

- CLI commands in src/cli/index.ts are untested thin wrappers; test logic in core modules (e.g. core/search.test.ts), no cli/*.test.ts files. <!-- inbox:723044612151 -->
- POLICY.md is rendered from src/capture/routing-policy.ts: after changing it, run `node scripts/gen-policy.mjs` from the main checkout (writes C:/Fran/_Inboxes/POLICY.md). <!-- inbox:ad09cb9293f7 -->
- Schema changes in src/core/database.ts need a new numbered migration (editing an old one never runs on existing DBs); column adds use try { db.exec(`ALTER TABLE ... ADD COLUMN ...`) } catch {}. <!-- inbox:2bc0cf3406e9 -->
- This repo is public on GitHub. Keep assistant transcript text out of committed eval data (it stays in the git-ignored .flow/recall-eval-context.json), and have the user skim scripts/recall-eval-corpus.jsonl for private content before a push. <!-- inbox:a1e88729d06e -->
- _documents/records.db is binary and git cannot merge it: on a conflict take one side (`git checkout --theirs -- _documents/records.db`), then reapply the other side's records and status changes with the flow-initialize-project scripts. <!-- inbox:1746d7dda549 -->
