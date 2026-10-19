import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type Database from 'better-sqlite3';
import { getNexusConfig } from '../core/config.js';
import { ensureDaemonReady, type DaemonClient } from '../daemon-client.js';
import { formatSearchResults, formatCrossrefResults, formatPromotionCandidates, formatCaptureStatus, formatRecallLedger } from './format.js';
import { getRecallLedgerStats } from '../core/recall-events.js';
import type { MemoryType, DecayClass } from '../core/types.js';

// ── Daemon proxy / degraded-mode plumbing ───────────────────────────────
//
// mcp/server.ts is a thin stdio proxy: every tool tries the shared daemon
// first (one DB connection, one reranker/LLM path, shared across every
// concurrent Claude Code session) and falls back to today's direct-DB
// behavior on any failure. No module-scope DB open or heavy import here —
// both are deferred until the FIRST degraded-mode call actually needs them,
// so a session that never falls back never pays that cost.

let daemonClientPromise: Promise<DaemonClient | null> | null = null;
function getDaemonClient(): Promise<DaemonClient | null> {
  if (!daemonClientPromise) {
    // NEXUS_DAEMON_AUTOSPAWN=0 is an explicit opt-out (also used by tests
    // that need a genuinely degraded run, not one that transparently
    // self-spawns a fresh daemon and gets the same result a different way).
    const autoSpawn = process.env.NEXUS_DAEMON_AUTOSPAWN !== '0';
    daemonClientPromise = ensureDaemonReady(getNexusConfig(), { autoSpawn });
  }
  return daemonClientPromise;
}

let degradedDb: Database.Database | null = null;
async function getDegradedDb(): Promise<Database.Database> {
  if (!degradedDb) {
    const { openDatabase, initializeSchema } = await import('../core/database.js');
    degradedDb = openDatabase();
    initializeSchema(degradedDb);
  }
  return degradedDb;
}

const server = new McpServer({
  name: 'claude-nexus',
  version: '0.1.0',
});

// ── nexus_search ─────────────────────────────────────────────────────

server.tool(
  'nexus_search',
  'Cross-project full-text search across all Claude knowledge: captured memories AND agents/skills/plans/notes. Returns both stores merged into one markdown response.',
  {
    query:   z.string().describe('Search query (supports FTS5 syntax: AND, OR, NOT, "phrases", prefix*)'),
    project: z.string().optional().describe('Filter by full project slug (e.g. "C--Fran-Monster-Hotel"). Prefer cwd to avoid guessing the slug.'),
    cwd:     z.string().optional().describe('Caller working directory — derives the project slug automatically. Use instead of project when searching within the current project.'),
    type:    z.string().optional().describe('Filter atoms by type: agent, skill, plan, task, project_note, architecture (omit to include all)'),
    scope:   z.string().optional().describe('Filter by scope: global, shared, project'),
    limit:   z.coerce.number().optional().describe('Max results per store (default: 10)'),
  },
  async ({ query, project, cwd, type, scope, limit }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const { atomResults, memResults } = await client.search({ query, project, cwd, type, scope, limit });
        return { content: [{ type: 'text', text: formatSearchResults(atomResults, memResults) }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { hybridSearch, hybridSearchMemories } = await import('../core/search.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const cap = limit ?? 10;
    const [atomResults, memResults] = await Promise.all([
      hybridSearch(db, query, { project: effectiveProject, type, scope, limit: cap }),
      hybridSearchMemories(db, query, { project: effectiveProject, scope, limit: cap }),
    ]);
    return { content: [{ type: 'text', text: formatSearchResults(atomResults, memResults) }] };
  }
);

// ── nexus_context ────────────────────────────────────────────────────

server.tool(
  'nexus_context',
  'Smart fetch: request multiple topics and receive one merged response with all relevant knowledge from both captured memories and knowledge atoms. One tool call, precisely targeted context.',
  {
    topics:  z.array(z.string()).describe('List of topics to fetch (e.g., ["ECS architecture", "coding preferences", "WebGL bridge"])'),
    project: z.string().optional().describe('Scope to a full project slug (e.g. "C--Fran-Monster-Hotel"). Prefer cwd to avoid guessing the slug.'),
    cwd:     z.string().optional().describe('Caller working directory — derives the project slug automatically. Use instead of project when scoping to the current project.'),
  },
  async ({ topics, project, cwd }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.context({ topics, project, cwd });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { fetchContext, fetchMemoryContext } = await import('../core/search.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const memMerged = fetchMemoryContext(db, topics, { project: effectiveProject });
    const atomMerged = fetchContext(db, topics, { project: effectiveProject });
    if (!memMerged && !atomMerged) {
      return { content: [{ type: 'text', text: 'No knowledge found for the given topics.' }] };
    }
    const parts: string[] = [];
    if (memMerged) parts.push(memMerged);
    if (atomMerged) parts.push(atomMerged);
    return { content: [{ type: 'text', text: parts.join('\n\n---\n\n') }] };
  }
);

// ── nexus_recall ─────────────────────────────────────────────────────

server.tool(
  'nexus_recall',
  'Recall the most relevant memories for the current project, budgeted to a token cap. With no query, returns session-start context (preferences, conventions, decisions, handoffs). With a query, restricts to memories matching that topic. Ranked by confidence, recency, and helpfulness; full bodies until the budget is reached, then titles only.',
  {
    project:    z.string().optional().describe('Full project slug. Prefer cwd to avoid guessing the slug.'),
    cwd:        z.string().optional().describe('Caller working directory — derives the project slug automatically.'),
    query:      z.string().optional().describe('Optional topic to focus recall on. Omit for general session-start recall.'),
    max_tokens: z.coerce.number().optional().describe('Token budget for injected memory (default from extraction_models.yaml).'),
  },
  async ({ project, cwd, query, max_tokens }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.recall({ project, cwd, query, maxTokens: max_tokens, withIds: true });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { recallMemories } = await import('../core/recall.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : null);
    const result = recallMemories(db, { project: effectiveProject, query, maxTokens: max_tokens, withIds: true });
    if (result.items.length === 0) {
      return { content: [{ type: 'text', text: 'No memories recalled.' }] };
    }
    return { content: [{ type: 'text', text: result.markdown }] };
  }
);

// ── nexus_shared ─────────────────────────────────────────────────────

server.tool(
  'nexus_shared',
  'Get global/shared knowledge for session start. Returns full content for atoms flagged load_at_init=true, plus a compact titles-only index of all other global/shared atoms. Use nexus_set_init to flag atoms for full loading.',
  {},
  async () => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.shared();
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { getSharedKnowledge } = await import('../core/search.js');
    const merged = getSharedKnowledge(db);
    return { content: [{ type: 'text', text: merged ?? 'No shared knowledge atoms found.' }] };
  }
);

// ── nexus_set_init ───────────────────────────────────────────────────

server.tool(
  'nexus_set_init',
  'Toggle the load_at_init flag on a global or shared atom. When true, nexus_shared returns that atom\'s full content at session start. Use nexus_search to find atom IDs.',
  {
    id: z.string().describe('Atom ID to update'),
    load_at_init: z.boolean().describe('true = load full content at session start; false = titles-only index'),
  },
  async ({ id, load_at_init }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.setInit({ id, loadAtInit: load_at_init });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { readFile, writeFile } = await import('fs/promises');
    const matter = (await import('gray-matter')).default;
    const atom = db.prepare(`SELECT * FROM atoms WHERE id = ?`).get(id) as
      { id: string; title: string; scope: string; source_path: string } | undefined;
    if (!atom) {
      return { content: [{ type: 'text', text: `Error: atom not found with id ${id}` }] };
    }
    if (atom.scope === 'project') {
      return { content: [{ type: 'text', text: `Error: load_at_init only applies to global or shared atoms (this atom is project-scoped)` }] };
    }

    const raw = await readFile(atom.source_path, 'utf-8');
    const parsed = matter(raw);
    parsed.data.load_at_init = load_at_init;
    await writeFile(atom.source_path, matter.stringify(parsed.content, parsed.data), 'utf-8');

    db.prepare(`UPDATE atoms SET load_at_init = ? WHERE id = ?`).run(load_at_init ? 1 : 0, id);

    return { content: [{ type: 'text', text: `"${atom.title}" — load_at_init set to ${load_at_init}` }] };
  }
);

// ── nexus_project ────────────────────────────────────────────────────

server.tool(
  'nexus_project',
  'Get all knowledge atoms for a specific project. Returns project memories, notes, and architecture docs merged into one response.',
  {
    project: z.string().optional().describe('Full project slug (e.g. "C--Fran-RRDestructible"). Prefer cwd to avoid guessing the slug.'),
    cwd:     z.string().optional().describe('Caller working directory — derives the project slug automatically.'),
  },
  async ({ project, cwd }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.project({ project, cwd });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { getProjectContext } = await import('../core/search.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    if (!effectiveProject) {
      return { content: [{ type: 'text', text: 'Error: provide project or cwd.' }] };
    }
    const merged = getProjectContext(db, effectiveProject);
    return { content: [{ type: 'text', text: merged ?? `No atoms found for project: ${effectiveProject}` }] };
  }
);

// ── nexus_sessions ───────────────────────────────────────────────────

server.tool(
  'nexus_sessions',
  'List Claude Code sessions with their status, project, branch, and message counts.',
  {
    project: z.string().optional().describe('Filter by project slug'),
    status: z.string().optional().describe('Filter by status: active, waiting_input, processing, idle, dead'),
  },
  async ({ project, status }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.sessions({ project, status });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { listSessions } = await import('../core/search.js');
    const sessions = listSessions(db, { project, status });
    if (sessions.length === 0) {
      return { content: [{ type: 'text', text: 'No sessions found.' }] };
    }
    const lines = sessions.slice(0, 20).map(s => {
      const branch = s.git_branch ? ` (${s.git_branch})` : '';
      const date = s.last_active ? new Date(s.last_active).toLocaleDateString() : 'unknown';
      const transcriptPath = s.jsonl_path ? s.jsonl_path : '(none)';
      return `- **[${s.status}]** ${s.project}${branch} — ${date}, ${s.message_count} msgs, ${s.subagent_count} subagents\n  transcript_path: ${transcriptPath}${s.summary ? `\n  ${s.summary.slice(0, 120)}` : ''}`;
    });
    return { content: [{ type: 'text', text: `# Sessions (${sessions.length} total)\n\n${lines.join('\n')}` }] };
  }
);

// ── nexus_search_session ─────────────────────────────────────────────

server.tool(
  'nexus_search_session',
  'Search a session\'s content for a plain-text query. Compacted-summary-first with automatic fallback to the full transcript if the compacted summary is absent, missing on disk, or has zero matches. Returns matching lines with context snippets — use to find where something was discussed within a specific session.',
  {
    session_id:  z.string().describe('Session id to search within (see nexus_sessions)'),
    query:       z.string().min(1).describe('Plain-text substring to search for (case-insensitive, no regex)'),
    max_matches: z.coerce.number().min(1).max(50).optional().describe('Max matches to return (default 20)'),
  },
  async ({ session_id, query, max_matches }) => {
    const trimmed = query.trim();
    if (!trimmed) {
      return { content: [{ type: 'text', text: 'Error: query must not be empty.' }] };
    }

    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.searchSession({ sessionId: session_id, query: trimmed, maxMatches: max_matches });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { searchSession } = await import('../core/search.js');
    const result = searchSession(db, session_id, trimmed, { maxMatches: max_matches });
    const text = result.status === 'session-not-found' ? (result.detail ?? `No session found for session_id "${result.sessionId}"`)
      : result.status === 'no-content' ? (result.detail ?? `No content available for session ${result.sessionId}.`)
      : result.status === 'no-matches' ? `No matches for "${result.query}" in session ${result.sessionId}. Searched: ${result.sourcesChecked.length > 0 ? result.sourcesChecked.join(', ') : 'nothing'}.`
      : (() => {
          const lines = result.matches.map(m => `- line ${m.line} (${m.occurrences} occurrence${m.occurrences === 1 ? '' : 's'}): ${m.snippet}`);
          const truncNote = result.truncated ? `\n(truncated — ${result.totalMatches} total matches, showing ${result.matches.length})` : '';
          return `Source: ${result.source} (${result.totalMatches} match${result.totalMatches === 1 ? '' : 'es'})\n\n${lines.join('\n')}${truncNote}`;
        })();
    return { content: [{ type: 'text', text }] };
  }
);

// ── nexus_health ─────────────────────────────────────────────────────

const HEALTH_DETAIL_LIMIT = 50;

server.tool(
  'nexus_health',
  'Show diagnostics: broken references, duplicates, orphan atoms, missing frontmatter. Use to audit knowledge graph health.',
  {
    type: z.string().optional().describe('Filter: broken_reference, missing_frontmatter, duplicate, orphan, stale'),
  },
  async ({ type }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.diagnostics({ type });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { getDiagnostics, getStats } = await import('../core/search.js');
    const diags = getDiagnostics(db, type, HEALTH_DETAIL_LIMIT);
    const stats = getStats(db);
    const totalForType = type ? (stats.diagnosticsByType[type] ?? 0) : stats.totalDiagnostics;
    const omitted = totalForType - diags.length;
    const summary = `# Nexus Health Report

**Atoms:** ${stats.totalAtoms} | **Links:** ${stats.totalLinks} | **Sessions:** ${stats.totalSessions}
**Issues:** ${stats.totalDiagnostics}
${formatCaptureStatus(stats)}

${Object.entries(stats.diagnosticsByType).map(([t, c]) => `- ${t}: ${c}`).join('\n')}

## Details${type ? ` (${type})` : ''} — showing ${diags.length} of ${totalForType}

${diags.map(d => `- **[${d.type}]** ${d.message}${d.details ? `\n  ${d.details}` : ''}`).join('\n')}${omitted > 0 ? `\n- ...and ${omitted} more (pass \`type\` to narrow, or query the diagnostics table directly)` : ''}`;
    return { content: [{ type: 'text', text: summary }] };
  }
);

// ── nexus_remember ───────────────────────────────────────────────────

const ATOM_TYPE_TO_MEMORY_TYPE: Record<string, MemoryType> = {
  memory: 'insight',
  feedback: 'correction',
  reference: 'reference',
  project_note: 'decision',
  architecture: 'decision',
};

const MEMORY_TYPE_DECAY: Record<MemoryType, DecayClass> = {
  preference: 'stable',
  convention: 'stable',
  reference: 'stable',
  decision: 'architecture',
  insight: 'implementation',
  correction: 'api_contract',
  failure: 'api_contract',
  tool_quirk: 'api_contract',
  handoff: 'implementation',
};

server.tool(
  'nexus_remember',
  'Store knowledge in the memories store — writes to the memories table so it is searchable by nexus_search and recallable by nexus_recall.',
  {
    title:       z.string().describe('Short title for the memory'),
    content:     z.string().describe('Body — 1–4 self-contained sentences with the durable lesson and its why'),
    scope:       z.enum(['global', 'shared', 'project']).describe('Scope: global (all projects), shared (related projects), project (current only)'),
    memory_type: z.enum(['preference', 'convention', 'failure', 'correction', 'decision', 'insight', 'tool_quirk', 'reference', 'handoff']).optional()
      .describe('Memory type (knowledge store).'),
    atom_type:   z.enum(['memory', 'feedback', 'reference', 'project_note', 'architecture']).optional()
      .describe('Legacy atom type — use memory_type instead for knowledge.'),
    tags:        z.array(z.string()).optional().describe('Tags for searchability'),
    project:     z.string().optional().describe('Project slug (required for project scope). Prefer cwd.'),
    cwd:         z.string().optional().describe('Caller working directory — derives project slug automatically.'),
    confidence:  z.coerce.number().min(0).max(1).optional().describe('Intrinsic confidence 0–1 (default: 0.85)'),
    load_at_init: z.boolean().optional().default(false).describe('If true, always recalled at session start regardless of decay'),
  },
  async ({ title, content, scope, memory_type, atom_type, tags, project, cwd, confidence, load_at_init }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.remember({
          title, content, scope, memoryType: memory_type, atomType: atom_type, tags, project, cwd, confidence, loadAtInit: load_at_init,
        });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { insertMemory, embedMemory } = await import('../core/memories.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const resolvedMemType: MemoryType =
      memory_type ?? (atom_type ? ATOM_TYPE_TO_MEMORY_TYPE[atom_type] ?? 'insight' : 'insight');

    const { id, inserted } = insertMemory(db, {
      title,
      body: content,
      memory_type: resolvedMemType,
      scope,
      project: effectiveProject ?? null,
      confidence: confidence ?? 0.85,
      decay_class: MEMORY_TYPE_DECAY[resolvedMemType],
      review_status: 'approved',
      source_session_id: null,
      discovered_from: null,
      tags: tags ?? [],
      promotion_target: 'none',
      load_at_init: load_at_init ?? false,
    });

    embedMemory(db, id).catch(() => {});

    const status_msg = inserted ? 'Memory stored' : 'Memory already exists (content-addressed dedup)';
    return { content: [{ type: 'text', text: `${status_msg}: "${title}"\nID: ${id}\nType: ${resolvedMemType} | Scope: ${scope} | Confidence: ${(confidence ?? 0.85) * 100}%` }] };
  }
);

// ── nexus_remember_batch ─────────────────────────────────────────────

server.tool(
  'nexus_remember_batch',
  'Store MANY memories in ONE call — batch equivalent of nexus_remember for bulk pointer emission (e.g. a set of recipe/best-practice pointers). Each item may set its own fields; top-level fields act as defaults when an item omits them (effective = item ?? default ?? builtin). Best-effort: a failed item is reported, not fatal — the on-disk doc file is authoritative.',
  {
    memories: z.array(z.object({
      title:        z.string().describe('Short title for the memory'),
      content:      z.string().describe('Body — 1–4 self-contained sentences with the durable lesson and its why'),
      scope:        z.enum(['global', 'shared', 'project']).optional().describe('Overrides the top-level scope default for this item'),
      memory_type:  z.enum(['preference', 'convention', 'failure', 'correction', 'decision', 'insight', 'tool_quirk', 'reference', 'handoff']).optional().describe('Overrides the top-level memory_type default'),
      tags:         z.array(z.string()).optional().describe('Tags — overrides the top-level tags default'),
      confidence:   z.coerce.number().min(0).max(1).optional().describe('Intrinsic confidence 0–1 — overrides the top-level default'),
      load_at_init: z.boolean().optional().describe('Overrides the top-level load_at_init default'),
      project:      z.string().optional().describe('Project slug — overrides the top-level/cwd-derived project for this item'),
    })).min(1).max(50).describe('1–50 memories to write in one transaction'),
    scope:        z.enum(['global', 'shared', 'project']).optional().describe('Default scope for all items (default: project)'),
    memory_type:  z.enum(['preference', 'convention', 'failure', 'correction', 'decision', 'insight', 'tool_quirk', 'reference', 'handoff']).optional().describe('Default memory_type for all items (default: insight)'),
    tags:         z.array(z.string()).optional().describe('Default tags for all items'),
    confidence:   z.coerce.number().min(0).max(1).optional().describe('Default confidence for all items (default: 0.85)'),
    load_at_init: z.boolean().optional().describe('Default load_at_init for all items (default: false)'),
    project:      z.string().optional().describe('Default project slug (prefer cwd)'),
    cwd:          z.string().optional().describe('Caller working directory — derives the default project slug automatically'),
  },
  async ({ memories, scope, memory_type, tags, confidence, load_at_init, project, cwd }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.rememberBatch({
          memories: memories.map(m => ({
            title: m.title, content: m.content, scope: m.scope, memoryType: m.memory_type,
            tags: m.tags, confidence: m.confidence, loadAtInit: m.load_at_init, project: m.project,
          })),
          scope, memoryType: memory_type, tags, confidence, loadAtInit: load_at_init, project, cwd,
        });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { rememberBatch } = await import('../core/memories.js');
    const defaultProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);

    const items = memories.map((m) => {
      const resolvedMemType: MemoryType = m.memory_type ?? memory_type ?? 'insight';
      const effProject = m.project ?? defaultProject ?? null;
      return {
        title: m.title,
        body: m.content,
        memory_type: resolvedMemType,
        scope: (m.scope ?? scope ?? 'project'),
        project: effProject,
        confidence: m.confidence ?? confidence ?? 0.85,
        decay_class: MEMORY_TYPE_DECAY[resolvedMemType],
        review_status: 'approved' as const,
        source_session_id: null,
        discovered_from: null,
        tags: m.tags ?? tags ?? [],
        promotion_target: 'none' as const,
        load_at_init: m.load_at_init ?? load_at_init ?? false,
      };
    });

    const { results } = await rememberBatch(db, items);
    const written = results.filter(r => r.status === 'written').length;
    const duplicates = results.filter(r => r.status === 'duplicate').length;
    const errors = results.filter(r => r.status === 'error').length;
    const lines = results.map((r) => {
      const label = memories[r.index].title;
      if (r.status === 'error') return `  [${r.index}] ERROR: ${label} — ${r.reason}`;
      return `  [${r.index}] ${r.status}: ${label} (${r.id})`;
    });
    return { content: [{ type: 'text', text: `Batch: ${written} written, ${duplicates} duplicates, ${errors} errors\n${lines.join('\n')}` }] };
  }
);

// ── nexus_stats ──────────────────────────────────────────────────────

server.tool(
  'nexus_stats',
  'Get database statistics: atom counts by type/scope/project, link counts, session counts.',
  {},
  async () => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.stats();
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { getStats } = await import('../core/search.js');
    const stats = getStats(db);
    const reviewSummary = Object.entries(stats.memoriesByReview).map(([s, c]) => `${s}(${c})`).join(', ') || 'none';
    const text = `# Nexus Stats

**Total Atoms:** ${stats.totalAtoms} (${stats.embeddedAtoms} embedded)
**By Type:** ${Object.entries(stats.atomsByType).map(([t, c]) => `${t}(${c})`).join(', ')}
**By Scope:** ${Object.entries(stats.atomsByScope).map(([s, c]) => `${s}(${c})`).join(', ')}
**By Project:** ${Object.entries(stats.atomsByProject).map(([p, c]) => `${p}(${c})`).join(', ')}
**Memories:** ${stats.totalMemories} (${stats.embeddedMemories} embedded) — review: ${reviewSummary}
**Links:** ${stats.totalLinks}
**Sessions:** ${stats.totalSessions}
**Diagnostics:** ${stats.totalDiagnostics}
**Session searches:** ${stats.totalSessionSearches} total (compacted: ${stats.sessionSearchesBySource.compacted}, full: ${stats.sessionSearchesBySource.full}, none: ${stats.sessionSearchesBySource.none})
${formatRecallLedger(getRecallLedgerStats(db))}`;
    return { content: [{ type: 'text', text }] };
  }
);

// ── nexus_verify ─────────────────────────────────────────────────────

server.tool(
  'nexus_verify',
  'Reconfirm a memory is still accurate. Resets its decay clock and nudges confidence up — use after checking a decayed or stale memory still holds.',
  {
    id: z.string().describe('Memory id (from the dashboard or nexus_health diagnostics)'),
  },
  async ({ id }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.verify({ id });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { verifyMemory } = await import('../core/memories.js');
    const ok = verifyMemory(db, id);
    return { content: [{ type: 'text', text: ok ? `Memory ${id} reverified — decay clock reset.` : `Error: memory not found: ${id}` }] };
  }
);

// ── nexus_feedback ───────────────────────────────────────────────────

server.tool(
  'nexus_feedback',
  'Record whether a recalled memory was actually useful. Feeds the help-rate term in recall ranking so memories that help surface more often.',
  {
    id:     z.string().describe('Memory id'),
    helped: z.boolean().describe('true if the memory was useful this session, false if not'),
  },
  async ({ id, helped }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.feedback({ id, helped });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { recordFeedback } = await import('../core/memories.js');
    const ok = recordFeedback(db, id, helped);
    return { content: [{ type: 'text', text: ok ? `Feedback recorded for ${id} (helped=${helped}).` : `Error: memory not found: ${id}` }] };
  }
);

// ── nexus_consolidate ────────────────────────────────────────────────

server.tool(
  'nexus_consolidate',
  'Run a memory cleanup sweep: backfill missing embeddings, prune rejected memories, merge near-duplicates, govern confidence by help-rate trend, and surface candidate contradictions. Safe — decayed memories are never deleted, only superseded duplicates and rejected memories.',
  {},
  async () => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const { text } = await client.consolidate();
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { consolidateMemories } = await import('../core/consolidate.js');
    const { confirmMemoryDuplicate } = await import('../core/memory-dedup-confirm.js');
    const { callModel } = await import('../core/llm.js');
    const r = await consolidateMemories(db, undefined, undefined, (db, a, b) => confirmMemoryDuplicate(db, a, b, callModel));
    return {
      content: [{
        type: 'text',
        text: `Consolidation complete: ${r.embedded} embedded, ${r.merged} merged, ${r.pruned} pruned, ${r.demoted} demoted, ${r.reinforced} reinforced, ${r.retired} retired (never helped), ${r.deadRefs} demoted (dead file refs), ${r.contradictionPairsChecked} contradiction pair(s) checked (${r.contradictionsFlagged} flagged, ${r.contradictionsSuperseded} superseded).`,
      }],
    };
  }
);

// ── nexus_distill ────────────────────────────────────────────────────

server.tool(
  'nexus_distill',
  'Deep cleanup of existing memories: clusters related memories and rewrites each cluster into one tighter, non-redundant memory; tightens verbose ones. Use to clean up legacy or hand-written memories. Heavier than nexus_consolidate — it makes LLM rewrite calls. Bounded and scopable — processes a capped candidate pool for a project, the global bucket, or everything, with an optional dry run. Runs advance a persistent cursor, so re-invoking sweeps the NEXT chunk; loop until eligibleRemaining is 0. A run finding 0 clusters is normal mid-sweep and is NOT a stop signal.',
  {
    project: z.string().optional().describe('Project slug to scope to. Prefer cwd to avoid guessing the slug. Literal "global" targets the global bucket.'),
    cwd:     z.string().optional().describe('Caller working directory — derives the project slug automatically.'),
    limit:   z.coerce.number().optional().describe('Max candidate memories to process this run (default 200, capped at 500)'),
    dry_run: z.boolean().optional().describe('Report eligible-memory counts without running any LLM/embedding calls'),
    since:   z.string().optional().describe('Timestamp cutoff ("YYYY-MM-DD HH:MM:SS" UTC). Re-opens memories already distilled before it — use to start a fresh sweep over a scope already swept once. Omit to only examine never-distilled memories.'),
  },
  async ({ project, cwd, limit, dry_run, since }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const { text } = await client.distill({ project, cwd, limit, dryRun: dry_run, since });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { distillMemories } = await import('../core/distill.js');
    const { confirmMemoryDuplicate } = await import('../core/memory-dedup-confirm.js');
    const { callModel } = await import('../core/llm.js');
    const r = await distillMemories(
      db, { project, cwd, limit, dryRun: dry_run, since }, undefined, callModel,
      (db, a, b) => confirmMemoryDuplicate(db, a, b, callModel)
    );
    const remainingNote = r.eligibleRemaining > 0
      ? ` ${r.eligibleRemaining} memories under this scope have not been examined yet — re-invoke to continue (even if this run found 0 clusters).`
      : ' Sweep complete for this scope — nothing left un-examined.';
    const text = r.dryRun
      ? `Dry run: ${r.processed} memor${r.processed === 1 ? 'y' : 'ies'} would be processed under scope '${r.scope}'.${remainingNote}`
      : `Distill complete: ${r.clusters} cluster(s) → ${r.created} consolidated memories (${r.merged} folded in), ${r.rejected} rejected by the coverage gate (sources left intact), ${r.sanitized} tightened, ${r.embedded} embedded. Scope: ${r.scope}, processed ${r.processed}.${remainingNote}`;
    return { content: [{ type: 'text', text }] };
  }
);

// ── nexus_backfill ───────────────────────────────────────────────────
//
// Always inline — NOT daemon-routed. backfillSessions() calls reflect() in a
// loop, which drives reflector.ts's blocking spawnSync-based VCC compaction
// (10-25s per call). Routing this through the daemon would pin its single
// event loop for the same reason nexus_reindex and capture/runner.js stay
// out of the daemon (see design review — this bug was independently
// reintroduced and reverted three times before landing here).

server.tool(
  'nexus_backfill',
  'Retroactively extract memories from past sessions that predate the capture hooks. Bounded — processes recent un-analyzed sessions for a project. For a full backfill across all history, use the `nexus backfill` CLI command.',
  {
    project: z.string().optional().describe('Project slug. Prefer cwd to avoid guessing the slug.'),
    cwd:     z.string().optional().describe('Working directory — derives the project slug automatically.'),
    limit:   z.coerce.number().optional().describe('Max sessions to process (capped at 30)'),
    dry_run: z.boolean().optional().describe('Report how many sessions would be processed, run nothing'),
  },
  async ({ project, cwd, limit, dry_run }) => {
    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { backfillSessions } = await import('../capture/backfill.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const r = await backfillSessions(db, {
      project: effectiveProject,
      limit: Math.min(limit ?? 10, 30),
      dryRun: dry_run,
    });
    const text = r.dryRun
      ? `${r.selected} session(s) would be backfilled.`
      : `Backfill: ${r.processed}/${r.selected} sessions processed — ${r.inserted} memories created, ${r.merged} merged, ${r.skippedNoSignal} had nothing durable.`;
    return { content: [{ type: 'text', text }] };
  }
);

// ── nexus_reindex ───────────────────────────────────────────────────
//
// Always inline — NOT daemon-routed. runFullIndex is five synchronous
// db.transaction blocks that block the event loop for tens of seconds on a
// large DB (see the comment this file used to carry before the daemon
// split). Routing it through the daemon would stall every session's tool
// calls for the sweep's duration.

server.tool(
  'nexus_reindex',
  'Force a full re-index of all Claude knowledge files. Call after saving new memory files via the Write tool, or if search results seem stale.',
  {},
  async () => {
    const db = await getDegradedDb();
    const { runFullIndex } = await import('../indexer/indexer.js');
    const stats = await runFullIndex(db);
    return {
      content: [{
        type: 'text',
        text: `Re-index complete: ${stats.atomsCreated} created, ${stats.atomsUpdated} updated, ${stats.atomsUnchanged} unchanged, ${stats.linksCreated} links, ${stats.sessionsIndexed} sessions.`,
      }],
    };
  }
);

// ── nexus_crossref ───────────────────────────────────────────────────

server.tool(
  'nexus_crossref',
  'Hybrid cross-reference search: merges dense (vector) and sparse (BM25) retrieval via RRF. Annotates each result with its link_type from atom_links when available. Use to discover semantically related atoms you didn\'t know to search for directly.',
  {
    query:   z.string().describe('Search query'),
    project: z.string().optional().describe('Filter by project slug'),
    cwd:     z.string().optional().describe('Caller working directory — derives project slug automatically'),
    limit:   z.coerce.number().optional().describe('Max results to return (default 10)'),
  },
  async ({ query, project, cwd, limit }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const { entries } = await client.crossref({ query, project, cwd, limit });
        return { content: [{ type: 'text', text: formatCrossrefResults(entries) }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { crossref } = await import('../core/crossref.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const entries = await crossref(db, query, { project: effectiveProject, limit });
    return { content: [{ type: 'text', text: formatCrossrefResults(entries) }] };
  }
);

// ── nexus_promotions ─────────────────────────────────────────────────

server.tool(
  'nexus_promotions',
  'List memories flagged as promotion candidates (promotion_target != none, not yet promoted, not rejected, not superseded) that have proven useful: recalled 3+ times or judged helpful at least once. Grouped by target type. Read-only — never writes.',
  {
    project: z.string().optional().describe('Filter by project slug'),
    cwd:     z.string().optional().describe('Caller working directory — derives project slug automatically. Use instead of project.'),
    target:  z.enum(['adr', 'ddr', 'best_practice', 'recipe', 'note']).optional().describe('Filter by promotion target type'),
  },
  async ({ project, cwd, target }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const { rows } = await client.promotions({ project, cwd, target });
        return { content: [{ type: 'text', text: formatPromotionCandidates(rows) }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { resolveProjectFromCwd } = await import('../core/project-root.js');
    const { getPromotionCandidates } = await import('../core/promotions.js');
    const effectiveProject = project ?? (cwd ? resolveProjectFromCwd(db, cwd) : undefined);
    const rows = getPromotionCandidates(db, { project: effectiveProject, target });
    return { content: [{ type: 'text', text: formatPromotionCandidates(rows) }] };
  }
);

// ── nexus_mark_promoted ──────────────────────────────────────────────

server.tool(
  'nexus_mark_promoted',
  'Mark a memory as promoted to an external artifact (ADR, DDR, best-practice doc, etc.). Rewrites the body to a thin pointer (first sentence → artifact_ref) and re-embeds. review_status is never touched.',
  {
    id:           z.string().describe('Memory id to promote'),
    artifact_ref: z.string().describe('Reference to the promoted artifact (e.g. "ADR-013", "ddr-005-promotion-classification.md")'),
  },
  async ({ id, artifact_ref }) => {
    const client = await getDaemonClient();
    if (client) {
      try {
        const text = await client.markPromoted({ id, artifactRef: artifact_ref });
        return { content: [{ type: 'text', text }] };
      } catch { /* fall through to degraded */ }
    }

    const db = await getDegradedDb();
    const { getMemory, embedMemory } = await import('../core/memories.js');
    const { extractIdentifiers, unionIdentifiers } = await import('../core/identifiers.js');
    const memory = getMemory(db, id);
    if (!memory) {
      return { content: [{ type: 'text', text: `Error: memory not found with id ${id}` }] };
    }
    const firstSentence = memory.body.split(/(?<=[.!?])\s/)[0].trim();
    const newBody = firstSentence && !firstSentence.includes(artifact_ref)
      ? `${firstSentence} → ${artifact_ref}`
      : firstSentence;
    const newIdentifiers = unionIdentifiers(memory.identifiers, extractIdentifiers(newBody));

    db.prepare(
      `UPDATE memories SET body = ?, promoted_to = ?, identifiers = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(newBody, artifact_ref, JSON.stringify(newIdentifiers), id);

    embedMemory(db, id).catch(() => {});

    return { content: [{ type: 'text', text: `"${memory.title}" marked promoted → ${artifact_ref}` }] };
  }
);

// ── Start server ─────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('MCP server error:', err);
  process.exit(1);
});
