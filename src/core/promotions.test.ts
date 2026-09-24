import { describe, it, expect } from 'vitest';
import { openDatabase, initializeSchema } from './database.js';
import { insertMemory, type MemoryInput } from './memories.js';
import { recordRecallEvents } from './recall-events.js';
import { getPromotionCandidates } from './promotions.js';

function freshDb() {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  return db;
}

const base: Omit<MemoryInput, 'title' | 'body'> = {
  memory_type: 'decision',
  scope: 'project',
  project: 'projA',
  confidence: 0.8,
  decay_class: 'stable',
  review_status: 'approved',
  source_session_id: null,
  discovered_from: null,
  tags: [],
  promotion_target: 'adr',
};

describe('getPromotionCandidates usage gate', () => {
  it('hides flagged memories that were never recalled', () => {
    const db = freshDb();
    insertMemory(db, { ...base, title: 'Unused', body: 'never recalled decision' });
    expect(getPromotionCandidates(db)).toEqual([]);
    db.close();
  });

  it('shows a memory recalled 3+ times in the recall ledger', () => {
    const db = freshDb();
    const { id } = insertMemory(db, { ...base, title: 'Used', body: 'recalled decision' });
    for (let i = 0; i < 3; i++) recordRecallEvents(db, { sessionId: `s${i}`, source: 'prompt', memoryIds: [id], scores: [1] });
    expect(getPromotionCandidates(db).map(c => c.title)).toEqual(['Used']);
    db.close();
  });

  it('shows a memory judged helpful once', () => {
    const db = freshDb();
    const { id } = insertMemory(db, { ...base, title: 'Helped', body: 'helpful decision' });
    recordRecallEvents(db, { sessionId: 's1', source: 'prompt', memoryIds: [id], scores: [1] });
    db.prepare(`UPDATE recall_events SET helped = 1 WHERE memory_id = ?`).run(id);
    expect(getPromotionCandidates(db).map(c => c.title)).toEqual(['Helped']);
    db.close();
  });

  it('counts pre-ledger use_count/help_count history', () => {
    const db = freshDb();
    const { id } = insertMemory(db, { ...base, title: 'Old', body: 'old decision' });
    db.prepare(`UPDATE memories SET use_count = 3 WHERE id = ?`).run(id);
    expect(getPromotionCandidates(db).map(c => c.title)).toEqual(['Old']);
    db.close();
  });

  it('minUses: 0 disables the gate', () => {
    const db = freshDb();
    insertMemory(db, { ...base, title: 'Unused', body: 'never recalled decision' });
    expect(getPromotionCandidates(db, { minUses: 0 }).map(c => c.title)).toEqual(['Unused']);
    db.close();
  });
});
