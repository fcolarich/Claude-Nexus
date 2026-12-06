/**
 * Consolidation (autoDream) — a periodic cleanup sweep over the memory store.
 *
 *  1. Ensures every memory has an embedding (legacy imports arrive without one).
 *  2. Prunes rejected memories — a human said no, so remove them.
 *  3. Merges near-duplicates: the lower-confidence memory of a similar pair is
 *     superseded by the higher-confidence one (kept in the DB as an audit trail,
 *     hidden from recall and export).
 *
 * Conservative by design: decayed memories are NEVER auto-deleted — they simply
 * fall out of recall and can be revived with verify. Only explicitly rejected
 * memories are pruned.
 */

import Database from 'better-sqlite3';
import type { AtomScope, MemoryType } from './types.js';
import { getNexusConfig } from './config.js';
import { generateEmbedding } from './embeddings.js';
import { embedUnindexedMemories, findSimilarMemory, normalize, mergeVerbatims, earliestStale } from './memories.js';
import { retireDeadRefs } from './dead-refs.js';
import { governByHelpRate, retireNeverHelped, retireDeadWeight, detectContradictions, type HaikuFn } from './governance.js';
import { callModel } from './llm.js';
import { recordSupersedeVersion, recordDeleteVersion, recordScopeVersion } from './memory-versions.js';
import { effectiveConfidence } from './decay.js';
import { GLOBAL_ELIGIBLE_TYPES } from '../capture/reflector.js';
import { confirmMemoryDuplicate, type MemoryDuplicateVerdict } from './memory-dedup-confirm.js';

/**
 * Claim-level confirmation gate for the raw-cosine duplicate merge below (see
 * memory-dedup-confirm.ts's docstring for why raw cosine alone is risky).
 * Always runs — defaults to confirmMemoryDuplicate bound to this call's own
 * haikuFn, but stays injectable so tests can stub it.
 */
export type ConfirmDuplicateFn = (
  db: Database.Database,
  memoryA: { id: string; body: string; memory_type: MemoryType; confidence: number },
  memoryB: { id: string; body: string; memory_type: MemoryType; confidence: number },
) => Promise<MemoryDuplicateVerdict>;

const CONFIRM_CONCURRENCY = 4;
const PROMOTE_MIN_CONFIDENCE = 0.8;
const PROMOTE_MIN_PROJECTS = 2;
const PROMOTE_GLOBAL_MIN_PROJECTS = 3;

export interface PromotionCandidate {
  canonicalId: string;
  copyIds: string[];
  projects: string[];
  avgConfidence: number;
  /** Scope the canonical gets on apply. */
  targetScope: 'shared' | 'global';
}

export function formatPromotions(c: PromotionCandidate[] | undefined, applied: boolean | undefined): string {
  if (!c || c.length === 0) return '';
  const lines = c.map((p) => `  ${p.canonicalId} -> ${p.targetScope} (copies: ${p.copyIds.join(', ')}; projects: ${p.projects.join(', ')}; avg confidence ${p.avgConfidence.toFixed(2)})`);
  return `\nCross-project promotion ${applied ? 'applied' : 'proposed (set consolidate.cross_project_promotion: apply to act)'}: ${c.length} cluster(s)\n${lines.join('\n')}`;
}

export interface ConsolidateResult {
  embedded: number;   // memories given an embedding this run
  merged: number;     // near-duplicate pairs collapsed
  pruned: number;     // rejected memories deleted
  demoted: number;    // low help-rate memories demoted
  reinforced: number; // high help-rate memories reinforced
  retired: number;
  deadRefs: number;
  deadWeight: { neverHelped: number; unreviewed: number };
  contradictionsFlagged: number;      // memory pairs confirmed as contradicting
  contradictionPairsChecked: number;  // candidate pairs sent to the LLM
  contradictionsSuperseded: number;
  promotions: PromotionCandidate[];   // cross-project clusters found (propose) or acted on (apply)
  promotionsApplied: boolean;
}

/**
 * Q4 REWRITE NO-GO — LLM body-compaction/rewrite evaluated and declined.
 *
 * Rationale:
 *   1. Volume: embed + prune-rejected + merge-by-supersede (steps below) is
 *      sufficient at current per-bucket memory volume. A full-corpus LLM
 *      rewrite pass would add latency and API cost with no measurable quality
 *      gain at this scale.
 *
 *   2. Index bloat: downstream MEMORY.md bloat is addressed by the per-bucket
 *      item cap in export.ts (capture.memory_md_max_items), not by rewriting
 *      bodies. Rewriting bodies to shrink the export is the wrong layer.
 *
 *   3. Provenance: no schema column exists to record that a body was
 *      LLM-rewritten (e.g. a rewrite_source / rewrite_version field). Without
 *      provenance, a rewritten body is indistinguishable from an extraction
 *      artefact — this breaks audit and rollback. Adding the schema is
 *      deferred; revisit when volume forces the issue.
 *
 * Decision: do NOT add LLM rewrite logic here. The three reasons above must
 * each be addressed before this decision can be reversed.
 */
export async function consolidateMemories(
  db: Database.Database,
  embedFn: (text: string) => Promise<Float32Array | null> = generateEmbedding,
  haikuFn: HaikuFn = callModel,
  confirmDuplicateFn: ConfirmDuplicateFn = (db, a, b) => confirmMemoryDuplicate(db, a, b, haikuFn)
): Promise<ConsolidateResult> {
  const threshold = getNexusConfig().capture.dedup_cosine_threshold;

  // 1. Backfill embeddings.
  const { embedded } = await embedUnindexedMemories(db, embedFn);

  // 2. Prune rejected.
  const pruned = db.transaction(() => {
    const ids = db.prepare(`SELECT id FROM memories WHERE review_status = 'rejected'`).all() as { id: string }[];
    for (const r of ids) recordDeleteVersion(db, r.id, 'consolidate:prune-rejected', 'consolidate');
    return db.prepare(`DELETE FROM memories WHERE review_status = 'rejected'`).run().changes;
  })();

  // 3. Merge near-duplicates. Highest-confidence first so the survivor of each
  //    pair is the stronger memory.
  const live = db.prepare(`
    SELECT id, body, scope, project, confidence, memory_type FROM memories
    WHERE superseded_by IS NULL
    ORDER BY confidence DESC, created_at ASC
  `).all() as { id: string; body: string; scope: AtomScope; project: string | null; confidence: number; memory_type: MemoryType }[];

  const supersede = db.prepare(
    `UPDATE memories SET superseded_by = ?, updated_at = datetime('now') WHERE id = ?`
  );
  const link = db.prepare(
    `INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence)
     VALUES (?, ?, 'duplicates', 1.0)`
  );

  // Pre-load all cached vectors from memories_vec (rowid → Float32Array).
  // Avoids re-calling the embedding model for memories that already have vectors.
  const cachedVecs = new Map<string, Float32Array>();
  const vecRows = db.prepare(`
    SELECT m.id, mv.embedding
    FROM memories m
    JOIN memories_vec mv ON mv.rowid = m.rowid
    WHERE m.superseded_by IS NULL
  `).all() as { id: string; embedding: Buffer }[];
  for (const row of vecRows) {
    cachedVecs.set(row.id, new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4));
  }

  // The survivor keeps a correction's own words even when the loser held them.
  const readVerbatim = db.prepare(`SELECT verbatim, from_correction FROM memories WHERE id = ?`);
  const writeVerbatim = db.prepare(`UPDATE memories SET verbatim = ?, from_correction = ? WHERE id = ?`);
  const carryVerbatim = (winnerId: string, loserId: string) => {
    const w = readVerbatim.get(winnerId) as { verbatim: string | null; from_correction: number };
    const l = readVerbatim.get(loserId) as { verbatim: string | null; from_correction: number };
    if (!l.verbatim && !l.from_correction) return;
    writeVerbatim.run(mergeVerbatims(w.verbatim, l.verbatim), w.from_correction | l.from_correction, winnerId);
  };

  const gone = new Set<string>();
  let merged = 0;

  // Each gate call is several sequential Haiku round-trips, so pairs are
  // confirmed CONFIRM_CONCURRENCY at a time. A memory sits in at most one
  // in-flight pair: otherwise two workers could each supersede it, or both
  // decompose it into claims at once.
  const busy = new Set<string>();
  let wake = () => {};
  let settled = new Promise<void>((r) => { wake = r; });
  const signalSettled = () => {
    wake();
    settled = new Promise<void>((r) => { wake = r; });
  };

  let next = 0;
  const worker = async () => {
    while (next < live.length) {
      const m = live[next++];
      if (gone.has(m.id)) continue;
      const cached = cachedVecs.get(m.id);
      const vec = cached ?? await embedFn(m.body);
      if (!vec) continue;
      const normVec = cached ? vec : normalize(vec); // cached vectors are already normalized

      // No await between the lookup and reserving the pair, so no other worker
      // can claim either memory in between.
      for (;;) {
        if (gone.has(m.id)) break;
        if (busy.has(m.id)) { await settled; continue; }
        const sim = findSimilarMemory(db, normVec, {
          scope: m.scope,
          project: m.project,
          excludeId: m.id,
          excludeSuperseded: true,
        });
        if (!sim || sim.similarity < threshold || gone.has(sim.memory.id)) break;
        // Partner is mid-check elsewhere; that pair may supersede it, so
        // redo the lookup once it settles.
        if (busy.has(sim.memory.id)) { await settled; continue; }

        busy.add(m.id);
        busy.add(sim.memory.id);
        try {
          const verdict = await confirmDuplicateFn(
            db,
            { id: m.id, body: m.body, memory_type: m.memory_type, confidence: m.confidence },
            { id: sim.memory.id, body: sim.memory.body, memory_type: sim.memory.memory_type, confidence: sim.memory.confidence },
          );
          if (verdict !== 'confirmed') break; // raw cosine similarity alone was not enough — skip, do not supersede

          const mWins = m.confidence >= sim.memory.confidence;
          const winnerId = mWins ? m.id : sim.memory.id;
          const loserId = mWins ? sim.memory.id : m.id;

          db.transaction(() => {
            recordSupersedeVersion(db, loserId, winnerId, 'consolidate', 'consolidate');
            supersede.run(winnerId, loserId);
            carryVerbatim(winnerId, loserId);
            link.run(winnerId, loserId);
          })();
          gone.add(loserId);
          merged++;
          break;
        } finally {
          busy.delete(m.id);
          busy.delete(sim.memory.id);
          signalSettled();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: CONFIRM_CONCURRENCY }, worker));

  // 3b. Cross-project promotion. Runs after the merge loop, so it is sequential and the
  //     busy-set guard above (one in-flight pair per memory) holds trivially.
  const mode = getNexusConfig().consolidate.cross_project_promotion;
  const promotions = mode === 'off' ? [] : await findPromotions(db, cachedVecs, gone, threshold, confirmDuplicateFn);
  if (mode === 'apply') applyPromotions(db, promotions);

  // 4. Govern by help-rate: demote low performers, reinforce high performers.
  const { demoted, reinforced } = governByHelpRate(db);
  const retired = retireNeverHelped(db);
  const { neverHelped, unreviewed } = retireDeadWeight(db);
  const deadRefs = retireDeadRefs(db);

  // 5. Detect contradictions among 'related' pairs (gated behind DDR-005).
  const { contradictionsFlagged, contradictionPairsChecked, contradictionsSuperseded } = await detectContradictions(db, haikuFn);

  return { embedded, merged, pruned, demoted, reinforced, retired, deadRefs, deadWeight: { neverHelped, unreviewed }, contradictionsFlagged, contradictionPairsChecked, contradictionsSuperseded, promotions, promotionsApplied: mode === 'apply' };
}

/**
 * Clusters of approved project-scoped memories stating the same fact in 2+ projects.
 * Greedy, strongest first: a seed collects every unclaimed memory above the cosine
 * threshold that the claim-level gate confirms. Seed = canonical. Cosine is a plain
 * dot product (vectors are normalized); findSimilarMemory only returns one hit and
 * can't span projects.
 */
async function findPromotions(
  db: Database.Database,
  vecs: Map<string, Float32Array>,
  gone: Set<string>,
  threshold: number,
  confirm: ConfirmDuplicateFn,
): Promise<PromotionCandidate[]> {
  const rows = db.prepare(`
    SELECT * FROM memories
    WHERE superseded_by IS NULL AND review_status = 'approved' AND scope = 'project' AND project IS NOT NULL
  `).all() as (Parameters<typeof effectiveConfidence>[0] & { id: string; body: string; project: string; memory_type: MemoryType })[];
  const cands = rows
    .filter((r) => !gone.has(r.id) && vecs.has(r.id))
    .map((r) => ({ ...r, eff: effectiveConfidence(r) }))
    .sort((a, b) => b.eff - a.eff);

  const claimed = new Set<string>();
  const out: PromotionCandidate[] = [];
  for (const seed of cands) {
    if (claimed.has(seed.id)) continue;
    const sv = vecs.get(seed.id)!;
    const members = [seed];
    for (const o of cands) {
      if (o === seed || claimed.has(o.id)) continue;
      const ov = vecs.get(o.id)!;
      let dot = 0;
      for (let i = 0; i < sv.length; i++) dot += sv[i] * ov[i];
      if (dot < threshold) continue;
      const verdict = await confirm(
        db,
        { id: seed.id, body: seed.body, memory_type: seed.memory_type, confidence: seed.confidence },
        { id: o.id, body: o.body, memory_type: o.memory_type, confidence: o.confidence },
      );
      if (verdict === 'confirmed') members.push(o);
    }
    const projects = [...new Set(members.map((m) => m.project))];
    if (projects.length < PROMOTE_MIN_PROJECTS) continue;
    const avg = members.reduce((a, m) => a + m.eff, 0) / members.length;
    if (avg < PROMOTE_MIN_CONFIDENCE) continue;
    for (const m of members) claimed.add(m.id);
    // Global only for types the extractor may also capture as global, and only on 3+ projects.
    const targetScope = GLOBAL_ELIGIBLE_TYPES.has(seed.memory_type) && projects.length >= PROMOTE_GLOBAL_MIN_PROJECTS ? 'global' : 'shared';
    out.push({ canonicalId: seed.id, copyIds: members.slice(1).map((m) => m.id), projects, avgConfidence: avg, targetScope });
  }
  return out;
}

function applyPromotions(db: Database.Database, promotions: PromotionCandidate[]): void {
  const rescope = db.prepare(`UPDATE memories SET scope = ?, project = NULL, updated_at = datetime('now') WHERE id = ?`);
  const supersede = db.prepare(`UPDATE memories SET superseded_by = ?, updated_at = datetime('now') WHERE id = ?`);
  const link = db.prepare(`INSERT OR IGNORE INTO memory_links (source_id, target_id, link_type, confidence) VALUES (?, ?, 'duplicates', 1.0)`);
  const reason = 'consolidate:promote-scope';
  for (const p of promotions) {
    db.transaction(() => {
      const old = db.prepare(`SELECT scope, project FROM memories WHERE id = ?`).get(p.canonicalId) as { scope: string; project: string };
      recordScopeVersion(db, p.canonicalId, `${old.scope}:${old.project}`, p.targetScope, reason, 'consolidate');
      rescope.run(p.targetScope, p.canonicalId);
      for (const id of p.copyIds) {
        recordSupersedeVersion(db, id, p.canonicalId, reason, 'consolidate');
        supersede.run(p.canonicalId, id);
        link.run(p.canonicalId, id);
      }
      // A copy may hold the user's own correction wording or a hard expiry; the canonical must not lose either.
      const ids = [p.canonicalId, ...p.copyIds];
      const rows = db.prepare(`SELECT verbatim, from_correction, stale_after FROM memories WHERE id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids) as { verbatim: string | null; from_correction: number; stale_after: string | null }[];
      db.prepare(`UPDATE memories SET verbatim = ?, from_correction = ?, stale_after = ? WHERE id = ?`).run(
        mergeVerbatims(...rows.map(r => r.verbatim)),
        rows.some(r => r.from_correction === 1) ? 1 : 0,
        earliestStale(...rows.map(r => r.stale_after)),
        p.canonicalId,
      );
    })();
  }
}
