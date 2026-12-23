import { describe, it, expect, vi, beforeEach } from 'vitest';

const { callModelMock } = vi.hoisted(() => ({ callModelMock: vi.fn() }));
vi.mock('../core/llm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/llm.js')>()),
  callModel: callModelMock,
  callModelStrict: callModelMock,
}));

import { parseCandidates, refineCandidates, extractMemories, parseFindings, extractFindings, buildFindingsPrompt, buildFindingsSystemPrompt, type MemoryCandidate } from './extract.js';

function cand(overrides: Partial<MemoryCandidate>): MemoryCandidate {
  return {
    title: 'Some durable fact',
    body: 'A reusable rule about the system and why it matters.',
    memory_type: 'insight',
    scope: 'project',
    decay_class: 'implementation',
    confidence: 0.8,
    tags: ['a'],
    promotion_target: 'none',
    ...overrides,
  };
}

const valid = {
  title: 'User prefers terse replies',
  body: 'The user wants compact answers with no preamble. Why: stated explicitly.',
  memory_type: 'preference',
  scope: 'global',
  decay_class: 'stable',
  confidence: 0.9,
  tags: ['style', 'communication'],
  promotion_target: 'none',
};

describe('parseCandidates', () => {
  it('parses a plain JSON array', () => {
    const out = parseCandidates(JSON.stringify([valid]));
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('preference');
    expect(out[0].scope).toBe('global');
  });

  it('parses a fenced ```json block', () => {
    const out = parseCandidates('```json\n' + JSON.stringify([valid]) + '\n```');
    expect(out).toHaveLength(1);
  });

  it('parses an array embedded in prose', () => {
    const out = parseCandidates('Here are the memories:\n' + JSON.stringify([valid]) + '\nDone.');
    expect(out).toHaveLength(1);
  });

  // A greedy [...] match spanned from a bracket in the prose to one after the
  // fence, so the parse failed and every memory in the response was lost.
  it('parses a fenced array when the surrounding prose has brackets', () => {
    const out = parseCandidates('Notes [draft]:\n```json\n' + JSON.stringify([valid]) + '\n```\nSee [1].');
    expect(out).toHaveLength(1);
  });

  // Haiku sometimes role-plays the transcript first (a plan with code blocks)
  // and only then emits the array in the last fence.
  it('parses the json fence that follows other code fences', () => {
    const raw = "I'm using the write-plan skill.\n```csharp\n[BurstCompile]\nint[] ids = new int[3];\n```\nThen:\n```json\n" + JSON.stringify([valid]) + '\n```';
    expect(parseCandidates(raw)).toHaveLength(1);
  });

  // Haiku writes Windows paths with single backslashes; one illegal escape
  // made JSON.parse reject the whole response.
  it('recovers a response containing an illegal backslash escape', () => {
    const raw = '[{"title":"Tools live outside the repo","body":"Binaries under C:\\Fran\\Cloned Repos\\llama-swap.","memory_type":"reference","scope":"project","decay_class":"stable","confidence":0.8,"tags":[],"promotion_target":"none"}]';
    const out = parseCandidates(raw);
    expect(out).toHaveLength(1);
    expect(out[0].body).toBe('Binaries under C:\\Fran\\Cloned Repos\\llama-swap.');
  });

  // Haiku sometimes puts a promotion target in memory_type; the memory itself
  // is real, so keep it rather than drop it over the label.
  it('keeps a memory whose memory_type is a promotion target', () => {
    const out = parseCandidates(JSON.stringify([
      { ...valid, memory_type: 'best_practice', promotion_target: 'none' },
      { ...valid, title: 'Other', memory_type: 'adr', promotion_target: 'none' },
    ]));
    expect(out.map(c => [c.memory_type, c.promotion_target])).toEqual([['insight', 'best_practice'], ['decision', 'adr']]);
  });

  it('drops items with an invalid memory_type', () => {
    const out = parseCandidates(JSON.stringify([{ ...valid, memory_type: 'nonsense' }]));
    expect(out).toHaveLength(0);
  });

  it('drops items missing title or body', () => {
    const out = parseCandidates(JSON.stringify([{ ...valid, body: '' }, { ...valid, title: '' }]));
    expect(out).toHaveLength(0);
  });

  it('clamps confidence into [0,1]', () => {
    const out = parseCandidates(JSON.stringify([
      { ...valid, confidence: 1.7 },
      { ...valid, body: 'different body text here', confidence: -3 },
    ]));
    expect(out[0].confidence).toBe(1);
    expect(out[1].confidence).toBe(0);
  });

  it('coerces a bad scope/decay_class to defaults', () => {
    const out = parseCandidates(JSON.stringify([{ ...valid, memory_type: 'decision', scope: 'weird', decay_class: 'weird' }]));
    expect(out[0].scope).toBe('project');
    expect(out[0].decay_class).toBe('implementation');
  });

  it('forces stable decay for preferences and conventions', () => {
    const out = parseCandidates(JSON.stringify([
      { ...valid, memory_type: 'preference', decay_class: 'implementation' },
      { ...valid, memory_type: 'convention', body: 'another body', decay_class: 'api_contract' },
      { ...valid, memory_type: 'decision', body: 'third body', decay_class: 'api_contract' },
    ]));
    expect(out.map(c => c.decay_class)).toEqual(['stable', 'stable', 'api_contract']);
  });

  it('returns [] for empty or non-JSON input', () => {
    expect(parseCandidates('')).toEqual([]);
    expect(parseCandidates('not json at all')).toEqual([]);
    expect(parseCandidates('{}')).toEqual([]);
  });

  it('rejects handoff memory_type', () => {
    const raw = JSON.stringify([
      { title: 'Doc spine done', body: 'Scaffold created.', memory_type: 'handoff', scope: 'project', decay_class: 'implementation', confidence: 0.9, tags: [] },
    ]);
    expect(parseCandidates(raw)).toHaveLength(0);
  });

  it.each(['none', 'adr', 'ddr', 'best_practice', 'recipe', 'note'] as const)(
    'passes valid promotion_target %s through unchanged',
    (target) => {
      const out = parseCandidates(JSON.stringify([{ ...valid, promotion_target: target }]));
      expect(out).toHaveLength(1);
      expect(out[0].promotion_target).toBe(target);
    },
  );

  it('defaults promotion_target to none when field is missing', () => {
    const { promotion_target: _omitted, ...withoutTarget } = valid;
    const out = parseCandidates(JSON.stringify([withoutTarget]));
    expect(out).toHaveLength(1);
    expect(out[0].promotion_target).toBe('none');
  });

  it('defaults promotion_target to none for an invalid value', () => {
    const out = parseCandidates(JSON.stringify([{ ...valid, promotion_target: 'bogus' }]));
    expect(out).toHaveLength(1);
    expect(out[0].promotion_target).toBe('none');
  });
});

describe('parseCandidates — cap', () => {
  function manyRaw(n: number) {
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ ...valid, title: `Fact ${i}` })));
  }

  it('caps at a custom maxCandidates when provided', () => {
    const out = parseCandidates(manyRaw(30), 25);
    expect(out).toHaveLength(25);
  });

  it('defaults to a cap of 40 when maxCandidates omitted', () => {
    const out = parseCandidates(manyRaw(50));
    expect(out).toHaveLength(40);
  });
});

describe('extractMemories — prompt', () => {
  beforeEach(() => callModelMock.mockReset());

  // A bare transcript reads as a conversation to continue: on one real chunk
  // Haiku role-played the session for 20k tokens in 3 of 3 runs, inventing
  // tool results. Tagged as data it extracted cleanly in 6 of 6.
  it('wraps the transcript in tags and tells the model not to continue it', async () => {
    callModelMock.mockResolvedValue('[]');
    await extractMemories('User: fix the bug\nAssistant → Bash(npm test)', { project: 'p' });

    const userPrompt = callModelMock.mock.calls[0][1] as string;
    expect(userPrompt).toContain('<transcript>\nUser: fix the bug\nAssistant → Bash(npm test)\n</transcript>');
    expect(userPrompt).toMatch(/do not continue it/i);
  });
});

describe('extractMemories — cap', () => {
  function manyRaw(n: number) {
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ ...valid, title: `Fact ${i}` })));
  }

  beforeEach(() => callModelMock.mockReset());

  // With thinking off a dense 60k generic chunk yielded 31 real memories; the
  // old generic cap of 20 cut the last 11 by position, not value.
  it('keeps a 31-memory generic response whole', async () => {
    callModelMock.mockResolvedValue(manyRaw(31));
    const out = await extractMemories('some transcript', { project: 'p', source: 'generic' });
    expect(out).toHaveLength(31);
  });

  it.each(['vcc', 'generic', undefined] as const)('caps at 40 for source %s', async (source) => {
    callModelMock.mockResolvedValue(manyRaw(50));
    const out = await extractMemories('some transcript', { project: 'p', source });
    expect(out).toHaveLength(40);
  });
});

describe('parseFindings', () => {
  const mem = { kind: 'preference', title: 'Terse replies', body: 'Wants compact answers. Why: stated.', memory_type: 'preference', scope: 'global', decay_class: 'stable', confidence: 0.9, tags: ['style'] };
  const route = { kind: 'bug', title: 'Retire leaves FTS rows', body: 'delete trigger misses memories_fts; seen in retire.ts.' };

  it('splits memories from routes and keeps unity_version only on unity-knowledge', () => {
    const out = parseFindings(JSON.stringify([
      mem,
      route,
      { kind: 'unity-knowledge', title: 'Addressables handle leak', body: 'Release handles or memory grows.', unity_version: '6000.0' },
      { ...route, title: 'Other bug', unity_version: '6000.0' },
    ]));
    expect(out.memories.map(m => m.title)).toEqual(['Terse replies']);
    expect(out.routes.map(r => [r.kind, r.unity_version])).toEqual([['bug', undefined], ['unity-knowledge', '6000.0'], ['bug', undefined]]);
    expect(out.memories[0].promotion_target).toBe('none');
  });

  it('drops a memory kind paired with a memory_type it does not allow', () => {
    const out = parseFindings(JSON.stringify([{ ...mem, kind: 'dead-end', memory_type: 'preference' }]));
    expect(out.memories).toHaveLength(0);
    expect(out.dropped[0].reason).toMatch(/invalid pair dead-end\/preference/);
  });

  it('gives a missing memory_type the first type of its kind and tool-quirk a global default', () => {
    const { memory_type: _t, scope: _s, ...bare } = mem;
    const out = parseFindings(JSON.stringify([
      { ...bare, kind: 'dead-end', title: 'A' },
      { ...bare, kind: 'tool-quirk', title: 'B' },
      { ...bare, kind: 'gotcha', title: 'C' },
    ]));
    expect(out.memories.map(m => [m.memory_type, m.scope])).toEqual([['failure', 'project'], ['tool_quirk', 'global'], ['insight', 'project']]);
  });

  it('treats a memory_type that is not a memory type at all (the kind name) as missing', () => {
    const out = parseFindings(JSON.stringify([{ ...mem, kind: 'gotcha', memory_type: 'gotcha' }]));
    expect(out.memories.map(m => m.memory_type)).toEqual(['insight']);
    expect(out.dropped).toHaveLength(0);
  });

  it('records an unknown kind as dropped and the old memory_type-only shape as dropped', () => {
    const out = parseFindings(JSON.stringify([{ ...mem, kind: 'decision' }, { title: 'x', body: 'y', memory_type: 'insight' }]));
    expect(out.memories).toHaveLength(0);
    expect(out.routes).toHaveLength(0);
    expect(out.dropped.map(d => d.reason)).toEqual(['unknown kind "decision"', 'unknown kind ""']);
  });

  it('parses audit drop rows and keeps them out of memories and routes', () => {
    const out = parseFindings(JSON.stringify([mem, { kind: 'drop', title: 'Fixed typo', reason: 'rule 2: fixed in session' }]));
    expect(out.memories).toHaveLength(1);
    expect(out.dropped).toEqual([{ title: 'Fixed typo', reason: 'rule 2: fixed in session' }]);
  });

  it('caps memories and routes together', () => {
    const many = Array.from({ length: 50 }, (_, i) => (i % 2 ? { ...route, title: `R${i}` } : { ...mem, title: `M${i}` }));
    const out = parseFindings(JSON.stringify(many), 30);
    expect(out.memories.length + out.routes.length).toBe(30);
  });

  it('returns empty findings for non-array input', () => {
    expect(parseFindings('not json')).toEqual({ memories: [], routes: [], dropped: [] });
  });
});

describe('extractFindings', () => {
  beforeEach(() => callModelMock.mockReset());

  it('puts the destination digest and the policy in the prompts and filters completion narration', async () => {
    callModelMock.mockResolvedValue(JSON.stringify([
      { kind: 'gotcha', title: 'Real gotcha', body: 'Retire needs chain first.', memory_type: 'insight' },
      { kind: 'gotcha', title: 'Doc spine initialized', body: 'scaffold complete', memory_type: 'insight' },
    ]));
    const out = await extractFindings('User: x', { project: 'p', digest: 'Open bugs:\n- BUG-1: known bug' });
    expect(out.memories.map(m => m.title)).toEqual(['Real gotcha']);
    const [system, user] = callModelMock.mock.calls[0] as string[];
    expect(user).toContain('Existing destinations');
    expect(user).toContain('- BUG-1: known bug');
    expect(system).toContain('unity-knowledge (route)');
    expect(system).not.toContain('AUDIT MODE');
  });

  it('asks for drop rows only in audit mode', async () => {
    callModelMock.mockResolvedValue('[]');
    await extractFindings('User: x', { project: 'p' }, { audit: true });
    expect(callModelMock.mock.calls[0][0]).toBe(buildFindingsSystemPrompt(true));
    expect(callModelMock.mock.calls[0][0]).toContain('AUDIT MODE');
  });

  it('skips the model call for an empty transcript', async () => {
    expect(await extractFindings('  ', { project: 'p' })).toEqual({ memories: [], routes: [], dropped: [] });
    expect(callModelMock).not.toHaveBeenCalled();
  });
});

describe('refineCandidates', () => {
  it('drops completion / progress narration by title', () => {
    const c = cand({ title: 'Rumble Editor Tools doc spine initialized', memory_type: 'reference' });
    expect(refineCandidates([c])).toHaveLength(0);
  });

  it('drops completion narration by body', () => {
    const c = cand({ title: 'Assets folder', body: "Assets/ folder is now indexed for semantic search.", memory_type: 'reference' });
    expect(refineCandidates([c])).toHaveLength(0);
  });

  it('converts an ADR-citing decision into a reference pointer', () => {
    const c = cand({
      title: 'UPM package-per-tool baseline',
      body: 'Uses a UPM package-per-tool architecture. Codified in ADR-001 and DDR-001.',
      memory_type: 'decision',
    });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('reference');
    expect(out[0].body).toContain('ADR-001');
    // the restated content is collapsed to a short pointer, not the full body
    expect(out[0].body.length).toBeLessThan(c.body.length + 10);
  });

  it('leaves a clean decision untouched', () => {
    const c = cand({ title: 'Odin soft dependency', body: 'Odin is a hard dependency only for some packages, not all.', memory_type: 'decision' });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('decision');
  });

  it('keeps a convention that merely contains a broad domain term', () => {
    const c = cand({ title: 'Knowledge extraction quality gate criteria', body: '3+ independent sources = high signal; refuse snippets without citation.', memory_type: 'convention' });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('convention');
  });

  it('keeps a decision that cites an ADR but carries its own rationale', () => {
    const c = cand({
      title: 'Knockback persistence is intentional',
      body: 'Knockback persistence is deliberate game feel, tuned over playtests and retained against feedback; the direction aligns with ADR-040 on combat readability.',
      memory_type: 'decision',
    });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('decision');
  });

  it('forces promotion_target to none on a restatement even if input had adr', () => {
    const c = cand({
      title: 'Project root resolution',
      body: 'Codified in ADR-051.',
      memory_type: 'decision',
      promotion_target: 'adr',
    });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].memory_type).toBe('reference');
    expect(out[0].promotion_target).toBe('none');
  });

  it('preserves promotion_target on a non-restatement candidate', () => {
    const c = cand({
      title: 'SQLite FTS5 for semantic search',
      body: 'Use SQLite FTS5 for full-text search. Avoids external search infra.',
      memory_type: 'insight',
      promotion_target: 'best_practice',
    });
    const out = refineCandidates([c]);
    expect(out).toHaveLength(1);
    expect(out[0].promotion_target).toBe('best_practice');
  });

  it('forces global scope for tool_quirk whatever the model says, in both parsers', () => {
    const q = { title: 'Q', body: 'b', scope: 'project' };
    const f = parseFindings(JSON.stringify([{ ...q, kind: 'tool-quirk', memory_type: 'tool_quirk' }, { ...q, kind: 'gotcha', memory_type: 'tool_quirk' }]));
    expect(f.memories.map(m => m.scope)).toEqual(['global', 'global']);
    const c = parseCandidates(JSON.stringify([{ ...q, memory_type: 'tool_quirk' }, { ...q, memory_type: 'insight' }]));
    expect(c.map(m => m.scope)).toEqual(['global', 'project']);
  });
});

describe('finding repo field', () => {
  it('parses repo on route kinds and lists the known repos in the prompt', () => {
    const raw = JSON.stringify([{ kind: 'bug', title: 'T', body: 'B', repo: ' lands-of-old ' }, { kind: 'bug', title: 'U', body: 'B' }]);
    expect(parseFindings(raw).routes.map((r) => r.about_repo)).toEqual(['lands-of-old', undefined]);
    expect(buildFindingsPrompt('x', { project: 'p', repos: ['a', 'b'] })).toContain('Known repos: a, b');
  });
});
