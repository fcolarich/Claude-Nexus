#!/usr/bin/env node
/**
 * nexus-capture — Claude Code Stop / PreCompact / SessionEnd hook.
 *
 * Reads the hook payload from stdin, then spawns the Reflector runner as a
 * fully detached background process and exits immediately. It NEVER blocks the
 * session: any failure is swallowed and the hook still exits 0.
 *
 * Register in ~/.claude/settings.json — see hooks/README.md.
 */

import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync, mkdirSync, openSync, closeSync } from 'fs';
import { homedir } from 'os';

async function readStdin() {
  let input = '';
  process.stdin.setEncoding('utf-8');
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

try {
  const raw = await readStdin();
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch { /* malformed — exit clean */ }

  const sessionId = payload.session_id;
  const transcriptPath = payload.transcript_path;
  const cwd = payload.cwd || process.cwd();

  const here = dirname(fileURLToPath(import.meta.url));
  const runner = join(here, '..', 'dist', 'capture', 'runner.js');

  // Project opt-out: a `.nexus-ignore` marker in the session cwd suppresses
  // capture entirely — the reflector is never spawned, so no LLM call / tokens.
  const optedOut = existsSync(join(cwd, '.nexus-ignore'));

  if (sessionId && transcriptPath && existsSync(runner) && !optedOut) {
    // Runner output goes to a log file, not /dev/null. stdio:'ignore' is how
    // the 2026-09 capture outage stayed invisible for two weeks: every
    // "Not logged in" warning was written straight into the void.
    const logDir = join(homedir(), '.claude', 'memories');
    let stdio = 'ignore';
    let logFd;
    try {
      mkdirSync(logDir, { recursive: true });
      logFd = openSync(join(logDir, 'capture.log'), 'a');
      stdio = ['ignore', logFd, logFd];
    } catch { /* unwritable log — fall back to ignore rather than lose capture */ }

    try {
      // The event name decides whether the runner may defer a small window.
      const child = spawn(process.execPath, [runner, sessionId, transcriptPath, cwd, payload.hook_event_name ?? ''], {
        detached: true,
        stdio,
      });
      child.unref();
    } finally {
      if (logFd !== undefined) closeSync(logFd);
    }
  }
} catch {
  // Capture is best-effort — never disrupt the session.
}

process.exit(0);
