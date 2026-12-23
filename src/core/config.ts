import { join, dirname } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import type { ClaudeConfig } from './types.js';

// Shared across every local project/session that talks to this machine's one
// llama-swap instance (uber-db reads the same var). Set once as a user env
// var instead of duplicating the port in each repo's defaults. Port 8091, not
// 8080: 8080 collides with wslrelay.exe on this machine (WSL2 port forwarding
// into a stray local-ai.service), which falsely answers 200 to liveness pings
// and masks llama-swap never actually starting.
const LLAMA_SWAP_BASE_URL = process.env['LLAMA_SWAP_BASE_URL'] ?? 'http://127.0.0.1:8091';

export function getClaudeConfig(): ClaudeConfig {
  const claudeDir = join(homedir(), '.claude');
  return {
    claudeDir,
    projectsDir: join(claudeDir, 'projects'),
    agentsDir: join(claudeDir, 'agents'),
    skillsDir: join(claudeDir, 'skills'),
    plansDir: join(claudeDir, 'plans'),
    todosDir: join(claudeDir, 'todos'),
    hooksDir: join(claudeDir, 'hooks'),
  };
}

export interface NexusConfig {
  embedding: {
    provider: string;
    endpoint: string;
    model: string;
    dimensions: number;
    timeout_ms: number;
    /** Prepended to search queries only (never stored documents). mxbai wants "Represent this sentence for searching relevant passages: ". Empty = off. */
    query_prefix: string;
  };
  extraction: {
    provider: string;
    endpoint: string;
    model: string;
    /** Model for memory extraction only; distill, claims and dedup keep `model`. Ignored for openai-compatible. */
    capture_model?: string;
    timeout_ms: number;
    temperature: number;
  };
  recall: {
    max_tokens: number;
    min_confidence: number;
    max_title_items: number;
    min_words: number;        // prompts shorter than this skip prompt-driven recall
    follow_up_context_chars: number; // shorter prompts recall with this much of the previous assistant message; 0 = skip them
    min_similarity: number;   // cosine floor (0-1) a memory must clear to be injected
    prompt_limit: number;
    min_score: number;        // floor on the final prompt-recall score (rerank x confidence x help rate)
    prompt_max_chars: number; // total memory-body characters injected per prompt
    prompt_max_chars_per_memory: number; // longer bodies are trimmed to the query-relevant segments
    records_limit: number;      // project records (ADR/DDR/bug/feature/note) injected per prompt; 0 disables the lane (FEAT-065)
    records_min_score: number;  // rerank-score floor for a record; records need the reranker
    records_max_chars: number;  // longer record bodies are trimmed to the query-relevant segments
    diversity_cosine: number; // skip an injected candidate this cosine-close to an already selected one; 0 disables
    gate: 'off' | 'on';       // deterministic pre-check: skip recall for slash-only, acknowledgement and pasted-blob prompts
    lane_weighting: 'off' | 'on'; // per-query RRF lane weights: identifier queries favour FTS/trigram, prose favours vector
  };
  capture: {
    auto_approve_confidence: number;
    /** Stored confidence of an auto-captured memory. The model's own score only feeds the approve gate; evidence (helped verdicts, repeats) raises this. */
    start_confidence: number;
    dedup_cosine_threshold: number;
    export_dir: string;
    memory_md_max_items: number;
    /** Where route findings are filed for the archivist. A fixed absolute path, never derived from a repo location. */
    inbox_dir: string;
    /** Repos the archivist apply script may write to (the Unity KB repo is always allowed). */
    archivist_repos: string[];
    /** Subset of archivist_repos where files are written but never committed, whatever branch is checked out or dirty. */
    archivist_write_only_repos: string[];
    /** While true the apply script records proposals and changes nothing. */
    archivist_propose_only: boolean;
    /** Rollout switch for the routing extractor; off keeps the legacy prompt and flow. */
    routing: 'off' | 'on';
    /** on: skip the model call for windows that are only transport noise or a shallow exchange (worthinessSkip). */
    worthiness_gate: 'off' | 'on';
  };
  remember: {
    /** Starting confidence of deliberate memories (nexus_remember, /remember, remember_batch) and correction-sourced captures, when no confidence is given. Time decay applies via decay_class. */
    start_confidence: number;
    /** Added to confidence on each helped=1 recall verdict, capped at 1.0. */
    helped_bump: number;
  };
  distill: {
    /** Topic-coherence veto: a merge whose sources fall below this (min pairwise cosine of source vectors) is left unmerged. 0 = off. */
    min_coherence: number;
    /** Chain-compounding guard: a merge is refused when any source body (or, for capture-merge, the merged body) exceeds this many chars. 0 = off. */
    max_body_chars: number;
  };
  consolidate: {
    /** Cross-project promotion: off skips it, propose reports candidate clusters only, apply rescopes and merges them. */
    cross_project_promotion: 'off' | 'propose' | 'apply';
  };
  feedback: {
    /** off: no usefulness judge runs, and past verdicts neither rank recall nor demote or retire memories. */
    judge: 'off' | 'on';
  };
  // Origin-based capture exclusion. A session matching any entry never writes
  // memories. Top-level (not nested under capture) so the shallow per-section
  // merge below picks up new default entries even when the YAML overrides a
  // sibling key.
  exclude: {
    commands: string[];         // slash-command / skill names, with or without leading '/'
    scheduled_tasks: string[];  // <scheduled-task name="..."> values
    cwd_patterns: string[];     // substrings of the session cwd — book vaults, note stores
  };
  reranker: {
    enabled: boolean;
    endpoint: string;
    model: string;          // llama-swap model id; ensureLlamaSwapReady needs it directly
    threshold: number;      // cross-encoder score floor a candidate must clear to be injected
    timeout_ms: number;
    score: 'logit' | 'probability';  // what /rerank returns: bge = logits (sigmoid applied), qwen3 = probabilities
  };
  llamaSwap: {
    executablePath: string;  // used by ensureLlamaSwapReady to auto-start the proxy if absent
    configPath: string;
  };
  daemon: {
    port: number;
    host: string;
    auto_spawn: boolean;
    request_timeout_ms: number;
    startup_timeout_ms: number;
    poll_interval_ms: number;
    busy_timeout_ms: number;
    consolidate_every_hours: number; // 0 disables the scheduled consolidate
    distill_budget_ms: number;       // wall-clock cap per nexus_distill call; must stay well under request_timeout_ms
  };
}

/** Expand a leading ~/ in a path to the user's home directory. */
function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return p;
}

// Defaults — used when extraction_models.yaml is absent or a key is missing.
// These match the values Nexus v1 hardcoded, so behaviour is unchanged without the file.
const DEFAULTS: NexusConfig = {
  embedding: {
    provider: 'llama-swap',
    endpoint: `${LLAMA_SWAP_BASE_URL}/v1/embeddings`,
    model: 'mxbai-embed-large',
    dimensions: 1024,
    timeout_ms: 15000,
    query_prefix: '',
  },
  extraction: {
    provider: 'claude-agent-sdk',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'claude-haiku-5-5',
    timeout_ms: 120000,
    temperature: 0.2,
  },
  recall: {
    max_tokens: 2000,
    min_confidence: 0.35,
    max_title_items: 25,
    min_words: 4,
    follow_up_context_chars: 200,
    min_similarity: 0.55,
    prompt_limit: 3,
    min_score: 0.2,
    prompt_max_chars: 3000,
    prompt_max_chars_per_memory: 1500,
    records_limit: 1,
    records_min_score: 0.3,
    records_max_chars: 1200,
    diversity_cosine: 0,
    gate: 'off',
    lane_weighting: 'off',
  },
  capture: {
    auto_approve_confidence: 0.85,
    start_confidence: 0.6,
    dedup_cosine_threshold: 0.86,
    export_dir: join(homedir(), '.claude', 'memories', 'exports'),
    memory_md_max_items: 200,
    inbox_dir: 'C:\\Fran\\_Inboxes',
    archivist_repos: [],
    archivist_write_only_repos: [],
    archivist_propose_only: true,
    routing: 'on',
    worthiness_gate: 'on',
  },
  remember: {
    start_confidence: 0.9,
    helped_bump: 0.05,
  },
  distill: {
    min_coherence: 0,
    max_body_chars: 2500,
  },
  consolidate: {
    cross_project_promotion: 'propose',
  },
  feedback: {
    judge: 'off',
  },
  exclude: {
    commands: [
      'harvest-knowledge',
      'extract-knowledge',
      'add-book-to-encyclopedia',
      'book-encyclopedia-batch',
    ],
    scheduled_tasks: [
      'nexus-memory-distill',
      'nexus-archivist',
    ],
    cwd_patterns: [
      'bookvault',
      'epub_zettelkasten',
      'automatic encyclopedias',
    ],
  },
  reranker: {
    enabled: true,
    endpoint: `${LLAMA_SWAP_BASE_URL}/upstream/bge-reranker-v2-m3/rerank`,
    model: 'bge-reranker-v2-m3',
    threshold: 0.05,
    timeout_ms: 10000,
    score: 'logit',
  },
  llamaSwap: {
    executablePath: 'C:/Fran/tools/llama-swap/llama-swap.exe',
    configPath: 'C:/Fran/tools/llama-swap/config.yaml',
  },
  daemon: {
    port: 3211, // NOT 3210 — that's web/server.ts's Express port
    host: '127.0.0.1',
    auto_spawn: true,
    request_timeout_ms: 1_800_000, // matches the MCP tool timeout this project already tolerates
    startup_timeout_ms: 10_000,
    poll_interval_ms: 200,
    busy_timeout_ms: 5_000,
    consolidate_every_hours: 24,
    distill_budget_ms: 600_000,
  },
};

let cached: NexusConfig | null = null;

/**
 * Load extraction_models.yaml from the repo root. Cached after first read.
 * Missing file or missing keys fall back to DEFAULTS — never throws.
 */
export function getNexusConfig(): NexusConfig {
  if (cached) return cached;

  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const path = join(repoRoot, 'extraction_models.yaml');

  let loaded: Partial<NexusConfig> = {};
  if (existsSync(path)) {
    try {
      loaded = (parseYaml(readFileSync(path, 'utf-8')) as Partial<NexusConfig>) ?? {};
    } catch (err) {
      console.warn('[config] Failed to parse extraction_models.yaml — using defaults:', (err as Error).message);
    }
  }

  cached = {
    embedding: { ...DEFAULTS.embedding, ...loaded.embedding },
    extraction: { ...DEFAULTS.extraction, ...loaded.extraction },
    recall: { ...DEFAULTS.recall, ...loaded.recall },
    capture: { ...DEFAULTS.capture, ...loaded.capture },
    remember: { ...DEFAULTS.remember, ...loaded.remember },
    distill: { ...DEFAULTS.distill, ...loaded.distill },
    consolidate: { ...DEFAULTS.consolidate, ...loaded.consolidate },
    feedback: { ...DEFAULTS.feedback, ...loaded.feedback },
    exclude: { ...DEFAULTS.exclude, ...loaded.exclude },
    reranker: {
      ...DEFAULTS.reranker,
      // The default endpoint names the default model; a yaml that swaps the
      // model without an endpoint must not keep calling the old one.
      ...(loaded.reranker?.model && !loaded.reranker.endpoint
        ? { endpoint: `${LLAMA_SWAP_BASE_URL}/upstream/${loaded.reranker.model}/rerank` } : {}),
      ...loaded.reranker,
    },
    llamaSwap: { ...DEFAULTS.llamaSwap, ...loaded.llamaSwap },
    daemon: { ...DEFAULTS.daemon, ...loaded.daemon },
  };
  // Env beats yaml beats defaults, so a model bump needs no code or yaml edit.
  // Empty strings are ignored. Read at process start: hooks inherit Claude Code's env, the daemon its spawn env.
  cached.extraction.model = process.env.NEXUS_MODEL?.trim() || cached.extraction.model;
  cached.extraction.capture_model = process.env.NEXUS_CAPTURE_MODEL?.trim() || cached.extraction.capture_model;
  cached.capture.export_dir = expandHome(cached.capture.export_dir);
  cached.capture.inbox_dir = process.env.NEXUS_INBOX_DIR?.trim() || cached.capture.inbox_dir;
  const routing = process.env.NEXUS_ROUTING?.trim().toLowerCase();
  if (routing === 'on' || routing === 'off') cached.capture.routing = routing;
  return cached;
}
