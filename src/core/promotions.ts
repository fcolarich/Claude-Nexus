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

// promotion_target is set once by Haiku at capture and never revisited; 553
// candidates had piled up with none ever promoted (2026-09-24). Only memories
// that proved useful surface: recalled minUses+ times or judged helpful minHelped+
// times. Both the recall ledger and the older counters count — governance resets
// use_count/help_count, and the ledger only started 2026-09-22.
export function getPromotionCandidates(
  db: Database.Database,
  opts: { project?: string; target?: string; minUses?: number; minHelped?: number } = {},
): PromotionCandidate[] {
  const minUses = opts.minUses ?? 3;
  const minHelped = opts.minHelped ?? 1;
  let sql = `SELECT id, title, body, confidence, source_session_id, promotion_target
             FROM memories m
             WHERE promotion_target != 'none'
               AND promoted_to IS NULL
               AND review_status != 'rejected'
               AND superseded_by IS NULL`;
  const params: (string | number)[] = [];

  if (minUses > 0) {
    sql += ` AND (use_count >= ? OR help_count >= ?
              OR (SELECT COUNT(*) FROM recall_events e WHERE e.memory_id = m.id) >= ?
              OR (SELECT COUNT(*) FROM recall_events e WHERE e.memory_id = m.id AND e.helped = 1) >= ?)`;
    params.push(minUses, minHelped, minUses, minHelped);
  }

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
