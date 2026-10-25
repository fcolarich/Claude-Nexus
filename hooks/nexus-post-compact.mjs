#!/usr/bin/env node
/**
 * nexus-post-compact — SessionStart hook, fires only when source === "compact".
 *
 * Compaction drops detail from the live context. Rather than let the agent
 * guess a session id or project slug to recover it, this hook resolves both
 * from the hook payload and injects ready-to-run Claude Nexus commands.
 *
 * Registered by the claude-nexus plugin (hooks/hooks.json, SessionStart, matcher "compact") — see hooks/README.md.
 */

import { appendFileSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const TELEMETRY_PATH = join(homedir(), '.claude', 'memories', 'nexus-post-compact-telemetry.jsonl');

function logEvent(entry) {
  try {
    mkdirSync(join(homedir(), '.claude', 'memories'), { recursive: true });
    appendFileSync(TELEMETRY_PATH, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch {
    // telemetry is best-effort — never disrupt the session
  }
}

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

  if (payload.source !== 'compact') {
    process.stdout.write('{}');
    process.exit(0);
  }

  const cwd = payload.cwd || process.cwd();
  const sessionId = payload.session_id || '(unknown)';
  // Mirrors Claude Code's own project-slug algorithm: every non-alphanumeric
  // character in cwd becomes a literal dash, no collapsing.
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');

  const context = `<post-compact-recall>
Compaction just dropped detail from this conversation. If you need something that was lost — don't guess or re-derive a session id/project slug, they're already resolved below:
- This project's sessions: nexus_sessions(project: "${slug}")
- Full-text search over captured memories/knowledge: nexus_search(query: "<topic>")
- Targeted topic recall for this project: nexus_context(cwd: "${cwd}", topics: ["<topic1>", "<topic2>"])
Current session_id: ${sessionId}
</post-compact-recall>`;

  logEvent({ event: 'post_compact_context_injected', session_id: sessionId, project_slug: slug, cwd });

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
  }));
} catch {
  // best-effort — never disrupt the session
  process.stdout.write('{}');
}
process.exit(0);
