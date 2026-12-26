import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getNexusConfig } from './config.js';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, type MemoryInput } from './memories.js';
import {
  recordRecallEvents, recordRecallVerdict, loadHelpRates, helpMultiplier,
  repointRecallEvents, getRecallLedgerStats, supersedeChain, redactPrompt,
} from './recall-events.js';
import { formatRecallLedger } from '../mcp/format.js';

// These suites cover judge-on behaviour; the shipped default is off.
beforeAll(() => { getNexusConfig().feedback.judge = 'on'; });
afterAll(() => { getNexusConfig().feedback.judge = 'off'; });

function freshDb() {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  return db;
}

const base: Omit<MemoryInput, 'title' | 'body'> = {
  memory_type: 'convention', scope: 'project', project: 'projA', confidence: 0.9,
  decay_class: 'stable', review_status: 'approved', source_session_id: null,
  discovered_from: null, tags: [], promotion_target: 'none',
};

const countEvents = (db: ReturnType<typeof freshDb>) =>
  (db.prepare(`SELECT COUNT(*) AS c FROM recall_events`).get() as { c: number }).c;

describe('recall ledger', () => {
  it('records one row per injected memory, in rank order', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['a', 'b'], scores: [0.9, 0.4] });

    const rows = db.prepare(`SELECT memory_id, rank, score, source, helped FROM recall_events ORDER BY rank`).all();
    expect(rows).toEqual([
      { memory_id: 'a', rank: 0, score: 0.9, source: 'prompt', helped: null },
      { memory_id: 'b', rank: 1, score: 0.4, source: 'prompt', helped: null },
    ]);
    db.close();
  });

  it('lands a verdict on the survivor when the injected memory was merged away before judging', () => {
    const db = freshDb();
    const old = insertMemory(db, { ...base, title: 'old', body: 'old body' }).id;
    const survivor = insertMemory(db, { ...base, title: 'new', body: 'new body' }).id;
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [old] });
    db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(survivor, old); // trigger repoints the ledger row

    expect(recordRecallVerdict(db, 's1', old, true)).toBe(1);
    expect(db.prepare(`SELECT memory_id, helped FROM recall_events`).get()).toEqual({ memory_id: survivor, helped: 1 });
    expect(supersedeChain(db, old)).toEqual([old, survivor]);
    db.close();
  });

  it('writes nothing for an empty injection', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'mcp', memoryIds: [] });
    expect(countEvents(db)).toBe(0);
    db.close();
  });

  it('attaches a verdict only to this session\'s unjudged rows', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['a'] });
    recordRecallEvents(db, { sessionId: 's2', source: 'prompt', memoryIds: ['a'] });

    expect(recordRecallVerdict(db, 's1', 'a', true)).toBe(1);
    expect(recordRecallVerdict(db, 's1', 'a', true)).toBe(0); // already judged

    const rows = db.prepare(`SELECT session_id, helped FROM recall_events ORDER BY session_id`).all();
    expect(rows).toEqual([{ session_id: 's1', helped: 1 }, { session_id: 's2', helped: null }]);
    db.close();
  });

  it('counts only judged events in help rates', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['a'] });
    recordRecallEvents(db, { sessionId: 's2', source: 'prompt', memoryIds: ['a'] });
    recordRecallEvents(db, { sessionId: 's3', source: 'prompt', memoryIds: ['a'] }); // never judged
    recordRecallVerdict(db, 's1', 'a', true);
    recordRecallVerdict(db, 's2', 'a', false);

    const rates = loadHelpRates(db);
    expect(rates.get('a')).toEqual({ uses: 2, helps: 1 });
    db.close();
  });

  it('scores an unjudged memory neutrally, a helpful one above it, an unhelpful one below', () => {
    expect(helpMultiplier(undefined)).toBe(1.0);
    expect(helpMultiplier({ uses: 0, helps: 0 })).toBe(1.0);
    expect(helpMultiplier({ uses: 4, helps: 4 })).toBeGreaterThan(1.0);
    expect(helpMultiplier({ uses: 4, helps: 0 })).toBeLessThan(1.0);
    // Smoothing keeps a single sample from swinging the score to the extremes.
    expect(helpMultiplier({ uses: 1, helps: 1 })).toBeLessThan(helpMultiplier({ uses: 10, helps: 10 }));
  });

  // 58% of every id ever injected is already superseded — without repointing,
  // distill throws the evidence away every time it merges.
  it('repoints a superseded memory\'s history onto its survivor', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['old'] });
    recordRecallVerdict(db, 's1', 'old', true);

    repointRecallEvents(db, 'old', 'new');

    expect(loadHelpRates(db).get('new')).toEqual({ uses: 1, helps: 1 });
    expect(loadHelpRates(db).has('old')).toBe(false);
    db.close();
  });

  it('follows a supersede automatically, whatever code path did the merge', () => {
    const db = freshDb();
    const survivor = insertMemory(db, { ...base, title: 'survivor', body: 'the merged memory body' });
    const old = insertMemory(db, { ...base, title: 'old', body: 'the memory that got merged away' });
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [old.id] });
    recordRecallVerdict(db, 's1', old.id, true);

    db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(survivor.id, old.id);

    expect(loadHelpRates(db).get(survivor.id)).toEqual({ uses: 1, helps: 1 });
    db.close();
  });

  // KNN filters superseded rows only AFTER taking the top-k, so dead vectors
  // starve live memories out of the results entirely.
  it('drops a superseded memory\'s vector so KNN stops returning it', async () => {
    const db = freshDb();
    const { embedMemory } = await import('./memories.js');
    const survivor = insertMemory(db, { ...base, title: 'survivor', body: 'the surviving memory' });
    const old = insertMemory(db, { ...base, title: 'old', body: 'the memory about to be superseded' });
    const vec = new Float32Array(1024).fill(0.01);
    await embedMemory(db, old.id, async () => vec);

    const before = db.prepare(`SELECT COUNT(*) AS c FROM memories_vec`).get() as { c: number };
    db.prepare(`UPDATE memories SET superseded_by = ? WHERE id = ?`).run(survivor.id, old.id);
    const after = db.prepare(`SELECT COUNT(*) AS c FROM memories_vec`).get() as { c: number };

    expect(before.c).toBe(1);
    expect(after.c).toBe(0);
    db.close();
  });

  it('reports ledger totals', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['a', 'b'] });
    recordRecallVerdict(db, 's1', 'a', true);

    const stats = getRecallLedgerStats(db);
    expect(stats.injections7d).toBe(2);
    expect(stats.injections30d).toBe(2);
    expect(stats.judged).toBe(1);
    expect(stats.helped).toBe(1);
    expect(stats.distinctMemories30d).toBe(2);
    db.close();
  });

  it('counts judged/helped only inside the 30d window', () => {
    const db = freshDb();
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['old', 'new1', 'new2'] });
    db.prepare(`UPDATE recall_events SET helped = 1, judged_at = datetime('now')`).run();
    db.prepare(`UPDATE recall_events SET ts = datetime('now','-40 days') WHERE memory_id = 'old'`).run();
    db.prepare(`UPDATE recall_events SET helped = 0 WHERE memory_id = 'new2'`).run();

    const stats = getRecallLedgerStats(db);
    expect(stats.injections30d).toBe(2);
    expect(stats.judged).toBe(2);
    expect(stats.helped).toBe(1);
    db.close();
  });
});

describe('follow-up injections in the ledger stats', () => {
  it('are counted apart and left out of the helped rate', () => {
    const db = freshDb();
    const id = (title: string) => insertMemory(db, { ...base, title, body: `${title} body` }).id;
    const ids = { normal: id('normal'), long: id('long'), follow: id('follow'), mcp: id('mcp') };
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [ids.normal], prompt: 'why does the nightly build fail' });
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [ids.long], prompt: 'explain ' + 'x'.repeat(400) });
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [ids.follow], prompt: 'commit  and\npush' });
    recordRecallEvents(db, { sessionId: 's1', source: 'mcp', memoryIds: [ids.mcp] });
    recordRecallVerdict(db, 's1', ids.normal, true);
    recordRecallVerdict(db, 's1', ids.long, true);
    recordRecallVerdict(db, 's1', ids.follow, false);
    recordRecallVerdict(db, 's1', ids.mcp, true);

    const stats = getRecallLedgerStats(db);
    expect(stats).toMatchObject({ injections30d: 4, followUps30d: 1, judged: 3, helped: 3 });
    expect(stats.byRank).toEqual([{ rank: 0, judged: 2, helped: 2 }]);
    expect(stats.byGroup.filter(g => g.dim === 'source').sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      { dim: 'source', key: 'follow-up', judged: 1, helped: 0 },
      { dim: 'source', key: 'mcp', judged: 1, helped: 1 },
      { dim: 'source', key: 'prompt', judged: 2, helped: 2 },
    ]);
    const line = formatRecallLedger(stats);
    expect(line).toContain('4 (30d) (1 follow-ups, left out of the rates) across 4 memories');
    expect(line).toContain('judged 100%, helped 100%');
    db.close();
  });
});

describe('recall ledger prompt column', () => {
  it('stores the prompt redacted and truncated for prompt source only', () => {
    const db = freshDb();
    const long = 'why does the build fail ' + 'x'.repeat(400);
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: ['a'], prompt: long });
    recordRecallEvents(db, { sessionId: 's1', source: 'mcp', memoryIds: ['b'], prompt: 'ignored' });
    const rows = db.prepare(`SELECT memory_id, prompt FROM recall_events ORDER BY id`).all() as { memory_id: string; prompt: string | null }[];
    expect(rows[0].prompt).toHaveLength(300);
    expect(rows[1].prompt).toBeNull();
    db.close();
  });

  it('redacts credential-shaped text', () => {
    expect(redactPrompt('use key sk-ant-api03-abcdefghijklmnopqrstuvwx now')).toBe('use key [REDACTED] now');
    expect(redactPrompt('export API_KEY=abcd1234efgh5678')).toBe('export API_KEY=[REDACTED]');
    expect(redactPrompt('db at postgres://bob:hunter2secret@host/x')).toBe('db at postgres://bob:[REDACTED]@host/x');
    expect(redactPrompt('fix the recall hook')).toBe('fix the recall hook');
  });
});
