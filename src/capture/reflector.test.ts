import { describe, it, expect, vi } from 'vitest';
import { writeFileSync, mkdtempSync, mkdirSync, existsSync, readdirSync, readFileSync } from 'fs';
import { join, basename } from 'path';
import { tmpdir } from 'os';
import { openDatabase, initializeSchema } from '../core/database.js';
import { reflect } from './reflector.js';
import * as reflectorModule from './reflector.js';
import type { MemoryCandidate, RouteFinding } from './extract.js';
import { SECRET_SAMPLES, BENIGN_SAMPLES, SECRET_WINDOW_TEXT } from './secrets.fixtures.js';
import type { RedactionMode, RedactionResult } from './secrets.js';
import type { ParallelCompactResult } from './vcc-bridge.js';

function makeTranscript(entries: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-rx-'));
  const p = join(dir, 'transcript.jsonl');
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return p;
}

const userMsg = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const asstMsg = (content: unknown) => ({ type: 'assistant', message: { role: 'assistant', content } });

// A transcript that passes the Observer gate (contains a correction marker).
const SIGNAL_TRANSCRIPT = [
  userMsg("no, don't use global variables here"),
  asstMsg([{ type: 'text', text: 'Understood — dependency injection instead.' }]),
  userMsg('also prefer async/await over raw promises'),
  asstMsg([{ type: 'text', text: 'Noted.' }]),
];

/** Deterministic distinct pseudo-vector per text. */
function vecFromText(text: string): Float32Array {
  const v = new Float32Array(1024);
  let seed = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) seed = ((seed ^ text.charCodeAt(i)) * 16777619) >>> 0;
  for (let i = 0; i < 1024; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    v[i] = seed / 0xffffffff - 0.5;
  }
  return v;
}
const FIXED_VEC = (() => {
  const v = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) v[i] = ((i % 7) + 1) / 10;
  return v;
})();

const candA: MemoryCandidate = {
  title: 'No global variables', body: 'Avoid global variables in this project; use dependency injection instead.',
  memory_type: 'convention', scope: 'project', decay_class: 'stable', confidence: 0.9, tags: ['style'], promotion_target: 'none',
};
const candB: MemoryCandidate = {
  title: 'Async over promises', body: 'Prefer async/await syntax over raw promise chains for readability.',
  memory_type: 'preference', scope: 'global', decay_class: 'stable', confidence: 0.9, tags: ['style'], promotion_target: 'none',
};
const candC: MemoryCandidate = {
  title: 'No globals restated', body: 'Global state is discouraged here — inject dependencies through constructors.',
  memory_type: 'convention', scope: 'project', decay_class: 'stable', confidence: 0.9, tags: ['style'], promotion_target: 'none',
};

function freshDb() {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  return db;
}
const countMemories = (db: ReturnType<typeof freshDb>) =>
  (db.prepare(`SELECT COUNT(*) AS c FROM memories`).get() as { c: number }).c;

describe('reflect', () => {
  it('extracts and inserts distinct memories, advancing the cursor', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's1', transcript_path: p, project: 'proj' },
      { extract: async () => [candA, candB], embed: async (t) => vecFromText(t) });

    expect(r.skipped).toBe(false);
    expect(r.inserted).toBe(2);
    expect(r.merged).toBe(0);
    expect(countMemories(db)).toBe(2);

    const cursor = (db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id='s1'`).get() as { last_reflected_index: number }).last_reflected_index;
    expect(cursor).toBe(SIGNAL_TRANSCRIPT.length);

    const approved = (db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE review_status='approved'`).get() as { c: number }).c;
    expect(approved).toBe(2); // confidence 0.9 >= auto-approve threshold
    db.close();
  });

  it('returns touchedIds naming every inserted/merged memory, for scoped export', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's1b', transcript_path: p, project: 'proj' },
      { extract: async () => [candA, candB], embed: async (t) => vecFromText(t) });

    const ids = (db.prepare(`SELECT id FROM memories`).all() as { id: string }[]).map((row) => row.id).sort();
    expect(r.touchedIds.slice().sort()).toEqual(ids);
    db.close();
  });

  // The 2026-09 capture outage: an expired `claude` login made every model
  // call fail, callModel swallowed it into '', extract returned [], and the
  // cursor advanced anyway — so every window processed during the outage was
  // skipped permanently. A failed call must leave the cursor where it was.
  it('leaves the cursor untouched when the extractor fails', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's-fail', transcript_path: p, project: 'proj' },
      { extract: async () => { throw new Error('Not logged in · Please run /login'); }, embed: async (t) => vecFromText(t) });

    expect(r.extraction_failed).toBe(true);
    expect(r.inserted).toBe(0);
    const cursor = (db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id='s-fail'`).get() as { last_reflected_index: number }).last_reflected_index;
    expect(cursor).toBe(0);
    db.close();
  });

  it('advances the cursor when the extractor legitimately finds nothing', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's-empty', transcript_path: p, project: 'proj' },
      { extract: async () => [], embed: async (t) => vecFromText(t) });

    expect(r.extraction_failed).toBeFalsy();
    const cursor = (db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id='s-empty'`).get() as { last_reflected_index: number }).last_reflected_index;
    expect(cursor).toBe(SIGNAL_TRANSCRIPT.length);
    db.close();
  });

  // Stop fires after every assistant turn, so capture ran up to 2 Haiku calls
  // per turn on near-identical windows. Small windows wait for more material
  // unless the caller forces (SessionEnd/PreCompact), and the cursor is held
  // so nothing is lost by waiting.
  it('defers a small window on a Stop firing, without advancing the cursor', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const extract = vi.fn(async () => [candA]);
    const r = await reflect(db, { session_id: 's-throttle', transcript_path: p, project: 'proj', minNewLines: 100 },
      { extract, embed: async (t) => vecFromText(t) });

    expect(r.skipped).toBe(true);
    expect(r.deferred).toBe(true);
    expect(extract).not.toHaveBeenCalled();
    const cursor = (db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id='s-throttle'`).get() as { last_reflected_index: number }).last_reflected_index;
    expect(cursor).toBe(0);
    db.close();
  });

  it('processes a small window anyway when the caller forces it', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's-forced', transcript_path: p, project: 'proj', minNewLines: 100, force: true },
      { extract: async () => [candA], embed: async (t) => vecFromText(t) });

    expect(r.deferred).toBeFalsy();
    expect(r.inserted).toBe(1);
    db.close();
  });

  // Two runners on the same session paid for the same Haiku call twice, and
  // the slower one could write back an older cursor.
  it('refuses to run while another runner holds the session', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const slowExtract = vi.fn(async () => {
      await new Promise(r => setTimeout(r, 50));
      return [candA];
    });

    const [first, second] = await Promise.all([
      reflect(db, { session_id: 's-lock', transcript_path: p, project: 'proj' }, { extract: slowExtract, embed: async (t) => vecFromText(t) }),
      reflect(db, { session_id: 's-lock', transcript_path: p, project: 'proj' }, { extract: slowExtract, embed: async (t) => vecFromText(t) }),
    ]);

    const busy = [first, second].filter(r => r.busy);
    expect(busy).toHaveLength(1);
    expect(slowExtract).toHaveBeenCalledTimes(1);
    db.close();
  });

  // The corpus holds 1,287 live global memories, many of them book and
  // philosophy notes: the extraction prompt sends anything not strictly
  // project-specific to global, where it pollutes every other project.
  it('keeps a global-scoped insight out of the global bank', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const globalInsight = { ...candA, title: 'A general principle', body: 'Craftsman mindset beats passion mindset in career capital.', memory_type: 'insight' as const, scope: 'global' as const };
    await reflect(db, { session_id: 's-scope', transcript_path: p, project: 'proj' },
      { extract: async () => [globalInsight], embed: async (t) => vecFromText(t) });

    const row = db.prepare(`SELECT scope, project FROM memories WHERE title = 'A general principle'`).get() as { scope: string; project: string };
    expect(row.scope).toBe('project');
    expect(row.project).toBe('proj');
    db.close();
  });

  it('still allows global scope for the types that are genuinely cross-project', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const pref = { ...candB, title: 'Commit style', body: 'Never add co-author trailers to commits.', memory_type: 'preference' as const, scope: 'global' as const };
    await reflect(db, { session_id: 's-scope2', transcript_path: p, project: 'proj' },
      { extract: async () => [pref], embed: async (t) => vecFromText(t) });

    const row = db.prepare(`SELECT scope FROM memories WHERE title = 'Commit style'`).get() as { scope: string };
    expect(row.scope).toBe('global');
    db.close();
  });

  // A window bigger than one extractor chunk must be extracted in full. The
  // old path cropped to the most recent 60k characters and advanced the
  // cursor past the rest, so the front of every long session was dropped.
  it('extracts every chunk of an oversized window, including the oldest', async () => {
    const db = freshDb();
    const bulky = (marker: string) => userMsg(`${marker} ${'x'.repeat(20_000)}`);
    const p = makeTranscript([
      bulky('OLDEST_MARKER'),
      ...SIGNAL_TRANSCRIPT,
      bulky('MIDDLE_MARKER'),
      bulky('NEWEST_MARKER'),
    ]);

    const seen = new Set<string>();
    const extract = vi.fn(async (text: string) => {
      const markers = ['OLDEST_MARKER', 'MIDDLE_MARKER', 'NEWEST_MARKER'].filter(m => text.includes(m));
      for (const m of markers) seen.add(m);
      return markers.includes('OLDEST_MARKER') ? [candA] : [];
    });

    const r = await reflect(db, { session_id: 's-chunked', transcript_path: p, project: 'proj' },
      { extract, embed: async (t) => vecFromText(t) });

    expect(extract.mock.calls.length).toBeGreaterThan(1);
    expect([...seen].sort()).toEqual(['MIDDLE_MARKER', 'NEWEST_MARKER', 'OLDEST_MARKER']);
    // The memory that only existed in the oldest chunk survived.
    expect(r.inserted).toBe(1);
    db.close();
  });

  it('holds the cursor when a later chunk fails, so no chunk is silently skipped', async () => {
    const db = freshDb();
    const bulky = (marker: string) => userMsg(`${marker} ${'x'.repeat(20_000)}`);
    const p = makeTranscript([bulky('A'), ...SIGNAL_TRANSCRIPT, bulky('B'), bulky('C')]);

    let call = 0;
    const extract = vi.fn(async () => {
      call++;
      if (call === 2) throw new Error('model unavailable mid-window');
      return [candA];
    });

    const r = await reflect(db, { session_id: 's-chunk-fail', transcript_path: p, project: 'proj' },
      { extract, embed: async (t) => vecFromText(t) });

    expect(r.extraction_failed).toBe(true);
    const cursor = (db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id='s-chunk-fail'`).get() as { last_reflected_index: number }).last_reflected_index;
    expect(cursor).toBe(0);
    db.close();
  });

  it('skips a trivial window via the Observer gate', async () => {
    const db = freshDb();
    const p = makeTranscript([userMsg('hi')]);
    const r = await reflect(db, { session_id: 's2', transcript_path: p, project: 'proj' },
      { extract: async () => [candA], embed: async (t) => vecFromText(t) });

    expect(r.skipped).toBe(true);
    expect(r.inserted).toBe(0);
    expect(countMemories(db)).toBe(0);
    db.close();
  });

  /**
   * The origin gate's central safety property is "an excluded session never
   * reaches the extractor". Asserting that on a trivial transcript would be
   * vacuous — the Observer gate already suppresses extraction there, so the test
   * would pass even if the origin gate ran AFTER extraction (or not at all).
   * Both cases below therefore share one signal-bearing body and differ ONLY in
   * the origin marker; the control case is what proves the fixture would
   * otherwise reach the extractor.
   */
  const SCHED_MARKER = '<scheduled-task name="nexus-memory-distill" file="x">sweep</scheduled-task>';
  const schedTranscript = (marker: string) => [
    userMsg(`${marker}no, don't use global variables here`),
    ...SIGNAL_TRANSCRIPT.slice(1),
  ];

  it('control — the same transcript without the marker DOES reach the extractor', async () => {
    const db = freshDb();
    const p = makeTranscript(schedTranscript(''));
    let called = false;
    const r = await reflect(db, { session_id: 'sched-control', transcript_path: p, project: 'proj' },
      { extract: async () => { called = true; return []; }, embed: async () => null });

    expect(called).toBe(true);
    expect(r.skipped).toBe(false);
    expect(r.excluded_reason).toBeUndefined();
    db.close();
  });

  it('never extracts from a denylisted scheduled-task session', async () => {
    const db = freshDb();
    const p = makeTranscript(schedTranscript(SCHED_MARKER));
    let called = false;
    const r = await reflect(db, { session_id: 'sched-1', transcript_path: p, project: 'proj' },
      { extract: async () => { called = true; return []; }, embed: async () => null });

    expect(called).toBe(false);
    expect(r.skipped).toBe(true);
    expect(r.excluded_reason).toBe('scheduled-task:nexus-memory-distill');
    db.close();
  });

  it('does not re-process transcript lines on a second run', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const deps = { extract: async () => [candA], embed: async (t: string) => vecFromText(t) };

    await reflect(db, { session_id: 's3', transcript_path: p, project: 'proj' }, deps);
    const r2 = await reflect(db, { session_id: 's3', transcript_path: p, project: 'proj' }, deps);

    expect(r2.skipped).toBe(true);
    expect(r2.newLines).toBe(0);
    expect(countMemories(db)).toBe(1);
    db.close();
  });

  it('merges an exact-duplicate candidate instead of re-inserting', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const r = await reflect(db, { session_id: 's4', transcript_path: p, project: 'proj' },
      { extract: async () => [candA, candA], embed: async (t) => vecFromText(t) });

    expect(r.inserted).toBe(1);
    expect(r.merged).toBe(1);
    expect(countMemories(db)).toBe(1);
    db.close();
  });

  it('merges a semantically near-duplicate candidate', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    // Fixed embedder => every memory embeds identically => second candidate is a near-dup.
    const r = await reflect(db, { session_id: 's5', transcript_path: p, project: 'proj' },
      { extract: async () => [candA, candC], embed: async () => FIXED_VEC });

    expect(r.inserted).toBe(1);
    expect(r.merged).toBe(1);
    expect(countMemories(db)).toBe(1);
    db.close();
  });

  it('marks low-confidence memories pending review', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    await reflect(db, { session_id: 's6', transcript_path: p, project: 'proj' },
      { extract: async () => [{ ...candA, confidence: 0.5 }], embed: async (t) => vecFromText(t) });

    const status = (db.prepare(`SELECT review_status FROM memories LIMIT 1`).get() as { review_status: string }).review_status;
    expect(status).toBe('pending');
    db.close();
  });

  it('extracts from the condensed window text and never calls compactWindowLines', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    let receivedText = '';
    let vccCalled = false;
    const fakeVcc = {
      compactWindowLines: () => { vccCalled = true; return { ok: true as const, text: 'compacted' }; },
      compactFileInPlace: () => ({ ok: true as const, text: 'shrunk' }),
    };

    await reflect(db, { session_id: 's7', transcript_path: p, project: 'proj' }, {
      extract: async (text) => { receivedText = text; return [candA]; },
      embed: async (t) => vecFromText(t),
      vcc: fakeVcc,
    });

    expect(vccCalled).toBe(false);
    expect(receivedText).toContain("no, don't use global variables here");
    db.close();
  });

  it('extracts every condensed chunk when the window needs more than one chunk', async () => {
    const db = freshDb();
    const filler = 'x'.repeat(2_000);
    const big = [userMsg("FIRST-MESSAGE no, don't use global variables here")];
    for (let i = 0; i < 40; i++) {
      big.push(asstMsg([{ type: 'text', text: `turn ${i} ${filler}` }]));
      big.push(userMsg(`follow-up ${i}`));
    }
    const p = makeTranscript(big);
    const received: string[] = [];

    await reflect(db, { session_id: 's-big', transcript_path: p, project: 'proj' }, {
      extract: async (text) => { received.push(text); return []; },
      embed: async (t) => vecFromText(t),
    });

    expect(received.length).toBeGreaterThan(1);
    expect(received[0]).toContain('FIRST-MESSAGE');
    db.close();
  });

  // The post-extraction compactFileInPlace() call site was permanently retired from
  // reflect() (ADR-015, reaffirmed by ADR-20260820190143-a5) -- compactToParallelFile
  // below is the live post-extraction shrink mechanism. Tests that DI-inject a fake
  // compactFileInPlace and assert on vcc_shrunk_at were removed here: one was
  // genuinely red (asserting a call that no longer happens), two passed vacuously
  // (asserting the absence of a call that's now unconditionally absent).

  describe('end-of-reflect() parallel-compact trigger (VCC_PARALLEL_COMPACT_BYTES)', () => {
    // Fallback mirrors task-010's planned literal (200_000). Read dynamically off
    // the module namespace so this suite is RED (undefined threshold, no export
    // yet) without crashing, and self-corrects to the real value once task-010
    // lands — per impl-spec: "exceeds the exported VCC_PARALLEL_COMPACT_BYTES".
    const THRESHOLD = (reflectorModule as unknown as { VCC_PARALLEL_COMPACT_BYTES?: number })
      .VCC_PARALLEL_COMPACT_BYTES ?? 200_000;

    // Comfortably over any plausible threshold regardless of JSON-escaping overhead.
    const BIG_TEXT = 'a'.repeat(THRESHOLD + 50_000);
    const bigTranscript = () => [...SIGNAL_TRANSCRIPT, userMsg(BIG_TEXT), asstMsg([{ type: 'text', text: 'ok' }])];

    function fakeVccWith(
      compactToParallelFile: (jsonlPath: string, opts?: { timeoutMs?: number }) => ParallelCompactResult
    ) {
      return {
        compactWindowLines: () => ({ ok: true as const, text: 'compacted' }),
        compactFileInPlace: () => ({ ok: true as const, text: 'shrunk' }),
        compactToParallelFile,
      };
    }

    it('calls compactToParallelFile and updates sessions.vcc_shrunk_path when the window exceeds the threshold', async () => {
      const db = freshDb();
      const p = makeTranscript(bigTranscript());
      let called = false;
      let calledWith: string | undefined;
      const fakeVcc = fakeVccWith((jsonlPath: string) => {
        called = true;
        calledWith = jsonlPath;
        return { ok: true as const, path: '/tmp/session-big.vcc-shrunk.jsonl' };
      });

      const r = await reflect(db, { session_id: 'vcc-big', transcript_path: p, project: 'proj' },
        { extract: async () => [candA], embed: async (t) => vecFromText(t), vcc: fakeVcc });

      expect(r.skipped).toBe(false);
      expect(called).toBe(true);
      expect(calledWith).toBe(p);

      const row = db.prepare(`SELECT vcc_shrunk_path FROM sessions WHERE session_id = 'vcc-big'`)
        .get() as { vcc_shrunk_path: string | null };
      expect(row.vcc_shrunk_path).toBe('/tmp/session-big.vcc-shrunk.jsonl');
      db.close();
    });

    it('does not call compactToParallelFile and leaves vcc_shrunk_path untouched when the window is at or under the threshold', async () => {
      const db = freshDb();
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      let called = false;
      const fakeVcc = fakeVccWith(() => {
        called = true;
        return { ok: true as const, path: '/tmp/should-not-be-called.jsonl' };
      });

      await reflect(db, { session_id: 'vcc-small', transcript_path: p, project: 'proj' },
        { extract: async () => [candA], embed: async (t) => vecFromText(t), vcc: fakeVcc });

      expect(called).toBe(false);
      const row = db.prepare(`SELECT vcc_shrunk_path FROM sessions WHERE session_id = 'vcc-small'`)
        .get() as { vcc_shrunk_path: string | null };
      expect(row.vcc_shrunk_path).toBeNull();
      db.close();
    });

    it('on a forced compactToParallelFile failure, leaves vcc_shrunk_path NULL, logs via console.error, and does not throw or change the normal return value', async () => {
      const db = freshDb();
      const p = makeTranscript(bigTranscript());
      const fakeVcc = fakeVccWith(() => ({ ok: false as const, error: 'boom — forced compactToParallelFile failure' }));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      let r: Awaited<ReturnType<typeof reflect>> | undefined;
      let escaped: unknown;
      try {
        r = await reflect(db, { session_id: 'vcc-fail', transcript_path: p, project: 'proj' },
          { extract: async () => [candA], embed: async (t) => vecFromText(t), vcc: fakeVcc });

        expect(escaped).toBeUndefined();
        expect(r).toBeDefined();
        expect(r!.skipped).toBe(false);
        expect(r!.inserted).toBe(1);
        expect(errorSpy).toHaveBeenCalled();

        const row = db.prepare(`SELECT vcc_shrunk_path FROM sessions WHERE session_id = 'vcc-fail'`)
          .get() as { vcc_shrunk_path: string | null };
        expect(row.vcc_shrunk_path).toBeNull();
      } catch (err) {
        escaped = err;
        throw err;
      } finally {
        errorSpy.mockRestore();
        db.close();
      }
    });
  });

  describe('Gate 1 — pre-extraction secret redaction (D-005)', () => {
    // Strict-mode kinds per architecture.md's SECRET_PATTERNS table (mode: 'strict').
    // Gate 1 runs redactSecrets(extractionText, 'strict'), so only these kinds are
    // guaranteed scrubbed before extract() sees the text.
    const STRICT_KINDS = new Set([
      'private_key_block', 'aws_access_key', 'github_token', 'github_pat',
      'slack_token', 'slack_webhook', 'stripe_key', 'anthropic_key',
      'openai_key', 'google_api_key', 'npm_token',
    ]);
    const strictSamples = SECRET_SAMPLES.filter((s) => STRICT_KINDS.has(s.kind));

    const SECRET_TRANSCRIPT = [
      ...SIGNAL_TRANSCRIPT,
      userMsg(SECRET_WINDOW_TEXT),
      asstMsg([{ type: 'text', text: 'Noted, will follow up on the rotations.' }]),
    ];

    function assertGate1Scrubbed(receivedText: string) {
      for (const s of strictSamples) {
        expect(receivedText).not.toContain(s.value);
      }
      expect(receivedText).toMatch(/\[REDACTED:[a-z_]+\]/);
      for (const b of BENIGN_SAMPLES) {
        expect(receivedText).toContain(b.value);
      }
    }

    it('scrubs strict-kind secrets from extractor input', async () => {
      const db = freshDb();
      const p = makeTranscript(SECRET_TRANSCRIPT);
      let receivedText = '';

      await reflect(db, { session_id: 'sec-gate1', transcript_path: p, project: 'proj' }, {
        extract: async (text) => { receivedText = text; return []; },
        embed: async () => null,
      });

      assertGate1Scrubbed(receivedText);
      db.close();
    });
  });

  describe('Gate 2 — post-extraction secret redaction (D-010, D-012)', () => {
    const awsSample = SECRET_SAMPLES.find((s) => s.kind === 'aws_access_key')!;
    const ghSample = SECRET_SAMPLES.find((s) => s.kind === 'github_token')!;
    const stripeSample = SECRET_SAMPLES.find((s) => s.kind === 'stripe_key')!;
    const INSIGHT_SENTENCE =
      'Rotate compromised keys immediately and audit IAM permissions after every incident.';

    // Body deliberately mixes a real secret with durable insight prose (task-021 spec):
    // the insight sentence must survive verbatim while the secret is scrubbed.
    const secretCand: MemoryCandidate = {
      title: `AWS key rotation needed: ${awsSample.value}`,
      body: `${INSIGHT_SENTENCE} The leaked GitHub token was ${ghSample.value} and must be revoked.`,
      memory_type: 'convention',
      scope: 'project',
      decay_class: 'stable',
      confidence: 0.9,
      tags: ['security', stripeSample.value, 'incident-response'],
      promotion_target: 'none',
    };

    it('redacts title/body/tags before insertMemory, preserves insight prose, drops offending tags, and embeds redacted body', async () => {
      const db = freshDb();
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      let embedText = '';
      const r = await reflect(db, { session_id: 'gate2-1', transcript_path: p, project: 'proj' }, {
        extract: async () => [secretCand],
        embed: async (t) => { embedText = t; return vecFromText(t); },
      });

      expect(r.inserted).toBe(1);

      const row = db.prepare(`SELECT title, body, tags FROM memories LIMIT 1`).get() as {
        title: string; body: string; tags: string;
      };

      // Secrets scrubbed from title and body.
      expect(row.title).not.toContain(awsSample.value);
      expect(row.body).not.toContain(ghSample.value);
      expect(row.title).toMatch(/\[REDACTED:[a-z_]+\]/);
      expect(row.body).toMatch(/\[REDACTED:[a-z_]+\]/);

      // Durable insight sentence survives verbatim alongside the redacted secret.
      expect(row.body).toContain(INSIGHT_SENTENCE);

      // Offending tag dropped (D-010: drop, never placeholder-substitute),
      // clean tags survive. tags is stored JSON.stringify'd (memories.ts) and
      // only JSON.parse'd by getMemory — this raw SELECT needs the same parse.
      const tags = JSON.parse(row.tags) as string[];
      expect(tags).not.toContain(stripeSample.value);
      expect(tags).not.toEqual(expect.arrayContaining([expect.stringContaining('[REDACTED:')]));
      expect(tags).toEqual(['security', 'incident-response']);

      // embed() observed the redacted body — neither the vector nor the
      // content-addressed id (computed from the same rewritten candidate array,
      // D-012) can derive from secret text.
      expect(embedText).not.toContain(ghSample.value);
      expect(embedText).not.toContain(awsSample.value);
      expect(embedText).toContain(INSIGHT_SENTENCE);
      expect(embedText).toMatch(/\[REDACTED:[a-z_]+\]/);

      db.close();
    });
  });

  describe('ReflectResult observability — redactions / redaction_kinds (D-007, D-008)', () => {
    const gate1Secret = SECRET_SAMPLES.find((s) => s.kind === 'aws_access_key')!;
    const gate2Secret = SECRET_SAMPLES.find((s) => s.kind === 'stripe_key')!;

    // One strict-kind secret sitting in the raw window text (caught by gate 1),
    // plus one full-kind secret in a returned candidate's tag (caught by gate 2,
    // and dropped per D-010 rather than placeholder-substituted). Two known spans,
    // two distinct kinds — lets the count/kind-list assertions be exact.
    const OBS_TRANSCRIPT = [
      ...SIGNAL_TRANSCRIPT,
      userMsg(`Rotate this leaked key: ${gate1Secret.value}`),
      asstMsg([{ type: 'text', text: 'Will rotate now.' }]),
    ];
    const candWithSecretTag: MemoryCandidate = {
      title: 'Rotate stripe key',
      body: 'Stripe key needs rotation soon.',
      memory_type: 'convention',
      scope: 'project',
      decay_class: 'stable',
      confidence: 0.9,
      tags: ['ops', gate2Secret.value],
      promotion_target: 'none',
    };

    it('reports the raw span count and sorted unique kind list across both gates on the full path', async () => {
      const db = freshDb();
      const p = makeTranscript(OBS_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'obs-full', transcript_path: p, project: 'proj' },
        { extract: async () => [candWithSecretTag], embed: async (t) => vecFromText(t) });

      expect(r.redactions).toBe(2);
      expect(r.redaction_kinds).toEqual(['aws_access_key', 'stripe_key']);
      db.close();
    });

    it('reports zero redactions and an empty kind list on a clean window', async () => {
      const db = freshDb();
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'obs-clean', transcript_path: p, project: 'proj' },
        { extract: async () => [candA], embed: async (t) => vecFromText(t) });

      expect(r.redactions).toBe(0);
      expect(r.redaction_kinds).toEqual([]);
      db.close();
    });

    it('leaves redactions/redaction_kinds undefined on the origin-gate early return', async () => {
      const db = freshDb();
      const p = makeTranscript(schedTranscript(SCHED_MARKER));
      const r = await reflect(db, { session_id: 'obs-origin-gate', transcript_path: p, project: 'proj' },
        { extract: async () => [], embed: async () => null });

      expect(r.skipped).toBe(true);
      expect(r.redactions).toBeUndefined();
      expect(r.redaction_kinds).toBeUndefined();
      db.close();
    });

    it('leaves redactions/redaction_kinds undefined on the Observer-gate early return', async () => {
      const db = freshDb();
      const p = makeTranscript([userMsg('hi')]);
      const r = await reflect(db, { session_id: 'obs-observer-gate', transcript_path: p, project: 'proj' },
        { extract: async () => [candA], embed: async (t) => vecFromText(t) });

      expect(r.skipped).toBe(true);
      expect(r.redactions).toBeUndefined();
      expect(r.redaction_kinds).toBeUndefined();
      db.close();
    });

    describe('summary log line', () => {
      it('logs exactly one redaction summary line, with no secret value in the log arguments', async () => {
        const db = freshDb();
        const p = makeTranscript(OBS_TRANSCRIPT);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await reflect(db, { session_id: 'obs-log-hit', transcript_path: p, project: 'proj' },
            { extract: async () => [candWithSecretTag], embed: async (t) => vecFromText(t) });

          const redactionLines = logSpy.mock.calls.filter(
            (call) => typeof call[0] === 'string' && call[0].includes('redacted') && call[0].includes('secret span')
          );
          expect(redactionLines).toHaveLength(1);

          for (const call of logSpy.mock.calls) {
            for (const arg of call) {
              expect(String(arg)).not.toContain(gate1Secret.value);
              expect(String(arg)).not.toContain(gate2Secret.value);
            }
          }
        } finally {
          logSpy.mockRestore();
          db.close();
        }
      });

      it('logs no redaction summary line when redactions === 0', async () => {
        const db = freshDb();
        const p = makeTranscript(SIGNAL_TRANSCRIPT);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await reflect(db, { session_id: 'obs-log-miss', transcript_path: p, project: 'proj' },
            { extract: async () => [candA], embed: async (t) => vecFromText(t) });

          const redactionLines = logSpy.mock.calls.filter(
            (call) => typeof call[0] === 'string' && call[0].includes('redacted') && call[0].includes('secret span')
          );
          expect(redactionLines).toHaveLength(0);
        } finally {
          logSpy.mockRestore();
          db.close();
        }
      });
    });
  });

  describe('Fail-open — deps.redact throwing (D-002, D-009)', () => {
    const awsSample = SECRET_SAMPLES.find((s) => s.kind === 'aws_access_key')!;
    const ghSample = SECRET_SAMPLES.find((s) => s.kind === 'github_token')!;
    const stripeSample = SECRET_SAMPLES.find((s) => s.kind === 'stripe_key')!;

    const throwingCand: MemoryCandidate = {
      title: `AWS key rotation needed: ${awsSample.value}`,
      body: `The leaked GitHub token was ${ghSample.value} and must be revoked.`,
      memory_type: 'convention',
      scope: 'project',
      decay_class: 'stable',
      confidence: 0.9,
      tags: ['security', stripeSample.value],
      promotion_target: 'none',
    };

    const FAIL_OPEN_TRANSCRIPT = [
      ...SIGNAL_TRANSCRIPT,
      userMsg(SECRET_WINDOW_TEXT),
      asstMsg([{ type: 'text', text: 'Noted, will follow up on the rotations.' }]),
    ];

    it('resolves without rejecting when deps.redact throws unconditionally, leaving extractor input and inserted candidate text unmodified', async () => {
      const db = freshDb();
      const p = makeTranscript(FAIL_OPEN_TRANSCRIPT);
      let receivedText = '';
      const alwaysThrows = (_text: string, _mode?: RedactionMode): RedactionResult => {
        throw new Error('boom — forced redact failure (always)');
      };

      let r: Awaited<ReturnType<typeof reflect>> | undefined;
      let escaped: unknown;
      try {
        r = await reflect(db, { session_id: 'fail-open-always', transcript_path: p, project: 'proj' }, {
          extract: async (text) => { receivedText = text; return [throwingCand]; },
          embed: async (t) => vecFromText(t),
          redact: alwaysThrows,
        });
      } catch (err) {
        escaped = err;
      }

      // No exception escaped reflect() despite deps.redact always throwing.
      expect(escaped).toBeUndefined();
      expect(r).toBeDefined();
      expect(r!.skipped).toBe(false);
      expect(r!.inserted).toBe(1);
      expect(r!.redactions).toBe(0);

      // The extractor received the original, unmodified window text — gate 1's
      // fail-open passed the raw text through rather than dropping/halting.
      expect(receivedText).toContain(awsSample.value);
      expect(receivedText).toContain(ghSample.value);
      expect(receivedText).toContain(stripeSample.value);

      // insertMemory received the original, unmodified candidate title/body/tags —
      // gate 2's fail-open passed the candidate through rather than dropping it.
      const row = db.prepare(`SELECT title, body, tags FROM memories LIMIT 1`).get() as {
        title: string; body: string; tags: string;
      };
      expect(row.title).toBe(throwingCand.title);
      expect(row.body).toBe(throwingCand.body);
      expect(JSON.parse(row.tags)).toEqual(throwingCand.tags);

      db.close();
    });

    it('contains gate 1 and gate 2 fail-open independently when deps.redact throws only on its second call (gate 1 succeeds, gate 2 fails)', async () => {
      const db = freshDb();
      const p = makeTranscript(FAIL_OPEN_TRANSCRIPT);
      let receivedText = '';
      let callCount = 0;
      // First invocation is gate 1 (reflect() calls safeRedact once on
      // extractionText before extract()). Every subsequent invocation happens
      // inside gate 2's redactCandidate() call for the single candidate below —
      // throwing from the second call onward isolates gate 1 (succeeds) from
      // gate 2 (fails), proving the two try/catch sites are independent.
      const throwsFromSecondCall = (text: string, _mode?: RedactionMode): RedactionResult => {
        callCount++;
        if (callCount >= 2) {
          throw new Error('boom — forced redact failure (gate 2 only)');
        }
        return { text, redactions: [] };
      };

      const r = await reflect(db, { session_id: 'fail-open-gate2-only', transcript_path: p, project: 'proj' }, {
        extract: async (text) => { receivedText = text; return [throwingCand]; },
        embed: async (t) => vecFromText(t),
        redact: throwsFromSecondCall,
      });

      // Gate 1 ran to completion without throwing (call #1 returned normally).
      expect(callCount).toBeGreaterThanOrEqual(2);
      expect(receivedText).toContain(awsSample.value); // double is a no-op passthrough, not real redaction

      // reflect() still resolves — gate 2's per-candidate catch contained the throw.
      expect(r.skipped).toBe(false);
      expect(r.inserted).toBe(1);

      // insertMemory received the original, unmodified candidate — gate 2 failed
      // open on this candidate rather than dropping it or rejecting the call.
      const row = db.prepare(`SELECT title, body, tags FROM memories LIMIT 1`).get() as {
        title: string; body: string; tags: string;
      };
      expect(row.title).toBe(throwingCand.title);
      expect(row.body).toBe(throwingCand.body);
      expect(JSON.parse(row.tags)).toEqual(throwingCand.tags);

      db.close();
    });
  });

  describe('routing on', () => {
    const route = (over: Partial<RouteFinding> = {}): RouteFinding => ({
      kind: 'bug', title: 'Retire leaves FTS rows', body: 'delete trigger misses memories_fts; seen in retire.ts.', ...over,
    });
    const found = (memories: MemoryCandidate[], routes: RouteFinding[]) => async () => ({ memories, routes, dropped: [] });
    const dirs = () => ({
      cwd: mkdtempSync(join(tmpdir(), 'nexus-repo-')),
      root: join(mkdtempSync(join(tmpdir(), 'nexus-inbox-')), 'inbox'),
      spool: join(mkdtempSync(join(tmpdir(), 'nexus-spool-')), 'spool'),
    });
    const filesUnder = (dir: string): string[] => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    };

    it('writes routes to the inbox before memories and never stores them as memories', async () => {
      const db = freshDb();
      const { cwd, root, spool } = dirs();
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'r1', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: found([candA], [route()]), inbox: { root, spool }, embed: async (t) => vecFromText(t) });
      expect(r.routed).toBe(1);
      expect(r.inserted).toBe(1);
      const files = filesUnder(root);
      expect(files).toHaveLength(1);
      const entry = readFileSync(files[0], 'utf8');
      expect(entry).toContain('kind: bug');
      expect(entry).toContain('source: capture');
      expect(entry).toContain(`repo: ${basename(cwd)}`);
      expect(entry).toContain('session_id: r1');
      expect(countMemories(db)).toBe(1);
      db.close();
    });

    it('passes the destination digest to the findings extractor', async () => {
      const db = freshDb();
      const { cwd, root, spool } = dirs();
      mkdirSync(join(cwd, '_documents', 'bugs'), { recursive: true });
      writeFileSync(join(cwd, '_documents', 'bugs', 'bug-20261101000000-aa-known.md'),
        '---\nid: BUG-20261101000000-aa\ntitle: Known open bug\nstatus: open\n---\nbody\n');
      let digest = '';
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      await reflect(db, { session_id: 'r2', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: async (_t, ctx) => { digest = ctx.digest ?? ''; return { memories: [], routes: [], dropped: [] }; }, inbox: { root, spool } });
      expect(digest).toContain('Known open bug');
      db.close();
    });

    it('falls back to the spool when the inbox is unreachable and still advances the cursor', async () => {
      const db = freshDb();
      const { cwd, spool } = dirs();
      const blocker = join(mkdtempSync(join(tmpdir(), 'nexus-block-')), 'file');
      writeFileSync(blocker, 'x');
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'r3', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: found([candA], [route()]), inbox: { root: join(blocker, 'inbox'), spool }, embed: async (t) => vecFromText(t) });
      expect(r.extraction_failed).toBeUndefined();
      expect(r.routed).toBe(1);
      expect(filesUnder(spool)).toHaveLength(1);
      expect((db.prepare(`SELECT last_reflected_index FROM sessions WHERE session_id = 'r3'`).get() as { last_reflected_index: number }).last_reflected_index).toBeGreaterThan(0);
      db.close();
    });

    it('holds the cursor and writes no memory when both the inbox and the spool fail', async () => {
      const db = freshDb();
      const { cwd } = dirs();
      const blocker = join(mkdtempSync(join(tmpdir(), 'nexus-block-')), 'file');
      writeFileSync(blocker, 'x');
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'r4', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: found([candA], [route()]), inbox: { root: join(blocker, 'a'), spool: join(blocker, 'b') }, embed: async (t) => vecFromText(t) });
      expect(r.extraction_failed).toBe(true);
      expect(countMemories(db)).toBe(0);
      const row = db.prepare(`SELECT last_reflected_index, last_reflect_error, reflecting_until FROM sessions WHERE session_id = 'r4'`).get() as { last_reflected_index: number; last_reflect_error: string | null; reflecting_until: string | null };
      expect(row.last_reflected_index).toBe(0);
      expect(row.last_reflect_error).toBeTruthy();
      expect(row.reflecting_until).toBeNull();
      db.close();
    });

    it('redacts secrets in route findings before they reach the inbox', async () => {
      const db = freshDb();
      const { cwd, root, spool } = dirs();
      const secret = SECRET_SAMPLES.find((s) => s.kind === 'aws_access_key')!.value;
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      await reflect(db, { session_id: 'r5', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: found([], [route({ body: `deploy uses key ${secret} in config` })]), inbox: { root, spool } });
      const text = readFileSync(filesUnder(root)[0], 'utf8');
      expect(text).not.toContain(secret);
      expect(text).toContain('[REDACTED:');
      db.close();
    });

    it('keeps a route-only window from touching the memories table', async () => {
      const db = freshDb();
      const { cwd, root, spool } = dirs();
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'r6', transcript_path: p, project: 'proj', cwd },
        { routing: 'on', extractFindings: found([], [route(), route({ kind: 'unity-knowledge', title: 'Addressables leak', body: 'Release handles.', unity_version: '6000.0' })]), inbox: { root, spool } });
      expect(r.routed).toBe(2);
      expect(countMemories(db)).toBe(0);
      expect(filesUnder(root).some((f) => f.includes('UnityKB'))).toBe(true);
      db.close();
    });
  });

  describe('routing off', () => {
    it('uses the legacy extractor, never the findings extractor, and writes no inbox entry', async () => {
      const db = freshDb();
      const root = join(mkdtempSync(join(tmpdir(), 'nexus-inbox-')), 'inbox');
      const findings = vi.fn(async () => ({ memories: [], routes: [], dropped: [] }));
      const p = makeTranscript(SIGNAL_TRANSCRIPT);
      const r = await reflect(db, { session_id: 'o1', transcript_path: p, project: 'proj', cwd: root },
        { routing: 'off', extract: async () => [candA], extractFindings: findings, inbox: { root, spool: root + '-spool' }, embed: async (t) => vecFromText(t) });
      expect(r.inserted).toBe(1);
      expect(r.routed).toBe(0);
      expect(findings).not.toHaveBeenCalled();
      expect(existsSync(root)).toBe(false);
      db.close();
    });
  });

  it('expands a near-duplicate that carries a new identifier into its match', async () => {
    const db = freshDb();
    const p = makeTranscript(SIGNAL_TRANSCRIPT);
    const base = { ...candA, confidence: 0.95 };
    const newer = { ...base, body: base.body + ' Wire it in src/di/container.ts.' };
    const merge = async () => JSON.stringify({ title: base.title, body: newer.body });
    await reflect(db, { session_id: 'e1', transcript_path: p, project: 'proj' }, { extract: async () => [base], embed: async () => FIXED_VEC, merge });
    const r = await reflect(db, { session_id: 'e2', transcript_path: p, project: 'proj' }, { extract: async () => [newer], embed: async () => FIXED_VEC, merge });
    expect(r.expanded).toBe(1);
    expect(r.merged).toBe(0);
    const live = db.prepare(`SELECT body FROM memories WHERE superseded_by IS NULL`).all() as { body: string }[];
    expect(live.map(m => m.body)).toEqual([newer.body]);
    db.close();
  });
});
