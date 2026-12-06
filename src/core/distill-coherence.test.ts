import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, type MemoryInput } from './memories.js';
import { getNexusConfig } from './config.js';
import { clusterCoherence, isIncoherent, distillMemories } from './distill.js';

function freshDb() {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  return db;
}

function unit(...pairs: [number, number][]): Float32Array {
  const v = new Float32Array(1024);
  for (const [i, x] of pairs) v[i] = x;
  return v;
}
const vecA = unit([0, 1]);
const vecB = unit([0, 0.78], [1, Math.sqrt(1 - 0.78 * 0.78)]);
// D is 0.78 from A (joins A's cluster) but 0.608 from B: related to the seed, not to each other.
const vecD = unit([0, 0.78], [2, Math.sqrt(1 - 0.78 * 0.78)]);
const vecC = unit([3, 1]);

const embed = (text: string): Promise<Float32Array | null> =>
  Promise.resolve(text.includes('ALPHA') ? vecA : text.includes('BETA') ? vecB : text.includes('DELTA') ? vecD : vecC);
const fakeMerge = async () => JSON.stringify({
  title: 'Merged rule', body: 'ALPHA consolidated body', memory_type: 'convention',
  scope: 'project', decay_class: 'stable', tags: ['x'],
});
const confirmedGuard = async () => 'confirmed' as const;

const base: Omit<MemoryInput, 'title' | 'body'> = {
  memory_type: 'convention', scope: 'project', project: 'p', confidence: 0.8,
  decay_class: 'stable', review_status: 'approved',
  source_session_id: null, discovered_from: null, tags: [], promotion_target: 'none',
};
const liveCount = (db: ReturnType<typeof freshDb>) =>
  (db.prepare(`SELECT COUNT(*) c FROM memories WHERE superseded_by IS NULL`).get() as { c: number }).c;

async function withCoherence(min: number, fn: () => Promise<void>) {
  const cfg = getNexusConfig().distill;
  const prev = cfg.min_coherence;
  cfg.min_coherence = min;
  try { await fn(); } finally { cfg.min_coherence = prev; }
}

function seedThree(db: ReturnType<typeof freshDb>) {
  insertMemory(db, { ...base, title: 'One', body: 'ALPHA first', confidence: 0.9 });
  insertMemory(db, { ...base, title: 'Two', body: 'BETA second', confidence: 0.8 });
  insertMemory(db, { ...base, title: 'Three', body: 'DELTA third', confidence: 0.7 });
}

describe('size veto (distill.max_body_chars)', () => {
	const cfg = getNexusConfig().distill;
	const seedBig = (db: ReturnType<typeof freshDb>) => {
		insertMemory(db, { ...base, title: 'One', body: 'ALPHA ' + 'z'.repeat(cfg.max_body_chars), confidence: 0.9 });
		insertMemory(db, { ...base, title: 'Two', body: 'BETA second', confidence: 0.8 });
	};

	it('leaves a cluster unmerged when a source is over the cap, with no merge call', async () => {
		const db = freshDb();
		seedBig(db);
		let calls = 0;
		const r = await distillMemories(db, undefined, embed, async (system: string) => { if (system.startsWith('You consolidate')) calls++; return fakeMerge(); }, confirmedGuard);
		expect(r.sizeVetoed).toBe(1);
		expect(r.created).toBe(0);
		expect(calls).toBe(0);
		expect(liveCount(db)).toBe(2);
		db.close();
	});

	it('passes normal-sized sources', async () => {
		const db = freshDb();
		insertMemory(db, { ...base, title: 'One', body: 'ALPHA first', confidence: 0.9 });
		insertMemory(db, { ...base, title: 'Two', body: 'BETA second', confidence: 0.8 });
		const r = await distillMemories(db, undefined, embed, fakeMerge, confirmedGuard);
		expect(r.sizeVetoed).toBe(0);
		expect(r.created).toBe(1);
		db.close();
	});

	it('max_body_chars 0 disables the veto', async () => {
		const prev = cfg.max_body_chars;
		cfg.max_body_chars = 0;
		try {
			const db = freshDb();
			seedBig(db);
			const r = await distillMemories(db, undefined, embed, fakeMerge, confirmedGuard);
			expect(r.sizeVetoed).toBe(0);
			db.close();
		} finally { cfg.max_body_chars = prev; }
	});
});

describe('topic-coherence veto (distill.min_coherence)', () => {
  it('coherence helper: min pairwise cosine, 1 for fewer than two vectors', () => {
    expect(clusterCoherence([vecA])).toBe(1);
    expect(clusterCoherence([vecA, vecB, vecD])).toBeCloseTo(0.608, 2);
    expect(isIncoherent([vecA, vecB], 0.7)).toBe(false);
    expect(isIncoherent([vecA, vecB, vecD], 0.7)).toBe(true);
    expect(isIncoherent([vecA, vecC], 0)).toBe(false);
  });

  it('passes a cluster of on-topic vectors', async () => {
    await withCoherence(0.7, async () => {
      const db = freshDb();
      insertMemory(db, { ...base, title: 'One', body: 'ALPHA first', confidence: 0.9 });
      insertMemory(db, { ...base, title: 'Two', body: 'BETA second', confidence: 0.8 });
      const r = await distillMemories(db, undefined, embed, fakeMerge, confirmedGuard);
      expect(r.coherenceVetoed).toBe(0);
      expect(r.created).toBe(1);
      db.close();
    });
  });

  it('vetoes a cluster mixing unrelated topics: sources stay live, no merge call', async () => {
    await withCoherence(0.7, async () => {
      const db = freshDb();
      seedThree(db);
      let calls = 0;
      const countingMerge = async () => { calls++; return fakeMerge(); };
      const r = await distillMemories(db, undefined, embed, countingMerge, confirmedGuard);
      expect(r.coherenceVetoed).toBe(1);
      expect(r.created).toBe(0);
      expect(r.merged).toBe(0);
      expect(calls).toBe(0);
      expect(liveCount(db)).toBe(3);
      db.close();
    });
  });

  it('threshold 0 disables the veto', async () => {
    await withCoherence(0, async () => {
      const db = freshDb();
      seedThree(db);
      const r = await distillMemories(db, undefined, embed, fakeMerge, confirmedGuard);
      expect(r.coherenceVetoed).toBe(0);
      expect(r.created).toBe(1);
      db.close();
    });
  });
});
