# Implementation Spec — Retrieval & Recall: hash-gated re-embed skip (FEAT-3d) + contextual header indexing (FEAT-ae)

## Constraint IDs

Neither `design.md` nor `architecture.md` numbers its constraints. The IDs below are assigned here so `tasks.json` can reference them; each maps 1:1 to a bullet in `design.md ## Constraints` (D-001…D-007) or a heading in `architecture.md ## Decisions` / `## Open Questions` (D-008…D-018). Implementers resolve a D-### back to its source section using this table.

| ID | Source | Constraint |
| --- | --- | --- |
| D-001 | design § Constraints | Deployment order fixed: FEAT-3d ships and is verified before FEAT-ae work begins. |
| D-002 | design § Constraints | Migration 18 is next after the live tail (17 = `claims-extraction-cursor`); must use the existing `MIGRATIONS` framework — guarded `ALTER`, idempotent, recorded in `schema_version`. |
| D-003 | design § Constraints | `embed_input_hash` is a new column, fully decoupled from `content_hash` (body-only, set once at INSERT, untouched by this work). |
| D-004 | design § Constraints | Truncation must absorb the header on top of the existing body budget; the new limit is validated against the model's real token window before FEAT-ae ships. |
| D-005 | design § Constraints | FTS5 tables are not alterable in place — drop/recreate + repopulate, in its own migration, never piggybacked on 18. |
| D-006 | design § Constraints | Reranker input is raw memory body, never the context header. |
| D-007 | design § Constraints | No bulk memories reindex entrypoint exists today; one must be added. |
| D-008 | arch § Decisions | `buildEmbedInput` is the single composition point; `embed_input_hash = sha256(buildEmbedInput(row))`. At FEAT-3d ship time it must be byte-identical to today's `` `${title}\n${body}` ``. |
| D-009 | arch § Decisions | Migration 19 recreates `memories_fts` as a **contentful** table with `context` as the **last** column; triggers rewritten; repopulated by `INSERT … SELECT`. |
| D-010 | arch § Decisions | Header template `project: X \| type: Y \| decay: Z`; `project` field omitted entirely when NULL; `"\n\n"` header/body delimiter; TS and SQL must emit byte-identical strings. |
| D-011 | arch § Decisions | Separate budgets: `HEADER_MAX_CHARS = 200`, `BODY_MAX_CHARS = 1200` (unchanged), `EMBED_INPUT_MAX_CHARS = 1400`. Gate: `ollama show mxbai-embed-large` must report `bert.context_length >= 512`; otherwise hold the cap at 1200 and reduce `BODY_MAX_CHARS` by the header length instead. |
| D-012 | arch § Decisions | `idx_memories_embed_hash ON memories(embed_input_hash)` is kept as designed. |
| D-013 | arch § Decisions | Bulk pass is sequential, unthrottled, per-row autocommit, resumable via the hash itself, one `ensureEmbeddingModelReady()` warm-up, **CLI-only** — no MCP tool. |
| D-014 | arch § Decisions | Queries are never contextualized; `generateEmbedding(opts.query)` keeps receiving raw query text. |
| D-015 | arch § Decisions | The CLI command itself takes the `VACUUM INTO` snapshot before the first embed call; `--no-snapshot` skips it; the run aborts if the snapshot path already exists; `--dry-run` takes no snapshot and makes no model calls. |
| D-016 | arch § Decisions | Eval corpus lives in `scripts/`; ≥30 queries stratified 10 project / 10 global / 10 context-discriminating; reranker disabled in all three conditions; both runs against identical memory-id state (no `distill` / `consolidate` in between); pre-committed noise rule — a per-condition regression attributable to ≤1 query is **inconclusive**, grow to 50 queries and re-run rather than auto-fail. |
| D-017 | arch § Open Questions | uber-db's cached structural index for `src/core/database.ts` is stale (reports `MIGRATIONS` topping out at 12). Read the live `MIGRATIONS` array and append after its **true** tail. |
| D-018 | design § Non-goals | No `embedding_version` column, no in-schema rollback, no query-time filtering of not-yet-re-embedded rows; transient mixed-vector state during the pass is accepted. |

---

## Implementation approach

### Shape of the change

The work is two ships behind one gate, and the gate is a pure function.

FEAT-3d introduces `buildEmbedInput(row)` as an **identity wrapper over today's behaviour** — it returns exactly `` `${row.title}\n${row.body}` ``, which is what `embedMemory` already passes to `generateEmbedding`. Because the hash covers that function's full output (D-008), FEAT-3d is provably behaviour-neutral at ship time: same text embedded, same vectors, only a new column recording what was hashed.

FEAT-ae then changes **one function body**. Prepending the header inside `buildEmbedInput` invalidates 100% of stored `embed_input_hash` values as a mathematical consequence. That is the entire migration mechanism for the corpus re-embed — no version column, no `--force` on the happy path, no backfill script (D-018). Treat this as load-bearing: any implementation that composes embed input anywhere *other* than `buildEmbedInput` breaks both the gate's correctness and the rollout trigger.

Every other piece hangs off that:

- `reindexMemories` is a comparator loop, not an embedder — it recomputes the hash, drops the stale `memories_vec` row, calls `embedMemory`, and writes the hash on success only.
- The CLI command is a thin operator shell: snapshot, then delegate (project convention: controllers thin, logic in services). Put the `VACUUM INTO` logic in `memory-reindex.ts` as an exported helper so it is unit-testable; the CLI only parses flags and prints.
- Migration 19 is unrelated to the hash gate and lands separately (D-005). Its only coupling to TS is that `CTX_SQL` and `contextHeader()` must emit byte-identical strings (D-010), which one test pins.

### Working conventions to hold

- Tabs for indentation. Flat structure — exactly one new source file (`src/core/memory-reindex.ts`) and three new `scripts/` files. Do not create an `eval/` directory.
- Run `npm run build` before any task that shells out to the `nexus` CLI. The committed `dist/` tree is stale relative to `src/` mid-task; verification tasks that skip the build will silently exercise old code.
- Do **not** add an MCP tool for the bulk pass (D-013). A whole-corpus embed is exactly the shape that has previously stalled at the 1800 s MCP timeout.
- Commit at every task boundary. Migration 18, `buildEmbedInput`, the sweep, and the CLI are each independently committable and independently revertable; nothing in this feature requires an all-at-once landing.

### Two clarifications the architecture leaves implicit

**1. The eval baseline snapshot is a *different* snapshot from the pre-embed rollback snapshot.**

`architecture.md` § Data Flow has migration 19 applying "on first DB open after the FEAT-ae build ships", *then* the operator running `nexus reindex-memories`, which takes the pre-embed snapshot. That snapshot therefore already carries the context-bearing FTS index — so using it as the eval baseline would make the `fts-only` condition identical in both runs and measure no FTS delta at all, contradicting `design.md`'s "run against the pre-change baseline".

Resolution, without changing any design decision: take an **additional** `VACUUM INTO` snapshot of the live DB at the end of FEAT-3d verification, **before any FEAT-ae build opens the DB** (task-010). That file is the eval baseline. The pre-embed snapshot taken by the CLI (D-015) stays exactly as designed and remains the rollback artifact. Both are `VACUUM INTO`; neither replaces the other.

**2. The eval runner must open DBs read-only and must never invoke the migration entrypoint.**

The baseline snapshot is a pre-migration-19 database. Opening it with the project's normal `getDb()` would apply migration 19 to it and destroy the baseline in place, mid-eval. `scripts/recall-eval.mjs` must construct `new Database(path, { readonly: true })` directly and must not import or call anything that runs migrations. This is the single highest-consequence failure mode in the whole feature — it is silent, destructive, and only detectable by noticing the baseline's FTS suddenly has four columns.

For the same reason the runner implements the three retrieval conditions **directly** (vector `MATCH`, FTS `MATCH`, RRF fusion) rather than calling `recallByQuery`: it keeps the reranker provably out of the loop (D-016) without depending on a rerank toggle that may not exist, and it works unchanged against both FTS schemas because the FTS query text is identical in both (`memories_fts MATCH @q`). Apply the same `review_status = 'approved' AND superseded_by IS NULL` filter and the same project filter in all three conditions and both runs, so any deviation from production `scopeClause` semantics cancels out of the comparison.

### Accepted cost, stated up front

FEAT-3d's first live pass re-embeds the whole corpus, because `embed_input_hash` is NULL everywhere and NULL means stale. The vectors produced are byte-identical to the ones being replaced, so this is pure spend. Do **not** optimise it away with a "hash-only backfill for rows already in `memories_vec`" — it contradicts the architecture's NULL semantics, and paying it once buys an end-to-end exercise of the sweep, the snapshot, and the CLI against real data *before* FEAT-ae depends on all three.

---

## Build order and dependencies per component

Strictly sequenced phases. The phase boundaries are hard gates, not conventions.

### Phase 1 — FEAT-3d (D-001, D-002, D-003, D-007, D-008, D-012)

| Order | Component | Depends on |
| --- | --- | --- |
| 1 | Migration 18 (`database.ts`) | — |
| 1 | `EmbedInput` — `EmbedInputRow`, `buildEmbedInput`, `embedInputHash` (`memories.ts`) | — |
| 2 | `MemoryEmbedder` — `embedMemory` widened SELECT + hash write | Migration 18, `EmbedInput` |
| 3 | `MemoryReindexSweep` — `reindexMemories` (`memory-reindex.ts`, new) | `MemoryEmbedder` |
| 4 | `snapshotBeforeReembed` (same file) | `MemoryReindexSweep` |
| 5 | `ReembedCommand` — `nexus reindex-memories` (`cli/index.ts`) | `snapshotBeforeReembed` |
| 5 | FEAT-3d lifecycle integration test | `MemoryReindexSweep` |
| 6 | **Gate: FEAT-3d live verification** | CLI + integration test |

Migration 18 and `EmbedInput` touch disjoint files and are the feature's only two true roots — start both in parallel.

### Phase 2 — Gates (D-001, D-004, D-011)

| Order | Component | Depends on |
| --- | --- | --- |
| 7 | Eval baseline snapshot (pre-FEAT-ae, pre-migration-19) | FEAT-3d verification |
| 8 | **Gate: `ollama show mxbai-embed-large` → `bert.context_length >= 512`** | baseline snapshot |

No FEAT-ae source edit lands before step 8 reports a value. The gate's outcome selects the constants used in Phase 3.

### Phase 3 — FEAT-ae code (D-005, D-006, D-009, D-010, D-011, D-014)

| Order | Component | Depends on |
| --- | --- | --- |
| 9 | `EmbeddingTruncation` — `EMBED_INPUT_MAX_CHARS` (`embeddings.ts`) | context-window gate |
| 9 | `contextHeader()` (`memories.ts`) | context-window gate |
| 9 | Migration 19 — `memories-fts-context` (`database.ts`) | context-window gate |
| 10 | `buildEmbedInput` header prepend + split budgets | truncation const, `contextHeader` |
| 10 | FTS delete/rebuild idiom audit (`search.ts`) | Migration 19 |
| 11 | `CTX_SQL` ↔ `contextHeader()` byte-parity test | header prepend, Migration 19 |
| 11 | Reranker isolation regression test | header prepend |
| 11 | `snippet(memories_fts, 1, …)` column-index regression | idiom audit |
| 12 | Query non-contextualization regression | reranker isolation test |
| 12 | FEAT-ae FTS+embed integration test | idiom audit, parity test |

The three step-9 items are file-disjoint (`embeddings.ts` / `memories.ts` / `database.ts`) — maximum parallelism point of the feature.

### Phase 4 — Eval, rollout, docs (D-016)

| Order | Component | Depends on |
| --- | --- | --- |
| 13 | Corpus sampler + 30-row draft (`scripts/`) | eval baseline snapshot |
| 14 | Human-audit labeling pass | draft corpus |
| 14 | `recall-eval.mjs` runner core | draft corpus (schema only) |
| 15 | `recall-eval.mjs` metrics + results writer | runner core |
| 16 | **Baseline eval run** | audited corpus, metrics |
| 17 | **Corpus re-embed run** | all Phase 3 tests green, baseline eval |
| 18 | **Post (`feat-ae`) eval run** | corpus re-embed |
| 19 | **Ship-gate verdict** | post eval |
| 20 | Corpus-growth contingency (conditional) | verdict = INCONCLUSIVE |
| 20 | Doc protocol (ADR/DDR/file-map/README/feature status) | verdict |

Labeling is blocking, not deferred (D-016): the baseline eval cannot run against unaudited `relevant` arrays, and the baseline eval must precede the corpus re-embed. The runner core only needs the corpus *schema*, so it develops in parallel with the audit pass.

---

## Test strategy per component

| Component | Level | Rationale |
| --- | --- | --- |
| Migration 18 | **Unit** (`database.test.ts`) | Applying twice against one in-memory DB is the whole idempotency contract (D-002). Assert: column present, `idx_memories_embed_hash` present, `schema_version` = 18, second `runMigrations` is a no-op, and pre-existing `content_hash` values untouched (D-003). |
| `contextHeader` / `buildEmbedInput` / `embedInputHash` | **Unit** (`memories.test.ts`) | Pure functions over a 5-field row — table-driven, no DB, no model. The FEAT-3d assertion is exact string equality with `` `${title}\n${body}` `` (D-008); the FEAT-ae assertions are the NULL-project omission, field order, `" \| "` and `"\n\n"` delimiters (D-010), and independent header/doc truncation (D-011). |
| `embedMemory` | **Unit** with stub `embedFn` | The signature already accepts an injected embed function, so no network. Assert: the stub receives `buildEmbedInput(row)` verbatim; hash written on truthy return; hash **not** written when the stub returns `null`; `memories_vec` row replaced not duplicated. |
| `reindexMemories` | **Unit** with stub `embedFn` + temp DB | Every branch of the stats contract is deterministic and cheap: unchanged, reembedded, failed, `force`, `limit`, `onProgress`, absent `memories_vec`. Counting stub invocations is the direct proof of "zero re-embeds on an unchanged corpus" (SC2). |
| `snapshotBeforeReembed` | **Unit**, real temp files | `VACUUM INTO` semantics (refuses an existing target, produces an openable DB) are the actual contract; mocking `fs` would test nothing. Assert the produced file opens and its `memories` count matches the source. |
| `ReembedCommand` (CLI) | **None** (covered indirectly) | Pure flag parsing and printing once the snapshot and sweep live in `memory-reindex.ts`. Its real risk is operational and is covered by the live verification task. Adding a CLI harness here would be test scaffolding with no defect-detection value. |
| FEAT-3d lifecycle | **Integration** (temp DB, stub embed) | SC1 and SC2 are multi-step statements about migration + embed + mutate + sweep interacting. Unit tests cannot express "a `decay_class` update alone is detected on the next pass"; that needs the full cycle in one file. |
| Migration 19 | **Unit** (`database.test.ts`) | Drop/recreate + trigger rewrite is verifiable entirely in SQL: 4-column FTS, `context` last, `content=` absent from the DDL, all three triggers present, row counts match `memories` after repopulation, and INSERT/UPDATE/DELETE through `memories` each keep `memories_fts` in sync. |
| `CTX_SQL` ↔ `contextHeader()` parity | **Unit** (`database.test.ts`) | D-010's byte-identity claim is the one place a silent drift produces a *correct-looking* but differently-indexed corpus. Evaluate `CTX_SQL` as a `SELECT` over fixture rows (including NULL project, empty title, unicode body) and assert `===` against `contextHeader()`. |
| Reranker isolation | **Unit regression** (`recall.test.ts`) | D-006 holds by construction today, which is exactly why it will be broken accidentally later. Spy on `doRerank` and assert the argument array is deep-equal to the hydrated candidates' raw `body` values — no header prefix, no title. |
| Query non-contextualization | **Unit regression** (`recall.test.ts`) | D-014. Spy on the injected embed function and assert it received the query string unmodified. |
| `snippet(memories_fts, 1, …)` | **Unit regression** (`search.test.ts`) | Column-index correctness is the concrete failure mode of putting `context` anywhere but last (D-009): snippets would start rendering `project: … \| type: …` to users. Assert returned snippets contain body text and never `"type: "`. |
| FTS idiom audit | **Unit** (`search.test.ts`) | Contentful tables reject the external-content `VALUES('delete', …)` idiom and the `'rebuild'` command. Any surviving call site throws at runtime; a delete-then-search assertion catches it. |
| FEAT-ae FTS+embed integration | **Integration** (temp DB, stub embed) | Proves migrations 18+19 compose, triggers populate `context` on insert *and* update, and a header-affecting field change round-trips through both the FTS index and the hash gate. |
| `recall-eval.mjs` | **`--self-test` mode**, no vitest | It is an operational one-off in `scripts/`, outside the vitest `src/` tree; wiring it in would be config churn for two runs. But the metric math gates the ship decision, so embed a `--self-test` flag that runs Recall@k and MRR over a hardcoded synthetic ranking with known answers and exits non-zero on mismatch. Run it before both real runs. |
| Corpus / labels | **None** (human audit is the test) | Data, not code. Validity comes from the audit pass; assert only structural invariants inline in the sampler (≥30 rows, ≥2 `relevant` ids each, strata are 10/10/10, all `relevant` ids resolve to live `memories.id`). |

---

## Edge cases and error handling per component

### Migration 18

- **Stale tooling index (D-017).** uber-db reports `MIGRATIONS` topping out at 12; the live tail is 17 (`claims-extraction-cursor`). Read the array in the file. Appending after a wrong tail produces a version collision that either skips silently or throws at `schema_version` write — both are hard to diagnose later.
- Column may already exist on a partially migrated DB → guarded `PRAGMA table_info` check, never a bare `ALTER`.
- Index creation is `IF NOT EXISTS` and runs unconditionally, so a DB that got the column but not the index self-heals.
- Do not touch `content_hash` or `idx_memories_hash` (D-003).

### `buildEmbedInput` / `embedInputHash`

- `project` NULL → the whole `project:` segment is dropped; the header starts at `type:`. Never emit the literal `null`.
- Empty `title` → the `title\nbody` composition still has its leading newline; that is current behaviour and must not be "fixed", or every hash shifts for no reason.
- Header exceeding `HEADER_MAX_CHARS` truncates the *header only*; body budget is untouched (D-011). A single `slice` over the composed string is a defect, not a simplification — it lets a long project slug silently eat body content and contaminate the eval attribution.
- Hash over the composed string, not over the parts. Concatenating field hashes is not equivalent.

### `embedMemory`

- Row missing → `false`, no writes.
- Embed returns `null` → `false`, and critically **no hash write**, so the row stays stale and retries next pass.
- `memories_vec` absent (sqlite-vec not loaded) → existing `try/catch` returns `false`; do not let a hash write escape that catch, or the row will be marked current with no vector behind it.
- `rowid` must stay a SQL literal in the `INSERT INTO memories_vec` statement — sqlite-vec rejects a bound parameter for the rowid primary key.

### `reindexMemories`

- Hash matches **but** no `memories_vec` row → count as stale and re-embed. A hash match alone is not proof of an indexed vector; this is the difference between the `unchanged` counter being true and being a lie.
- Hash matches and vector exists → zero model calls, zero writes. This is SC2's assertion.
- Model returns `null` mid-pass → increment `failed`, leave the hash untouched, keep going. Do not abort the pass on a single failure.
- Model unavailable entirely (`ensureEmbeddingModelReady()` false) → warn and return with `failed = total`; do not delete vectors you cannot replace.
- Interrupted pass → completed rows are hash-current, so re-running resumes naturally. No cursor table (D-013).
- `limit` caps rows *processed*, not rows scanned; `total` reflects the corpus, not the slice — document which is which in the stats so the operator can tell "done" from "batch done".
- Per-row autocommit, never one transaction around the loop — a long write lock would block live `recallByQuery` for the duration of the pass.
- Delete the stale `memories_vec` row **before** embedding, so an interrupted row is unambiguously stale rather than holding a vector that disagrees with a written hash.

### `snapshotBeforeReembed` / `ReembedCommand`

- Snapshot target already exists → abort the whole run (D-015). `VACUUM INTO` will not overwrite, and silently continuing would run a destructive pass with no rollback.
- Disk full / unwritable directory → abort before the first embed call, non-zero exit.
- `--dry-run` → no snapshot, no model calls, report `{total, unchanged, stale}` only.
- `--no-snapshot` → allowed, but print a visible warning; it is the flag that removes the only rollback path (D-018).
- Timestamp in the filename is UTC ISO with filesystem-illegal characters replaced — a raw `:` from `toISOString()` is invalid in a Windows path and will fail at `VACUUM INTO`.

### Migration 19

- Triggers must be dropped **before** the table; dropping the table first leaves triggers referencing a missing target.
- `context` is the **last** column (D-009) — `snippet(memories_fts, 1, …)` in `searchMemories` / `hybridSearchMemories` must keep resolving to `body`.
- The recreated table is contentful: `content=` and `content_rowid=` must be **absent** from the DDL, and the delete idiom becomes a plain `DELETE … WHERE rowid = ?`. Any surviving `VALUES('delete', …)` or `'rebuild'` call site throws at runtime.
- `rowid` continuity: repopulate with an explicit `INSERT INTO memories_fts(rowid, …) SELECT rowid, … FROM memories`. Letting FTS assign its own rowids breaks every join back to `memories`.
- Idempotency: `DROP … IF EXISTS` plus an unconditional recreate is safe to re-run; verify FTS row count equals `memories` row count afterwards.
- A DB where migration 19 half-applied (table dropped, repopulate interrupted) must be recoverable by re-running — keep the whole migration body inside the framework's transaction if the framework provides one, and verify counts at the end regardless.

### `EmbeddingTruncation`

- **Gate first (D-004, D-011).** If `ollama show mxbai-embed-large` reports `bert.context_length < 512`, do not raise the cap: hold `EMBED_INPUT_MAX_CHARS` at 1200 and set `BODY_MAX_CHARS = 1200 - header.length`. Record the observed value either way.
- `generateEmbedding` is shared by document embedding *and* query embedding — the constant change reaches `recallByQuery`, `hybridSearch`, `hybridSearchMemories`, `indexer.embedUnindexed`, and `prompt-runner`. Harmless (queries are far shorter than the cap) but it is why this is not a single-call-site edit.
- Replace the inline literal; do not leave a second copy of the number anywhere.

### Eval harness

- **Never open a DB read-write, never run migrations.** Opening the pre-migration-19 baseline with a FEAT-ae build destroys the baseline silently.
- Both runs must see identical memory ids — no `distill` or `consolidate` between them (D-016). Ids are content-addressed and survive a re-embed but not a merge.
- A `relevant` id absent from the DB (memory merged away since labeling) → fail loudly with the id, do not score it as a miss; a silent miss depresses recall and looks like a regression.
- Queries with fewer than 2 labeled relevant memories → reject at load; Recall@k over a single-item gold set is 0 or 1 and adds pure variance.
- Embedding model down mid-run → abort; a partial run written into `results.json` under a real label is worse than no run.
- `results.json` is keyed by label and merged, not overwritten — the `baseline` entry must survive the `feat-ae` write.
- Report raw `hits_at_5` / `hits_at_10` alongside rates so single-query noise stays visible when applying the noise rule.

### Ship gate

- Neutral-or-better on **all** measured metrics across **all three** conditions — Recall@5, Recall@10, MRR × embedding / fts / both. No minimum delta required.
- Noise rule (D-016), pre-committed: a per-condition regression attributable to ≤1 query is **inconclusive**, not a failure. Grow the corpus to 50 queries (same 10/10/10 proportions, same audit standard) and re-run **both** labels — the baseline snapshot is still on disk, so the baseline re-run is cheap. Do not auto-fail, and do not wave it through.
- A regression spanning ≥2 queries in any condition is a real block. Rollback is restore-the-snapshot (D-018); there is no live rollback path.
