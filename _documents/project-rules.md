# Project rules

Rules for working in this project. Filed by the nexus archivist; read before changing how files are handled or formatted.

- CLI commands in src/cli/index.ts are untested thin wrappers; test logic in core modules (e.g. core/search.test.ts), no cli/*.test.ts files. <!-- inbox:723044612151 -->
- POLICY.md is rendered from src/capture/routing-policy.ts: after changing it, run `node scripts/gen-policy.mjs` from the main checkout (writes C:/Fran/_Inboxes/POLICY.md). <!-- inbox:ad09cb9293f7 -->
- Schema changes in src/core/database.ts need a new numbered migration (editing an old one never runs on existing DBs); column adds use try { db.exec(`ALTER TABLE ... ADD COLUMN ...`) } catch {}. <!-- inbox:2bc0cf3406e9 -->
