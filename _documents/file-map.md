# Claude Nexus — File Map

Short summary of the important files and folders in this project, so an agent can navigate without scanning everything.
Maintained via the `update-file-map` skill.

## Entry points

| File | Role |
| --- | --- |
| `src/mcp/server.ts` | Thin stdio MCP proxy — 19 tools; 17 try the shared daemon (`daemon-client.ts`) first and fall back to lazy direct-DB "degraded mode" on any failure, `nexus_reindex`/`nexus_backfill` stay fully inline (both drive blocking work that would stall the daemon's event loop) (ADR-20260922184338-66) |
| `src/daemon-server.ts` | Shared background daemon — single DB connection, owns the logic for 17 of the 19 MCP tools plus `capture/prompt-runner.ts`'s recall-by-query and `web/server.ts`'s consolidate/distill routes; serializes consolidate/distill via an in-process promise chain (no job queue — see ADR-20260922184338-66) |
| `src/daemon-client.ts` | Daemon client — `ensureDaemonReady()` (ping→spawn→poll, never throws, degrades to null), allowlisted spawn env, build-stamp+protocol-version skew detection (shuts down and respawns a stale daemon), retry-breaker cooldown. `NEXUS_DAEMON_AUTOSPAWN=0` opts a caller out of ever spawning. |
| `src/daemon-protocol.ts` | Shared wire contract between `daemon-server.ts` and `daemon-client.ts` — `ROUTES` map, `DAEMON_PROTOCOL_VERSION`, request/response types |
| `src/daemon-auth.ts` | Daemon token auth — `~/.claude/memories/daemon-token`, `X-Nexus-Token` header, timing-safe compare, origin-header rejection |
| `src/web/server.ts` | Express REST API server, port 3210; serves built dashboard from dist-frontend/; `/api/consolidate`+`/api/distill` proxy through the daemon with inline fallback |
| `src/cli/index.ts` | CLI entry point — index, search, context, list, health, stats, sessions, watch, backfill, digest, prune-narration, migrate-projects |
| `hooks/hooks.json` | Claude Code hook manifest — wires UserPromptSubmit (recall) and Stop/PreCompact/SessionEnd (capture) |

## Key files

| File | Role |
| --- | --- |
| `src/core/database.ts` | SQLite init, migrations, schema_version management |
| `src/core/schema-lock.ts` | Cross-process migration lock (`withSchemaLock`) — heartbeated file lock with stale-holder detection (EPERM treated as alive, a Windows quirk), serializes `initializeSchema()` across the daemon/web/degraded-mode processes |
| `src/core/db-retry.ts` | `runWithBusyRetry` — busy-retry wrapper for single-statement daemon writes (remember/feedback/set_init/verify/mark_promoted); never used inside a `db.transaction()` callback |
| `src/core/crossref.ts` | `crossref()` — hybrid dense+BM25 cross-reference query over atoms, extracted from the `nexus_crossref` handler so proxy and degraded MCP modes call the same function |
| `src/core/retire.ts` | Retire/restore/purge of memories: whole supersede chain serialized into `memories_retired` first, 30-day retention (CLI `retire`, `restore`, `purge-retired`) |
| `src/core/route-backlog.ts` | Backlog sweep core: live-row selection, batched classification, per-repo/kind clustering, `plan.jsonl`, apply with no model calls |
| `src/core/recall.ts` | Memory retrieval: bulk decay-ranked recall (recallMemories, for MCP/web) + prompt-driven semantic recall (recallByQuery), which enforces the injection character budget via `trimToRelevant` (ADR-20261206175747-1b); recallByQuery also runs the project-records lane |
| `src/core/records.ts` | Project records lane (FEAT-065): mirrors the repo's `_documents/{decisions,bugs,features,notes}/*.md` into the `records` table + `records_fts` by mtime, and `findRecordCandidates` returns eligible, injection-guarded FTS matches for prompt recall (ADR-20261207214452-7b, DDR-20261207214452-23) |
| `src/core/embeddings.ts` | Embedding generation via llama-swap (mxbai-embed-large, `--pooling cls --embd-normalize 2`; OpenAI-compat `/v1/embeddings`); readiness delegates to `llama-swap.ts` |
| `src/core/reranker.ts` | Cross-encoder reranking client for bge-reranker-v2-m3 (llama.cpp `--reranking`, the same resident instance uber-db uses), via llama-swap's `/upstream/{model}/rerank` passthrough. Applies a sigmoid to the returned logits and filters by `reranker.threshold` client-side. Wired into recallByQuery's KNN floor (ADR-012, `RERANK_INPUT_CAP` 10); readiness delegates to `llama-swap.ts` |
| `src/core/llama-swap.ts` | Shared llama-swap readiness/warmup module (`llamaSwapBase()`, `ensureLlamaSwapReady()`) — used by both `embeddings.ts` and `reranker.ts`, replacing two prior bespoke spawn helpers (ADR-20260822025007-91) |
| `src/core/config.ts` | Reads extraction_models.yaml; provides runtime config with sane defaults |
| `src/core/project-root.ts` | Project identity resolution: `resolveGitProjectRoot()` (git-common-dir lookup, collapses worktrees onto main checkout) composed with `cwdToProjectSlug()` via `resolveProjectSlug()`; `findGitRoot()` is the null-outside-git variant the reflector uses for inbox repo naming; the one function every live-cwd call site uses (ADR-013). Non-git cwds fall back to raw-cwd slugging with no subdirectory unification (accepted limitation, since project policy assumes real projects are git repos; see `.flow/tdd/nongit-slug-fallback-20260808-1513/design.md`'s Non-goals/Key Questions for rationale). Known gap: the narrow home-dir/drive-root noise-cwd exclusion added in `origin.ts` for this feature does not catch a custom-parent-folder noise cwd (e.g. `C:\SomeParentFolder`, neither the OS home dir nor a drive root); flagged as a known gap rather than filed as a separate feature, per the same design.md's Non-goals and Key Questions sections. |
| `src/core/governance.ts` | consolidateMemories() phases 4-5: `governByHelpRate` (confidence demote/reinforce by observed help-rate), `retireNeverHelped`, `retireDeadWeight` (never_helped / unreviewed, ADR-20261206175747-74) and `detectContradictions` (heuristic pre-filter + bounded Haiku confirmation, surfacing-only via `diagnostics` rows, gated behind DDR-005) |
| `src/core/search.ts` | `hybridSearch`/`hybridSearchMemories` — FTS5 + sqlite-vec retrieval fused via `rrf.ts`; backs the `nexus_search` MCP tool |
| `src/core/rrf.ts` | Reciprocal Rank Fusion helper — merges ranked FTS5 and vector result lists (k=60) |
| `src/core/session-search.ts` | `searchSessionDigests`: cross-session search over session digests: RRF over `session_digest_fts` and `session_digest_vec` (cosine floor 0.55) × mild recency boost; backs `nexus_sessions(query)` and the dashboard Sessions search (ADR-20261206211609-aa) |
| `src/capture/digest.ts` | Rolling per-session digest: folds new transcript lines into a ≤120-word Haiku paragraph on `sessions.digest` (own cursor `digest_index`, origin gate, injection guard); `digestSweep` behind `nexus digest`. Called by `runner.ts` on SessionEnd/PreCompact (ADR-20261206211609-aa) |
| `src/capture/feedback-judge.ts` | Retrospective feedback judge — feeds `governByHelpRate` demotion/reinforcement signal (DDR-006) |
| `src/capture/reflector.ts` | Background capture pipeline: reads new transcript lines, calls Haiku, dedup-merges memories; drops environment dumps from memories and routes via `isEnvironmentDump` (DDR-20261206175829-52) |
| `src/capture/capture-alert.ts` | Account-level capture failures (BUG-20261208035004-24): classifies auth/quota errors, raises `~/.claude/memories/capture-alert.json` (the prompt hook shows an auth alert once per session via a `.recall-state/<session>.alerted` mark), and after a successful extraction drains sessions held on an account error (newest first, 6h backoff per `sessions.drain_failed_at`, stops on another account error). Called from `runner.ts` and `prompt-runner.ts`. |
| `src/capture/origin.ts` | Origin classifier — decides whether a session may capture at all. Scheduled-task denylist, command/skill denylist (matched on the segment after the last `:`, so plugin-namespaced names hit), noise-cwd exclusion (OS home dir and drive roots), and `NEXUS_NO_CAPTURE`. Fails OPEN on an unreadable transcript. Gate is applied inside `reflect()` so both the hook runner and the web endpoint inherit it (ADR-20260802200851-8e). |
| `src/capture/extract.ts` | Haiku-based memory extraction from transcript windows; `extractFindings` (routing path) returns memories plus route findings and, in audit mode, drops with reasons |
| `src/capture/routing-policy.ts` | Kind table (6 route, 4 memory), decision order, `validPair`, inbox folders; renders the extractor prompt and POLICY.md |
| `src/capture/destination-digest.ts` | Per-section-budgeted digest of what the project already records (rules, bugs, inbox, decisions, features), given to the extractor so it drops duplicates |
| `src/capture/inbox.ts` | Inbox entry render/parse, content-hash hard-link write that never replaces a file, spool fallback at `~/.claude/memories/_inbox-spool` |
| `src/capture/archive-apply.ts` | Deterministic apply for the `nexus-archivist` decisions: validation, run lock, git gates, writers, local commits, retire, purge, lanes |
| `src/capture/export.ts` | Exports memories as markdown mirror files; prunes stale project export buckets with no live memories |
| `src/capture/project-migrate.ts` | Merges project buckets fragmented by pre-fix slug bugs or subdirectory-per-project sessions onto their git-root-resolved canonical slug; dedupes via consolidateMemories, re-exports (ADR-013) |
| `src/capture/prompt-runner.ts` | UserPromptSubmit hook — embeds prompt, injects relevance-floored recall (top 3-5, per-session dedup) |
| `src/mcp/format.ts` | Shared MCP response formatters (`formatSearchResults`/`formatCrossrefResults`) — both proxy and degraded modes render via these, guaranteeing byte-identical output |
| `src/core/identifiers.ts` | Deterministic code-like identifier extraction (`extractIdentifiers`, `unionIdentifiers`) — Phase 1 structured-memory: identifiers live in their own column, set-unioned in code during merge, never touched by a model (ADR: Phase 1 zero-loss gate) |
| `src/core/memory-versions.ts` | Append-only `memory_versions` log (`recordMemoryVersion`, `getMemoryVersions`): old/new title+body, reason, actor; no FK so deletes keep history (ADR-20261206192942-9e) |
| `src/capture/injection-guard.ts` | Deterministic prompt-injection rules (`findInjectionMarkers`, `injectionRejection`); capture drops matches, explicit remember rejects (DDR-20261206192957-77) |
| `src/core/claims.ts` | Claims data layer — CRUD for the immutable `claims` table (content-addressed ids, `markClaimInvalid`/`embedClaim`), Phase 2 structured-memory |
| `src/core/claim-dedup.ts` | Claim dedup cascade — `classifyDedupBand` (auto_merge/flag/new), `combinedSimilarity` (embedding+fuzzy blend), `identifiersDisjoint` (any-difference precision veto, ADR-20260820230120-e1) |
| `src/core/claim-contradiction.ts` | Deterministic numeric-contradiction guard between two claim facts — runs before similarity scoring, no score can override it |
| `src/core/consolidate-claims.ts` | `consolidateClaims` — dedupe-and-link orchestration over the live claims corpus (contradiction guard → identifier veto → dedup band → invalidate/flag) |
| `src/core/claims-sweep.ts` | Resumable claim-decomposition sweep core (`decomposeMemoriesToClaims`), mirrors `distill.ts`'s cursor/chunk pattern against `claims_extracted_at` |
| `src/core/memory-dedup-confirm.ts` | `confirmMemoryDuplicate` — claim-level confirmation gate for memory-level dedup/distill decisions; lazily decomposes+persists claims only for actual dedup candidates (ADR-20260820230137-dc) |
| `src/capture/claim-extract.ts` | `extractClaimsForMemory` — extract-then-verify claim decomposition of one memory (identifier-coverage retry loop), model-agnostic `callFn` |
| `src/core/memory-reindex.ts` | Bulk re-embed of existing memories against `buildEmbedInput`'s contextual header+body composition, backing the CLI-only `nexus reindex-memories` subcommand; hash-skips rows whose composed embed input hasn't changed (FEAT-20260805151847-3d, ADR-20260824092651-1e, DDR-20260824092725-9e) |
| `extraction_models.yaml` | Runtime config: embedding model, extraction model, recall budget, capture thresholds |
| `package.json` | Project manifest, scripts, dependencies |
| `scripts/review-distill.mjs` | Read-only reviewer for `nexus_distill` output — shows each merged memory next to the originals it superseded, via `memories.superseded_by`. Run with `npm run review-distill -- <project-slug> [limit]`. |
| `scripts/distill-sweep.mjs` | Drives `distillMemories` chunk-by-chunk until `eligibleRemaining` hits 0, importing the current `dist/` build (the long-lived MCP server pins whatever build it started with). Aborts on a stalled cursor or on `clusters > 0 && created == 0` (silent extraction-backend failure). `--merge-model` routes merges at a local Ollama model. `--min-free-vram`/`--vram-poll` park each chunk until the GPU has enough free VRAM (via `nvidia-smi`; no-op if unavailable). `--max-runtime-min` stops at the next chunk boundary once a wall-clock deadline passes, so an unattended run hands the machine back on schedule. `node scripts/distill-sweep.mjs [--limit N] [--project SLUG] [--merge-model M] [--min-free-vram N] [--max-runtime-min N] [--dry-run]`. |
| `scripts/nightly-distill.ps1` | Task Scheduler wrapper: consolidate, then `nexus digest --limit 50` (session digests), then `distill-sweep.mjs` for the unattended overnight run (GPU-gated, 6h budget, gemma3:12b merge model); logs to `.flow/distill-logs/`, pruned at 30 days. Runs via `pwsh -NonInteractive -NoProfile -File` (not an inline `-Command`) — see NOTE for why. Always exits 0. |
| `scripts/pre-sweep-snapshot.mjs` | Safety pre-check to run immediately before a sweep: `VACUUM INTO`s a WAL-consistent snapshot of `nexus.db` and records a `--since` rollback anchor (from SQLite's own clock, not the system clock) to `.flow/distill-sweep-anchor.json`. Pairs with `scripts/rollback-distill.mjs`. `node scripts/pre-sweep-snapshot.mjs`. |
| `scripts/check-merge-model.mjs` | Pre-sweep gate for a candidate merge model — runs the real `mergePrompt()` over clusters with known identifiers and fails any model that drops one. Includes identifier-dense cases mirroring observed failures (ADR-018). `node scripts/check-merge-model.mjs <ollama-model\|configured>`. |
| `scripts/validate-extraction.mjs` | Permanent eval-gate harness (same pattern as `check-merge-model.mjs`) — runs the real `extractMemories()` against two fixture cases and asserts known facts survive: preference-crowding (NOTE-20260730134513-3b) and phase-section-cue (FEAT-20260730150641-ad). Not part of `npm test` (makes real extraction-model calls); run manually before landing any `extract.ts` SYSTEM_PROMPT change. Replaces 13 one-off `scratch-*.ts`/`.json` files formerly at the repo root. `npm run build && node scripts/validate-extraction.mjs`. |
| `scripts/audit-merges.mjs` | Post-sweep verification on two independent signals: **identifier loss** (code-like tokens in the superseded originals missing from the merge) and **coverage** (cosine of the merge against each folded source, read straight from `memories_vec` — a low minimum means a source was ignored, which identifier-matching cannot detect for prose-only sources). `--strict`, `--all`, `--db <snapshot>` for before/after, `--out <json>` writes flagged merges plus their originals' full text for later agent review. Read-only, safe during a live sweep. |
| `scripts/gen-policy.mjs` | Renders `C:\Fran\_Inboxes\POLICY.md` from `routing-policy.ts` |
| `scripts/archivist-apply.mjs` | CLI for `archive-apply.ts`; the nightly `nexus-archivist` task runs it, the agent prompt is `scripts/archivist-prompt.md` |
| `scripts/route-backlog.mjs` | One-off backlog sweep: plan mode, `--show 40` sample, then `--apply` (needs a build of this tree) |
| `scripts/eval-routing-replay.mjs` | Replays the extractor over the 40 human-marked windows (AC8) and builds blinded fresh-sample sheets (`--fresh`, `--score`) |
| `scripts/purge-origin.mjs` | Retroactively deletes memories captured from excluded-origin sessions, reusing `classifyOrigin` so live and historical rules cannot drift. Resolves `source_session_id` → transcript under `~/.claude/projects`. Fails CLOSED: a memory whose transcript is gone is reported and KEPT. Dry-run by default; `VACUUM INTO` snapshot before `--apply`. |
| `scripts/split-mega.mjs` | Splits live memories over 3000 chars into 2-6 self-contained parts (each <= 1500 chars) via the configured model; rejects a split that loses any identifier of the original. Dry-run still calls the model and prints the report; `--apply` snapshots via `VACUUM INTO`, inserts the parts and supersedes the original. `--limit N`. (ADR-20261206175747-1b) |
| `scripts/retire-dead-weight.mjs` | Manual run of `findDeadWeight`/`retireDeadWeight`: dry-run prints counts and the first 20 titles per reason; `--apply` snapshots via `VACUUM INTO` and retires through `retireMemory` (restorable). (ADR-20261206175747-74) |
| `scripts/purge-env-dumps.mjs` | Lists live memories matching `isEnvironmentDump`; `--apply` snapshots via `VACUUM INTO` and retires them through `retireMemory` (restorable). (DDR-20261206175829-52) |
| `scripts/rollback-distill.mjs` | Undoes a distill sweep: restores folded originals (`superseded_by` → NULL), deletes the merges, clears `distilled_at`. Identifies merges by their `'refines'` links and aborts if any candidate has a `source_session_id` (i.e. is not distill output). Dry-run by default; `VACUUM INTO` snapshot before `--apply`. |
| `scripts/recall-eval.mjs` | Ship-gate eval harness for retrieval changes (FEAT-20260805151847-ae) — runs a labeled query corpus against `embedding`/`fts`/`both` (RRF-fused) recall conditions and reports recall@5, recall@10, mrr per condition/label; supports `--self-test`, `--db <path>`, `--label <name>`. Results recorded to `scripts/recall-eval-results.json`; see `.flow/tdd/retrieval-recall-indexing-20260821-1419/eval-verdict.md` for the cited numbers and final ship decision. |
| `scripts/recall-eval-corpus.jsonl` | Hand-labeled eval corpus for `recall-eval.mjs` (50 rows, project/global/context-discriminating strata), each row's `relevant` ids validated against a live `nexus.db` snapshot before use. |
| `scripts/draft-eval-corpus.mjs` | Drafts candidate eval-corpus rows (query + relevant-id suggestions) for hand-verification before appending to `scripts/recall-eval-corpus.jsonl`. |
| `scripts/recall-eval-results.json` | Recorded output of `recall-eval.mjs` runs (baseline vs feat-ae, by label and condition) — the source data behind the eval-verdict delta tables. |

## Key folders

| Folder | Role |
| --- | --- |
| `src/capture/` | All capture-side modules: transcript reading, extraction, reflector, export, prompt-runner |
| `src/core/` | Shared core: database, embeddings, recall, decay, consolidation, config, types, links |
| `src/mcp/` | MCP server (thin daemon-proxy) and shared response formatters (`format.ts`) |
| `src/web/` | Express REST API and route handlers |
| `src/frontend/` | Svelte 5 SPA dashboard — Dashboard, Memories, Review, Sessions, Search, Plans, Agents, Skills views |
| `src/cli/` | CLI commands: index, search, context, list, health, stats, sessions, watch, backfill, digest, prune-narration, migrate-projects |
| `src/indexer/` | Knowledge file scanner and parser — indexes agents, skills, plans, notes from ~/.claude/ |
| `hooks/` | Claude Code hook scripts and hooks.json manifest |
| `dist/` | Compiled JS output from tsc — what hooks and MCP server actually run |
| `scripts/` | Standalone ops/dev scripts (startup registration, distill review, eval runners) run directly via node/python, outside the CLI/MCP surface |
