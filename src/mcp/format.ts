/**
 * Shared MCP response formatters. Both the daemon-proxy path (structured
 * data from the daemon) and the degraded direct-DB path call these same
 * functions, so their rendered text is guaranteed identical — never
 * duplicate markdown-building logic inline in a tool handler.
 */
import type { hybridSearch, hybridSearchMemories, getStats } from '../core/search.js';
import type { CrossrefEntry } from '../core/crossref.js';
import type { RecallLedgerStats } from '../core/recall-events.js';

type AtomResult = Awaited<ReturnType<typeof hybridSearch>>[number];
type MemoryResult = Awaited<ReturnType<typeof hybridSearchMemories>>[number];

/**
 * Capture-liveness line for the health report. Silence here is what let the
 * 2026-09 extraction outage run for two weeks unnoticed, so a stale
 * timestamp or any held cursor is stated outright.
 */
export function formatCaptureStatus(stats: ReturnType<typeof getStats>): string {
  if (!stats.lastCaptureOkAt) return '**Capture:** no successful extraction on record';
  const ageDays = Math.floor((Date.now() - Date.parse(stats.lastCaptureOkAt + 'Z')) / 86_400_000);
  const stale = ageDays >= 2 ? ` — STALE, check ~/.claude/memories/capture.log` : '';
  const failing = stats.sessionsWithCaptureError > 0
    ? ` | **${stats.sessionsWithCaptureError} session(s) with a held cursor after a failed extraction**`
      + (stats.lastCaptureError ? `
  Latest error: ${stats.lastCaptureError.slice(0, 200)}` : '')
    : '';
  return `**Capture:** last success ${stats.lastCaptureOkAt} (${ageDays}d ago)${stale}${failing}`;
}

/** Recall hit rate, from the ledger. The number the whole feedback loop exists to move. */
export function formatRecallLedger(l: RecallLedgerStats): string {
  const hitRate = l.judged > 0 ? `${Math.round((l.helped / l.judged) * 100)}%` : 'n/a';
  const rated = l.injections30d - l.followUps30d;
  const judgedPct = rated > 0 ? `${Math.round((l.judged / rated) * 100)}%` : 'n/a';
  const followUps = l.followUps30d > 0 ? ` (${l.followUps30d} follow-ups, left out of the rates)` : '';
  const ranks = l.byRank.filter(r => r.judged > 0)
    .map(r => `#${r.rank + 1} ${Math.round((r.helped / r.judged) * 100)}% (${r.judged})`).join(', ');
  const rankLine = ranks ? `
**Helped by rank (30d, judged):** ${ranks}` : '';
  const groups = (['source', 'type', 'scope'] as const).map(dim => {
    const parts = l.byGroup.filter(g => g.dim === dim)
      .map(g => `${g.key} ${Math.round((g.helped / g.judged) * 100)}% (${g.judged})`).join(', ');
    return parts ? `
**Helped by ${dim} (30d, judged):** ${parts}` : '';
  }).join('');
  const pendingLine = l.pendingOldestDays !== null ? `
**Pending review:** oldest ${l.pendingOldestDays}d` : '';
  return `**Recall:** ${l.injections7d} injections (7d), ${l.injections30d} (30d)${followUps} across ${l.distinctMemories30d} memories — judged ${judgedPct}, helped ${hitRate}${rankLine}${groups}${pendingLine}`;
}

export function formatSearchResults(atomResults: AtomResult[], memResults: MemoryResult[]): string {
  if (atomResults.length === 0 && memResults.length === 0) return 'No results found.';

  const parts: string[] = [];

  if (memResults.length > 0) {
    parts.push('## Captured Memories');
    for (const r of memResults) {
      const badge = r.memory.scope === 'global' ? ' [GLOBAL]' : r.memory.scope === 'shared' ? ' [SHARED]' : '';
      const conf = (r.memory.confidence * 100).toFixed(0);
      parts.push(`### [${r.memory.memory_type}] ${r.memory.title}${badge}\n_Confidence: ${conf}% | ${r.memory.decay_class} | id ${r.memory.id}_\n\n${r.memory.body}`);
    }
  }

  if (atomResults.length > 0) {
    if (parts.length > 0) parts.push('---');
    parts.push('## Knowledge Atoms (agents, skills, plans, notes)');
    for (const r of atomResults) {
      const badge = r.atom.scope === 'global' ? ' [GLOBAL]' : r.atom.scope === 'shared' ? ' [SHARED]' : '';
      const source = r.atom.project || 'global';
      parts.push(`### ${r.atom.title}${badge ? ' ' + badge : ''}\n_Source: ${source} | ${r.atom.atom_type}_\n\n${r.atom.body}`);
    }
  }

  return parts.join('\n\n');
}

export function formatCrossrefResults(entries: CrossrefEntry[]): string {
  if (entries.length === 0) return 'No cross-references found.';

  const parts: string[] = ['# Cross-References\n'];
  for (const e of entries) {
    const badge = e.linkType ? ` [${e.linkType}]` : '';
    parts.push(`### ${e.title}${badge}\n_${e.atomType} | score: ${e.score.toFixed(2)}_\n\n${e.snippet}`);
  }
  return parts.join('\n\n');
}

/** Health-report line for memories past stale_after; empty when none. */
export function formatExpiredMemories(e: { count: number; ids: string[] }): string {
  if (e.count === 0) return '';
  const more = e.count > e.ids.length ? ` (+${e.count - e.ids.length} more)` : '';
  return `**Expired memories (past stale_after, hidden from recall):** ${e.count} — ${e.ids.join(', ')}${more}`;
}
