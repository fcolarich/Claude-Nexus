# Architecture: Hash-Gated Re-Embed Skip (FEAT-3d) + Contextual Header Indexing (FEAT-ae)

Grounded against the worktree at `C:\Fran\claude-nexus\.claude\worktrees\deep-design-retrieval-recall`. Symbol/DDL facts below were read via uber-db structural queries, not guessed:

- `memories_fts` is an **external-content** FTS5 table: `fts5(title, body, tags, content='memories', content_rowid='rowid', tokenize='porter unicode61')`, maintained by triggers `memories_ai` / `memories_ad` / `memories_au` (all defined in `migrateMemories`, `src/core/database.ts`).
- `embedMemory(db, id, embedFn)` currently embeds `` `${row.title}\n${row.body}` `` — **not** body alone (the design's illustrative snippet omitted the title).
- `embedUnindexedMemories()` only selects rows *missing* from `memories_vec`, warms the model once via `ensureEmbeddingModelReady()`, then loops sequentially. It is the natural sweep body to extend.
- `recallByQuery()` reranks with `rerankHead.map(c => c.m.body)` — reranker input is already raw body; nothing needs to change there, only a regression test.
- `searchMemories()` / `hybridSearchMemories()` call `snippet(memories_fts, 1, ...)` — FTS column index **1 must remain `body`**.
- `generateEmbedding()` truncates with `text.slice(0, 1200)` and is shared by document embedding *and* query embedding (`recallByQuery`, `hybridSearch`, `hybridSearchMemories`).

## Components

### EmbedInput (`src/core/memories.ts`)

**Responsibility:** Owns the single canonical composition of the text that gets embedded for a memory, and the hash of that text.

**Interface:**

```ts
// Public API — src/core/memories.ts (co-located with existing contentHash())

type EmbedInputRow = {
  title: string;
  body: string;
  project: string | null;
  memory_type: string;
  decay_class: string;
};

/** Deterministic 3-field context header. Never persisted to memories.body. */
export function contextHeader(row: EmbedInputRow): string;

/** The exact string handed to generateEmbedding() for a memory. Single source of truth. */
export function buildEmbedInput(row: EmbedInputRow): string;

/** sha256 hex of buildEmbedInput(row) — stored in memories.embed_input_hash. */
export function embedInputHash(row: EmbedInputRow): string;
```

### MemoryEmbedder (`src/core/memories.ts`, existing `embedMemory` extended)

**Responsibility:** Embeds one memory through `buildEmbedInput`, writes the vector to `memories_vec`, and records `embed_input_hash` on success only.

**Interface:**

```ts
export async function embedMemory(
  db: Database.Database,
  id: string,
  embedFn?: (text: string) => Promise<Float32Array | null>,
): Promise<boolean>;
// Signature unchanged; internal SELECT widened to include project/memory_type/decay_class.
```

### MemoryReindexSweep (`src/core/memory-reindex.ts` — new file)

**Responsibility:** Walks the memories corpus, compares each row's recomputed `embed_input_hash` against the stored one, and re-embeds only mismatched/NULL rows.

**Interface:**

```ts
export interface MemoryReindexStats {
  total: number;
  unchanged: number;   // hash matched AND a memories_vec row exists
  reembedded: number;
  failed: number;      // embed model returned null; hash left untouched so the row retries
}

export async function reindexMemories(
  db: Database.Database,
  opts?: {
    force?: boolean;                  // ignore stored hash (operator escape hatch)
    limit?: number;                   // cap rows processed this invocation
    onProgress?: (done: number, total: number) => void;
    embedFn?: (text: string) => Promise<Float32Array | null>;
  },
): Promise<MemoryReindexStats>;
```

### Migration18 — `embed-input-hash` (`src/core/database.ts`)

**Responsibility:** Adds the nullable `embed_input_hash` column to `memories`, idempotently, under the existing `MIGRATIONS` framework.

**Interface:**

```ts
function migrateEmbedInputHash(db: Database.Database): void;
// registered as { version: 18, name: 'embed-input-hash', up: migrateEmbedInputHash }
```

### Migration19 — `memories-fts-context` (`src/core/database.ts`)

**Responsibility:** Drops and recreates `memories_fts` as a self-contained FTS5 table carrying a 4th `context` column, rewrites the three sync triggers, and repopulates from `memories`.

**Interface:**

```ts
function migrateMemoriesFtsContext(db: Database.Database): void;
// registered as { version: 19, name: 'memories-fts-context', up: migrateMemoriesFtsContext }
// Ships with FEAT-ae, NOT with migration 18.
```

### EmbeddingTruncation (`src/core/embeddings.ts`)

**Responsibility:** Enforces the model input cap at the transport boundary; owns the single truncation constant.

**Interface:**

```ts
export const EMBED_INPUT_MAX_CHARS = 1400;   // was an inline 1200 at embeddings.ts:83
// generateEmbedding() body: input: text.slice(0, EMBED_INPUT_MAX_CHARS)
```

### ReembedCommand (`src/cli/index.ts` — new subcommand)

**Responsibility:** Operator entrypoint for the bulk pass — takes the `VACUUM INTO` snapshot, then runs `reindexMemories` outside any MCP timeout.

**Interface:**

```text
nexus reindex-memories [--force] [--limit N] [--no-snapshot] [--dry-run]
# --dry-run: report {total, unchanged, stale} without calling the embed model
# snapshot path: <db-dir>/nexus-<UTC-ISO>-pre-reembed.db  (mirrors scripts/purge-origin.mjs)
```

### RecallEvalHarness (`scripts/recall-eval.mjs` + `scripts/recall-eval-corpus.jsonl`)

**Responsibility:** Runs the labeled query set against a given DB in three retrieval conditions and emits Recall@5 / Recall@10 / MRR per condition.

**Interface:**

```text
node scripts/recall-eval.mjs --db <path> --label <baseline|feat-ae> [--out scripts/recall-eval-results.json]
# conditions: embedding-only | fts-only | both (RRF fusion); reranker disabled for all three
```

---

## Data Flow

### Operation: `nexus reindex-memories` on an unchanged corpus (FEAT-3d success criterion)

1. `ReembedCommand` opens the DB, runs `VACUUM INTO` unless `--no-snapshot`.
2. `MemoryReindexSweep` selects `rowid, id, title, body, project, memory_type, decay_class, embed_input_hash` from `memories`, ordered by `rowid`.
3. For each row it calls `embedInputHash(row)` and compares to the stored value.
4. Match **and** `memories_vec` has the rowid → increment `unchanged`; no model call, no writes.
5. Returns `{ total: N, unchanged: N, reembedded: 0, failed: 0 }`.

### Operation: a memory's `decay_class` is updated, then a reindex pass runs

1. Caller runs `UPDATE memories SET decay_class = 'stable' WHERE id = ?`. Trigger `memories_au` refreshes the FTS row (which, post-migration-19, re-derives `context` — so FTS is correct immediately).
2. `embed_input_hash` is now stale but untouched; `memories_vec` still holds the old vector.
3. Next sweep: `embedInputHash(row)` mismatches → `DELETE FROM memories_vec WHERE rowid = ?`, then `buildEmbedInput` → `generateEmbedding` → insert new vector.
4. On success only, `UPDATE memories SET embed_input_hash = ? WHERE id = ?`. On `null` from the model, the row is counted `failed` and left hash-stale so the next pass retries it.

### Operation: a new memory is captured (reflector / rememberBatch / distill)

1. `insertMemory` writes the row; `memories_ai` populates `memories_fts` (title, body, tags, context).
2. Caller invokes `embedMemory(db, id)`.
3. `embedMemory` SELECTs the header fields plus title/body, builds the input via `buildEmbedInput`, embeds, normalises, writes `memories_vec`, writes `embed_input_hash`.
4. No sweep needed for that row — it is already hash-current.

### Operation: FEAT-ae rollout (one-time full-corpus re-embed)

1. Migration 19 applies on first DB open after the FEAT-ae build ships — FTS is rebuilt with context in one shot.
2. `buildEmbedInput`'s implementation changed, so **every** stored `embed_input_hash` now mismatches. No force flag, no version column, no backfill script is required to trigger the pass.
3. Operator runs `nexus reindex-memories`. Snapshot is taken first.
4. The sweep re-embeds every row sequentially; `embed_input_hash` is the resume cursor — a killed pass resumes exactly where it stopped, because completed rows are already hash-current.
5. `recallByQuery` keeps serving throughout against a mix of old body-only and new header+body vectors (accepted per design Non-goals).
6. Rollback = stop the pass, restore the snapshot file over `nexus.db`.

### Operation: `recallByQuery` at query time (behaviour delta)

1. Query text goes to `generateEmbedding(opts.query)` **raw** — no context header applied to queries.
2. FTS5 pool query is textually unchanged (`memories_fts MATCH @q`) but now also matches against the `context` column.
3. RRF fusion, similarity floor, hydration: unchanged.
4. Reranker still receives `c.m.body` — raw body, no header. Unchanged code, new regression test.

---

## Storage

### `memories` — migration 18 delta

```sql
ALTER TABLE memories ADD COLUMN embed_input_hash TEXT;
-- NULL = never embedded under the hash gate -> treated as stale, re-embed.
-- Decoupled from content_hash (body-only, identity-scoped, set once at INSERT, untouched here).
CREATE INDEX IF NOT EXISTS idx_memories_embed_hash ON memories(embed_input_hash);
```

Guard (idempotent, matching the framework's guarded-ALTER convention):

```ts
const cols = db.prepare(`PRAGMA table_info(memories)`).all() as { name: string }[];
if (!cols.some(c => c.name === 'embed_input_hash')) {
  db.exec(`ALTER TABLE memories ADD COLUMN embed_input_hash TEXT`);
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_embed_hash ON memories(embed_input_hash)`);
```

### `memories_fts` — migration 19 replacement DDL

```sql
DROP TRIGGER IF EXISTS memories_ai;
DROP TRIGGER IF EXISTS memories_ad;
DROP TRIGGER IF EXISTS memories_au;
DROP TABLE IF EXISTS memories_fts;

CREATE VIRTUAL TABLE memories_fts USING fts5(
  title, body, tags, context,          -- context LAST: snippet(memories_fts, 1, ...) must stay body
  tokenize='porter unicode61'          -- NOTE: no content= / content_rowid= — now contentful
);

-- CTX_SQL (single TS const, interpolated into all three triggers and the backfill):
--   trim(coalesce('project: ' || <T>.project || ' | ', '') ||
--        'type: '  || <T>.memory_type || ' | ' ||
--        'decay: ' || <T>.decay_class)

CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, body, tags, context)
  VALUES (new.rowid, new.title, new.body, new.tags, <CTX_SQL for new>);
END;

CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  DELETE FROM memories_fts WHERE rowid = old.rowid;
  INSERT INTO memories_fts(rowid, title, body, tags, context)
  VALUES (new.rowid, new.title, new.body, new.tags, <CTX_SQL for new>);
END;

-- Repopulate (contentful tables cannot 'rebuild' from a content table):
INSERT INTO memories_fts(rowid, title, body, tags, context)
SELECT rowid, title, body, tags, <CTX_SQL for memories> FROM memories;
```

The delete idiom changes: external-content tables require `INSERT INTO fts(fts, ...) VALUES('delete', ...)`; a contentful table takes a plain `DELETE ... WHERE rowid = ?`.

### Context header — exact template

```text
project: <project> | type: <memory_type> | decay: <decay_class>
```

- Field order fixed: project, type, decay.
- Field delimiter: `" | "` (space-pipe-space).
- The `project` field is **omitted entirely** when `memories.project IS NULL` (global/shared memories); the header then starts at `type:`.
- Header-to-body delimiter: `"\n\n"`.
- Full embed input: `` `${contextHeader(row)}\n\n${row.title}\n${row.body}` `` — the existing `title\nbody` composition is preserved verbatim inside it.
- TS and SQL must produce byte-identical strings; pinned by a test that evaluates `CTX_SQL` over fixture rows and asserts equality with `contextHeader()`.

### Truncation budget

```ts
const HEADER_MAX_CHARS = 200;                // longest realistic slug + labels is ~120
const BODY_MAX_CHARS   = 1200;               // UNCHANGED from today
export const EMBED_INPUT_MAX_CHARS = 1400;   // transport-level guard in generateEmbedding

// buildEmbedInput(row):
//   header = contextHeader(row).slice(0, HEADER_MAX_CHARS)
//   doc    = `${row.title}\n${row.body}`.slice(0, BODY_MAX_CHARS)
//   return header ? `${header}\n\n${doc}` : doc
```

### `scripts/recall-eval-corpus.jsonl`

```text
id: string                # stable, hand-assigned (q001...)
query: string             # verbatim, as a user would phrase it
project: string | null    # passed as recallByQuery opts.project
relevant: string[]        # memories.id values (content-addressed, 16 hex chars)
stratum: string           # project | global | context-discriminating (10 each, 30 minimum)
notes: string             # labeling rationale, for re-audit
```

### `scripts/recall-eval-results.json`

```json
{
  "<label>": {
    "db": "<absolute path>",
    "ran_at": "<ISO8601>",
    "queries": 30,
    "conditions": {
      "embedding": { "recall_at_5": 0.0, "recall_at_10": 0.0, "mrr": 0.0, "hits_at_5": 0, "hits_at_10": 0 },
      "fts":       { "recall_at_5": 0.0, "recall_at_10": 0.0, "mrr": 0.0, "hits_at_5": 0, "hits_at_10": 0 },
      "both":      { "recall_at_5": 0.0, "recall_at_10": 0.0, "mrr": 0.0, "hits_at_5": 0, "hits_at_10": 0 }
    }
  }
}
```

Both labels live in one file so `baseline` vs `feat-ae` diff without a results directory. Raw `hits_at_*` counts sit alongside rates so single-query noise stays visible.

---

## Decisions

### `buildEmbedInput` is the single composition point; the hash covers its full output

**Decision:** Introduce `buildEmbedInput(row)` in FEAT-3d returning today's exact `` `${title}\n${body}` ``, and define `embed_input_hash = sha256(buildEmbedInput(row))`. FEAT-ae changes only that one function to prepend the header.

**Alternatives:** Hash `contextHeader(row) + row.body` as literally written in the design; or add an `embedding_version` column / `--force` flag to trigger the FEAT-ae corpus pass.

**Rationale:** The design's snippet drops `title`, which `embedMemory` already embeds — hashing an input that differs from the embedded input would make the gate lie. Hashing the real input also makes the FEAT-ae rollout fall out for free: changing the composition invalidates 100% of stored hashes, so "run the sweep" *is* the migration. No version column (an explicit Non-goal), no force flag on the happy path, and the FEAT-3d gate is provably behaviour-neutral at ship time because `buildEmbedInput` starts as the identity of current behaviour.

### `memories_fts` gets drop+recreate as a *contentful* table, in migration 19 — not 18

**Decision:** FTS5 cannot be altered in place, so migration 19 drops the table and all three triggers, recreates it with a 4th `context` column, drops the `content='memories'` external-content linkage, rewrites the triggers to compute the header inline in SQL, and repopulates with one `INSERT ... SELECT`. Ships with FEAT-ae.

**Alternatives:** (a) keep `content='memories'` and add `context` as a `VIRTUAL` generated column on `memories` so FTS5 can read it; (b) fold the header into the existing `body` FTS column; (c) piggyback on migration 18.

**Rationale:** (a) is storage-optimal and keeps the header expression in exactly one SQL location, but it depends on unverified semantics — whether FTS5 external-content reads and `NEW.<generated-column>` trigger references behave for `VIRTUAL` generated columns — and no execution tool was available here to confirm it. A contentful table has fully-known semantics at the cost of duplicating memory body text into the index; at Nexus corpus scale (thousands of short rows) that is single-digit MB. (b) would corrupt `snippet(memories_fts, 1, ...)` output in `searchMemories`/`hybridSearchMemories` by bleeding header text into user-visible snippets — hence `context` goes last, leaving column index 1 as `body`. (c) is rejected because the design's fixed deployment order requires FEAT-3d to ship and be verified alone; bundling the riskier FTS migration into 18 couples them.

### Context header template: `project: X | type: Y | decay: Z`, project omitted when NULL

**Decision:** As specified in Storage above.

**Alternatives:** Bare values with no labels (`X | Y | Z`); a JSON/YAML-ish header; emitting `project: null` for global memories.

**Rationale:** `unicode61` strips the punctuation, so for BM25 the labels become tokens present in every document — IDF-neutral, effectively free — while for the embedding model the labels carry the semantics that make the header interpretable, which is the entire point of contextual retrieval. Byte-identical text going to both the embedder and FTS5 is worth more than shaving three ubiquitous tokens. Emitting `project: null` would inject the literal token `null` into every global memory's index, which is actively harmful; omission is clean. Slugs like `C--Fran-claude-nexus` tokenize to `c/fran/claude/nexus`, which is a recall bonus rather than noise.

### Truncation: header budget is additive; the 1200-char body budget is preserved exactly

**Decision:** `EMBED_INPUT_MAX_CHARS = 1400` at the `generateEmbedding` boundary, with `buildEmbedInput` budgeting header (≤200) and doc (≤1200) separately.

**Alternatives:** A single `slice(0, 1400)` over the composed string; raising to 2000+.

**Rationale:** A single slice lets a long project slug eat body budget, silently changing what content is embedded and contaminating the FEAT-ae eval — you could no longer attribute a delta to the header alone. Separate budgets make FEAT-ae strictly additive. 1400 chars is roughly 350–400 tokens, inside mxbai-embed-large's 512-token window with margin; 2000 chars (~570 tokens) would overflow and be silently truncated server-side. Raising the shared cap also affects query embedding — harmless, since queries are far shorter than 1200 chars.

**Verification gate (must pass before FEAT-ae ships):** `ollama show mxbai-embed-large` → confirm `bert.context_length >= 512`. If it reports lower, hold `EMBED_INPUT_MAX_CHARS` at 1200 and reduce `BODY_MAX_CHARS` to `1200 - header.length` instead of raising the cap.

### `embed_input_hash` gets a plain index, as originally designed

**Decision:** Migration 18 adds `idx_memories_embed_hash ON memories(embed_input_hash)` alongside the column, per the approved design.

**Rejected alternative (proposed during this architecture pass, not adopted):** Omitting the index on the grounds that the sweep recomputes a hash per row and full-scans `memories` by construction, so no query filters on a known hash value. Overruled — keep the index as designed even though the sweep itself doesn't need it; it's cheap insurance for future query shapes (e.g. a "which rows are unembedded" dashboard/count query) and matches the approved design's explicit "plus its own index" language.

### Bulk pass is sequential, unthrottled, resumable via the hash itself, and CLI-only

**Decision:** Reuse `embedUnindexedMemories`'s shape — one `ensureEmbeddingModelReady()` warm-up, then a strictly sequential loop, one autocommitted write per row, no batching layer, no rate limiter, no cursor table. Exposed as `nexus reindex-memories`, not as an MCP tool.

**Alternatives:** Parallel request fan-out to Ollama; a `distill.ts` / `claims-sweep.ts`-style cursor column with chunked transactions; an `nexus_reindex_memories` MCP tool.

**Rationale:** Ollama serialises embedding work on a single local model — fan-out buys throughput only until it starts contending, and the sequential loop is already the project's proven pattern for exactly this job. A cursor column is redundant: a completed row is hash-current, so re-running the sweep after an interrupt naturally skips it. Per-row autocommit keeps write locks short so live `recallByQuery` traffic is not blocked for the duration of the pass. MCP is excluded deliberately: a whole-corpus embed pass is precisely the shape that has previously stalled against the 1800s MCP tool timeout, and it belongs with the other operator commands (`prune-narration`, `migrate-projects`, `backfill`).

### Queries are not contextualized; the reranker keeps raw body

**Decision:** `generateEmbedding(opts.query)` continues to receive raw query text. `recallByQuery`'s `doRerank(opts.query, rerankHead.map(c => c.m.body), ...)` is untouched.

**Alternatives:** Prepending `project: X` to the query embedding to mirror the document side.

**Rationale:** Contextual retrieval contextualizes *documents*, not queries — the header exists to restore context a chunk lost, which a user query never had stripped. Project scoping is already enforced in SQL by `scopeClause`; duplicating it into the query vector would bias similarity on top of a filter that already guarantees it. Reranker isolation is a hard design constraint; it holds by construction (the reranker reads `Memory.body` off a hydrated row, never the embed input) and is locked in with a test asserting the exact argument array.

### Snapshot is taken by the CLI command, not a separate script

**Decision:** `nexus reindex-memories` performs `VACUUM INTO '<db-dir>/nexus-<UTC-ISO>-pre-reembed.db'` before the first embed call, skippable with `--no-snapshot`, aborting the run if the target path already exists.

**Alternatives:** A standalone `scripts/reembed-memories.mjs` mirroring `purge-origin.mjs`; a manual file copy by the operator.

**Rationale:** `purge-origin.mjs` establishes the `VACUUM INTO`-before-destructive-pass convention, and this pass is destructive to `memories_vec`. Binding the snapshot to the command makes it impossible to forget, which is what the success criterion actually requires. `--dry-run` (no snapshot, no model calls) covers the "just tell me how stale the corpus is" case.

### Eval corpus lives in `scripts/`, 30 queries stratified 10/10/10, noise rule pre-committed

**Decision:** `scripts/recall-eval-corpus.jsonl` (labels) + `scripts/recall-eval.mjs` (runner) + `scripts/recall-eval-results.json` (both labels in one file). Minimum 30 queries: 10 project-scoped, 10 global/cross-project, 10 deliberately context-discriminating (queries whose correct answer turns on `memory_type` or `decay_class`). Reranker disabled in all three conditions. Both runs execute against DBs holding identical memory ids: baseline against the pre-embed `VACUUM INTO` snapshot, post against the live DB, with no `distill` / `consolidate` run in between.

**Alternatives:** A new top-level `eval/` directory; 20 queries; leaving the reranker in-loop.

**Rationale:** Flat-codebase convention — `scripts/` already holds operational one-offs; a new folder for two files is not earned. At 25 queries one flipped result moves Recall@5 by 4pp, indistinguishable from noise; 30 queries with ≥2 labeled relevant memories each gives the 3-way split enough resolution to read. The reranker would mask retrieval-stage deltas — it is the layer *after* the one being changed. Memory ids are content-addressed (`sha256(memory_type + body)`), so they survive a re-embed but **not** a distill merge; pinning both runs to the same corpus state is a hard precondition, not a nicety. **Pre-committed noise rule:** since the ship gate is neutral-or-better with no minimum delta, a per-condition regression attributable to ≤1 query is inconclusive rather than a block — grow the corpus to 50 queries and re-run instead of auto-failing FEAT-ae.

---

## Open Questions

<!-- All prior open items were resolved by explicit user decision during this architecture pass. None remain blocking /plan. -->

All items below are resolutions, not open questions — kept here as a decision log for the planner and implementer.

- **Eval labeling ownership: resolved.** The ~20–30 labeled eval queries are in-scope as an implementer task within this same `/tdd` pipeline, not a separate follow-up session. The FEAT-ae plan must include a task for drafting candidate queries + first-pass labels (by sampling existing memory titles/ids across projects, memory types, and decay classes) and for a human audit pass correcting the `relevant` arrays before either eval run (baseline vs. post). Planner: schedule this as a blocking task ahead of the corpus re-embed and both eval runs — the eval cannot run against unlabeled or unaudited data.
- **`embed_input_hash` index: resolved, keep it.** Migration 18 includes `idx_memories_embed_hash ON memories(embed_input_hash)` as originally designed. See Decisions above — this architecture pass had proposed dropping it; that proposal was rejected.
- **uber-db index staleness — implementation note, not ambiguous.** The uber-db structural index for `src/core/database.ts` reports `MIGRATIONS` topping out at version 12, while the design/architecture state the true tail is 17 (`claims-extraction-cursor`, `database.ts:67`). The implementer must read the live `MIGRATIONS` array directly and append migration 18 (and later 19) after its true tail — never trust uber-db's cached index for this file's migration count.
