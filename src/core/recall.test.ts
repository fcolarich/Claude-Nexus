import { describe, it, expect, vi } from 'vitest';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, embedMemory, type MemoryInput } from './memories.js';
import { recallMemories, recallByQuery, estTokensForTest, trimToRelevant, formatAge, renderFull } from './recall.js';
import { recordRecallEvents } from './recall-events.js';
import * as embeddings from './embeddings.js';
import * as searchModule from './search.js';
import * as gptTokenizer from 'gpt-tokenizer';

vi.mock('./embeddings.js', async () => {
  const actual = await vi.importActual<typeof import('./embeddings.js')>('./embeddings.js');
  return { ...actual, generateQueryEmbedding: vi.fn().mockResolvedValue(null) };
});

// Wrap real sanitizeFts5Query in a vi.fn so the D-014 regression test can
// assert what raw text recallByQuery hands it — all other tests use the real
// implementation transparently.
vi.mock('./search.js', async () => {
  const actual = await vi.importActual<typeof import('./search.js')>('./search.js');
  return { ...actual, sanitizeFts5Query: vi.fn(actual.sanitizeFts5Query) };
});

// This dev machine happens to run a real local-reranker HTTP daemon (see
// extraction_models.yaml, reranker.enabled: true), and DEFAULTS.reranker.enabled
// is now also true (task-012). Without this mock, every recallByQuery() call in
// this file that doesn't pass an explicit `rerankFn` would hit that real network
// service — nondeterministic on machines without the daemon, and a source of
// cross-suite latency contention when the full Vitest suite runs many files in
// parallel (surfaced as an unrelated backfill.test.ts timeout during the task-013
// integration gate). Default to "unavailable" (null), matching the reranker's own
// documented contract for disabled/unreachable. Tests that need real reranking
// behavior inject their own `rerankFn` via recallByQuery's opts, which bypasses
// this module mock entirely (`doRerank = opts.rerankFn ?? rerankDocuments`).
// Pass-through reranker: keeps fusion/floor tests deterministic now that an
// unavailable reranker yields no injection.
const passRerank = async (_q: string, docs: string[]) => docs.map((_, index) => ({ index, score: 0.9 }));

vi.mock('./reranker.js', () => ({ rerank: vi.fn().mockResolvedValue(null) }));

// Wrap real encode in a vi.fn so we can override it in the fallback test.
// All other tests use the real implementation transparently.
vi.mock('gpt-tokenizer', async () => {
  const actual = await vi.importActual<typeof import('gpt-tokenizer')>('gpt-tokenizer');
  return { ...actual, encode: vi.fn((s: string) => actual.encode(s)) };
});

function freshDb() {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  return db;
}

const base: Omit<MemoryInput, 'title' | 'body'> = {
  memory_type: 'convention',
  scope: 'project',
  project: 'projA',
  confidence: 0.8,
  decay_class: 'stable',
  review_status: 'approved',
  source_session_id: null,
  discovered_from: null,
  tags: [],
  promotion_target: 'none',
};
const add = (db: ReturnType<typeof freshDb>, o: Partial<MemoryInput> & { title: string; body: string }) =>
  insertMemory(db, { ...base, ...o });

describe('recallMemories', () => {
  it('ranks by score (confidence) descending', () => {
    const db = freshDb();
    add(db, { title: 'Low', body: 'low conf body', confidence: 0.5 });
    add(db, { title: 'High', body: 'high conf body', confidence: 0.95 });
    add(db, { title: 'Mid', body: 'mid conf body', confidence: 0.7 });
    const r = recallMemories(db, { project: 'projA' });
    expect(r.items.map(i => i.memory.title)).toEqual(['High', 'Mid', 'Low']);
    db.close();
  });

  it('degrades to titles-only when the budget is exceeded', () => {
    const db = freshDb();
    const big = 'x'.repeat(400);
    for (let i = 0; i < 6; i++) add(db, { title: `Mem ${i}`, body: `${i} ${big}`, confidence: 0.9 - i * 0.05 });
    const r = recallMemories(db, { project: 'projA', maxTokens: 250 });

    expect(r.total).toBe(6);
    expect(r.items.filter(i => i.mode === 'full').length).toBeGreaterThan(0);
    expect(r.items.filter(i => i.mode === 'title').length).toBeGreaterThan(0);
    const firstTitle = r.items.findIndex(i => i.mode === 'title');
    expect(r.items.slice(firstTitle).every(i => i.mode === 'title')).toBe(true);
    db.close();
  });

  it('recalls project + global, excludes other projects', () => {
    const db = freshDb();
    add(db, { title: 'A mem', body: 'belongs to A', project: 'projA' });
    add(db, { title: 'B mem', body: 'belongs to B', project: 'projB' });
    add(db, { title: 'Global mem', body: 'a global one', scope: 'global', project: null });
    const titles = recallMemories(db, { project: 'projA' }).items.map(i => i.memory.title);
    expect(titles).toContain('A mem');
    expect(titles).toContain('Global mem');
    expect(titles).not.toContain('B mem');
    db.close();
  });

  it('pins load_at_init memories first regardless of score', () => {
    const db = freshDb();
    add(db, { title: 'High score', body: 'high one', confidence: 0.95 });
    add(db, { title: 'Pinned', body: 'pinned low conf', confidence: 0.4, load_at_init: true });
    const r = recallMemories(db, { project: 'projA' });
    expect(r.items[0].memory.title).toBe('Pinned');
    db.close();
  });

  it('recalls only approved memories', () => {
    const db = freshDb();
    add(db, { title: 'Approved', body: 'approved body', review_status: 'approved' });
    add(db, { title: 'Pending', body: 'pending body', review_status: 'pending' });
    add(db, { title: 'Rejected', body: 'rejected body', review_status: 'rejected' });
    expect(recallMemories(db, { project: 'projA' }).items.map(i => i.memory.title)).toEqual(['Approved']);
    db.close();
  });

  it('excludes sub-threshold confidence unless load_at_init', () => {
    const db = freshDb();
    add(db, { title: 'TooLow', body: 'too low conf', confidence: 0.2 });
    add(db, { title: 'LowButPinned', body: 'low but pinned', confidence: 0.2, load_at_init: true });
    const titles = recallMemories(db, { project: 'projA' }).items.map(i => i.memory.title);
    expect(titles).not.toContain('TooLow');
    expect(titles).toContain('LowButPinned');
    db.close();
  });

  it('returns empty when there are no memories', () => {
    const db = freshDb();
    const r = recallMemories(db, { project: 'projA' });
    expect(r.items).toHaveLength(0);
    expect(r.markdown).toBe('');
    db.close();
  });

  it('restricts to FTS matches when a query is given', () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation' });
    add(db, { title: 'Async rule', body: 'prefer async await over promises' });
    const r = recallMemories(db, { project: 'projA', query: 'tabs' });
    expect(r.items.map(i => i.memory.title)).toEqual(['Tabs rule']);
    db.close();
  });

  // The review's headline symptom: a multi-word query OR-expands to hundreds
  // of weak matches, and ranking by confidence alone put book notes and other
  // projects' memories above the one memory that actually matched.
  it('ranks a query by how well each memory matches, not by confidence alone', () => {
    const db = freshDb();
    add(db, {
      title: 'Daemon token auth', body: 'the daemon authenticates with an X-Nexus-Token header',
      confidence: 0.6,
    });
    for (let i = 0; i < 20; i++) {
      add(db, {
        title: `Unrelated global ${i}`, body: `a maximally confident aside about the header of a book chapter ${i}`,
        scope: 'global', project: null, confidence: 1.0,
      });
    }

    const r = recallMemories(db, { project: 'projA', query: 'daemon token auth header' });
    expect(r.items[0].memory.title).toBe('Daemon token auth');
    db.close();
  });

  it('prefers the current project over an equally matching global memory', () => {
    const db = freshDb();
    // Bodies must differ — memories are content-addressed, so identical text
    // collapses to a single row.
    add(db, { title: 'Global note', body: 'pipeline retries use exponential backoff everywhere', scope: 'global', project: null });
    add(db, { title: 'Project note', body: 'pipeline retries use exponential backoff here' });

    const r = recallMemories(db, { project: 'projA', query: 'pipeline retries backoff' });
    expect(r.items[0].memory.title).toBe('Project note');
    db.close();
  });
});

describe('recallByQuery', () => {
  // Offline/CI has no Ollama, so generateQueryEmbedding returns null and recallByQuery
  // uses its FTS5 fallback — these assertions hold on the fallback path.
  it('returns query-matching memories, dual-bank scope', async () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation', project: 'projA' });
    add(db, { title: 'Other proj', body: 'tabs but wrong project', project: 'projB' });
    add(db, { title: 'Global tabs', body: 'global tabs note', scope: 'global', project: null });
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank });
    const titles = r.items.map(i => i.memory.title);
    expect(titles).toContain('Tabs rule');
    expect(titles).toContain('Global tabs');
    expect(titles).not.toContain('Other proj');
    db.close();
  });

  it('excludes memories in excludeIds (session dedup)', async () => {
    const db = freshDb();
    const m = add(db, { title: 'Tabs rule', body: 'always use tabs for indentation' });
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', excludeIds: [m.id] });
    expect(r.items.map(i => i.memory.title)).not.toContain('Tabs rule');
    db.close();
  });

  it('excludes memories this session already has recall events for', async () => {
    const db = freshDb();
    const m = add(db, { title: 'Tabs rule', body: 'always use tabs for indentation' });
    recordRecallEvents(db, { sessionId: 's1', source: 'mcp', memoryIds: [m.id] });
    const same = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank, sessionId: 's1', record: false });
    expect(same.items).toHaveLength(0);
    const other = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank, sessionId: 's2', record: false });
    expect(other.items.map(i => i.memory.title)).toEqual(['Tabs rule']);
    db.close();
  });

  it('excludes a merged memory whose original was already injected this session', async () => {
    const db = freshDb();
    const orig = add(db, { title: 'Old tabs', body: 'old tabs note' });
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [orig.id] });
    const merged = add(db, { title: 'Merged tabs', body: 'merged tabs note' });
    db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(merged.id, orig.id);
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank, sessionId: 's1', record: false });
    expect(r.items).toHaveLength(0);
    db.close();
  });

  it('records events by default and not with record: false', async () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation' });
    const count = () => (db.prepare(`SELECT COUNT(*) n FROM recall_events`).get() as { n: number }).n;
    await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank, sessionId: 's1', record: false });
    expect(count()).toBe(0);
    await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank, sessionId: 's1' });
    expect(count()).toBe(1);
    db.close();
  });

  it('caps injection at prompt_limit', async () => {
    const db = freshDb();
    for (let i = 0; i < 5; i++) add(db, { title: `Tabs ${i}`, body: `tabs note ${i}` });
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank });
    expect(r.items).toHaveLength(3);
    db.close();
  });

  it('drops candidates whose final score is below min_score', async () => {
    const db = freshDb();
    add(db, { title: 'Strong', body: 'tabs strong match note' });
    add(db, { title: 'Weak', body: 'tabs weak match note' });
    const rerankFn = async (_q: string, docs: string[]) =>
      docs.map((d, index) => ({ index, score: d.includes('weak') ? 0.05 : 0.9 }));
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn });
    expect(r.items.map(i => i.memory.title)).toEqual(['Strong']);
    db.close();
  });

  it('injects nothing when every candidate is below min_score', async () => {
    const db = freshDb();
    add(db, { title: 'Weak', body: 'tabs weak match note' });
    const rerankFn = async (_q: string, docs: string[]) => docs.map((_, index) => ({ index, score: 0.05 }));
    const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn });
    expect(r.items).toHaveLength(0);
    expect(r.markdown).toBe('');
    db.close();
  });

  it('returns empty for a query that matches nothing', async () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation' });
    const r = await recallByQuery(db, { project: 'projA', query: 'kubernetes networking' });
    expect(r.items).toHaveLength(0);
    expect(r.markdown).toBe('');
    db.close();
  });
});

describe('recallByQuery follow-up context (FEAT-051)', () => {
  it('searches with the context but reranks and records the prompt alone', async () => {
    const db = freshDb();
    const m = add(db, { title: 'Release push policy', body: 'Pushes to the zeppelin branch need approval.' });
    const seen: string[] = [];
    const rerankFn = async (q: string, docs: string[]) => { seen.push(q); return passRerank(q, docs); };
    const without = await recallByQuery(db, { project: 'projA', query: 'ship it', rerankFn });
    expect(without.items).toEqual([]);
    const r = await recallByQuery(db, { project: 'projA', query: 'ship it', context: 'The zeppelin branch is ready.', rerankFn, sessionId: 's1' });
    expect(r.items.map(i => i.memory.id)).toEqual([m.id]);
    expect(seen).toEqual(['ship it']);
    expect(db.prepare(`SELECT prompt FROM recall_events`).all()).toEqual([{ prompt: 'ship it' }]);
  });

  it('treats FTS syntax in the context as prose', async () => {
    const db = freshDb();
    const m = add(db, { title: 'Release push policy', body: 'Pushes to the zeppelin branch need approval.' });
    for (const context of ['The zeppelin branch is ready. Do NOT push it before review, OR ask me NOT', 'zeppelin branch is "ready"']) {
      const r = await recallByQuery(db, { project: 'projA', query: '"ship it" now', context, rerankFn: passRerank, record: false });
      expect(r.items.map(i => i.memory.id), context).toEqual([m.id]);
    }
  });
});

describe('estTokens', () => {
	// Fixtures chosen because the chars/4 heuristic is meaningfully inaccurate for
	// both: code tokens are dense (many chars per token), prose is close but not exact.
	const codeSnippet = 'function add(a, b) { return a + b; }\n';
	const prose = 'The quick brown fox jumps over the lazy dog.';

	it('empty string → 0', () => {
		expect(estTokensForTest('')).toBe(0);
	});

	it('code-snippet: BPE estimate equals actual; heuristic is strictly less accurate', () => {
		// BPE is exact by definition (encode().length IS the true token count).
		// chars/4 rounds up so it differs from actual for this code string.
		const actual = gptTokenizer.encode(codeSnippet).length;
		const bpe = estTokensForTest(codeSnippet);
		const heuristicErr = Math.abs(Math.ceil(codeSnippet.length / 4) - actual);
		expect(bpe).toBe(actual);
		// Heuristic must deviate (if it were equal, BPE would provide zero added value).
		expect(heuristicErr).toBeGreaterThan(0);
	});

	it('prose: BPE estimate equals actual cl100k_base count', () => {
		// actual is derived from the same encoder — BPE must return the exact count.
		// Old chars/4 heuristic returns Math.ceil(44/4)=11 for this string but actual is 10.
		const actual = gptTokenizer.encode(prose).length;
		const bpe = estTokensForTest(prose);
		expect(bpe).toBe(actual);
	});

	it('fallback: returns ceil(len/4) when encode throws; does not propagate', () => {
		// Unique string guarantees no memo hit so encode is actually attempted.
		const s = 'fallback_unique_' + Math.random().toString(36);
		vi.mocked(gptTokenizer.encode).mockClear();
		vi.mocked(gptTokenizer.encode).mockImplementationOnce(() => { throw new Error('encode error'); });
		const expected = Math.ceil(s.length / 4);
		expect(estTokensForTest(s)).toBe(expected);
		// encode was attempted (try branch) but fell back gracefully without propagating.
		expect(vi.mocked(gptTokenizer.encode)).toHaveBeenCalledWith(s);
	});
});

// memories_vec is a fixed-width vec0(embedding float[1024]) table — vectors
// must match that width or the INSERT silently no-ops (embedMemory swallows
// the error). One-hot vectors at distinct indices give deterministic cosine
// similarity: 1.0 for the same index, 0.0 for different indices.
function oneHot(dim: number): Float32Array {
  const v = new Float32Array(1024);
  v[dim] = 1;
  return v;
}

describe('recallByQuery RRF fusion (SC-5)', () => {
  // All tests mock generateQueryEmbedding to return non-null so the vector path runs
  // alongside FTS5, enabling real fusion behaviour to be exercised.

  it('SC-5: FTS5-exact hit that vector-only would suppress appears in fused top-N', async () => {
    // Pre-fusion (old) behaviour: ftsHit has cosine sim ≈ 0 → dropped by floor.
    // Post-fusion (new) behaviour: ftsHit is in ftsSet → floor bypassed → appears.
    const db = freshDb();
    const ftsHit = add(db, { title: 'FTS Hit', body: 'alphakeyword unique term here' });
    const vecDominant = add(db, { title: 'Vec Dominant', body: 'completely unrelated content' });

    await embedMemory(db, ftsHit.id, async () => oneHot(50));   // orthogonal → sim ≈ 0
    await embedMemory(db, vecDominant.id, async () => oneHot(0)); // aligned → sim = 1.0
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const r = await recallByQuery(db, {
      project: 'projA',
      query: 'alphakeyword',
      minSimilarity: 0.5,   // ftsHit sim=0 < floor; but ftsSet bypass keeps it alive
      // Force the fallback path so this test exercises fusion/floor logic in
      // isolation, independent of whatever local reranker daemon extraction_models.yaml
      // points at (reranker.enabled: true there) — that interaction is covered
      // separately by the two reranker-focused SC-5 tests below.
      rerankFn: passRerank,
    });

    const titles = r.items.map(i => i.memory.title);
    expect(titles).toContain('FTS Hit');       // SC-5: must survive despite low cosine sim
    expect(titles).toContain('Vec Dominant');  // strong vector match still present
    db.close();
  });

  it('minSimilarity floor bypasses FTS5-matched ids and drops vec-only below floor', async () => {
    const db = freshDb();
    const ftsHit = add(db, { title: 'FTS Hit', body: 'betakeyword exact match' });
    const vecAboveFloor = add(db, { title: 'Vec Above', body: 'no keyword high sim' });
    const vecBelowFloor = add(db, { title: 'Vec Below', body: 'no keyword low sim' });

    await embedMemory(db, ftsHit.id, async () => oneHot(60));    // sim=0 (below floor)
    await embedMemory(db, vecAboveFloor.id, async () => oneHot(0)); // sim=1.0 (above floor)
    await embedMemory(db, vecBelowFloor.id, async () => oneHot(70)); // sim=0 (below floor)
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const r = await recallByQuery(db, {
      project: 'projA',
      query: 'betakeyword',
      minSimilarity: 0.5,
      rerankFn: passRerank,  // isolate floor logic from the live reranker daemon
    });

    const titles = r.items.map(i => i.memory.title);
    expect(titles).toContain('FTS Hit');        // ftsSet bypass: survives despite sim=0
    expect(titles).toContain('Vec Above');      // sim=1.0 passes floor
    expect(titles).not.toContain('Vec Below');  // vec-only, sim=0 < floor → correctly dropped
    db.close();
  });

  it('drops excludeIds from fused result even when the memory ranks highly', async () => {
    const db = freshDb();
    // excluded has keyword in body AND high cosine sim → top of both FTS5 and vector lists
    const excluded = add(db, { title: 'Excluded', body: 'gammakeyword highly relevant' });
    // kept has keyword only (vec sim=0 → in ftsSet, bypasses floor)
    const kept = add(db, { title: 'Kept', body: 'gammakeyword also here' });

    await embedMemory(db, excluded.id, async () => oneHot(0));  // sim=1.0
    await embedMemory(db, kept.id, async () => oneHot(80));     // sim=0
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const r = await recallByQuery(db, {
      project: 'projA',
      query: 'gammakeyword',
      excludeIds: [excluded.id],
      minSimilarity: 0.5,
      rerankFn: passRerank,  // isolate excludeIds logic from the live reranker daemon
    });

    const titles = r.items.map(i => i.memory.title);
    expect(titles).not.toContain('Excluded');  // excluded even though it would rank highest
    expect(titles).toContain('Kept');          // kept is in ftsSet → floor bypassed
    db.close();
  });

  it('reranker receives the fused set including FTS5-only memories', async () => {
    const db = freshDb();
    // ftsOnly: keyword match, low sim → in ftsSet → must reach reranker despite low cosine
    const ftsOnly = add(db, { title: 'FTS Only', body: 'deltakeyword fts only memory' });
    // vecOnly: no keyword, high sim → passes floor → also reaches reranker
    const vecOnly = add(db, { title: 'Vec Only', body: 'no keyword high similarity' });

    await embedMemory(db, ftsOnly.id, async () => oneHot(90)); // sim=0
    await embedMemory(db, vecOnly.id, async () => oneHot(0));  // sim=1.0
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const capturedDocs: string[] = [];
    const spyRerank = vi.fn(async (_q: string, documents: string[]) => {
      capturedDocs.push(...documents);
      return documents.map((_, index) => ({ index, score: 0.8 }));
    });

    await recallByQuery(db, {
      project: 'projA',
      query: 'deltakeyword',
      rerankFn: spyRerank,
      minSimilarity: 0.5,
    });

    expect(spyRerank).toHaveBeenCalledOnce();
    // Reranker must see both: FTS5-only memory (sim=0, ftsSet bypass) and vec-only (sim=1)
    expect(capturedDocs).toContain('deltakeyword fts only memory');
    expect(capturedDocs).toContain('no keyword high similarity');
    db.close();
  });

  it('reranker throw injects nothing without crashing', async () => {
    const db = freshDb();
    const m = add(db, { title: 'Some Memory', body: 'epsilonkeyword content here' });
    await embedMemory(db, m.id, async () => oneHot(0)); // sim=1.0
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const throwingRerank = vi.fn(async () => { throw new Error('reranker service down'); });

    // Must not throw — no relevance verdict means no injection
    const r = await recallByQuery(db, {
      project: 'projA',
      query: 'epsilonkeyword',
      rerankFn: throwingRerank,
    });

    expect(throwingRerank).toHaveBeenCalledOnce();
    expect(r.items).toEqual([]);
    db.close();
  });
});

// Two-component unit vector: index0 carries the query-alignment weight `a`
// (cosine sim to the query, which is oneHot(0)), a second fixed index carries
// the orthogonal remainder so the vector stays unit-length. This gives a
// deterministic, strictly-ordered similarity ladder (unlike oneHot pairs,
// which only ever produce sim 1 or 0) so the fused/hydrated candidate order
// is knowable ahead of the assertion instead of merely "some permutation".
function partialAligned(a: number): Float32Array {
  const v = new Float32Array(1024);
  v[0] = a;
  v[777] = Math.sqrt(Math.max(0, 1 - a * a));
  return v;
}

describe('recallByQuery reranker isolation (D-006)', () => {
  it('reranker receives raw hydrated bodies only — never the buildEmbedInput context header, in fused order', async () => {
    const db = freshDb();
    // No FTS-matchable term in any body/title, and a query term absent from
    // all of them, so the fused pool is vector-only and its order is fully
    // determined by cosine similarity (no FTS tie-breaking to reason about).
    const m1 = add(db, { title: 'Recipe Title', body: 'body one about baking bread' });
    const m2 = add(db, { title: 'Repair Title', body: 'body two about fixing engines' });
    const m3 = add(db, { title: 'Weather Title', body: 'body three about rainstorms' });

    await embedMemory(db, m1.id, async () => partialAligned(1.0));
    await embedMemory(db, m2.id, async () => partialAligned(0.7));
    await embedMemory(db, m3.id, async () => partialAligned(0.4));
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(partialAligned(1.0));

    const capturedDocs: string[] = [];
    const spyRerank = vi.fn(async (_q: string, documents: string[]) => {
      capturedDocs.push(...documents);
      return documents.map((_, index) => ({ index, score: 0.8 }));
    });

    await recallByQuery(db, {
      project: 'projA',
      query: 'zzz_no_match_anywhere',
      rerankFn: spyRerank,
      minSimilarity: 0,
    });

    expect(spyRerank).toHaveBeenCalledOnce();
    // Exact array, in cosine-similarity order (m1 > m2 > m3) — a header-free
    // but reordered or re-derived array is still a contract break.
    expect(capturedDocs).toEqual([
      'body one about baking bread',
      'body two about fixing engines',
      'body three about rainstorms',
    ]);
    for (const doc of capturedDocs) {
      expect(doc.startsWith('project: ')).toBe(false);
      expect(doc.startsWith('type: ')).toBe(false);
      expect(doc.includes('\n\n')).toBe(false);
      expect(doc).not.toContain('Recipe Title');
      expect(doc).not.toContain('Repair Title');
      expect(doc).not.toContain('Weather Title');
    }
    db.close();
  });
});

describe('recallByQuery FTS syntax in the prompt', () => {
  it.each([
    'please check why the zeppelin branch does NOT build AND deploy',
    'the zeppelin branch should build but it does NOT',
    '"zeppelin" is broken and so is the "branch"',
    '"zeppelin" is broken and it blocks the release "',
  ])('treats it as prose: %s', async query => {
    const db = freshDb();
    const m = add(db, { title: 'Zeppelin branch', body: 'the zeppelin branch needs a rebase' });
    const r = await recallByQuery(db, { project: 'projA', query, rerankFn: passRerank, record: false });
    expect(r.items.map(i => i.memory.id)).toEqual([m.id]);
    expect(embeddings.generateQueryEmbedding).toHaveBeenLastCalledWith(query);
    db.close();
  });
});

describe('recallByQuery raw query passthrough (D-014)', () => {
  // Contextual retrieval contextualizes DOCUMENTS, not queries: the header exists
  // to restore context a document lost when chunked; a user query never had
  // context stripped, and project scoping is already enforced in SQL by
  // scopeClause — duplicating it into the query vector would bias similarity on
  // top of a filter that already guarantees it.
  it('embeds the exact query text — no project prefix, no header delimiter, no truncation', async () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation', project: 'projA' });

    const query = 'find memories about indentation conventions';
    vi.mocked(embeddings.generateQueryEmbedding).mockClear();
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(null);

    await recallByQuery(db, { project: 'projA', query, rerankFn: passRerank });

    expect(embeddings.generateQueryEmbedding).toHaveBeenCalledWith(query);
    const calledWith = vi.mocked(embeddings.generateQueryEmbedding).mock.calls.at(-1)?.[0] as string;
    expect(calledWith).toBe(query); // byte-for-byte, not just semantically similar
    expect(calledWith.startsWith('project: ')).toBe(false);
    expect(calledWith.includes('\n\n')).toBe(false);
    expect(calledWith.length).toBe(query.length); // no truncation for a normal-length query
    db.close();
  });

  it('passes the raw query text (only FTS5 sanitization) into the memories_fts MATCH clause', async () => {
    const db = freshDb();
    add(db, { title: 'Tabs rule', body: 'always use tabs for indentation', project: 'projA' });

    const query = 'tabs';
    vi.mocked(searchModule.sanitizeFts5Query).mockClear();

    await recallByQuery(db, { project: 'projA', query, rerankFn: passRerank });

    // recall.ts binds `@q` in `memories_fts MATCH @q` to sanitizeFts5Query(opts.query)
    // directly — asserting the raw arg it receives rules out any project/title
    // prefix or delimiter being spliced in before the FTS query is built.
    expect(searchModule.sanitizeFts5Query).toHaveBeenCalledWith(query);
    db.close();
  });
});

describe('recallByQuery reranking', () => {
  // These tests drive the vector-KNN path directly (via embedMemory + a mocked
  // query embedding) so the rerank floor can be exercised without a real
  // Ollama or local-reranker daemon running.
  it('floors on cross-encoder score instead of cosine when reranking succeeds', async () => {
    const db = freshDb();
    const relevant = add(db, { title: 'Relevant', body: 'apple pie recipe' });
    const irrelevant = add(db, { title: 'Irrelevant', body: 'car engine repair' });

    // Both land in the KNN candidate pool regardless of cosine distance —
    // the point of this test is that the rerank floor, not cosine, decides.
    await embedMemory(db, relevant.id, async () => oneHot(0));
    await embedMemory(db, irrelevant.id, async () => oneHot(1));
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const fakeRerank = vi.fn(async (_query: string, documents: string[]) =>
      documents
        .map((d, index) => ({ index, score: d.includes('apple') ? 0.9 : 0.05 }))
        .filter(r => r.score >= 0.2)
        .sort((a, b) => b.score - a.score)
    );

    const r = await recallByQuery(db, { project: 'projA', query: 'relevant', rerankFn: fakeRerank });
    expect(fakeRerank).toHaveBeenCalledOnce();
    const titles = r.items.map(i => i.memory.title);
    expect(titles).toContain('Relevant');
    expect(titles).not.toContain('Irrelevant');
    db.close();
  });

  it('applies the cosine floor before reranking', async () => {
    const db = freshDb();
    const close = add(db, { title: 'Close', body: 'close content' });
    const far = add(db, { title: 'Far', body: 'far content' });
    await embedMemory(db, close.id, async () => oneHot(0));
    await embedMemory(db, far.id, async () => oneHot(1)); // orthogonal -> cosine sim 0
    vi.mocked(embeddings.generateQueryEmbedding).mockResolvedValueOnce(oneHot(0));

    const failingRerank = vi.fn(passRerank);
    const r = await recallByQuery(db, {
      project: 'projA', query: 'close', rerankFn: failingRerank, minSimilarity: 0.5,
    });
    expect(failingRerank).toHaveBeenCalledOnce();
    const titles = r.items.map(i => i.memory.title);
    expect(titles).toContain('Close');
    expect(titles).not.toContain('Far');
    db.close();
  });
});

describe('recallByQuery trigram fallback', () => {
  it('recalls a memory from a partial camelCase identifier in the prompt', async () => {
    const db = freshDb();
    add(db, { title: 'Sanitizer', body: 'sanitizeFts5Query quotes every token before MATCH.' });
    add(db, { title: 'Other', body: 'nothing relevant in this one' });
    const r = await recallByQuery(db, { project: 'projA', query: 'why does sanitizeFts5 misbehave today', rerankFn: passRerank });
    expect(r.items.map(i => i.memory.title)).toEqual(['Sanitizer']);
    db.close();
  });
});

describe('recallByQuery reranks the whole pool', () => {
  it('injects only what the reranker kept — no unscored tail past the first 10', async () => {
    const db = freshDb();
    for (let i = 0; i < 12; i++) add(db, { title: `Widget ${i}`, body: `widget note number ${i}` });
    let sent = 0;
    const r = await recallByQuery(db, {
      project: 'projA', query: 'widget', rerankFn: async (_q, docs) => { sent = docs.length; return [{ index: 0, score: 0.9 }]; },
    });
    expect(sent).toBe(12);
    expect(r.items).toHaveLength(1);
    db.close();
  });
});

describe('recallByQuery decay handling', () => {
  // Decay is a weight, not a hard floor: a stale-but-strong match still gets in.
  it('still injects a relevant memory that has decayed below min_confidence', async () => {
    const db = freshDb();
    const { id } = add(db, { title: 'Gadget wiring', body: 'gadget wiring uses the blue bus', decay_class: 'implementation' });
    db.prepare(`UPDATE memories SET last_verified_at = datetime('now', '-20 days') WHERE id = ?`).run(id);
    const r = await recallByQuery(db, { project: 'projA', query: 'gadget', rerankFn: async () => [{ index: 0, score: 0.9 }] });
    expect(r.items.map(i => i.memory.title)).toEqual(['Gadget wiring']);
    db.close();
  });

  // recall_events 2026-11-03..: memories under 0.25 effective confidence were judged helpful 7% of the time.
  it('drops a memory decayed so far that its final score falls under min_score', async () => {
    const db = freshDb();
    const { id } = add(db, { title: 'Gadget wiring', body: 'gadget wiring uses the blue bus', decay_class: 'implementation' });
    db.prepare(`UPDATE memories SET last_verified_at = datetime('now', '-200 days') WHERE id = ?`).run(id);
    const r = await recallByQuery(db, { project: 'projA', query: 'gadget', rerankFn: async () => [{ index: 0, score: 0.9 }] });
    expect(r.items).toHaveLength(0);
    db.close();
  });
});

describe('trimToRelevant', () => {
	it('keeps highest-overlap paragraphs in original order and appends the suffix', () => {
		const body = ['alpha filler text here', 'kubernetes ingress config notes', 'unrelated middle paragraph', 'ingress kubernetes tuning'].join('\n\n');
		const out = trimToRelevant(body, 'kubernetes ingress', 100, 'mem-1');
		expect(out).toContain('kubernetes ingress config notes');
		expect(out).toContain('ingress kubernetes tuning');
		expect(out).not.toContain('alpha filler');
		expect(out.indexOf('config notes')).toBeLessThan(out.indexOf('tuning'));
		expect(out.endsWith('\n...(trimmed, id mem-1)')).toBe(true);
	});

	it('respects maxChars including the suffix', () => {
		const body = Array.from({ length: 20 }, (_, i) => `paragraph ${i} about tabs and indentation rules`).join('\n\n');
		expect(trimToRelevant(body, 'tabs indentation', 200, 'x').length).toBeLessThanOrEqual(200);
	});

	it('splits a single giant paragraph into sentences', () => {
		const body = 'Intro nothing. The deploy uses docker compose. More filler words. Docker compose restarts nightly. Trailing filler.';
		const out = trimToRelevant(body, 'docker compose', 90, 'x');
		expect(out).toContain('The deploy uses docker compose.');
		expect(out).not.toContain('Intro nothing.');
	});

	it('hard-slices the top segment when it alone exceeds the cap', () => {
		const body = 'tabs ' + 'x'.repeat(500);
		const out = trimToRelevant(body, 'tabs', 100, 'abc');
		expect(out.length).toBeLessThanOrEqual(100);
		expect(out.startsWith('tabs')).toBe(true);
		expect(out).toContain('(trimmed, id abc)');
	});
});

describe('recallByQuery size budget', () => {
	it('trims long bodies and skips an item that would exceed prompt_max_chars', async () => {
		const db = freshDb();
		add(db, { title: 'A', body: 'tabs aaa ' + 'a'.repeat(2500) });
		add(db, { title: 'B', body: 'tabs bbb ' + 'b'.repeat(1380) });
		add(db, { title: 'C', body: 'tabs ccc ' + 'c'.repeat(291) });
		const rerankFn = async (_q: string, docs: string[]) =>
			docs.map((d, index) => ({ index, score: d.includes('aaa') ? 0.9 : d.includes('bbb') ? 0.8 : 0.7 }));
		const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn });
		expect(r.items.map(i => i.memory.title)).toEqual(['A', 'B']);
		const total = r.items.reduce((n, i) => n + i.memory.body.length, 0);
		expect(total).toBeLessThanOrEqual(3000);
		expect(r.items[0].memory.body.length).toBeLessThanOrEqual(1500);
		expect(r.items[0].memory.body).toContain('(trimmed, id ');
		db.close();
	});
});

describe('formatAge / renderFull age', () => {
	const now = new Date('2026-12-06T12:00:00Z');
	it.each([
		['2026-12-06 03:00:00', 'today'],
		['2026-12-05 11:00:00', '1d old'],
		['2026-10-08 12:00:00', '59d old'], ['2026-09-03 12:00:00', '3mo old'],
		['2026-10-07 12:00:00', '2mo old'],
		['2026-04-06 12:00:00', '8mo old'],
		['2024-06-01 12:00:00', '2y old'],
		['2026-12-07 12:00:00', 'today'],
		['not a date', ''],
		['', ''],
	])('%s -> %s', (created, expected) => {
		expect(formatAge(created, now)).toBe(expected);
	});

	it('appends age to the heading line and omits it when unparseable', () => {
		const m = { memory_type: 'tool_quirk', title: 'T', scope: 'shared', body: 'b', id: 'x', created_at: '2026-09-03 12:00:00' } as never;
		expect(renderFull(m, false, now)).toBe('## [tool_quirk] T [SHARED] (3mo old)\nb\n');
		expect(renderFull({ ...(m as object), created_at: 'bad' } as never, false, now)).toBe('## [tool_quirk] T [SHARED]\nb\n');
	});

	it('prompt block uses the framing header inside the tag', async () => {
		const db = freshDb();
		add(db, { title: 'A', body: 'tabs aaa' });
		const r = await recallByQuery(db, { project: 'projA', query: 'tabs', rerankFn: passRerank });
		expect(r.markdown).toMatch(/^<nexus-recalled-memory>\n# Notes from earlier sessions/);
		expect(r.markdown).toContain('## [convention] A (today)');
		db.close();
	});
});

describe('recallByQuery â€” project records lane (FEAT-065)', () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('fs') as typeof import('fs');
  const { join } = require('path') as typeof import('path');
  const { tmpdir } = require('os') as typeof import('os');

  function repoWithRecords(): string {
    const root = mkdtempSync(join(tmpdir(), 'nexus-recall-records-'));
    mkdirSync(join(root, '_documents', 'decisions'), { recursive: true });
    mkdirSync(join(root, '_documents', 'bugs'), { recursive: true });
    writeFileSync(join(root, '_documents', 'decisions', 'adr-1.md'),
      '---\nid: ADR-9\ntitle: Okapi queue for retries\ntype: adr\nstatus: accepted\nsupersedes: null\n---\n\n**Decision:** Retries go through the okapi queue.\n\n**Reason:** It survives restarts.\n');
    writeFileSync(join(root, '_documents', 'bugs', 'bug-1.md'),
      '---\nid: BUG-9\ntitle: Okapi queue loses items\nstatus: fixed\n---\n\nFixed okapi bug.\n');
    return root;
  }

  it('injects one eligible record after the memories and logs it as archive', async () => {
    const { __resetRecordSyncForTests } = await import('./records.js');
    __resetRecordSyncForTests();
    const db = freshDb();
    const root = repoWithRecords();
    add(db, { title: 'Okapi note', body: 'okapi queue drains slowly', project: 'projA' });
    const r = await recallByQuery(db, { project: 'projA', query: 'okapi queue', rerankFn: passRerank, cwd: root, sessionId: 's1' });
    expect(r.items.map(i => i.memory.title)).toEqual(['Okapi note']);
    expect(r.records?.map(x => x.id)).toEqual(['ADR-9']); // the fixed bug is not eligible
    expect(r.markdown).toContain('## Project record ADR-9 [accepted] Okapi queue for retries');
    expect(r.markdown).toContain('Reason: It survives restarts.');
    const ev = db.prepare(`SELECT memory_id, source FROM recall_events WHERE source = 'archive'`).all();
    expect(ev).toEqual([{ memory_id: 'ADR-9', source: 'archive' }]);
    // Same session again: the ledger dedups the record like a memory.
    const again = await recallByQuery(db, { project: 'projA', query: 'okapi queue', rerankFn: passRerank, cwd: root, sessionId: 's1' });
    expect(again.records ?? []).toEqual([]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('injects a record even when no memory matches, and drops one under the floor', async () => {
    const { __resetRecordSyncForTests } = await import('./records.js');
    __resetRecordSyncForTests();
    const db = freshDb();
    const root = repoWithRecords();
    const hi = await recallByQuery(db, { project: 'projA', query: 'okapi queue', rerankFn: passRerank, cwd: root, record: false });
    expect(hi.items).toEqual([]);
    expect(hi.records?.map(x => x.id)).toEqual(['ADR-9']);
    const low = async (_q: string, docs: string[]) => docs.map((_, index) => ({ index, score: 0.1 }));
    const lo = await recallByQuery(db, { project: 'projA', query: 'okapi queue', rerankFn: low, cwd: root, record: false });
    expect(lo.markdown).toBe('');
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('injects no record when the reranker is unavailable', async () => {
    const db = freshDb();
    const root = repoWithRecords();
    const r = await recallByQuery(db, { project: 'projA', query: 'okapi queue', rerankFn: async () => null, cwd: root, record: false });
    expect(r.records ?? []).toEqual([]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
});
