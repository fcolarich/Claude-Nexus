import Database from 'better-sqlite3';
import { existsSync, readFileSync } from 'fs';
import type { Atom, AtomLink, SearchResult, Diagnostic, Session, Memory } from './types.js';
import { generateQueryEmbedding } from './embeddings.js';
import { rrfFuse } from './rrf.js';
import { grepText, type GrepMatch, type GrepOptions } from './text-search.js';
import { readTranscriptWindow } from '../capture/transcript.js';

export interface MemorySearchResult {
  memory: Memory;
  rank: number;
  snippet: string;
}

// Common English stopwords, stripped from long natural-language queries before
// OR-joining (see sanitizeFts5Query). Short/explicit-operator queries are left
// alone so exact short-phrase lookups keep their precise AND semantics.
const FTS5_STOPWORDS = new Set([
  'a', 'an', 'the', 'this', 'that', 'these', 'those',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'they', 'them', 'their',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'have', 'has', 'had',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'about', 'as', 'by', 'from', 'into',
  'and', 'or', 'but', 'if', 'so', 'than',
  'what', 'which', 'who', 'whom', 'how', 'when', 'where', 'why',
  'should', 'would', 'could', 'can', 'will', 'shall',
  'please', 'like', 'just',
]);

// Above this many tokens a query is treated as natural language rather than a
// short keyword/phrase lookup: stopwords are dropped and terms are OR-joined
// instead of implicitly AND-ed (see sanitizeFts5Query's rationale).
const FTS5_NATURAL_LANGUAGE_TOKEN_THRESHOLD = 5;

function quoteFts5Token(t: string): string {
  // Allow prefix search (word*)
  if (t.endsWith('*')) {
    const base = t.slice(0, -1).replace(/"/g, '');
    return base ? `"${base}" *` : '""';
  }
  return `"${t.replace(/"/g, '')}"`;
}

/**
 * Sanitize a query for FTS5 MATCH. Wraps each token in double quotes
 * to prevent special characters from crashing the query parser.
 * Passes through explicit FTS5 operators (AND, OR, NOT) and quoted phrases.
 *
 * FTS5 implicitly ANDs space-separated quoted terms, so a short query like
 * "foo bar" requires both terms to co-occur — good for precise lookups. But a
 * long natural-language query (e.g. a full sentence) would then require every
 * token, including stopwords, to appear verbatim in one document — a bar no
 * real document clears, so FTS returns zero hits. Past a token-count
 * threshold, and only when the caller hasn't already written explicit
 * boolean operators, stopwords are dropped and the remaining terms are
 * OR-joined instead; BM25 ranking still favors documents matching more terms.
 */
export function sanitizeFts5Query(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '""';

  // If the user wrote a quoted phrase, pass it through
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;

  // Split on whitespace, preserve FTS5 operators, quote everything else
  const FTS5_OPS = new Set(['AND', 'OR', 'NOT']);
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const hasExplicitOperator = tokens.some(t => FTS5_OPS.has(t));

  if (!hasExplicitOperator && tokens.length > FTS5_NATURAL_LANGUAGE_TOKEN_THRESHOLD) {
    const meaningful = tokens.filter(t => !FTS5_STOPWORDS.has(t.toLowerCase()));
    const chosen = meaningful.length > 0 ? meaningful : tokens;
    return chosen.map(quoteFts5Token).join(' OR ');
  }

  return tokens.map(t => {
    if (FTS5_OPS.has(t)) return t;
    return quoteFts5Token(t);
  }).join(' ');
}

// memories_fts columns: title, body, tags, context. Titles are dense
// Haiku-written summaries; weighting them 5x raised fused R@10 0.661 -> 0.679
// on scripts/recall-eval.mjs (40 queries, 2026-09-24), no loss on identifier
// queries. MRR dipped 0.778 -> 0.767, but the reranker reorders the top 10.
export const MEMORIES_FTS_RANK = 'bm25(memories_fts, 5, 1, 1, 1)';

// Cap so a pasted code block can't fan out into dozens of index probes.
const TRIGRAM_MAX_TOKENS = 8;

function isCodeLike(t: string): boolean {
  return /[a-z][A-Z]/.test(t)            // camelCase
    || /\w_\w/.test(t)                   // snake_case
    || /\w[./]\w/.test(t)                // dotted / pathed
    || /[A-Za-z]\d|\d[A-Za-z]/.test(t)   // mixed letters + digits
    || /^[A-Z]{2,}[a-z]/.test(t);        // HTTPServer-style
}

/**
 * MATCH string for memories_tri, or null. Only code-like tokens with zero
 * porter hits qualify: sending every token to the trigram index measured as
 * noise on natural-language queries, while partial identifiers
 * ("sanitizeFts5") went from MRR 0.53 to 0.87 with this fallback.
 */
export function trigramFallbackQuery(db: Database.Database, raw: string): string | null {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories_tri'`).get()) return null;
  const porterHit = db.prepare(`SELECT 1 FROM memories_fts WHERE memories_fts MATCH ? LIMIT 1`);
  const misses: string[] = [];
  for (const tok of raw.split(/\s+/)) {
    const t = tok.replace(/^[^\w./-]+|[^\w./-]+$/g, '').replace(/"/g, '');
    if (t.length < 3 || !isCodeLike(t) || misses.includes(t)) continue;
    if (porterHit.get(`"${t}"`)) continue;
    misses.push(t);
    if (misses.length >= TRIGRAM_MAX_TOKENS) break;
  }
  return misses.length ? misses.map(t => `"${t}"`).join(' OR ') : null;
}

/**
 * Full-text search across all atoms using FTS5 BM25 ranking.
 */
export function search(
  db: Database.Database,
  query: string,
  options?: { project?: string; type?: string; scope?: string; limit?: number }
): SearchResult[] {
  const sanitized = sanitizeFts5Query(query);
  const limit = options?.limit ?? 20;
  let sql = `
    SELECT
      a.*,
      rank,
      snippet(atoms_fts, 1, '<mark>', '</mark>', '...', 40) as snippet
    FROM atoms_fts
    JOIN atoms a ON a.rowid = atoms_fts.rowid
    WHERE atoms_fts MATCH ?
  `;
  const params: unknown[] = [sanitized];

  if (options?.project) {
    sql += ` AND a.project = ?`;
    params.push(options.project);
  }
  if (options?.type) {
    sql += ` AND a.atom_type = ?`;
    params.push(options.type);
  }
  if (options?.scope) {
    sql += ` AND a.scope = ?`;
    params.push(options.scope);
  }

  sql += ` ORDER BY rank LIMIT ?`;
  params.push(limit);

  const rows = db.prepare(sql).all(...params) as (Atom & { rank: number; snippet: string })[];
  return rows.map(row => ({
    atom: {
      ...row,
      tags: JSON.parse(row.tags as unknown as string),
      frontmatter: row.frontmatter ? JSON.parse(row.frontmatter as unknown as string) : null,
    },
    rank: row.rank,
    snippet: row.snippet,
  }));
}

/**
 * Hybrid search: FTS5 BM25 + vector cosine via sqlite-vec, fused with Reciprocal Rank Fusion.
 * Falls back to FTS5-only search if Ollama is unavailable or atoms_vec does not exist.
 */
export async function hybridSearch(
  db: Database.Database,
  query: string,
  options?: { project?: string; type?: string; scope?: string; limit?: number }
): Promise<SearchResult[]> {
  const limit = options?.limit ?? 20;
  const RRF_K = 60;

  // Run FTS5 search (always available)
  const ftsResults = search(db, query, { ...options, limit });

  // Build FTS rank map: atomId -> rank (0-based position in results list)
  const ftsRank = new Map<string, number>();
  for (let i = 0; i < ftsResults.length; i++) {
    ftsRank.set(ftsResults[i].atom.id, i);
  }

  // Attempt vector search
  let vecRank = new Map<string, number>();
  let vecAtomIds: string[] = [];

  const queryVec = await generateQueryEmbedding(query);
  if (queryVec !== null) {
    // Check atoms_vec exists before querying
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='atoms_vec'`
    ).get();

    if (tableExists) {
      try {
        const vecRows = db.prepare(`
          SELECT rowid, distance FROM atoms_vec
          WHERE embedding MATCH json(?)
          ORDER BY distance
          LIMIT ?
        `).all(JSON.stringify(Array.from(queryVec)), limit) as { rowid: number; distance: number }[];

        // Map rowid → atom id
        for (let i = 0; i < vecRows.length; i++) {
          const atomRow = db.prepare(`SELECT id FROM atoms WHERE rowid = ?`).get(vecRows[i].rowid) as { id: string } | undefined;
          if (atomRow) {
            vecRank.set(atomRow.id, i);
            vecAtomIds.push(atomRow.id);
          }
        }
      } catch (err) {
        console.warn('[hybridSearch] Vector query failed, falling back to FTS only:', (err as Error).message);
      }
    }
  }

  // If no vector results, return FTS results unchanged
  if (vecRank.size === 0) {
    return ftsResults;
  }

  // Collect all unique atom IDs from both result sets
  const allIds = new Set<string>([
    ...ftsResults.map(r => r.atom.id),
    ...vecAtomIds,
  ]);

  // Compute RRF scores
  const rrfScores = new Map<string, number>();
  for (const id of allIds) {
    const ftsPosScore = ftsRank.has(id) ? 1 / (RRF_K + ftsRank.get(id)!) : 0;
    const vecPosScore = vecRank.has(id) ? 1 / (RRF_K + vecRank.get(id)!) : 0;
    rrfScores.set(id, ftsPosScore + vecPosScore);
  }

  // Build a map of id → SearchResult (from FTS results — they have snippet)
  const resultByAtomId = new Map<string, SearchResult>();
  for (const r of ftsResults) {
    resultByAtomId.set(r.atom.id, r);
  }

  // Fetch any atoms that appeared in vec results but not FTS
  for (const id of vecAtomIds) {
    if (!resultByAtomId.has(id)) {
      const row = db.prepare(`SELECT * FROM atoms WHERE id = ?`).get(id) as (Atom & { tags: string; frontmatter: string | null }) | undefined;
      if (row) {
        resultByAtomId.set(id, {
          atom: {
            ...row,
            tags: JSON.parse(row.tags as unknown as string),
            frontmatter: row.frontmatter ? JSON.parse(row.frontmatter as unknown as string) : null,
          },
          rank: 0,
          snippet: '',
        });
      }
    }
  }

  // Sort by RRF score descending, return top `limit`
  const sorted = Array.from(allIds)
    .filter(id => resultByAtomId.has(id))
    .sort((a, b) => (rrfScores.get(b) ?? 0) - (rrfScores.get(a) ?? 0))
    .slice(0, limit);

  return sorted.map(id => ({
    ...resultByAtomId.get(id)!,
    rank: -(rrfScores.get(id) ?? 0), // negative so lower = better (consistent with BM25 convention)
  }));
}

/**
 * FTS5 search over the memories table (approved, non-superseded).
 */
export function searchMemories(
  db: Database.Database,
  query: string,
  options?: { project?: string; scope?: string; limit?: number }
): MemorySearchResult[] {
  const sanitized = sanitizeFts5Query(query);
  const limit = options?.limit ?? 20;

  const ftsExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='memories_fts'`
  ).get();
  if (!ftsExists) return [];

  let filter = `m.review_status = 'approved' AND m.superseded_by IS NULL`;
  const filterParams: unknown[] = [];
  if (options?.project) { filter += ` AND m.project = ?`; filterParams.push(options.project); }
  if (options?.scope)   { filter += ` AND m.scope = ?`;   filterParams.push(options.scope); }

  const rows = db.prepare(`
    SELECT m.*, ${MEMORIES_FTS_RANK} AS rank,
      snippet(memories_fts, 1, '<mark>', '</mark>', '...', 40) as snippet
    FROM memories_fts f
    JOIN memories m ON m.rowid = f.rowid
    WHERE memories_fts MATCH ? AND ${filter}
    ORDER BY rank LIMIT ?
  `).all(sanitized, ...filterParams, limit) as (Record<string, unknown> & { rank: number; snippet: string })[];
  const results: MemorySearchResult[] = rows.map(row => ({
    memory: { ...(row as unknown as Memory), tags: JSON.parse((row.tags as string) || '[]') },
    rank: row.rank as number,
    snippet: row.snippet as string,
  }));

  const triQ = trigramFallbackQuery(db, query);
  if (!triQ) return results;

  // Contentless table: no snippet() available, so trigram-only hits carry none.
  const triRows = db.prepare(`
    SELECT m.* FROM memories_tri t
    JOIN memories m ON m.rowid = t.rowid
    WHERE memories_tri MATCH ? AND ${filter}
    ORDER BY t.rank LIMIT ?
  `).all(triQ, ...filterParams, limit) as Record<string, unknown>[];
  if (triRows.length === 0) return results;

  const byId = new Map<string, MemorySearchResult>(results.map(r => [r.memory.id, r]));
  for (const row of triRows) {
    const id = row.id as string;
    if (!byId.has(id)) byId.set(id, { memory: { ...(row as unknown as Memory), tags: JSON.parse((row.tags as string) || '[]') }, rank: 0, snippet: '' });
  }
  const ids = [...byId.keys()];
  const idx = new Map(ids.map((id, i) => [id, i]));
  return rrfFuse([results.map(r => idx.get(r.memory.id)!), triRows.map(r => idx.get(r.id as string)!)])
    .slice(0, limit)
    .map(f => ({ ...byId.get(ids[f.id])!, rank: -f.score }));
}

/**
 * Hybrid (FTS5 + vector) search over memories, fused with RRF.
 * Falls back to FTS5-only if Ollama is unavailable or memories_vec does not exist.
 */
export async function hybridSearchMemories(
  db: Database.Database,
  query: string,
  options?: { project?: string; scope?: string; limit?: number }
): Promise<MemorySearchResult[]> {
  const limit = options?.limit ?? 20;

  const ftsResults = searchMemories(db, query, { ...options, limit });

  let vecMemIds: string[] = [];

  const queryVec = await generateQueryEmbedding(query);
  if (queryVec !== null) {
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='memories_vec'`
    ).get();
    if (tableExists) {
      try {
        const vecRows = db.prepare(`
          SELECT rowid, distance FROM memories_vec
          WHERE embedding MATCH json(?)
          ORDER BY distance
          LIMIT ?
        `).all(JSON.stringify(Array.from(queryVec)), limit) as { rowid: number; distance: number }[];

        for (let i = 0; i < vecRows.length; i++) {
          const memRow = db.prepare(`
            SELECT id FROM memories
            WHERE rowid = ? AND review_status = 'approved' AND superseded_by IS NULL
          `).get(vecRows[i].rowid) as { id: string } | undefined;
          if (memRow) {
            vecMemIds.push(memRow.id);
          }
        }
      } catch (err) {
        console.warn('[hybridSearchMemories] Vector query failed:', (err as Error).message);
      }
    }
  }

  if (vecMemIds.length === 0) return ftsResults;

  // Map string memory IDs → integers for rrfFuse, then map back.
  const strToInt = new Map<string, number>();
  let nextIdx = 0;
  for (const r of ftsResults) {
    if (!strToInt.has(r.memory.id)) strToInt.set(r.memory.id, nextIdx++);
  }
  for (const id of vecMemIds) {
    if (!strToInt.has(id)) strToInt.set(id, nextIdx++);
  }
  const intToStr = new Map<number, string>();
  for (const [sid, idx] of strToInt) intToStr.set(idx, sid);

  const ftsNumIds = ftsResults.map(r => strToInt.get(r.memory.id)!);
  const vecNumIds = vecMemIds.map(id => strToInt.get(id)!);

  const fused = rrfFuse([ftsNumIds, vecNumIds]);

  // Hydrate results: FTS rows already have snippets; vec-only rows fetched on demand.
  const resultByMemId = new Map<string, MemorySearchResult>();
  for (const r of ftsResults) resultByMemId.set(r.memory.id, r);

  for (const id of vecMemIds) {
    if (!resultByMemId.has(id)) {
      const row = db.prepare(`
        SELECT * FROM memories WHERE id = ? AND review_status = 'approved' AND superseded_by IS NULL
      `).get(id) as Record<string, unknown> | undefined;
      if (row) {
        resultByMemId.set(id, {
          memory: { ...(row as unknown as Memory), tags: JSON.parse((row.tags as string) || '[]') },
          rank: 0,
          snippet: '',
        });
      }
    }
  }

  return fused
    .slice(0, limit)
    .flatMap(f => {
      const sid = intToStr.get(f.id);
      if (sid === undefined || !resultByMemId.has(sid)) return [];
      return [{ ...resultByMemId.get(sid)!, rank: -f.score }];
    });
}

/**
 * Multi-topic smart fetch over the memories table.
 */
export function fetchMemoryContext(
  db: Database.Database,
  topics: string[],
  options?: { project?: string }
): string | null {
  const seenIds = new Set<string>();
  const allResults: MemorySearchResult[] = [];

  for (const topic of topics) {
    for (const r of searchMemories(db, topic, { project: options?.project, limit: 5 })) {
      if (!seenIds.has(r.memory.id)) {
        seenIds.add(r.memory.id);
        allResults.push(r);
      }
    }
  }

  allResults.sort((a, b) => a.rank - b.rank);
  if (allResults.length === 0) return null;

  const parts = allResults.map(r => {
    const badge = r.memory.scope === 'global' ? ' [GLOBAL]' : r.memory.scope === 'shared' ? ' [SHARED]' : '';
    const conf = (r.memory.confidence * 100).toFixed(0);
    return `## [${r.memory.memory_type}] ${r.memory.title}${badge}\n_Captured memory | confidence: ${conf}% | ${r.memory.decay_class}_\n\n${r.memory.body}`;
  });

  return parts.join('\n\n---\n\n');
}

/**
 * "Smart fetch" — search for multiple topics and merge results into one markdown block.
 * This is the key MCP optimization: one tool call, all relevant context.
 */
export function fetchContext(
  db: Database.Database,
  topics: string[],
  options?: { project?: string; maxTokensEstimate?: number }
): string | null {
  const allResults: SearchResult[] = [];
  const seenIds = new Set<string>();

  for (const topic of topics) {
    const results = search(db, topic, { project: options?.project, limit: 5 });
    for (const r of results) {
      if (!seenIds.has(r.atom.id)) {
        seenIds.add(r.atom.id);
        allResults.push(r);
      }
    }
  }

  // Sort by relevance (best rank first, rank is negative — closer to 0 is better)
  allResults.sort((a, b) => a.rank - b.rank);

  if (allResults.length === 0) return null;

  // Merge into markdown
  const parts: string[] = [];
  for (const r of allResults) {
    const scopeBadge = r.atom.scope === 'global' ? '[GLOBAL]' : r.atom.scope === 'shared' ? '[SHARED]' : '';
    const source = r.atom.project ? `${r.atom.project}` : 'global';
    parts.push(`## ${r.atom.title} ${scopeBadge}\n_Source: ${source} | ${r.atom.atom_type}_\n\n${r.atom.body}`);
  }

  return parts.join('\n\n---\n\n');
}

/**
 * Get shared/global knowledge for session start.
 * Returns full content for atoms flagged load_at_init=true,
 * plus a compact titles-only index for all others.
 */
export function getSharedKnowledge(db: Database.Database): string | null {
  const atoms = db.prepare(`
    SELECT * FROM atoms WHERE scope IN ('global', 'shared')
    ORDER BY load_at_init DESC, atom_type, title
  `).all() as Atom[];

  if (atoms.length === 0) return null;

  const initAtoms = atoms.filter(a => a.load_at_init);
  const indexAtoms = atoms.filter(a => !a.load_at_init);

  const parts: string[] = [];

  if (initAtoms.length > 0) {
    parts.push('# Session-Init Knowledge');
    for (const a of initAtoms) {
      const badge = a.scope === 'global' ? '[GLOBAL]' : '[SHARED]';
      parts.push(`## ${a.title} ${badge}\n_Type: ${a.atom_type}_\n\n${a.body}`);
    }
  }

  if (indexAtoms.length > 0) {
    parts.push('# Available Knowledge Index\n_Use nexus_search to load any of these:_');
    const byType = new Map<string, string[]>();
    for (const a of indexAtoms) {
      if (!byType.has(a.atom_type)) byType.set(a.atom_type, []);
      byType.get(a.atom_type)!.push(a.title);
    }
    for (const [type, titles] of byType) {
      parts.push(`**${type}**: ${titles.join(', ')}`);
    }
  }

  return parts.join('\n\n---\n\n');
}

/**
 * Get all atoms for a specific project.
 */
export function getProjectContext(db: Database.Database, project: string): string | null {
  const atoms = db.prepare(`
    SELECT * FROM atoms WHERE project = ? ORDER BY atom_type, title
  `).all(project) as Atom[];

  if (atoms.length === 0) return null;

  const parts: string[] = [];
  for (const a of atoms) {
    parts.push(`## ${a.title}\n_Type: ${a.atom_type} | Scope: ${a.scope}_\n\n${a.body}`);
  }

  return parts.join('\n\n---\n\n');
}

/**
 * List all atoms with optional filtering.
 */
export function listAtoms(
  db: Database.Database,
  options?: { type?: string; scope?: string; project?: string }
): Atom[] {
  let sql = `SELECT * FROM atoms WHERE 1=1`;
  const params: unknown[] = [];

  if (options?.type) {
    sql += ` AND atom_type = ?`;
    params.push(options.type);
  }
  if (options?.scope) {
    sql += ` AND scope = ?`;
    params.push(options.scope);
  }
  if (options?.project) {
    sql += ` AND project = ?`;
    params.push(options.project);
  }

  sql += ` ORDER BY project, atom_type, title`;
  return db.prepare(sql).all(...params) as Atom[];
}

/**
 * Get all links for an atom (both directions).
 */
export function getAtomLinks(db: Database.Database, atomId: string): AtomLink[] {
  return db.prepare(`
    SELECT * FROM atom_links
    WHERE source_id = ? OR target_id = ?
    ORDER BY link_type, confidence DESC
  `).all(atomId, atomId) as AtomLink[];
}

/**
 * Get diagnostics, optionally filtered by type and capped at `limit` rows
 * (most recent first). Omit `limit` for the full set — callers that render
 * over a size-bounded transport (MCP) must pass one; a live corpus can carry
 * 100k+ diagnostic rows, so an unbounded fetch there both stalls the query
 * and produces a response too large for the transport.
 */
export function getDiagnostics(
  db: Database.Database,
  type?: string,
  limit?: number
): Diagnostic[] {
  const limitClause = limit !== undefined ? ` LIMIT ${Number(limit)}` : '';
  if (type) {
    return db.prepare(`SELECT * FROM diagnostics WHERE type = ? ORDER BY created_at DESC${limitClause}`).all(type) as Diagnostic[];
  }
  return db.prepare(`SELECT * FROM diagnostics ORDER BY type, created_at DESC${limitClause}`).all() as Diagnostic[];
}

/**
 * Get all sessions, optionally filtered.
 */
export function listSessions(
  db: Database.Database,
  options?: { project?: string; status?: string }
): Session[] {
  let sql = `SELECT * FROM sessions WHERE 1=1`;
  const params: unknown[] = [];

  if (options?.project) {
    sql += ` AND project = ?`;
    params.push(options.project);
  }
  if (options?.status) {
    sql += ` AND status = ?`;
    params.push(options.status);
  }

  sql += ` ORDER BY last_active DESC`;
  return db.prepare(sql).all(...params) as Session[];
}

// Session, widened with vcc_shrunk_path (migration v12). Not yet on the
// shared Session interface in types.ts — kept local to this module rather
// than editing types.ts outside this task's scope.
export type SessionWithVccPath = Session & { vcc_shrunk_path: string | null };

/**
 * Look up a single session by id. Returns undefined on a miss — an unknown
 * session_id is an expected, common case the caller branches on, not an error.
 */
export function getSessionById(db: Database.Database, sessionId: string): SessionWithVccPath | undefined {
  return db.prepare(`SELECT * FROM sessions WHERE session_id = ?`).get(sessionId) as SessionWithVccPath | undefined;
}

/**
 * Record one session-content-search event. A plain, unguarded INSERT — no
 * try/catch here. The fail-open guard for search logging lives at the call
 * site in searchSession, so a constraint violation (e.g. a bad `source`)
 * propagates as a real throw from this thin wrapper.
 */
export function logSessionSearch(
  db: Database.Database,
  params: { sessionId: string; query: string; source: 'compacted' | 'full' | 'none'; matchCount: number }
): void {
  db.prepare(`
    INSERT INTO session_search_log (session_id, query, source, match_count)
    VALUES (?, ?, ?, ?)
  `).run(params.sessionId, params.query, params.source, params.matchCount);
}

export type SessionSearchSource = 'compacted' | 'full' | 'none';

export interface SessionSearchResult {
  status: 'ok' | 'no-matches' | 'session-not-found' | 'no-content';
  sessionId: string;
  query: string;
  source: SessionSearchSource;
  sourcesChecked: string[];
  matches: GrepMatch[];
  totalMatches: number;
  truncated: boolean;
  detail?: string;
}

/**
 * Compacted-first session content search with fallback to the full transcript.
 * Never throws — an outer try/catch produces a safe 'no-content' fallback on
 * any unexpected internal error. Logs exactly once, at the end, from a single
 * fail-open call site covering every terminal path (see architecture.md).
 */
export function searchSession(
  db: Database.Database,
  sessionId: string,
  query: string,
  opts?: GrepOptions
): SessionSearchResult {
  let result: SessionSearchResult;

  try {
    const session = getSessionById(db, sessionId);
    if (!session) {
      result = {
        status: 'session-not-found',
        sessionId,
        query,
        source: 'none',
        sourcesChecked: [],
        matches: [],
        totalMatches: 0,
        truncated: false,
        detail: `No session found for session_id "${sessionId}"`,
      };
      logSearchFailOpen(db, sessionId, query, result);
      return result;
    }

    const sourcesChecked: string[] = [];

    // 1. Compacted summary, if present on disk.
    if (session.vcc_shrunk_path && existsSync(session.vcc_shrunk_path)) {
      sourcesChecked.push('compacted summary');
      const compactedText = readFileSync(session.vcc_shrunk_path, 'utf8');
      const grep = grepText(compactedText, query, opts);
      if (grep.totalMatches >= 1) {
        result = {
          status: 'ok',
          sessionId,
          query,
          source: 'compacted',
          sourcesChecked,
          matches: grep.matches,
          totalMatches: grep.totalMatches,
          truncated: grep.truncated,
        };
        logSearchFailOpen(db, sessionId, query, result);
        return result;
      }
    }

    // 2. Fallback: full transcript.
    let fullText = '';
    if (session.jsonl_path) {
      sourcesChecked.push('full transcript');
      fullText = readTranscriptWindow(session.jsonl_path, 0).text;
    }

    if (!fullText) {
      result = {
        status: 'no-content',
        sessionId,
        query,
        source: 'none',
        sourcesChecked,
        matches: [],
        totalMatches: 0,
        truncated: false,
        detail: session.jsonl_path
          ? `No readable content at jsonl_path "${session.jsonl_path}"`
          : 'Session has no jsonl_path',
      };
      logSearchFailOpen(db, sessionId, query, result);
      return result;
    }

    const grep = grepText(fullText, query, opts);
    if (grep.totalMatches >= 1) {
      result = {
        status: 'ok',
        sessionId,
        query,
        source: 'full',
        sourcesChecked,
        matches: grep.matches,
        totalMatches: grep.totalMatches,
        truncated: grep.truncated,
      };
      logSearchFailOpen(db, sessionId, query, result);
      return result;
    }

    // 3. Zero matches in every source actually checked.
    result = {
      status: 'no-matches',
      sessionId,
      query,
      source: 'none',
      sourcesChecked,
      matches: [],
      totalMatches: 0,
      truncated: false,
    };
    logSearchFailOpen(db, sessionId, query, result);
    return result;
  } catch (err) {
    result = {
      status: 'no-content',
      sessionId,
      query,
      source: 'none',
      sourcesChecked: [],
      matches: [],
      totalMatches: 0,
      truncated: false,
      detail: `Unexpected error: ${(err as Error).message}`,
    };
    logSearchFailOpen(db, sessionId, query, result);
    return result;
  }
}

/** Fail-open log write: swallow failures, stderr only, never stdout (stdio transport). */
function logSearchFailOpen(db: Database.Database, sessionId: string, query: string, result: SessionSearchResult): void {
  try {
    logSessionSearch(db, { sessionId, query, source: result.source, matchCount: result.totalMatches });
  } catch (err) {
    console.error('[searchSession] logSessionSearch failed:', (err as Error).message);
  }
}

/**
 * Count rows in a table, returning 0 if the table does not exist
 * (e.g. *_vec tables when sqlite-vec failed to load).
 */
function countTable(db: Database.Database, table: string): number {
  const exists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name=?`
  ).get(table);
  if (!exists) return 0;
  try {
    return (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;
  } catch {
    return 0;
  }
}

/**
 * Get database statistics for the dashboard.
 */
export function getStats(db: Database.Database): {
  totalAtoms: number;
  embeddedAtoms: number;
  atomsByType: Record<string, number>;
  atomsByScope: Record<string, number>;
  atomsByProject: Record<string, number>;
  totalMemories: number;
  embeddedMemories: number;
  memoriesByReview: Record<string, number>;
  totalLinks: number;
  totalSessions: number;
  totalDiagnostics: number;
  diagnosticsByType: Record<string, number>;
  totalSessionSearches: number;
  sessionSearchesBySource: Record<'compacted' | 'full' | 'none', number>;
  lastCaptureOkAt: string | null;
  sessionsWithCaptureError: number;
  lastCaptureError: string | null;
} {
  const totalAtoms = (db.prepare(`SELECT COUNT(*) as c FROM atoms`).get() as { c: number }).c;
  const totalLinks = (db.prepare(`SELECT COUNT(*) as c FROM atom_links`).get() as { c: number }).c;
  const totalSessions = (db.prepare(`SELECT COUNT(*) as c FROM sessions`).get() as { c: number }).c;
  const totalDiagnostics = (db.prepare(`SELECT COUNT(*) as c FROM diagnostics`).get() as { c: number }).c;
  const totalSessionSearches = (db.prepare(`SELECT COUNT(*) as c FROM session_search_log`).get() as { c: number }).c;

  const byType = db.prepare(`SELECT atom_type, COUNT(*) as c FROM atoms GROUP BY atom_type`).all() as { atom_type: string; c: number }[];
  const byScope = db.prepare(`SELECT scope, COUNT(*) as c FROM atoms GROUP BY scope`).all() as { scope: string; c: number }[];
  const byProject = db.prepare(`SELECT COALESCE(project, 'global') as project, COUNT(*) as c FROM atoms GROUP BY project`).all() as { project: string; c: number }[];
  const diagByType = db.prepare(`SELECT type, COUNT(*) as c FROM diagnostics GROUP BY type`).all() as { type: string; c: number }[];
  const searchBySource = db.prepare(`SELECT source, COUNT(*) as c FROM session_search_log GROUP BY source`).all() as { source: string; c: number }[];

  // Capture liveness — a stale lastCaptureOkAt is the only cheap signal that
  // the extraction path has stopped working (2026-09 outage ran for 2 weeks).
  const captureRow = db.prepare(
    `SELECT MAX(last_reflect_ok_at) AS ok, SUM(CASE WHEN last_reflect_error IS NOT NULL THEN 1 ELSE 0 END) AS errs FROM sessions`
  ).get() as { ok: string | null; errs: number | null };

  const totalMemories = countTable(db, 'memories');
  const memReview = totalMemories > 0
    ? db.prepare(`SELECT review_status, COUNT(*) as c FROM memories GROUP BY review_status`).all() as { review_status: string; c: number }[]
    : [];

  // GROUP BY only returns rows for sources that have ≥1 entry — zero-fill
  // all 3 keys before merging so unused sources still report 0, not undefined.
  const sessionSearchesBySource: Record<'compacted' | 'full' | 'none', number> = { compacted: 0, full: 0, none: 0 };
  for (const row of searchBySource) {
    if (row.source === 'compacted' || row.source === 'full' || row.source === 'none') {
      sessionSearchesBySource[row.source] = row.c;
    }
  }

  return {
    totalAtoms,
    embeddedAtoms: countTable(db, 'atoms_vec'),
    atomsByType: Object.fromEntries(byType.map(r => [r.atom_type, r.c])),
    atomsByScope: Object.fromEntries(byScope.map(r => [r.scope, r.c])),
    atomsByProject: Object.fromEntries(byProject.map(r => [r.project, r.c])),
    totalMemories,
    embeddedMemories: countTable(db, 'memories_vec'),
    memoriesByReview: Object.fromEntries(memReview.map(r => [r.review_status, r.c])),
    totalLinks,
    totalSessions,
    totalDiagnostics,
    diagnosticsByType: Object.fromEntries(diagByType.map(r => [r.type, r.c])),
    totalSessionSearches,
    sessionSearchesBySource,
    lastCaptureOkAt: captureRow?.ok ?? null,
    sessionsWithCaptureError: captureRow?.errs ?? 0,
    lastCaptureError: (db.prepare(
      `SELECT last_reflect_error AS e FROM sessions WHERE last_reflect_error IS NOT NULL ORDER BY last_active DESC LIMIT 1`
    ).get() as { e: string } | undefined)?.e ?? null,
  };
}
