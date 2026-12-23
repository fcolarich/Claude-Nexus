/**
 * Reflector runner — standalone entry point spawned (detached) by the
 * nexus-capture hook. Does not depend on the Nexus web server.
 *
 * Usage: node dist/capture/runner.js <session_id> <transcript_path> [cwd]
 */

import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { openDatabase, initializeSchema } from '../core/database.js';
import { resolveProjectSlug } from '../core/project-root.js';
import { reflect } from './reflector.js';
import { updateSessionDigest } from './digest.js';
import { exportAll } from './export.js';
import { readTranscriptWindow } from './transcript.js';
import { getMemory, recordFeedback } from '../core/memories.js';
import { recordRecallVerdict, supersedeChain } from '../core/recall-events.js';
import { governByHelpRate, retireNeverHelped } from '../core/governance.js';
import { judgeMemoryUsefulness } from './feedback-judge.js';
import { getNexusConfig } from '../core/config.js';
import { refreshSessionMeta } from '../core/session-meta.js';
import { afterReflect } from './capture-alert.js';
import type { HaikuFn } from './feedback-judge.js';

const defaultStateDir = join(homedir(), '.claude', 'memories', '.recall-state');

interface InjectedEntry { id: string; evaluated: boolean }

function readStateFile(sessionId: string, stateDir: string): InjectedEntry[] | null {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, `${sessionId}.json`), 'utf-8'));
    if (!Array.isArray(raw)) return null;
    return raw.filter((e): e is InjectedEntry => e && typeof e.id === 'string' && typeof e.evaluated === 'boolean');
  } catch { return null; }
}

function writeStateFile(sessionId: string, stateDir: string, entries: InjectedEntry[]): void {
  try {
    writeFileSync(join(stateDir, `${sessionId}.json`), JSON.stringify(entries));
  } catch { /* best-effort */ }
}

/**
 * Retrospective usefulness pass: reads the session's recall-state file, judges
 * any not-yet-evaluated injected memories against the full transcript, records
 * feedback, and marks those ids evaluated so a later Stop/PreCompact/SessionEnd
 * firing in the same session doesn't re-judge them.
 *
 * Best-effort by design (mirrors reflect()): a missing state file, an empty
 * unevaluated set, or a malformed judge response are all silent no-ops — this
 * runs in the same detached process that must never fail loudly. `haikuFn` is
 * injectable for tests; omit it in production to use judgeMemoryUsefulness's
 * own default (callModel).
 */
export async function runFeedbackPass(
  db: Database.Database,
  sessionId: string,
  transcriptText: string,
  stateDir: string = defaultStateDir,
  haikuFn?: HaikuFn
): Promise<void> {
  const entries = readStateFile(sessionId, stateDir);
  if (!entries || entries.length === 0) return;

  const unevaluated = entries.filter((e) => !e.evaluated);
  if (unevaluated.length === 0) return;

  const judgeMemories = unevaluated
    .map((e) => {
      const mem = getMemory(db, e.id);
      return mem ? { id: mem.id, title: mem.title, body: mem.body } : null;
    })
    .filter((m): m is { id: string; title: string; body: string } => m !== null);

  const verdicts = judgeMemories.length === 0
    ? []
    : haikuFn
      ? await judgeMemoryUsefulness(transcriptText, judgeMemories, haikuFn)
      : await judgeMemoryUsefulness(transcriptText, judgeMemories);

  const verdictById = new Map(verdicts.map((v) => [v.id, v.helped]));
  let judgedAny = false;
  for (const entry of unevaluated) {
    const helped = verdictById.get(entry.id);
    if (helped !== undefined) {
      // Counters belong on the live survivor, not on a merged-away predecessor.
      recordFeedback(db, supersedeChain(db, entry.id).at(-1) as string, helped);
      recordRecallVerdict(db, sessionId, entry.id, helped);
      entry.evaluated = true;
      judgedAny = true;
    } else if (!judgeMemories.some((m) => m.id === entry.id)) {
      // No memory row (deleted/pruned) — mark evaluated so it's never retried
      // against a dead id, matching the design's error-handling rule.
      entry.evaluated = true;
    }
    // else: judge ran but produced no verdict for this id — leave unevaluated,
    // retried on the next Stop/PreCompact/SessionEnd firing in this session.
  }

  writeStateFile(sessionId, stateDir, entries);
  // New verdicts change help rates: demote/reinforce and floor never-helped memories now, not at the next consolidate.
  if (judgedAny) {
    try { governByHelpRate(db); retireNeverHelped(db); } catch { /* governance is best-effort here; consolidate runs it again */ }
  }
}

/**
 * Stop fires after every assistant turn. Without a floor, capture spent a
 * Haiku call per turn on near-identical windows; with one, the cursor simply
 * waits for a few turns' worth of material. SessionEnd and PreCompact force,
 * because for them there is no "next firing".
 */
const RUNNER_MIN_NEW_LINES = 150;
const FORCING_EVENTS = new Set(['SessionEnd', 'PreCompact']);

/** What a captured session gets after reflect(): metadata, digest (forced events and drained sessions) and the feedback pass. Each step is best-effort. */
export async function finishSession(
  db: Database.Database,
  sessionId: string,
  transcriptPath: string,
  withDigest: boolean,
  digest: typeof updateSessionDigest = updateSessionDigest,
): Promise<void> {
  try { refreshSessionMeta(db, sessionId, transcriptPath); } catch { /* metadata is best-effort */ }

  if (withDigest) {
    try {
      console.error(`[nexus-digest] ${JSON.stringify(await digest(db, sessionId))}`);
    } catch (err) {
      console.error('[nexus-digest] error:', err);
    }
  }

  // Retrospective usefulness pass: full transcript (index 0) for hindsight,
  // not reflect()'s new-lines-only window.
  if (getNexusConfig().feedback.judge === 'on') try {
    const window = readTranscriptWindow(transcriptPath, 0);
    // window.text is now the whole session, so bound the judge explicitly:
    // it needs the most recent stretch (where an injected memory would have
    // been used), not the entire history at whatever length it happens to be.
    const judgeText = window.chunks.at(-1) ?? window.text;
    if (judgeText) {
      await runFeedbackPass(db, sessionId, judgeText);
    }
  } catch (err) {
    console.error('[nexus-feedback] error:', err);
  }
}

async function main(): Promise<void> {
  const [sessionId, transcriptPath, cwd, hookEvent] = process.argv.slice(2);
  if (!sessionId || !transcriptPath) {
    console.error('[nexus-reflect] usage: runner.js <session_id> <transcript_path> [cwd]');
    process.exit(1);
  }

  process.env.OTEL_RESOURCE_ATTRIBUTES = 'service.namespace=nexus,automation=nexus';

  const project = cwd ? resolveProjectSlug(cwd) : null;
  const db = openDatabase();
  initializeSchema(db);

  try {
    const result = await reflect(db, {
      session_id: sessionId,
      transcript_path: transcriptPath,
      project,
      cwd,
      minNewLines: RUNNER_MIN_NEW_LINES,
      force: FORCING_EVENTS.has(hookEvent ?? ''),
    });

    if (result.excluded_reason) {
      console.error(`[nexus-reflect] skipped: origin excluded (${result.excluded_reason})`);
    } else if (!result.skipped && result.touchedIds.length > 0) {
      const exp = exportAll(db, undefined, { touchedIds: result.touchedIds });
      console.error(`[nexus-reflect] ${JSON.stringify({ ...result, exported: exp.files })}`);
    } else {
      console.error(`[nexus-reflect] ${JSON.stringify(result)}`);
    }

    if (!result.excluded_reason) {
      // Only on forced events: one digest call per Stop would cost more than capture itself.
      await finishSession(db, sessionId, transcriptPath, FORCING_EVENTS.has(hookEvent ?? ''));

      try {
        const drained = await afterReflect(db, sessionId, result);
        if (drained && drained.attempted > 0) {
          const exp = drained.touchedIds.length > 0 ? exportAll(db, undefined, { touchedIds: drained.touchedIds }).files : 0;
          console.error(`[nexus-drain] ${JSON.stringify({ ...drained, touchedIds: drained.touchedIds.length, captured: drained.captured.length, exported: exp })}`);
        }
        for (const s of drained?.captured ?? []) await finishSession(db, s.sessionId, s.transcriptPath, true);
      } catch (err) {
        console.error('[nexus-drain] error:', err);
      }
    }

  } finally {
    db.close();
  }
}

// Guard so importing this module (e.g. runner.test.ts importing runFeedbackPass)
// never triggers the CLI entrypoint — only running it directly does.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error('[nexus-reflect] error:', err);
    process.exit(1);
  });
}
