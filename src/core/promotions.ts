/**
 * Promotion-candidate query — memories flagged for promotion to an external
 * artifact (ADR, DDR, best-practice, recipe, note). Extracted from
 * mcp/server.ts's nexus_promotions handler so proxy (daemon) and degraded
 * (direct-DB) MCP modes call the same function and cannot drift.
 */
import type Database from 'better-sqlite3';

export interface PromotionCandidate {
  id: string;
  title: string;
  body: string;
  confidence: number;
  sourceSessionId: string | null;
  promotionTarget: string;
}

export function getPromotionCandidates(db: Database.Database, opts: { project?: string; target?: string } = {}): PromotionCandidate[] {
  let sql = `SELECT id, title, body, confidence, source_session_id, promotion_target
             FROM memories
             WHERE promotion_target != 'none'
               AND promoted_to IS NULL
               AND review_status != 'rejected'
               AND superseded_by IS NULL`;
  const params: string[] = [];

  if (opts.project) {
    sql += ` AND project = ?`;
    params.push(opts.project);
  }
  if (opts.target) {
    sql += ` AND promotion_target = ?`;
    params.push(opts.target);
  }

  sql += ` ORDER BY promotion_target, confidence DESC`;

  const rows = db.prepare(sql).all(...params) as {
    id: string;
    title: string;
    body: string;
    confidence: number;
    source_session_id: string | null;
    promotion_target: string;
  }[];

  return rows.map(r => ({
    id: r.id,
    title: r.title,
    body: r.body,
    confidence: r.confidence,
    sourceSessionId: r.source_session_id,
    promotionTarget: r.promotion_target,
  }));
}
