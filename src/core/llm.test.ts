import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hoisted so the vi.mock factories below can close over them — vi.mock is lifted
// above the imports, which would otherwise read these before initialization.
const h = vi.hoisted(() => ({
  cfg: {
    provider: 'claude-agent-sdk',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'test-model',
    timeout_ms: 150,
    temperature: 0.2,
  },
  query: vi.fn(),
}));

vi.mock('./config.js', () => ({ getNexusConfig: () => ({ extraction: h.cfg }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: h.query }));

import { callModel } from './llm.js';

/** An SDK stream that yields nothing and never settles — the wedged `claude` CLI. */
const hangForever = () => ({
  async *[Symbol.asyncIterator]() {
    await new Promise(() => {});
  },
});

const yieldResult = (text: string) => ({
  async *[Symbol.asyncIterator]() {
    yield { type: 'result', subtype: 'success', result: text };
  },
});

describe('callModel — agent-sdk provider', () => {
  beforeEach(() => {
    h.query.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('returns the result text on a normal response', async () => {
    h.query.mockReturnValue(yieldResult('merged body'));
    expect(await callModel('sys', 'user')).toBe('merged body');
  });

  // The 2026-08-02 regression: abortController fired at 120s and the call still
  // ran 1800s, because aborting a stream that never yields does not end the
  // `for await`. Without the hard timer this test hangs until vitest kills it.
  it('gives up on schedule when the SDK stream never settles', async () => {
    h.query.mockReturnValue(hangForever());

    const t0 = Date.now();
    const out = await callModel('sys', 'user');
    const elapsed = Date.now() - t0;

    expect(out).toBe('');                  // degrades, never throws at the caller
    expect(elapsed).toBeLessThan(2000);    // budget is 150ms; generous for slow CI
  });

  // allowedTools only pre-approves tools; it does not hide them. With the
  // built-ins still offered, Haiku sometimes answered with a tool call, which
  // ends turn 1 and fails the call with "Reached maximum number of turns (1)".
  it('offers the model no tools at all', async () => {
    h.query.mockReturnValue(yieldResult('ok'));
    await callModel('sys', 'user');

    const opts = h.query.mock.calls[0][0].options as { tools?: unknown };
    expect(opts.tools).toEqual([]);
  });

  // tools: [] only drops the built-ins. The account's claude.ai connectors
  // (Claude Docs, Gmail, ...) stayed on offer, and Haiku role-playing a
  // transcript called one, failing the call on max turns.
  it('offers the model no MCP servers either', async () => {
    h.query.mockReturnValue(yieldResult('ok'));
    await callModel('sys', 'user');

    const opts = h.query.mock.calls[0][0].options as { strictMcpConfig?: boolean; mcpServers?: unknown };
    expect(opts.strictMcpConfig).toBe(true);
    expect(opts.mcpServers ?? {}).toEqual({});
  });

  // The CLI adds the project's MEMORY.md to every call otherwise, and capture stored it as memories.
  it('turns auto-memory off and keeps the inherited environment', async () => {
    h.query.mockReturnValue(yieldResult('ok'));
    await callModel('sys', 'user');

    const opts = h.query.mock.calls[0][0].options as { env?: NodeJS.ProcessEnv };
    expect(opts.env).toEqual({ ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  });

  it('disables extended thinking', async () => {
    h.query.mockReturnValue(yieldResult('ok'));
    await callModel('sys', 'user');

    const opts = h.query.mock.calls[0][0].options as { thinking?: unknown };
    expect(opts.thinking).toEqual({ type: 'disabled' });
  });

  it('still signals the abort controller so a responsive SDK can clean up', async () => {
    h.query.mockReturnValue(hangForever());
    await callModel('sys', 'user');

    const opts = h.query.mock.calls[0][0].options as { abortController: AbortController };
    expect(opts.abortController.signal.aborted).toBe(true);
  });
});
