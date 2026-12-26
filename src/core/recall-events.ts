/**
 * Recall ledger — one row per memory actually injected into a session, plus
 * the judge's later verdict on whether it helped.
 *
 * This is the only durable record of what recall delivered. Before it, the
 * per-session .recall-state files were the sole trace: no timestamps, never
 * pruned, and unreadable by any ranking code — so hit rate was unmeasurable
 * and use_count/help_count sat at 0 on all 19,571 memories.
 *
 * Counters on `memories` are still written by recordFeedback (the dashboard
 * shows them and governance resets them); ranking reads THIS table instead,
 * so a governance reset can't erase the ranking signal.
 */

import { getNexusConfig } from './config.js';
import Database from 'better-sqlite3';

// 'archive' = a project record (FEAT-065); memory_id then holds the record id.
export type RecallSource = 'prompt' | 'mcp' | 'archive';

export interface RecallEventInput {
  sessionId: string | null;
  source: RecallSource;
  memoryIds: string[];   // in the order they were injected — index becomes rank
  scores?: number[];
  prompt?: string;       // prompt-time source only; stored redacted and truncated
}

const PROMPT_MAX_CHARS = 300;

// Minimal hard redaction (ADR-6f removed the broad scrubber): high-confidence credential
// formats only. Applied before truncation so a key is never cut into an unmatched stub.
const SECRET_RES: RegExp[] = [
  /-----BEGIN[ A-Z]*PRIVATE KEY-----[\s\S]*?(?:-----END[ A-Z]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
  /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+\/-]{20,}=*/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:)[^\s@\/]+(@)/gi,
  /\b((?:api[_-]?key|secret|token|password|passwd)\s*[=:]\s*)[^\s'"]{8,}/gi,
];

/** Redact credential-shaped text, collapse whitespace, truncate to ~300 chars. */
export function redactPrompt(prompt: string): string {
  let t = prompt;
  for (const re of SECRET_RES) t = t.replace(re, (...a) => {
    const groups = a.slice(1, -2).filter((x): x is string => typeof x === 'string');
    return groups.length ? `${groups[0]}[REDACTED]${groups[1] ?? ''}` : '[REDACTED]';
  });
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > PROMPT_MAX_CHARS ? t.slice(0, PROMPT_MAX_CHARS) : t;
}

/** Record one injection batch. Best-effort: never throws into a recall path. */
export function recordRecallEvents(db: Database.Database, input: RecallEventInput): void {
  if (input.memoryIds.length === 0) return;
  try {
    const stmt = db.prepare(
      `INSERT INTO recall_events (session_id, memory_id, source, rank, score, prompt) VALUES (?, ?, ?, ?, ?, ?)`
    );
    const prompt = input.source !== 'mcp' && input.prompt?.trim() ? redactPrompt(input.prompt) : null;
    db.transaction(() => {
      input.memoryIds.forEach((id, i) => {
        stmt.run(input.sessionId, id, input.source, i, input.scores?.[i] ?? null, prompt);
      });
    })();
  } catch { /* the ledger must never break recall */ }
}

/**
 * Attach a verdict to this session's unjudged events for one memory. Returns
 * the number of rows judged (0 = nothing was pending, so the caller can tell
 * a real verdict from a no-op).
 */
export function recordRecallVerdict(
  db: Database.Database, sessionId: string, memoryId: string, helped: boolean
): number {
  try {
    // The session's recall-state file keeps the id that was injected, but a merge since then
    // repointed the ledger rows to the survivor (recall_events_follow_supersede). Match every
    // id on the chain, or the verdict lands on 0 rows while the state file says "evaluated".
    const ids = supersedeChain(db, memoryId);
    const res = db.prepare(
      `UPDATE recall_events SET helped = ?, judged_at = datetime('now')
       WHERE session_id = ? AND memory_id IN (${ids.map(() => '?').join(',')}) AND helped IS NULL`
    ).run(helped ? 1 : 0, sessionId, ...ids);
    return res.changes;
  } catch { return 0; }
}

/** The id followed through superseded_by to its live survivor, inclusive, in order. */
export function supersedeChain(db: Database.Database, id: string): string[] {
  const next = db.prepare(`SELECT superseded_by FROM memories WHERE id = ?`);
  const chain = [id];
  for (let cur: string | null | undefined = id; chain.length < 30;) {
    cur = (next.get(cur) as { superseded_by: string | null } | undefined)?.superseded_by;
    if (!cur || chain.includes(cur)) break;
    chain.push(cur);
  }
  return chain;
}

export interface HelpRate { uses: number; helps: number }

/**
 * Judged-event totals per memory. Only judged rows count — an injection the
 * judge never got to says nothing about usefulness either way.
 */
export function loadHelpRates(db: Database.Database): Map<string, HelpRate> {
  const out = new Map<string, HelpRate>();
  if (getNexusConfig().feedback.judge !== 'on') return out;
  try {
    const rows = db.prepare(
      `SELECT memory_id, COUNT(*) AS uses, SUM(helped) AS helps
       FROM recall_events WHERE helped IS NOT NULL GROUP BY memory_id`
    ).all() as { memory_id: string; uses: number; helps: number | null }[];
    for (const r of rows) out.set(r.memory_id, { uses: r.uses, helps: r.helps ?? 0 });
  } catch { /* table absent on an old DB — every memory then scores neutral */ }
  return out;
}

/**
 * Laplace-smoothed help rate mapped to a [0.5, 1.5] ranking multiplier.
 * Unjudged memories land at 1.0, so a memory is never buried for lack of
 * evidence — only for evidence that it didn't help.
 */
export function helpMultiplier(rate: HelpRate | undefined): number {
  if (!rate || rate.uses === 0) return 1.0;
  const smoothed = (rate.helps + 1) / (rate.uses + 2);
  return 0.5 + smoothed;
}

/**
 * Point a superseded memory's history at the memory that replaced it. Without
 * this, distill and consolidate throw away the evidence: 58% of every id ever
 * injected is already superseded.
 */
export function repointRecallEvents(db: Database.Database, fromId: string, toId: string): void {
  try {
    db.prepare(`UPDATE recall_events SET memory_id = ? WHERE memory_id = ?`).run(toId, fromId);
  } catch { /* best-effort */ }
}

export interface RecallLedgerStats {
  injections7d: number;
  injections30d: number;
  followUps30d: number; // part of injections30d, left out of judged, helped and byRank
  judged: number;
  helped: number;
  distinctMemories30d: number;
  byRank: { rank: number; judged: number; helped: number }[]; // prompt source, last 30d
  pendingOldestDays: number | null;
  byGroup: { dim: 'source' | 'type' | 'scope'; key: string; judged: number; helped: number }[]; // last 30d
}

// Follow-up recall (prompts under recall.min_words) is less precise than normal prompt recall, so
// mixing it in skews the helped rate that recall.min_score is judged by. redactPrompt leaves
// single spaces between words; a prompt cut at the maximum length is never a short follow-up.
const followUpSql = (minWords: number) => `(source = 'prompt' AND prompt IS NOT NULL AND length(prompt) < ${PROMPT_MAX_CHARS}
  AND length(prompt) - length(replace(prompt, ' ', '')) + 1 < ${Number(minWords)})`;

export function getRecallLedgerStats(db: Database.Database): RecallLedgerStats {
  const zero: RecallLedgerStats = { injections7d: 0, injections30d: 0, followUps30d: 0, judged: 0, helped: 0, distinctMemories30d: 0, byRank: [], pendingOldestDays: null, byGroup: [] };
  try {
    const followUp = followUpSql(getNexusConfig().recall.min_words);
    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN ts >= datetime('now','-7 days') THEN 1 ELSE 0 END) AS i7,
        SUM(CASE WHEN ts >= datetime('now','-30 days') THEN 1 ELSE 0 END) AS i30,
        SUM(CASE WHEN ${followUp} AND ts >= datetime('now','-30 days') THEN 1 ELSE 0 END) AS follow,
        SUM(CASE WHEN helped IS NOT NULL AND NOT ${followUp} AND ts >= datetime('now','-30 days') THEN 1 ELSE 0 END) AS judged,
        SUM(CASE WHEN helped = 1 AND NOT ${followUp} AND ts >= datetime('now','-30 days') THEN 1 ELSE 0 END) AS helped,
        COUNT(DISTINCT CASE WHEN ts >= datetime('now','-30 days') THEN memory_id END) AS d30
      FROM recall_events WHERE source != 'archive'
    `).get() as { i7: number | null; i30: number | null; follow: number | null; judged: number | null; helped: number | null; d30: number | null };
    const byRank = db.prepare(`
      SELECT rank, COUNT(helped) AS judged, SUM(helped = 1) AS helped FROM recall_events
      WHERE source = 'prompt' AND NOT ${followUp} AND ts >= datetime('now','-30 days') AND rank < 5
      GROUP BY rank ORDER BY rank
    `).all() as { rank: number; judged: number; helped: number | null }[];
    const pending = db.prepare(
      `SELECT CAST(julianday('now') - julianday(MIN(created_at)) AS INTEGER) AS d FROM memories WHERE review_status = 'pending'`
    ).get() as { d: number | null };
    return {
      byRank: byRank.map(r => ({ rank: r.rank, judged: r.judged, helped: r.helped ?? 0 })),
      pendingOldestDays: pending?.d ?? null,
      byGroup: (['source', 'type', 'scope'] as const).flatMap(dim => {
        const col = dim === 'source' ? `CASE WHEN ${followUp} THEN 'follow-up' ELSE e.source END` : dim === 'type' ? 'm.memory_type' : 'm.scope';
        return (db.prepare(`
          SELECT ${col} AS key, COUNT(e.helped) AS judged, COALESCE(SUM(e.helped = 1), 0) AS helped
          FROM recall_events e JOIN memories m ON m.id = e.memory_id
          WHERE e.ts >= datetime('now','-30 days') GROUP BY 1 HAVING COUNT(e.helped) > 0 ORDER BY 2 DESC
        `).all() as { key: string; judged: number; helped: number }[]).map(r => ({ dim, ...r }));
      }),
      injections7d: row?.i7 ?? 0,
      injections30d: row?.i30 ?? 0,
      followUps30d: row?.follow ?? 0,
      judged: row?.judged ?? 0,
      helped: row?.helped ?? 0,
      distinctMemories30d: row?.d30 ?? 0,
    };
  } catch { return zero; }
}
