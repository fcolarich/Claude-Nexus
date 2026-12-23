/**
 * Shared LLM client for the capture + distill pipelines.
 *
 * Provider-aware, driven by `extraction` in extraction_models.yaml:
 *   claude-agent-sdk  — Haiku via the local `claude` CLI (OAuth, no API key)
 *   openai-compatible — a local llama.cpp / Ollama /v1 chat endpoint
 *
 * Returns '' on any failure (logged, non-throwing) so callers degrade gracefully.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { getNexusConfig } from './config.js';

/**
 * Parse a model response that is supposed to be JSON but may be wrapped in a
 * markdown fence or surrounded by prose. Returns null if nothing parses.
 *
 * Every caller that asks a model for "strict JSON only" needs this: Haiku
 * fences its output often enough that a bare JSON.parse silently discards
 * real results (the feedback judge recorded zero verdicts for its entire
 * lifetime because of exactly that).
 */
export function parseJsonLoose(raw: string): unknown {
  const text = (raw ?? '').trim();
  if (!text) return null;
  // Models write Windows paths with bare backslashes (C:\Fran); one illegal
  // escape rejects the whole response, so retry with those escaped.
  return parseJsonText(text) ?? parseJsonText(text.replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\'));
}

function parseJsonText(text: string): unknown {
  try { return JSON.parse(text); } catch { /* fall through to extraction */ }

  // Every fence, not just the first: a model that role-plays the transcript
  // writes code blocks before the one holding its answer.
  for (const fenced of text.matchAll(/```[\w-]*\s*([\s\S]*?)```/g)) {
    try { return JSON.parse(fenced[1].trim()); } catch { /* try the next fence */ }
  }

  const span = text.match(/[[{][\s\S]*[\]}]/);
  if (span) {
    try { return JSON.parse(span[0]); } catch { /* give up */ }
  }
  return null;
}

/**
 * Options that run the auto-updated installed CLI instead of the SDK's bundled one.
 * Model aliases (sonnet, opus, haiku) resolve inside the CLI, so an old bundled CLI
 * silently maps them to an older model. Falls back to the bundled CLI when not installed.
 */
export function installedCli(): { pathToClaudeCodeExecutable?: string } {
  const exe = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return existsSync(exe) ? { pathToClaudeCodeExecutable: exe } : {};
}

/**
 * Subprocess environment for a model call. settingSources: [] does not stop the CLI from adding
 * the cwd project's auto-memory MEMORY.md to the context; capture then stored that index as memories.
 * The SDK replaces the environment with `env`, so process.env is spread in.
 */
export function modelCallEnv(): NodeJS.ProcessEnv {
  return { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
}

async function callAgentSdk(system: string, user: string, model: string, timeoutMs: number): Promise<string> {
  const ac = new AbortController();

  const drain = async (): Promise<string> => {
    let result = '';
    for await (const message of query({
      prompt: user,
      options: {
        ...installedCli(),
        env: modelCallEnv(),
        model,
        systemPrompt: system,
        // tools, not allowedTools: allowedTools only pre-approves, so the
        // built-ins stayed on offer and a tool call ended turn 1 as
        // "Reached maximum number of turns (1)".
        tools: [],
        // tools: [] leaves the account's claude.ai connectors on offer; a
        // model role-playing a transcript called one and hit max turns.
        strictMcpConfig: true,
        // The CLI turns extended thinking on for Haiku by default: ~85% of
        // output tokens were thinking, calls ran 6-8x slower and big chunks
        // hit the timeout. An A/B on real windows showed no quality loss.
        thinking: { type: 'disabled' },
        maxTurns: 1,
        settingSources: [],
        abortController: ac,
      },
    })) {
      if (message.type === 'result' && message.subtype === 'success') {
        result = message.result;
      }
    }
    return result;
  };

  // The abortController alone does not bound this call. When the underlying
  // `claude` CLI wedges, the async iterator simply stops yielding — it never
  // rejects — so ac.abort() fires into a void and `for await` waits forever. A
  // 2026-08-02 distill sweep sat on one such call for 1800s against this very
  // 120s budget. Racing a hard timer guarantees a return on schedule; callModel
  // then degrades to ''. The abort is still issued first so an SDK that is merely
  // slow, rather than wedged, gets the chance to tear its subprocess down.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(new Error(`agent-sdk call exceeded ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const drained = drain();
  drained.catch(() => {});  // race may settle via expiry; swallow the orphaned rejection

  try {
    return await Promise.race([drained, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenAICompatible(
  system: string, user: string, endpoint: string, model: string, temperature: number, timeoutMs: number
): Promise<string> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature,
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`model endpoint HTTP ${res.status}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data?.choices?.[0]?.message?.content ?? '';
}

/**
 * Call the configured extraction model, throwing on failure.
 *
 * Callers that advance persistent state on the result MUST use this, not
 * callModel: a swallowed failure is indistinguishable from "the model found
 * nothing", and treating one as the other silently discards input (the
 * 2026-09 capture outage — expired CLI login, cursor advanced anyway).
 */
export async function callModelStrict(systemPrompt: string, userPrompt: string, modelOverride?: string): Promise<string> {
  const cfg = getNexusConfig().extraction;
  const model = cfg.provider === 'openai-compatible' ? cfg.model : modelOverride ?? cfg.model;
  try {
    if (cfg.provider === 'openai-compatible') {
      return await callOpenAICompatible(systemPrompt, userPrompt, cfg.endpoint, model, cfg.temperature, cfg.timeout_ms);
    }
    return await callAgentSdk(systemPrompt, userPrompt, model, cfg.timeout_ms);
  } catch (err) {
    throw new Error(`[llm] call failed (${cfg.provider}/${model}): ${(err as Error).message}`);
  }
}

/** A specific Agent SDK model, bypassing the extraction config: eval tooling labels with a stronger model. */
export async function callModelAs(model: string, systemPrompt: string, userPrompt: string, timeoutMs = 300_000): Promise<string> {
  return callAgentSdk(systemPrompt, userPrompt, model, timeoutMs);
}

/** Non-throwing variant — returns '' on failure, for callers that discard nothing. */
export async function callModel(systemPrompt: string, userPrompt: string): Promise<string> {
  try {
    return await callModelStrict(systemPrompt, userPrompt);
  } catch (err) {
    console.warn((err as Error).message);
    return '';
  }
}
