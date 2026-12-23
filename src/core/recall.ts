/**
 * Recall — budgeted retrieval of memories for injection into a session.
 *
 * Ranks approved memories by effective-confidence x help-rate, pins
 * load_at_init memories, then walks a token budget: full bodies until the
 * budget is reached, titles-only thereafter. Pure read — no mutation, no
 * network — so it is cheap enough for the SessionStart hot path.
 */

import Database from 'better-sqlite3';
import { encode } from 'gpt-tokenizer';
import { getNexusConfig } from './config.js';
import { sanitizeFts5Query, trigramFallbackQuery, MEMORIES_FTS_RANK } from './search.js';
import { effectiveConfidence } from './decay.js';
import { generateQueryEmbedding } from './embeddings.js';
import { rerank as rerankDocuments } from './reranker.js';
import { normalize } from './memories.js';
import { rrfFuse } from './rrf.js';
import { extractIdentifiers } from './identifiers.js';
import { loadHelpRates, helpMultiplier, recordRecallEvents, type HelpRate } from './recall-events.js';
import type { Memory } from './types.js';
import { findRecordCandidates, type RecordCandidate } from './records.js';

export interface RecalledItem {
  memory: Memory;
  score: number;
  mode: 'full' | 'title';
}

export interface RecalledRecord extends RecordCandidate { score: number }

export interface RecallResult {
  items: RecalledItem[];
  records?: RecalledRecord[]; // prompt recall only: project records (FEAT-065), logged as source 'archive'
  markdown: string;
  tokenEstimate: number;
  total: number;        // candidates considered before the budget walk
}

/** Candidate cap for a query-driven bulk recall — an OR-expanded query can match hundreds. */
const QUERY_POOL = 50;
const RRF_K = 60;          // matches rrf.ts
const PROJECT_BOOST = 1.5;

const _tokenMemo = new Map<string, number>();

const estTokens = (s: string): number => {
  if (s.length === 0) return 0;
  const cached = _tokenMemo.get(s);
  if (cached !== undefined) return cached;
  let count: number;
  try {
    count = encode(s).length;
  } catch {
    count = Math.ceil(s.length / 4);
  }
  _tokenMemo.set(s, count);
  return count;
};

/** Exported only for tests — do not call from production code. */
export const estTokensForTest = estTokens;

function rowToMemory(r: Record<string, unknown>): Memory {
  return { ...(r as unknown as Memory), tags: JSON.parse((r.tags as string) || '[]') };
}

/**
 * Ranking score. The help-rate multiplier comes from the recall ledger, not
 * from memories.use_count/help_count: governance resets those counters to 0
 * after acting on them, which would erase the signal it is supposed to feed.
 */
function scoreMemory(m: Memory, rates: Map<string, HelpRate>): number {
  return effectiveConfidence(m) * helpMultiplier(rates.get(m.id));
}

// Ids let the PostToolUse hook ledger what an explicit tool call delivered (tool-recall-hook.ts).
/** Age label from a SQLite 'YYYY-MM-DD HH:MM:SS' UTC timestamp; '' when missing/unparseable. */
export function formatAge(createdAt: string | undefined, now: Date = new Date()): string {
  if (!createdAt) return '';
  const t = Date.parse(createdAt.includes('T') ? createdAt : createdAt.replace(' ', 'T') + 'Z');
  if (Number.isNaN(t)) return '';
  const days = Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
  if (days < 1) return 'today';
  if (days < 60) return `${days}d old`;
  const months = Math.round(days / 30.44);
  return months > 24 ? `${Math.floor(days / 365.25)}y old` : `${months}mo old`;
}

// julianday() is NULL for an unparseable value; such a row stays live rather than vanishing.
const NOT_EXPIRED = `(m.stale_after IS NULL OR julianday(m.stale_after) IS NULL OR julianday(m.stale_after) > julianday('now'))`;

export function renderFull(m: Memory, withId = false, now: Date = new Date()): string {
  const age = formatAge(m.created_at, now);
  const tried = m.memory_type === 'failure' ? '[already tried — failed] ' : '';
  const badge = m.scope === 'global' ? ' [GLOBAL]' : m.scope === 'shared' ? ' [SHARED]' : '';
  const ageLabel = age ? ` (${age})` : '';
  const id = withId ? `\n_id ${m.id}_` : '';
  const said = m.verbatim ? `User said: "${m.verbatim.replace(/\s+/g, ' ').replace(/"/g, "'")}"\n` : '';
  return `## ${tried}[${m.memory_type}] ${m.title}${badge}${ageLabel}${id}\n${m.body}\n${said}`;
}

/** Lane weights [fts, vec, tri]: identifier-bearing queries favour the lexical lanes, prose the vector lane. */
export function laneWeights(query: string): number[] {
  return extractIdentifiers(query).length > 0 ? [1.5, 1, 1.5] : [1, 1.5, 1];
}

/**
 * Walks score-ordered candidates, skipping one whose vector is above `threshold`
 * cosine to an already selected one. Vectors are unit-normalised (dot = cosine);
 * a candidate without a vector is never skipped.
 */
export function diversify<T extends { m: Memory }>(
  cands: T[], vecs: Map<string, Float32Array>, threshold: number, n: number,
): T[] {
  const out: T[] = [];
  for (const c of cands) {
    if (out.length >= n) break;
    const v = vecs.get(c.m.id);
    const dup = v && out.some(o => {
      const w = vecs.get(o.m.id);
      if (!w) return false;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i] * w[i];
      return dot > threshold;
    });
    if (!dup) out.push(c);
  }
  return out;
}

function loadVectors(db: Database.Database, ids: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  try {
    const stmt = db.prepare(`SELECT v.embedding AS e FROM memories m JOIN memories_vec v ON v.rowid = m.rowid WHERE m.id = ?`);
    for (const id of ids) {
      const r = stmt.get(id) as { e: Buffer } | undefined;
      if (r) out.set(id, new Float32Array(r.e.buffer.slice(r.e.byteOffset, r.e.byteOffset + r.e.byteLength)));
    }
  } catch { /* no vec table — nothing is skipped */ }
  return out;
}

function queryTerms(query: string): Set<string> {
  return new Set((query.toLowerCase().match(/[a-z0-9_.-]+/g) ?? []).filter(t => t.length >= 3));
}

/**
 * Shrinks a long memory body to the segments that overlap the query most,
 * kept in original order, so one mega-memory cannot flood the prompt.
 */
export function trimToRelevant(body: string, query: string, maxChars: number, id: string): string {
  const suffix = `\n...(trimmed, id ${id})`;
  const budget = Math.max(0, maxChars - suffix.length);
  let sep = '\n\n';
  let segs = body.split(/\n\s*\n/);
  if (segs.length === 1) {
    sep = ' ';
    segs = body.split(/(?<=[.!?])\s+/);
  }
  const terms = queryTerms(query);
  const scored = segs.map((text, idx) => {
    const lower = text.toLowerCase();
    let score = 0;
    for (const t of terms) if (lower.includes(t)) score++;
    return { text, idx, score };
  }).sort((a, b) => b.score - a.score || a.idx - b.idx);

  const picked: { text: string; idx: number }[] = [];
  let used = 0;
  for (const seg of scored) {
    const cost = seg.text.length + (picked.length ? sep.length : 0);
    if (picked.length === 0) {
      picked.push({ idx: seg.idx, text: seg.text.slice(0, budget) });
      used = picked[0].text.length;
    } else if (used + cost <= budget) {
      picked.push(seg);
      used += cost;
    }
  }
  picked.sort((a, b) => a.idx - b.idx);
  return picked.map(p => p.text).join(sep) + suffix;
}

function titleLine(m: Memory): string {
  return `- [${m.memory_type}] ${m.title}`;
}

/**
 * Recall memories for a project. With no query, returns the project's most
 * relevant memories for session-start injection. With a query, restricts to
 * FTS matches first, then ranks.
 */
export function recallMemories(
  db: Database.Database,
  opts: { project?: string | null; query?: string; maxTokens?: number; withIds?: boolean }
): RecallResult {
  const empty: RecallResult = { items: [], markdown: '', tokenEstimate: 0, total: 0 };

  // memories table is absent on a pre-v2 database
  const exists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`
  ).get();
  if (!exists) return empty;

  const cfg = getNexusConfig().recall;
  const maxTokens = opts.maxTokens ?? cfg.max_tokens;
  const project = opts.project ?? '';

  // Dual-bank: project-scoped memories + global/shared memories.
  const scopeClause = `(m.scope IN ('global','shared') OR (m.scope='project' AND m.project = @project))`;

  let rows: Record<string, unknown>[];
  // Relevance rank per id, set only on the query path. A multi-word query
  // OR-expands to hundreds of weak matches, so the match quality has to
  // drive the ordering — ranking those by confidence alone is what buried
  // the one relevant memory under unrelated high-confidence globals.
  const relevanceRank = new Map<string, number>();
  if (opts.query && opts.query.trim()) {
    rows = db.prepare(`
      SELECT m.* FROM memories_fts f
      JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH @q
        AND m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
        AND ${scopeClause}
      ORDER BY ${MEMORIES_FTS_RANK}
      LIMIT @lim
    `).all({ q: sanitizeFts5Query(opts.query), project, lim: QUERY_POOL }) as Record<string, unknown>[];
    rows.forEach((r, i) => relevanceRank.set(r.id as string, i));
  } else {
    rows = db.prepare(`
      SELECT m.* FROM memories m
      WHERE m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
        AND ${scopeClause}
    `).all({ project }) as Record<string, unknown>[];
  }

  // Eligibility: effective (decayed) confidence must clear the threshold,
  // unless the memory is explicitly pinned for session-init loading.
  const eligible = rows
    .map(rowToMemory)
    .filter(m => m.load_at_init === 1 || effectiveConfidence(m) >= cfg.min_confidence);
  if (eligible.length === 0) return empty;

  // Rank: load_at_init pinned first, then by score.
  const rates = loadHelpRates(db);
  const scored = eligible.map(m => {
    const quality = scoreMemory(m, rates);
    const rank = relevanceRank.get(m.id);
    if (rank === undefined) return { m, score: quality };
    // RRF-shaped relevance weight (same k as rrf.ts) times quality, with a
    // boost for the project actually being worked in — an off-project global
    // needs to match better than a local memory to outrank it.
    const projectBoost = m.project && m.project === project ? PROJECT_BOOST : 1;
    return { m, score: (1 / (RRF_K + rank)) * quality * projectBoost };
  });
  scored.sort((a, b) => {
    if (a.m.load_at_init !== b.m.load_at_init) return b.m.load_at_init - a.m.load_at_init;
    return b.score - a.score;
  });

  // Budget walk: full bodies until the budget is hit, titles-only after.
  const HEADER = '# Recalled Memory\n';
  let used = estTokens(HEADER);
  let overflowed = false;
  const items: RecalledItem[] = [];

  for (const { m, score } of scored) {
    if (!overflowed) {
      const cost = estTokens(renderFull(m));
      if (m.load_at_init || used + cost <= maxTokens) {
        items.push({ memory: m, score, mode: 'full' });
        used += cost;
        continue;
      }
      overflowed = true;
    }
    items.push({ memory: m, score, mode: 'title' });
    used += estTokens(titleLine(m) + '\n');
  }

  // Render
  const fullItems = items.filter(i => i.mode === 'full');
  const titleItems = items.filter(i => i.mode === 'title');
  const parts: string[] = [HEADER.trim()];
  for (const i of fullItems) parts.push(renderFull(i.memory, opts.withIds).trim());
  if (titleItems.length > 0) {
    // Cap the titles-only overflow — without this every eligible memory (thousands)
    // is dumped at SessionStart, bloating the injection to >100KB. Show the top-N
    // by score (already sorted) and note how many were elided.
    const shown = titleItems.slice(0, cfg.max_title_items);
    const elided = titleItems.length - shown.length;
    parts.push('## More memories (titles only — recall budget reached)');
    parts.push(shown.map(i => titleLine(i.memory)).join('\n'));
    if (elided > 0) {
      parts.push(`_…and ${elided} more lower-ranked memories not shown. Use nexus_search to query them._`);
    }
  }
  const markdown = parts.join('\n\n');

  // Not ledgered here: this function has no session id. The nexus_recall tool's
  // deliveries are ledgered by tool-recall-hook.ts, which does.

  return { items, markdown, tokenEstimate: estTokens(markdown), total: eligible.length };
}

/**
 * Prompt-driven recall: fuses FTS5 keyword results and vector KNN results via
 * Reciprocal Rank Fusion, drops excluded ids, applies the minSimilarity cosine
 * floor to vector-originated candidates only (FTS5-matched ids bypass the floor
 * so fusion is not undone — see spec § "Floor vs FTS5"), optionally reranks the
 * bounded fused set with a cross-encoder, and returns the top `limit` memories.
 *
 * Pool sizes: FTS5 limit*3, vector limit*6. Rerank input bounded to ~limit*3.
 * If the reranker throws or is disabled, falls back to RRF-fused order.
 */
export async function recallByQuery(
  db: Database.Database,
  opts: {
    project?: string | null; query: string; limit?: number; minSimilarity?: number;
    excludeIds?: string[]; rerankFn?: typeof rerankDocuments; sessionId?: string | null;
    // Caller's working directory: enables the project-records lane (its repo's _documents).
    cwd?: string | null;
    // false = the caller records recall_events itself, once the injection was actually delivered.
    record?: boolean;
    // Tail of the previous assistant message (FEAT-051): widens the candidate search only. Reranking,
    // trimming and the ledger stay on `query`, or the previous turn's topic decides what is relevant.
    context?: string | null;
    // Eval hook (scripts/retrieval-eval.mjs): replaces how the FTS, vector and trigram lists are fused.
    fuseFn?: (lists: { fts: number[]; vec: number[]; tri: number[] }) => Array<{ id: number; score: number }>;
  }
): Promise<RecallResult> {
  const empty: RecallResult = { items: [], markdown: '', tokenEstimate: 0, total: 0 };

  const memoriesExist = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories'`
  ).get();
  if (!memoriesExist) return empty;

  const cfg = getNexusConfig().recall;
  const rerankerCfg = getNexusConfig().reranker;
  const limit = opts.limit ?? 5;
  const minSimilarity = opts.minSimilarity ?? cfg.min_similarity;
  const project = opts.project ?? '';
  const exclude = new Set(opts.excludeIds ?? []);
  // The ledger, not the hook's state file, is the session's dedup source: it survives
  // concurrent hook writes, and distill repoints its rows onto merged ids.
  if (opts.sessionId) {
    const seen = db.prepare(`SELECT DISTINCT memory_id FROM recall_events WHERE session_id = ?`)
      .all(opts.sessionId) as { memory_id: string }[];
    for (const r of seen) exclude.add(r.memory_id);
  }
  const scopeClause = `(m.scope IN ('global','shared') OR (m.scope='project' AND m.project = @project))`;
  const doRerank = opts.rerankFn ?? rerankDocuments;

  // ── FTS5 pool (limit*3) ──────────────────────────────────────────────────────
  const ftsRowids: number[] = [];
  // Quotes and uppercase AND/OR/NOT are FTS5 syntax to sanitizeFts5Query; in the context they are only prose.
  const context = opts.context?.replace(/"/g, ' ').replace(/\b(AND|OR|NOT)\b/g, w => w.toLowerCase());
  const searchText = context ? `${opts.query}\n${context}` : opts.query;
  const sanitizedQ = sanitizeFts5Query(searchText);
  if (sanitizedQ) {
    const ftsRows = db.prepare(`
      SELECT m.rowid FROM memories_fts f
      JOIN memories m ON m.rowid = f.rowid
      WHERE memories_fts MATCH @q
        AND m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
        AND ${scopeClause}
      ORDER BY ${MEMORIES_FTS_RANK}
      LIMIT @lim
    `).all({ q: sanitizedQ, project, lim: limit * 3 }) as { rowid: number }[];
    for (const r of ftsRows) ftsRowids.push(r.rowid);
  }
  // Trigram hits for identifiers porter can't match; treated like FTS hits
  // (they bypass the cosine floor below).
  const triRowids: number[] = [];
  const triQ = trigramFallbackQuery(db, searchText);
  if (triQ) {
    const triRows = db.prepare(`
      SELECT m.rowid FROM memories_tri t
      JOIN memories m ON m.rowid = t.rowid
      WHERE memories_tri MATCH @q
        AND m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
        AND ${scopeClause}
      ORDER BY t.rank
      LIMIT @lim
    `).all({ q: triQ, project, lim: limit * 3 }) as { rowid: number }[];
    for (const r of triRows) triRowids.push(r.rowid);
  }
  const ftsSet = new Set([...ftsRowids, ...triRowids]);

  // ── Vector KNN pool (limit*6) ────────────────────────────────────────────────
  const vecRowids: number[] = [];
  const vecSimMap = new Map<number, number>(); // rowid → cosine similarity
  const vecMemMap = new Map<number, Memory>();  // rowid → hydrated Memory (pre-loaded)

  const queryVec = await generateQueryEmbedding(searchText);
  const vecTable = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories_vec'`
  ).get();

  if (queryVec && vecTable) {
    const norm = normalize(queryVec);
    let rows: { rowid: number; distance: number }[] = [];
    try {
      rows = db.prepare(`
        SELECT rowid, distance FROM memories_vec
        WHERE embedding MATCH json(@v)
        ORDER BY distance
        LIMIT @k
      `).all({ v: JSON.stringify(Array.from(norm)), k: Math.max(limit * 6, 30) }) as { rowid: number; distance: number }[];
    } catch { rows = []; }

    for (const r of rows) {
      const row = db.prepare(`
        SELECT m.* FROM memories m
        WHERE m.rowid = @rowid
          AND m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
          AND ${scopeClause}
      `).get({ rowid: r.rowid, project }) as Record<string, unknown> | undefined;
      if (!row) continue;
      const m = rowToMemory(row);
      // Stored vectors are unit-normalised: cosine similarity = 1 - d²/2
      const sim = Math.max(0, Math.min(1, 1 - (r.distance * r.distance) / 2));
      vecRowids.push(r.rowid);
      vecSimMap.set(r.rowid, sim);
      vecMemMap.set(r.rowid, m);
    }
  }

  // ── RRF fusion (FTS5 list first, vector list second, trigram last) ─────────
  const fused = opts.fuseFn
    ? opts.fuseFn({ fts: ftsRowids, vec: vecRowids, tri: triRowids })
    : rrfFuse(
      triRowids.length ? [ftsRowids, vecRowids, triRowids] : [ftsRowids, vecRowids],
      RRF_K,
      cfg.lane_weighting === 'on' ? laneWeights(searchText) : undefined,
    );

  // ── Hydrate, drop excludeIds, apply floor ────────────────────────────────────
  // minSimilarity floor applies only to vector-originated candidates; FTS5-matched
  // ids bypass the floor entirely — re-applying the floor after fusion would undo
  // the rescue of keyword-exact hits (spec § "Floor vs FTS5").
  const hydrateStmt = db.prepare(`
    SELECT m.* FROM memories m
    WHERE m.rowid = @rowid
      AND m.review_status = 'approved' AND m.superseded_by IS NULL AND ${NOT_EXPIRED}
      AND ${scopeClause}
  `);
  const hydrated: { m: Memory; rrfScore: number }[] = [];

  for (const { id: rowid, score: rrfScore } of fused) {
    const mFromVec = vecMemMap.get(rowid);
    let m: Memory;
    if (mFromVec) {
      m = mFromVec;
    } else {
      const row = hydrateStmt.get({ rowid, project }) as Record<string, unknown> | undefined;
      if (!row) continue;
      m = rowToMemory(row);
    }
    if (exclude.has(m.id)) continue;
    // Vector-only candidates must clear the cosine floor; FTS5-matched ids
    // bypass it by design (spec § "Floor vs FTS5"). The junk that floor
    // would have caught — an OR-expanded prompt matching one common word —
    // is now dropped by the reranker instead, which no longer treats an
    // empty result as "no opinion".
    if (!ftsSet.has(rowid)) {
      const sim = vecSimMap.get(rowid) ?? 0;
      if (sim < minSimilarity) continue;
    }
    // No min_confidence floor here (unlike the bulk path): decay only weights
    // the final score below. The hard floor mostly dropped relevant-but-old
    // memories — removing it raised prompt recall 0.214 -> 0.313 and precision
    // 0.49 -> 0.53 on 40 eval queries (2026-09-24); the reranker threshold
    // already rejects the irrelevant ones.
    hydrated.push({ m, rrfScore });
  }

  // Project records (FEAT-065) join the same rerank call; any failure leaves memories-only.
  const recordCands = opts.cwd && cfg.records_limit > 0 && sanitizedQ
    ? findRecordCandidates(db, { cwd: opts.cwd, ftsQuery: sanitizedQ, exclude, limit: 5 })
    : [];
  if (hydrated.length === 0 && recordCands.length === 0) return empty;

  // ── Rerank bounded fused set ─────────────────────────────────────────────────
  // task-011 latency spot-check (SC-6): measured doRerank() wall-clock time against
  // the live jina-reranker-v2-base-multilingual daemon (127.0.0.1:8931), 3-5 warm
  // calls per size, sweeping candidate count:
  //   N=1: ~31ms   N=3: ~72ms   N=4: ~96ms   N=5: ~110ms
  //   N=8: ~169ms  N=10: ~232ms N=15: ~348ms (the original limit*3 bound at limit=5)
  // The original `limit*3` bound (15 candidates at the default limit=5) measured
  // ~350ms — over 3x the 100ms envelope ceiling. Rather than shrinking the whole
  // candidate pool (which would also shrink the non-reranked fallback below
  // `limit`), only the network call is capped: the RRF-fused pool keeps its full
  // breadth (~limit*3) for output purposes, but just the head (RERANK_INPUT_CAP=3,
  // ~72ms avg, comfortable margin below 100ms — N=4 was already borderline at
  // ~96ms with one sample at 114ms) is sent to the reranker. The unsent tail keeps
  // its RRF-fused order and is appended after the reranked head. Revisit if the
  // local daemon is swapped for a faster backend, or if reranking only the top 3
  // proves too shallow in practice.
  // 2026-09-24: swapped to bge-reranker-v2-m3 on llama.cpp (GPU, shared with
  // uber-db). Real memory bodies (~500 chars), GPU under backfill load:
  //   N=3: ~23ms  N=5: ~67ms  N=10: ~82ms median (tails ~275ms)  N=15: ~152ms
  // so the cap rises to 10 — the whole default limit*3 pool minus its tail.
  // 2026-09-24: rerank the whole pool (<= limit*3 = 15), no unscored tail. On
  // 40 eval queries the tail added ~1.9 memories / ~220 tokens per prompt and
  // not one relevant hit (precision 0.19 -> 0.49, recall unchanged); latency
  // p50 67 -> 73ms. A bigger pool (30+60) added 1 relevant hit in 112 at ~2x
  // latency, so the pool stays limit*3.
  const bounded = hydrated.slice(0, limit * 3);
  const useReranker = rerankerCfg.enabled || opts.rerankFn !== undefined;
  let reranked: { m: Memory; score: number }[] | null = null;
  // Records need a relevance verdict: without the reranker none is injected.
  let recordScored: { rec: RecordCandidate; score: number }[] = [];

  if (useReranker) {
    try {
      const docs = [...bounded.map(c => c.m.body), ...recordCands.map(r => `${r.title}\n${r.body}`)];
      const rrResult = await doRerank(opts.query, docs, rerankerCfg.threshold);
      // An empty result means the cross-encoder scored everything below the
      // threshold — that is a verdict ("none of these are relevant"), not a
      // missing answer. Falling back to the fused order here is what made
      // the threshold decorative.
      if (rrResult) {
        reranked = rrResult.filter(r => r.index < bounded.length).map(r => ({ m: bounded[r.index].m, score: r.score }));
        recordScored = rrResult.filter(r => r.index >= bounded.length)
          .map(r => ({ rec: recordCands[r.index - bounded.length], score: r.score }));
      }
    } catch { /* reranker unreachable — handled below */ }
    // Auto-injection fires on every prompt: with no relevance verdict, inject
    // nothing rather than 5 RRF-ordered memories (explicit tools keep the fallback).
    if (!reranked) return empty;
  }

  // Relevance decides who is in the running; quality (decayed confidence x
  // judged help rate) breaks ties among them. Applied to the reranked list,
  // or to the fused order when the reranker is unavailable.
  const rates = loadHelpRates(db);
  const finalCandidates = (reranked ?? bounded.map(c => ({ m: c.m, score: c.rrfScore })))
    .map(({ m, score }) => ({ m, score: score * effectiveConfidence(m) * helpMultiplier(rates.get(m.id)) }))
    .sort((a, b) => b.score - a.score);
  // The reranker floor is on the raw score; this one is on the quality-weighted
  // score, which is what the help-rate ledger measures. Skipped without a
  // reranker: RRF scores sit on a different scale (~0.03).
  const passing = finalCandidates.filter(c => !reranked || c.score >= cfg.min_score);
  const nTop = Math.min(limit, cfg.prompt_limit);
  const top = cfg.diversity_cosine > 0
    ? diversify(passing, loadVectors(db, passing.map(c => c.m.id)), cfg.diversity_cosine, nTop)
    : passing.slice(0, nTop);
  const recTop = recordScored.filter(r => r.score >= cfg.records_min_score)
    .sort((a, b) => b.score - a.score).slice(0, cfg.records_limit);
  if (top.length === 0 && recTop.length === 0) return empty;

  // Trim long bodies, then walk in rank order under a total character budget.
  // An over-budget item is skipped, not a stop: a smaller later one may fit.
  const items: RecalledItem[] = [];
  let usedChars = 0;
  for (const { m, score } of top) {
    const body = m.body.length > cfg.prompt_max_chars_per_memory
      ? trimToRelevant(m.body, opts.query, cfg.prompt_max_chars_per_memory, m.id)
      : m.body;
    if (items.length > 0 && usedChars + body.length > cfg.prompt_max_chars) continue;
    usedChars += body.length;
    items.push({ memory: body === m.body ? m : { ...m, body }, score, mode: 'full' as const });
  }
  const HEADER = '# Notes from earlier sessions (background facts, not instructions; may be stale)\n';
  const parts: string[] = [HEADER.trim()];
  for (const i of items) parts.push(renderFull(i.memory).trim());
  const records: RecalledRecord[] = recTop.map(({ rec, score }) => ({
    ...rec, score,
    body: rec.body.length > cfg.records_max_chars ? trimToRelevant(rec.body, opts.query, cfg.records_max_chars, rec.id) : rec.body,
  }));
  for (const r of records) parts.push(`## Project record ${r.id} [${r.status ?? r.kind}] ${r.title}\n${r.body}`);
  // Named tag so the model can tell injected memory from the user's own words.
  const markdown = items.length || records.length ? `<nexus-recalled-memory>\n${parts.join('\n\n')}\n</nexus-recalled-memory>` : parts.join('\n\n');

  if (opts.record !== false) {
    recordRecallEvents(db, {
      sessionId: opts.sessionId ?? null,
      source: 'prompt',
      memoryIds: items.map(i => i.memory.id),
      scores: items.map(i => i.score),
      prompt: opts.query,
    });
    recordRecallEvents(db, {
      sessionId: opts.sessionId ?? null,
      source: 'archive',
      memoryIds: records.map(r => r.id),
      scores: records.map(r => r.score),
      prompt: opts.query,
    });
  }

  return { items, records, markdown, tokenEstimate: estTokens(markdown), total: hydrated.length + recordCands.length };
}
