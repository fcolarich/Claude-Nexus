# Claude Nexus — Claude Instructions

## What This Is

Autonomous memory engine for Claude Code. Watches sessions, distills durable typed memories via Haiku, injects the highest-value ones back at session start. Ships an MCP server, a REST API, a Svelte 5 dashboard, and a CLI. Memory-level dedup/distill decisions (`consolidateMemories`, `distillMemories`) are confirmed by an opt-in claim-level gate (`confirmMemoryDuplicate`) that lazily decomposes candidate memories into atomic claims and vetoes on contradiction or insufficient claim overlap — claims stay scoped to this dedup role, not retrieval (ADR-20260820230137-dc, DDR-20260820230103-b4).

Give Claude Code persistent cross-session memory without manual note-taking — capture, rank, decay, recall.

## Tech Stack

- **Language:** TypeScript (ESM, Node 22+)
- **Runtime:** Node.js 22+
- **Build:** tsc → dist/
- **Frontend:** Svelte 5 + Vite
- **Database:** SQLite (better-sqlite3) + FTS5 + sqlite-vec
- **Embeddings:** mxbai-embed-large + bge-reranker-v2-m3 via llama-swap (shared local-inference proxy; the reranker is the same resident instance uber-db uses)
- **Extraction model:** Claude Haiku 4.5 via @anthropic-ai/claude-agent-sdk
- **MCP:** @modelcontextprotocol/sdk (stdio transport)
- **API:** Express 5, port 3210
- **Test:** Vitest

## Reference Documents

Read these before working in their area. They record the *why* — don't contradict them without understanding the rationale first. Load on demand; you don't need all of them in context at once.

All docs live under `_documents/`. Index files (`architecture.md`, `design.md`, `notes.md`, `references.md`) are **generated** by `scripts/rebuild_index.py` from `_documents/decisions.db` — never edit them directly. Per-entry files live in `_documents/decisions/`, `_documents/notes/`, `_documents/references/`. Use the matching skill to write entries; the skill calls the Python script and rebuilds the index.

| Document | What's in it | Update when… | Skill |
|----------|--------------|--------------|-------|
| [`_documents/architecture.md`](_documents/architecture.md) | **Generated** ADR index. Source entries in `_documents/decisions/adr-*.md`. | Never edit — use `add-adr` skill. | `add-adr` |
| [`_documents/design.md`](_documents/design.md) | **Generated** DDR index. Source entries in `_documents/decisions/ddr-*.md`. | Never edit — use `add-ddr` skill. | `add-ddr` |
| [`_documents/references.md`](_documents/references.md) | **Generated** references index. Source entries in `_documents/references/ref-*.md`. | Never edit — use `add-reference` skill. | `add-reference` |
| [`_documents/notes.md`](_documents/notes.md) | **Generated** notes index. Source entries in `_documents/notes/note-*.md`. | Never edit — use `add-note` skill. | `add-note` |
| [`_documents/file-map.md`](_documents/file-map.md) | Summary of important files/folders. | Files/folders are added, renamed, or repurposed. | `update-file-map` |
| [`_documents/features.md`](_documents/features.md) | **Generated** planned-feature index. Source entries in `_documents/features/feature-*.md`. | Never edit — use `add-feature`/`update-feature` skill. | `add-feature` / `update-feature` |
| [`README.md`](README.md) | Human-facing summary + usage | The project summary or user-facing behaviour changes | `update-claude-readme` |

## Doc-Maintenance Protocol

These docs only stay useful if kept current. After any non-trivial change:

1. **Structural/technical decision?** → `add-adr`. Creates `_documents/decisions/adr-NNN-slug.md`, rebuilds index. Never edit old ADRs.
2. **Design decision?** → `add-ddr`. Creates `_documents/decisions/ddr-NNN-slug.md`, rebuilds index. A design change usually pairs with an architecture change — update both.
3. **Files/folders moved or added?** → `update-file-map` (direct refresh of `_documents/file-map.md`).
4. **Project summary changed?** → `update-claude-readme` (keeps CLAUDE.md ↔ README.md in sync).
5. **Research / external sources?** → `add-reference`. Creates `_documents/references/ref-NNN-slug.md`, rebuilds index.
6. **Loose note?** → `add-note`. Creates `_documents/notes/note-NNN-slug.md`, rebuilds index. Notes ARE mutable — edit the source file directly to update.
7. **Planned-but-not-yet-built feature?** → `add-feature`. Creates `_documents/features/feature-NNN-slug.md`, rebuilds index. To change status/links on an existing entry, use `update-feature` instead of creating a new one.

Or run `/update-project-docs` after a change and let the doc-sync agent route it to the right skills.

## Conventions

- Tabs for indentation throughout
- Flat codebase — minimal folders, minimal abstraction
- Controllers thin, logic in services
- SQLite boolean columns as INTEGER 0/1 (number type in TS)
- Project slugs: lowercase, spaces → hyphens, Windows drive colon → double dash (e.g. C--Fran-project)
- Default new atoms to load_at_init: false
- INSERT ... ON CONFLICT DO UPDATE must include all fields in SET clause
- Smart project resolution: derive slug from cwd, fallback strategies
- Known limitation (FEAT-003, accepted): outside a git repo, `resolveGitProjectRoot()` returns the raw cwd, so subdirectories of a non-git project get separate slugs. All active projects are git repos.
- Capture is gated on session ORIGIN before anything else — see `exclude:` in `extraction_models.yaml`. Set `NEXUS_NO_CAPTURE=1` in the environment to disable capture for a session entirely. The gate fails OPEN (an unreadable transcript still captures); the retroactive purge fails CLOSED (an unclassifiable memory is never deleted).

## Key Files

| File | Role |
|------|------|
| `src/mcp/server.ts` | Thin stdio MCP proxy — 19 tools; 17 try the shared daemon first, fall back to direct-DB "degraded mode" (ADR-20260922184338-66) |
| `src/daemon-server.ts` | Shared background daemon — single DB connection, owns the logic behind most MCP tools plus recall-by-query and consolidate/distill for the dashboard |
| `src/daemon-client.ts` | Daemon client — ping-spawn-poll, never throws, allowlisted spawn env, skew-shutdown, retry-breaker. `NEXUS_DAEMON_AUTOSPAWN=0` opts out of spawning. |
| `src/daemon-protocol.ts` | Shared wire contract (routes, types, protocol version) between daemon-server.ts and daemon-client.ts |
| `src/daemon-auth.ts` | Daemon token auth — `~/.claude/memories/daemon-token`, `X-Nexus-Token` header |
| `src/web/server.ts` | Express REST API server, port 3210; serves built dashboard from dist-frontend/ |
| `src/cli/index.ts` | CLI entry point — index, search, context, list, health, stats, sessions, watch, backfill, digest, prune-narration, migrate-projects |
| `src/capture/origin.ts` | Origin classifier — decides whether a session may capture at all (scheduled-task + command denylists, `NEXUS_NO_CAPTURE`). Used by `reflect()` and by `scripts/purge-origin.mjs` (ADR-20260802200851-8e) |
| `scripts/purge-origin.mjs` | Retroactive purge of memories from excluded-origin sessions. Dry-run by default; `--apply` snapshots via VACUUM INTO first |
| `src/core/database.ts` | SQLite init, migrations, schema_version management |
| `src/core/recall.ts` | Memory retrieval — bulk decay-ranked recall (recallMemories, for MCP/web) + prompt-driven semantic recall (recallByQuery) |
| `src/core/embeddings.ts` | Embedding generation via llama-swap (mxbai-embed-large, `--pooling cls`) |
| `src/core/config.ts` | Reads extraction_models.yaml; provides runtime config with sane defaults |
| `src/core/project-root.ts` | Project identity resolution — `resolveGitProjectRoot()` + `resolveProjectSlug()`, used by every live-cwd call site (ADR-013); `resolveProjectFromCwd()` also has a skeleton-match fallback for mangled cwd paths (ADR-20260821130040-ea) |
| `src/capture/reflector.ts` | Background capture pipeline — reads new transcript lines, calls Haiku, dedup-merges memories |
| `src/capture/extract.ts` | Haiku-based memory extraction from transcript windows; with `capture.routing: on`, `extractFindings` returns memories plus route findings |
| `src/capture/routing-policy.ts` | Single table of finding kinds (6 route, 4 memory) and the decision order; renders the extractor prompt and `C:\Fran\_Inboxes\POLICY.md` (DDR-20261103095138-b0) |
| `src/capture/inbox.ts` | Inbox entries under `C:\Fran\_Inboxes`: content-hash names, hard-link write, spool fallback and drain |
| `src/capture/archive-apply.ts` | Deterministic apply step for the decide-only `nexus-archivist` agent: validation, lock, git gates, writers, local commits (never push), retire (ADR-20261103095103-5c) |
| `src/capture/export.ts` | Exports memories as markdown mirror files; prunes stale project export buckets with no live memories |
| `src/capture/project-migrate.ts` | Merges fragmented project buckets onto their git-root-resolved canonical slug (ADR-013) |
| `src/capture/digest.ts` | Rolling per-session digest (≤120-word Haiku paragraph, own cursor `digest_index`) on SessionEnd/PreCompact and via `nexus digest`; never a memory, never injected (ADR-20261206211609-aa) |
| `src/core/session-search.ts` | `searchSessionDigests`: RRF over digest FTS + vec with recency boost; backs `nexus_sessions(query)` and dashboard session search |
| `src/capture/prompt-runner.ts` | UserPromptSubmit hook — embeds prompt, injects relevance-floored recall (top 3-5, per-session dedup) |
| `src/core/identifiers.ts` | Deterministic code-like identifier extraction — never lost across merges, never touched by a model |
| `src/core/memory-versions.ts` | Append-only `memory_versions` log of memory text changes (old/new title+body, reason, actor); no FK, written in the same transaction as each change (ADR-20261206192942-9e) |
| `src/capture/injection-guard.ts` | Deterministic prompt-injection rules; capture drops matches, `nexus_remember`/daemon `/remember` reject them (DDR-20261206192957-77) |
| `src/core/claims.ts` | Claims data layer — immutable claim CRUD (content-addressed ids, `markClaimInvalid`, `embedClaim`) |
| `src/core/claim-dedup.ts` | Claim dedup cascade — similarity bands, embedding+fuzzy blend, identifier-conflict veto |
| `src/core/claim-contradiction.ts` | Deterministic numeric-contradiction guard between two claim facts |
| `src/core/consolidate-claims.ts` | `consolidateClaims` — dedupe-and-link orchestration over the live claims corpus |
| `src/core/claims-sweep.ts` | Resumable claim-decomposition sweep core, mirrors `distill.ts`'s cursor/chunk pattern |
| `src/core/memory-dedup-confirm.ts` | `confirmMemoryDuplicate` — claim-level confirmation gate for memory dedup/distill (ADR-20260820230137-dc) |
| `src/capture/claim-extract.ts` | `extractClaimsForMemory` — extract-then-verify claim decomposition of one memory |
| `extraction_models.yaml` | Runtime config: embedding model, extraction model, recall budget, capture thresholds |
| `package.json` | Project manifest, scripts, dependencies |

## Project rules

- Project rules live in [_documents/project-rules.md](_documents/project-rules.md); read it before changing how files are handled or formatted. <!-- inbox-pointer -->
