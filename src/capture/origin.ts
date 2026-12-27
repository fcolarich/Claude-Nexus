/**
 * Origin classifier — decides whether a session may write memories at all.
 *
 * Capture noise has three sources. Two are about WHO is running: book/article
 * processing (prose insights that belong in the Knowledge bases, not Nexus) and
 * distill-audit runs (the system generating memories about auditing its own
 * memories, a self-feeding loop). This module owns those. The third — file
 * content read during ordinary work — is a WHAT question, handled by the
 * tool-result scrubber in transcript.ts.
 *
 * Consumed by reflect() for live capture and by scripts/purge-origin.mjs for the
 * retroactive pass, so historical and going-forward rules cannot drift apart.
 */

import { existsSync } from 'fs';
import * as path from 'path';
import * as os from 'os';
import { transcriptLines } from './transcript.js';

export interface OriginVerdict {
  excluded: boolean;
  reason: string | null;
}

export interface ExcludeConfig {
  commands: string[];
  scheduled_tasks: string[];
  /** Case-insensitive substrings of the session cwd. */
  cwd_patterns?: string[];
}

const NOT_EXCLUDED: OriginVerdict = { excluded: false, reason: null };

/**
 * Origin markers live in the opening turns, but "opening" must be counted in
 * LINES, not bytes: Claude Code injects CLAUDE.md, recalled memories and system
 * reminders into the first turns, which can run to tens of KB before the marker
 * appears. A byte window silently fails open on exactly the sessions this
 * classifier exists to catch. The byte cap is only a backstop against a
 * pathological single line.
 */
const SCAN_LINES = 80;
const SCAN_CHARS_MAX = 2_000_000;

// Transcript lines are JSON-encoded, so a marker written as name="x" is stored
// as name=\"x\". Tolerate the optional backslash on both sides of the value.
const SCHEDULED_TASK_RE = /<scheduled-task\s+name=\\?"([^"\\]+)/g;
const COMMAND_NAME_RE = /<command-name>\\?\/?([a-z0-9:_-]+)<\/command-name>/gi;

const normalize = (s: string) => s.replace(/^\//, '').toLowerCase();

/** Commands arrive plugin-namespaced (`plugin:command`); the denylist may hold
 *  either form, so compare on the trailing segment. */
const bareName = (s: string) => normalize(s).split(':').pop() ?? '';

/**
 * Pure, no I/O. Separated from classifyOrigin's os.homedir() call site so the
 * fallible part (homedir resolution) can be try/caught independently and this
 * comparison logic stays directly unit-testable.
 */
function isNonProjectCwd(cwd: string, homedir: string): boolean {
  const normalized = path.resolve(cwd);
  if (normalized === path.parse(normalized).root) return true;

  const stripTrailingSep = (s: string) => s.replace(/[\\/]+$/, '');
  let a = stripTrailingSep(normalized);
  let b = stripTrailingSep(path.resolve(homedir));
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  return a === b;
}

/** Reason when text carries a denylisted scheduled-task or command marker, else null. */
export function excludedMarker(text: string, cfg: ExcludeConfig): string | null {
  const tasks = (cfg.scheduled_tasks ?? []).map(normalize);
  for (const m of text.matchAll(SCHEDULED_TASK_RE)) {
    if (tasks.includes(normalize(m[1]))) return `scheduled-task:${m[1]}`;
  }

  // Match on the bare name, but report the full marker as observed, so the
  // reason still says which namespaced command actually triggered it.
  const commands = (cfg.commands ?? []).map(bareName);
  for (const m of text.matchAll(COMMAND_NAME_RE)) {
    const observed = normalize(m[1]);
    if (commands.includes(bareName(observed))) return `command:/${observed}`;
  }
  return null;
}

export function classifyOrigin(
  transcriptPath: string,
  cwd: string,
  cfg: ExcludeConfig,
  env: NodeJS.ProcessEnv = process.env,
): OriginVerdict {
  // Explicit opt-out wins and needs no transcript, so a wrapper script can
  // silence capture for anything (CI, manual bulk runs) without config edits.
  const optOut = env.NEXUS_NO_CAPTURE;
  if (optOut && optOut !== '0' && optOut.toLowerCase() !== 'false') {
    return { excluded: true, reason: 'NEXUS_NO_CAPTURE' };
  }

  // Where the session runs is as good a signal as which command started it,
  // and it needs no transcript. Book work reached Nexus through the Skill
  // tool and through plain sessions in the vault, neither of which writes a
  // <command-name> marker the denylist could match.
  const cwdLower = (cwd ?? '').toLowerCase();
  for (const pattern of cfg.cwd_patterns ?? []) {
    if (pattern && cwdLower.includes(pattern.toLowerCase())) {
      return { excluded: true, reason: `cwd:${pattern}` };
    }
  }

  let head: string;
  try {
    if (!existsSync(transcriptPath)) return NOT_EXCLUDED;
    const lines: string[] = [];
    for (const line of transcriptLines(transcriptPath)) {
      if (lines.push(line) >= SCAN_LINES) break;
    }
    head = lines.join('\n').slice(0, SCAN_CHARS_MAX);
  } catch {
    // Fail OPEN. A classifier that cannot read the transcript must never be
    // the reason a real memory is silently lost.
    return NOT_EXCLUDED;
  }

  const marker = excludedMarker(head, cfg);
  if (marker) return { excluded: true, reason: marker };

  let homedir: string;
  try {
    homedir = os.homedir();
  } catch {
    // Fail OPEN, matching the transcript-read precedent above: this new check
    // must never be the reason a real memory is silently lost.
    return NOT_EXCLUDED;
  }
  if (isNonProjectCwd(cwd, homedir)) {
    return { excluded: true, reason: `non-project-cwd:${cwd}` };
  }

  return NOT_EXCLUDED;
}
