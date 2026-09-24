import { describe, it, expect, vi, afterEach } from 'vitest';
import { rerank } from './reranker.js';

// rerank() calls ensureRerankerRunning() first, which does a health-check fetch
// before the real POST. Never let that health check fail in these tests — a
// failure triggers a real `spawn('python', ...)` + 30s poll loop, which would
// launch a real subprocess and stall the suite. Mock spawn as a hard backstop
// regardless, and always answer the health check ok so it short-circuits.
vi.mock('child_process', () => ({ spawn: vi.fn(() => ({ unref: vi.fn() })) }));

// Pinned config so these tests never depend on the live extraction_models.yaml.
const rerankerCfg = { enabled: true, endpoint: 'http://x/rerank', model: 'm', threshold: 0.2, timeout_ms: 1000, score: 'logit' as 'logit' | 'probability' };
vi.mock('./config.js', () => ({
  getNexusConfig: () => ({ reranker: rerankerCfg, llamaSwap: { executablePath: 'x', configPath: 'x' } }),
}));

describe('rerank', () => {
  const originalFetch = global.fetch;
  const healthOk = { ok: true } as Response;

  afterEach(() => {
    rerankerCfg.score = 'logit';
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('returns mapped results on a successful response', async () => {
    // Three sequential calls for the happy path: (1) llama-swap proxy liveness
    // (GET /v1/models), (2) warmupRerank's own POST to confirm the model is
    // loaded, (3) the real rerank POST.
    global.fetch = vi.fn()
      .mockResolvedValueOnce(healthOk)
      .mockResolvedValueOnce(healthOk)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: [
            { index: 0, relevance_score: -0.8473 },
            { index: 1, relevance_score: 2.1972 },
          ],
        }),
      }) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b'], 0);
    // llama.cpp returns bge logits; sigmoid maps them onto a 0-1 relevance scale.
    expect(result).toHaveLength(2);
    expect(result![0].index).toBe(1);
    expect(result![0].score).toBeCloseTo(0.9, 3);
    expect(result![1].index).toBe(0);
    expect(result![1].score).toBeCloseTo(0.3, 3);
  });

  it('drops results below the threshold after the sigmoid', async () => {
    // Readiness is cached after the first test, so answer every fetch the same way.
    global.fetch = vi.fn()
      .mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            { index: 0, relevance_score: 5.6 },
            { index: 1, relevance_score: -10.4 },
            { index: 2, relevance_score: -1.2 },
          ],
        }),
      }) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b', 'c'], 0.2);
    expect(result!.map(r => r.index)).toEqual([0, 2]);
  });

  it('returns null when the response has no results array', async () => {
    global.fetch = vi.fn()
      .mockResolvedValue({ ok: true, json: async () => [{ index: 0, score: 0.9 }] }) as unknown as typeof fetch;

    const result = await rerank('query', ['a']);
    expect(result).toBeNull();
  });

  it('returns null on a non-ok HTTP response', async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(healthOk)
      .mockResolvedValueOnce({ ok: false, status: 500 }) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b']);
    expect(result).toBeNull();
  });

  it('returns null when the rerank request fails', async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(healthOk)
      .mockRejectedValueOnce(new Error('ECONNREFUSED')) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b']);
    expect(result).toBeNull();
  });

  it('returns null when the request times out', async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(healthOk)
      .mockRejectedValueOnce(new DOMException('The operation was aborted', 'TimeoutError')) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b']);
    expect(result).toBeNull();
  });

  it('returns null for an empty documents list without calling fetch', async () => {
    global.fetch = vi.fn() as unknown as typeof fetch;
    const result = await rerank('query', []);
    expect(result).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('uses scores as-is when the model already returns probabilities', async () => {
    rerankerCfg.score = 'probability';
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }] }),
    }) as unknown as typeof fetch;

    const result = await rerank('query', ['a', 'b'], 0.2);
    expect(result).toEqual([{ index: 0, score: 0.9 }]);
  });
});
