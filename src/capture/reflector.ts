/**
 * The Reflector — core of the capture pipeline.
 *
 * Reads a session transcript from its reflection cursor, condenses it, extracts
 * typed memory candidates, dedup/merges them against existing memories, writes
 * the survivors, and advances the cursor. Idempotent: re-running only processes
 * transcript lines added since the last run.
 *
 * Markdown export is the caller's responsibility (runner / API) so reflect()
 * stays filesystem-free and unit-testable.
 */

import Database from 'better-sqlite3';
import { getNexusConfig } from '../core/config.js';
import { generateEmbedding } from '../core/embeddings.js';
import {
  insertMemory, getMemory, touchMemory, embedMemory, findSimilarMemory, normalize, GLOBAL_ELIGIBLE_TYPES,
} from '../core/memories.js';
import { linkMemory } from '../core/links.js';
import { callModel } from '../core/llm.js';
import { expandMemory } from './expand.js';
import { readTranscriptWindow, chunkText, worthinessSkip } from './transcript.js';
import { classifyOrigin } from './origin.js';
import { extractMemories, extractFindings, type Extractor, type FindingsExtractor, type MemoryCandidate, type RouteFinding } from './extract.js';
import { readDecisionIndex } from './docspine.js';
import { buildDestinationDigest } from './destination-digest.js';
import { findingRepo, writeInboxEntry, type WriteOpts } from './inbox.js';
import { cwdToProjectSlug, findGitRoot } from '../core/project-root.js';
import { basename } from 'path';
import { findMemoryInjection } from './injection-guard.js';

// `git@host` and `https://user@host` are remotes, not a person's address.
const EMAIL = String.raw`(?<![A-Z0-9._%+\-/])(?!git@)[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}`;
const LABELLED_EMAIL = new RegExp(String.raw`\b(?:e-?mail|user|contact)\s*[:=]\s*${EMAIL}[.,;]?\s*`, 'gi');
const BARE_EMAIL = new RegExp(`${EMAIL}\\s?`, 'gi');
/** An email in a body shorter than this (after stripping it) is the body's point: an identity note. */
const IDENTITY_BODY_CHARS = 200;

/** Removes email addresses (and an `Email:`/`USER:` label in front of one) that leaked in from session context. */
export function stripEnvironmentNoise(text: string): string {
  return text.replace(LABELLED_EMAIL, '').replace(BARE_EMAIL, '');
}

/**
 * Environment/identity dumps are not findings. Drops whole candidates; this is not secret redaction.
 * A long multi-topic memory that merely contains an email is kept (callers strip the email first).
 */
export function isEnvironmentDump(c: { title: string; body: string }): boolean {
  if (/session context|session summary/i.test(c.title)) return true;
  if (!new RegExp(EMAIL, 'i').test(`${c.title}\n${c.body}`)) return false;
  return stripEnvironmentNoise(c.body).trim().length < IDENTITY_BODY_CHARS;
}

export interface ReflectOptions {
  session_id: string;
  transcript_path: string;
  project: string | null;
  cwd?: string;
  /** Wait for at least this many new transcript lines before spending a model call. */
  minNewLines?: number;
  /** Ignore minNewLines — the session is ending or compacting, so there is no "later". */
  force?: boolean;
}

/**
 * reflect() itself never throttles — the caller decides, because only the
 * caller knows which hook event fired. The runner passes RUNNER_MIN_NEW_LINES
 * on a Stop and forces on SessionEnd/PreCompact.
 */
const DEFAULT_MIN_NEW_LINES = 0;

/** Lease length for the per-session reflect lock — longer than any single extraction. */
const LOCK_MINUTES = 10;

/**
 * Scopes a memory type may claim. Everything else is clamped to the project
 * it came from: the extraction prompt reads "only meaningful inside this
 * project" strictly, so general observations defaulted to global and 1,287
 * of them — book notes, philosophy, business asides — now pollute recall for
 * every other project.
 */
export { GLOBAL_ELIGIBLE_TYPES };

export interface ReflectDeps {
  /** Legacy extractor, used when capture.routing is off. */
  extract?: Extractor;
  /** Routing extractor, used when capture.routing is on. */
  extractFindings?: FindingsExtractor;
  routing?: 'on' | 'off';
  worthinessGate?: 'on' | 'off';
  /** Inbox location overrides (tests). */
  inbox?: WriteOpts;
  /** Repos a finding may be routed to besides the session's own; defaults to capture.archivist_repos. */
  knownRepos?: string[];
  embed?: (text: string) => Promise<Float32Array | null>;
  merge?: (system: string, user: string) => Promise<string>;
}

export interface ReflectResult {
  session_id: string;
  project: string | null;
  newLines: number;
  extracted: number;
  inserted: number;
  merged: number;
  expanded?: number;
  /** Route findings written to the inbox (or its spool) this run. */
  routed?: number;
  /** Candidates and route findings dropped for carrying prompt-injection markers. */
  injection_dropped?: number;
  touchedIds: string[]; // every memory id inserted/reconfirmed/superseded this run — for scoped export
  skipped: boolean;     // Observer gate skipped the LLM call
  deferred?: boolean;                // too few new lines yet — cursor held, retried next firing
  busy?: boolean;                    // another runner holds this session's lock
  extraction_failed?: boolean;       // the model call failed — cursor deliberately NOT advanced
  excluded_reason?: string | null;   // set when the origin gate refused the session
  gate_reason?: string;              // set when the worthiness gate skipped the window
}

/**
 * Reflect over a session transcript and write any new memories.
 * `deps` lets tests inject a fake extractor / embedder.
 */
export async function reflect(
  db: Database.Database,
  opts: ReflectOptions,
  deps: ReflectDeps = {}
): Promise<ReflectResult> {
  const extract = deps.extract ?? extractMemories;
  const embed = deps.embed ?? generateEmbedding;
  const cfg = getNexusConfig().capture;

  // Origin gate. Runs before the session row is created and before the
  // transcript is read, so an excluded session costs nothing. Deliberately does
  // NOT advance a cursor: if the denylist later changes, the session becomes
  // eligible again from the top.
  // classifyOrigin's cwd param is a required string; opts.cwd is optional (the
  // indexer may not always supply it). Fall back to a placeholder that cannot
  // equal a real homedir or filesystem root, so isNonProjectCwd's comparison
  // fails open (no false exclusion) rather than throwing on undefined.
  const origin = classifyOrigin(opts.transcript_path, opts.cwd ?? 'unknown-cwd', getNexusConfig().exclude);
  if (origin.excluded) {
    return {
      session_id: opts.session_id, project: opts.project, newLines: 0,
      extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true,
      excluded_reason: origin.reason,
    };
  }

  // Ensure a session row exists to hold the reflection cursor. The indexer
  // enriches the other columns later (ON CONFLICT preserves last_reflected_index).
  db.prepare(
    `INSERT OR IGNORE INTO sessions (session_id, project, jsonl_path, status) VALUES (?, ?, ?, 'dead')`
  ).run(opts.session_id, opts.project ?? 'unknown', opts.transcript_path);

  // Persist cwd only if not already set (reflector owns cwd, indexer does not overwrite)
  if (opts.cwd) {
    db.prepare(`UPDATE sessions SET cwd = ? WHERE session_id = ? AND cwd IS NULL`).run(opts.cwd, opts.session_id);
  }

  const sessRow = db.prepare(
    `SELECT last_reflected_index FROM sessions WHERE session_id = ?`
  ).get(opts.session_id) as { last_reflected_index: number } | undefined;
  const fromIndex = sessRow?.last_reflected_index ?? 0;

  const window = readTranscriptWindow(opts.transcript_path, fromIndex);

  // Only ever move forward: two runners racing on the same session must not
  // let the slower one rewind the cursor and re-process lines.
  // last_reflect_ok_at means "an extraction succeeded": the observer-gate skip makes
  // no model call, so stamping it there hid a failing extraction path from health.
  // last_reflect_error means "cursor held after a failed extraction", so any advance
  // clears it: a held window later skipped by a gate is no longer held.
  const advanceCursor = (to: number, extracted = true) =>
    db.prepare(
      `UPDATE sessions SET last_reflected_index = MAX(last_reflected_index, ?), last_reflect_error = NULL${extracted ? `,
         last_reflect_ok_at = datetime('now')` : ''}
       WHERE session_id = ?`
    ).run(to, opts.session_id);

  // Throttle: wait for a few turns' worth of material rather than paying for
  // a model call per assistant turn. The cursor is held, so nothing is lost.
  // Must precede the observer gate, which discards what it rejects: a short
  // window with no signal yet may gain it from the lines that follow.
  const minNewLines = opts.minNewLines ?? DEFAULT_MIN_NEW_LINES;
  if (!opts.force && window.newLines < minNewLines) {
    return {
      session_id: opts.session_id, project: opts.project, newLines: window.newLines,
      extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true, deferred: true,
    };
  }

  // Observer gate — nothing worth an LLM call. Advance past these lines anyway.
  if (window.newLines === 0 || !window.hasSignal) {
    advanceCursor(window.totalLines, false);
    return { session_id: opts.session_id, project: opts.project, newLines: window.newLines, extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true };
  }

  // Per-session lock. A conditional UPDATE is the whole mechanism: whoever
  // flips the lease from expired/NULL owns the session until it expires.
  const claimed = db.prepare(
    `UPDATE sessions SET reflecting_until = datetime('now', '+${LOCK_MINUTES} minutes')
     WHERE session_id = ? AND (reflecting_until IS NULL OR reflecting_until < datetime('now'))`
  ).run(opts.session_id).changes;
  if (claimed === 0) {
    return {
      session_id: opts.session_id, project: opts.project, newLines: window.newLines,
      extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true, busy: true,
    };
  }
  const releaseLock = () =>
    db.prepare(`UPDATE sessions SET reflecting_until = NULL WHERE session_id = ?`).run(opts.session_id);

  // After the throttle, not with the observer gate: a window still accumulating
  // is small by definition, and dropping it there would lose it for good.
  // Under the lock, so it cannot advance past lines another runner is retrying.
  const gate = (deps.worthinessGate ?? cfg.worthiness_gate) === 'on' ? worthinessSkip(window.text) : null;
  if (gate) {
    advanceCursor(window.totalLines, false);
    releaseLock();
    return {
      session_id: opts.session_id, project: opts.project, newLines: window.newLines,
      extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true, gate_reason: gate,
    };
  }

  // No pre-extraction VCC: on 48 sampled windows it was 52% longer than the
  // condensed text (full tool commands) and cost Haiku 16 points of useful rate
  // while Sonnet gained nothing (.flow/memory-extraction-eval/report.md).
  const extractionText = window.text;

  const routingOn = (deps.routing ?? cfg.routing) === 'on';
  const repoPath = opts.cwd ? findGitRoot(opts.cwd) ?? undefined : undefined;
  const knownRepos = deps.knownRepos ?? cfg.archivist_repos;
  const digest = routingOn ? buildDestinationDigest(repoPath) : '';
  const decisions = routingOn ? [] : readDecisionIndex(opts.cwd);

  // A failure before the window is fully processed must NOT advance the cursor:
  // those lines would be skipped permanently.
  const holdCursor = (what: string, err: unknown): ReflectResult => {
    const message = (err as Error).message;
    console.error(`[claude-nexus] ${what} failed for session ${opts.session_id}, cursor held at ${fromIndex}:`, message);
    db.prepare(`UPDATE sessions SET last_reflect_error = ? WHERE session_id = ?`).run(message, opts.session_id);
    releaseLock();
    return {
      session_id: opts.session_id, project: opts.project, newLines: window.newLines,
      extracted: 0, inserted: 0, merged: 0, touchedIds: [], skipped: true,
      extraction_failed: true,
    };
  };

  // Extract the WHOLE window, chunk by chunk. Cropping to the most recent
  // chunk while advancing the cursor past the rest is exactly how the front
  // of a long session used to disappear. Only a successful pass over every
  // chunk (even one yielding nothing) means "this window has been processed".
  const extractionChunks = chunkText(extractionText);
  const rawCandidates: MemoryCandidate[] = [];
  const rawRoutes: RouteFinding[] = [];
  try {
    for (const chunk of extractionChunks) {
      if (routingOn) {
        const found = await (deps.extractFindings ?? extractFindings)(chunk, { project: opts.project, digest, repos: knownRepos.map(r => basename(r)) });
        rawCandidates.push(...found.memories);
        rawRoutes.push(...found.routes);
      } else {
        rawCandidates.push(...await extract(chunk, { project: opts.project, decisions }));
      }
    }
  } catch (err) {
    return holdCursor('extraction', err);
  }

  // Route findings go to the inbox BEFORE any memory is written, so a crash in
  // between re-extracts the window (entry filenames are content-addressed) rather
  // than losing the routed half. The inbox falls back to a local spool; only when
  // both fail is the cursor held.
  let injectionDropped = 0;
  const notInjected = <T extends { title: string; body: string }>(x: T): boolean => {
    const rules = findMemoryInjection(x);
    if (rules.length === 0) return true;
    injectionDropped++;
    console.error(`[nexus] dropped capture "${x.title.slice(0, 80)}": injection marker(s) ${rules.join(', ')}`);
    return false;
  };
  let routed = 0;
  try {
    for (const route of rawRoutes.filter(r => !isEnvironmentDump(r)).map(r => ({ ...r, title: stripEnvironmentNoise(r.title), body: stripEnvironmentNoise(r.body) })).filter(notInjected)) {
      const target = findingRepo(route.about_repo, repoPath, knownRepos);
      writeInboxEntry({
        kind: route.kind,
        repo: target ? basename(target) : '_unassigned',
        repo_path: target ?? '',
        project_slug: (target && target !== repoPath ? cwdToProjectSlug(target) : opts.project) ?? '',
        session_id: opts.session_id,
        source: 'capture',
        created: new Date().toISOString(),
        title: route.title,
        body: route.body,
        unity_version: route.unity_version,
      }, deps.inbox);
      routed++;
    }
  } catch (err) {
    return holdCursor('inbox write', err);
  }

  const candidates = rawCandidates.filter(c => !isEnvironmentDump(c))
    .map(c => ({ ...c, title: stripEnvironmentNoise(c.title), body: stripEnvironmentNoise(c.body) })).filter(notInjected);

  let inserted = 0;
  let merged = 0;
  let expanded = 0;
  const touchedIds: string[] = [];

  for (const rawCandidate of candidates) {
    // Clamp scope by type before anything consumes it — dedup, insert and
    // export all key off scope/project.
    const c = rawCandidate.scope === 'global' && !GLOBAL_ELIGIBLE_TYPES.has(rawCandidate.memory_type)
      ? { ...rawCandidate, scope: 'project' as const }
      : rawCandidate;
    const memProject = c.scope === 'project' ? opts.project : null;

    // Semantic dedup — a near-identical memory already exists -> reconfirm it.
    const vec = await embed(c.body);
    if (vec) {
      const sim = findSimilarMemory(db, normalize(vec), { scope: c.scope, project: memProject, excludeSuperseded: true });
      if (sim && sim.similarity >= cfg.dedup_cosine_threshold) {
        const expandedId = await expandMemory(
          db, sim.memory, c, normalize(vec), embed, deps.merge ?? callModel, opts.session_id
        ).catch(() => null);
        if (expandedId) {
          await linkMemory(db, expandedId, embed);
          touchedIds.push(expandedId, sim.memory.id);
          expanded++;
          continue;
        }

        touchMemory(db, sim.memory.id);
        touchedIds.push(sim.memory.id);
        merged++;
        continue;
      }
    }

    const review_status = c.confidence >= cfg.auto_approve_confidence ? 'approved' : 'pending';
    const res = insertMemory(db, {
      title: c.title,
      body: c.body,
      memory_type: c.memory_type,
      scope: c.scope,
      project: memProject,
      // The model's score only gates review; stored confidence is earned from evidence.
      confidence: c.verbatim?.trim() ? getNexusConfig().remember.start_confidence : cfg.start_confidence,
      decay_class: c.decay_class,
      review_status,
      source_session_id: opts.session_id,
      discovered_from: null,
      tags: c.tags,
      promotion_target: c.promotion_target,
      stale_after: c.stale_after,
      verbatim: c.verbatim,
    });

    if (res.inserted) {
      inserted++;
      const embedded = await embedMemory(db, res.id, embed);
      if (embedded) {
        await linkMemory(db, res.id, embed);
      }
    } else {
      // Exact content-id collision — same memory text already stored. Reconfirm.
      touchMemory(db, res.id);
      merged++;
    }
    touchedIds.push(res.id);
  }

  advanceCursor(window.totalLines);
  releaseLock();

  return {
    session_id: opts.session_id,
    project: opts.project,
    newLines: window.newLines,
    extracted: candidates.length,
    inserted,
    merged,
    expanded,
    routed,
    injection_dropped: injectionDropped,
    touchedIds,
    skipped: false,
  };
}
