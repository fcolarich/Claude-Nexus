/**
 * Hybrid cross-reference query — merges dense (vector) and sparse (BM25)
 * retrieval over atoms via RRF, annotated with link_type from atom_links.
 * Extracted from mcp/server.ts's nexus_crossref handler so proxy (daemon) and
 * degraded (direct-DB) MCP modes call the same function and cannot drift.
 */
import type Database from 'better-sqlite3';
import { buildBm25Corpus, rrfMerge } from './links.js';
import type { RankedResult } from './links.js';
import { generateQueryEmbedding } from './embeddings.js';
import type { LinkType } from './types.js';

export interface CrossrefOptions {
  project?: string;
  limit?: number;
}

export interface CrossrefEntry {
  title: string;
  atomType: string;
  linkType: LinkType | null;
  score: number;
  snippet: string;
}

export async function crossref(db: Database.Database, query: string, opts: CrossrefOptions = {}): Promise<CrossrefEntry[]> {
  const cap = opts.limit ?? 10;
  const knnLimit = cap * 2;

  // Dense KNN over atoms_vec
  const denseResults: RankedResult[] = [];
  try {
    const vec = await generateQueryEmbedding(query);
    if (vec) {
      const { vecToBlob, normalize } = await import('./memories.js');
      const blob = vecToBlob(normalize(vec));
      const knnRows = db.prepare(
        `SELECT a.id, av.distance FROM atoms_vec av
         JOIN atoms a ON a.rowid = av.rowid
         WHERE av.embedding MATCH ?
         ORDER BY av.distance
         LIMIT ?`
      ).all(blob, knnLimit) as { id: string; distance: number }[];
      for (const r of knnRows) {
        const sim = Math.max(0, 1 - (r.distance * r.distance) / 2);
        denseResults.push({ id: r.id, score: sim });
      }
    }
  } catch {
    // atoms_vec unavailable — BM25-only fallback
  }

  // BM25
  const bm25Results: RankedResult[] = [];
  try {
    const allAtoms = db.prepare(`SELECT id, title, body FROM atoms`).all() as { id: string; title: string; body: string }[];
    if (allAtoms.length >= 3) {
      const corpus = buildBm25Corpus(allAtoms);
      const raw = corpus.search(query, knnLimit);
      for (const [ref, score] of raw) {
        bm25Results.push({ id: ref, score });
      }
    }
  } catch {
    // BM25 failed
  }

  // RRF merge
  const merged = rrfMerge(bm25Results, denseResults, cap);
  if (merged.length === 0) return [];

  // Normalize scores to [0, 1]
  const maxScore = merged[0].score || 1;
  const normalized = merged.map(r => ({ ...r, score: r.score / maxScore }));

  const entries: CrossrefEntry[] = [];
  for (const r of normalized) {
    let atomRow: { id: string; title: string; atom_type: string; body: string; project: string | null } | undefined;
    try {
      atomRow = db.prepare(
        `SELECT id, title, atom_type, body, project FROM atoms WHERE id = ?`
      ).get(r.id) as typeof atomRow;
    } catch { continue; }
    if (!atomRow) continue;
    if (opts.project && atomRow.project !== opts.project) continue;

    let linkType: LinkType | null = null;
    try {
      const linkRow = db.prepare(
        `SELECT link_type FROM atom_links WHERE source_id = ? LIMIT 1`
      ).get(r.id) as { link_type: LinkType } | undefined;
      linkType = linkRow?.link_type ?? null;
    } catch {
      // no link row
    }

    entries.push({
      title: atomRow.title,
      atomType: atomRow.atom_type,
      linkType,
      score: r.score,
      snippet: atomRow.body.slice(0, 300).replace(/\n/g, ' '),
    });
  }
  return entries;
}
