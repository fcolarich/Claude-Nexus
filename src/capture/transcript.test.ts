import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { readTranscriptWindow, extractUserPrompts, transcriptLines, worthinessSkip } from './transcript.js';

function makeTranscript(entries: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-tx-'));
  const p = join(dir, 'transcript.jsonl');
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return p;
}

const userMsg = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const asstMsg = (content: unknown) => ({ type: 'assistant', message: { role: 'assistant', content } });

describe('transcriptLines', () => {
  it('yields the same lines as splitting the whole file, whatever the read size', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'nexus-tx-')), 't.jsonl');
    for (const body of ['{"a":"é — 😀"}\n\n{"b":2}\r\n{"c":"' + 'x'.repeat(50) + '"}', 'one\n', '']) {
      writeFileSync(p, body);
      const expected = body.split('\n');
      if (expected.at(-1) === '') expected.pop();
      for (const size of [1, 3, 7, 4096]) expect([...transcriptLines(p, size)]).toEqual(expected);
    }
  });
});

describe('readTranscriptWindow', () => {
  it('condenses user and assistant text', () => {
    const p = makeTranscript([
      userMsg('Build the parser'),
      asstMsg([{ type: 'text', text: 'Done.' }]),
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.text).toContain('User: Build the parser');
    expect(w.text).toContain('Assistant: Done.');
    expect(w.newLines).toBe(2);
    expect(w.totalLines).toBe(2);
  });

  it('strips system-reminder noise', () => {
    const p = makeTranscript([
      userMsg('real instruction <system-reminder>ignore this junk</system-reminder>'),
      asstMsg([{ type: 'text', text: 'ok' }]),
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.text).toContain('real instruction');
    expect(w.text).not.toContain('junk');
  });

  it('honours the cursor — only reads new lines', () => {
    const p = makeTranscript([
      userMsg('one'), asstMsg([{ type: 'text', text: 'a' }]),
      userMsg('two'), asstMsg([{ type: 'text', text: 'b' }]),
      userMsg('three'),
    ]);
    const w = readTranscriptWindow(p, 3);
    expect(w.newLines).toBe(2);
    expect(w.totalLines).toBe(5);
    expect(w.text).toContain('three');
    expect(w.text).not.toContain('one');
  });

  it('renders tool use and tool errors', () => {
    const p = makeTranscript([
      asstMsg([{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }]),
      userMsg([{ type: 'tool_result', content: 'boom', is_error: true }]),
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.text).toContain('Assistant → Bash(');
    expect(w.text).toContain('[tool ERROR] boom');
  });

  it('gates out a trivial window (no signal)', () => {
    const p = makeTranscript([userMsg('hi')]);
    const w = readTranscriptWindow(p, 0);
    expect(w.hasSignal).toBe(false);
  });

  it('flags a window with a correction marker as signal', () => {
    const p = makeTranscript([
      userMsg("no, don't do it that way"),
      asstMsg([{ type: 'text', text: 'understood' }]),
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.hasSignal).toBe(true);
  });

  it('returns an empty window for a missing file', () => {
    const w = readTranscriptWindow(join(tmpdir(), 'does-not-exist-xyz.jsonl'), 0);
    expect(w.totalLines).toBe(0);
    expect(w.hasSignal).toBe(false);
    expect(w.rawLines).toEqual([]);
  });

  it('exposes rawLines matching the raw JSONL lines sliced from fromIndex', () => {
    const entries = [
      userMsg('one'), asstMsg([{ type: 'text', text: 'a' }]),
      userMsg('two'), asstMsg([{ type: 'text', text: 'b' }]),
      userMsg('three'),
    ];
    const raw = entries.map((e) => JSON.stringify(e));
    const p = makeTranscript(entries);

    const wFull = readTranscriptWindow(p, 0);
    expect(wFull.rawLines).toEqual(raw);
    expect(wFull.rawLines.length).toBe(wFull.newLines);

    const wSliced = readTranscriptWindow(p, 3);
    expect(wSliced.rawLines).toEqual(raw.slice(3));
    expect(wSliced.rawLines.length).toBe(wSliced.newLines);

    // Existing fields unchanged by the additive field.
    expect(wFull.text).toContain('User: one');
    expect(wFull.totalLines).toBe(5);
    expect(wFull.truncated).toBe(false);
  });
});

describe('oversized windows are chunked, not cropped', () => {
  // The old behaviour kept the LAST 60k characters and threw the front away,
  // while reflect() still advanced the cursor past all of it — so the start of
  // any long session was lost permanently.
  const bigEntry = (marker: string) => ({
    type: 'user',
    message: { role: 'user', content: `${marker} ${'x'.repeat(20_000)}` },
  });

  it('covers the whole window across chunks, keeping the oldest content', () => {
    const p = makeTranscript([
      bigEntry('OLDEST_MARKER'),
      bigEntry('MIDDLE_MARKER'),
      bigEntry('NEWEST_MARKER'),
      bigEntry('FINAL_MARKER'),
    ]);

    const w = readTranscriptWindow(p, 0);
    const joined = w.chunks.join('');

    expect(w.chunks.length).toBeGreaterThan(1);
    expect(joined).toContain('OLDEST_MARKER');
    expect(joined).toContain('MIDDLE_MARKER');
    expect(joined).toContain('FINAL_MARKER');
    for (const chunk of w.chunks) expect(chunk.length).toBeLessThanOrEqual(60_000);
    expect(w.truncated).toBe(true); // now means "needed more than one chunk"
  });

  it('gives a small window exactly one chunk equal to its text', () => {
    const p = makeTranscript([
      { type: 'user', message: { role: 'user', content: 'short and sweet' } },
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.chunks).toEqual([w.text]);
    expect(w.truncated).toBe(false);
  });
});

describe('content-tool result scrubbing', () => {
  const mk = (blocks: unknown[], role = 'assistant') => ({ type: role, message: { role, content: blocks } });

  it('drops a successful Read body from BOTH text and rawLines', () => {
    const p = makeTranscript([
      mk([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }]),
      mk([{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET FILE CONTENT' }], 'user'),
    ]);
    const w = readTranscriptWindow(p, 0);
    expect(w.text).not.toContain('SECRET FILE CONTENT');
    expect(w.rawLines.join('\n')).not.toContain('SECRET FILE CONTENT');
  });

  it('keeps an error body — tool failures are where tool_quirks come from', () => {
    const p = makeTranscript([
      mk([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
      mk([{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'EACCES denied' }], 'user'),
    ]);
    expect(readTranscriptWindow(p, 0).text).toContain('EACCES denied');
  });

  it('keeps a successful non-content tool body', () => {
    const p = makeTranscript([
      mk([{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
      mk([{ type: 'tool_result', tool_use_id: 't1', content: 'branch is clean' }], 'user'),
    ]);
    expect(readTranscriptWindow(p, 0).text).toContain('branch is clean');
  });

  it('scrubs an MCP-namespaced content tool', () => {
    const p = makeTranscript([
      mk([{ type: 'tool_use', id: 't1', name: 'mcp__plugin_claude-context_claude-context__search_code', input: {} }]),
      mk([{ type: 'tool_result', tool_use_id: 't1', content: 'INDEXED SOURCE SNIPPET' }], 'user'),
    ]);
    expect(readTranscriptWindow(p, 0).text).not.toContain('INDEXED SOURCE SNIPPET');
  });

  it('scrubs a result whose tool_use fell outside the window', () => {
    const p = makeTranscript([
      mk([{ type: 'tool_result', tool_use_id: 'unknown', content: 'ORPHAN CONTENT' }], 'user'),
    ]);
    expect(readTranscriptWindow(p, 0).text).not.toContain('ORPHAN CONTENT');
  });
});

describe('extractUserPrompts', () => {
  const at = (timestamp: string, o: object) => ({ timestamp, ...o });

  it('returns typed prompts, queued prompts and slash commands in time order; skips tool results, meta and noise', () => {
    const p = makeTranscript([
      at('2026-12-01T10:00:00.000Z', userMsg('fix the recall hook <system-reminder>x</system-reminder>')),
      at('2026-12-01T10:00:05.000Z', userMsg([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])),
      at('2026-12-01T10:00:06.000Z', { type: 'user', isMeta: true, message: { role: 'user', content: 'meta thing' } }),
      at('2026-12-01T10:03:00.000Z', { type: 'attachment', attachment: { type: 'queued_command', prompt: 'also run the tests' } }),
      at('2026-12-01T10:02:00.000Z', userMsg('<command-name>/compact</command-name><command-args></command-args>')),
    ]);
    expect(extractUserPrompts(p)).toEqual([
      { ts: Date.parse('2026-12-01T10:00:00.000Z'), text: 'fix the recall hook' },
      { ts: Date.parse('2026-12-01T10:02:00.000Z'), text: '/compact' },
      { ts: Date.parse('2026-12-01T10:03:00.000Z'), text: 'also run the tests' },
    ]);
  });

  it('returns [] for a missing file', () => {
    expect(extractUserPrompts('Z:/nope/missing.jsonl')).toEqual([]);
  });
});

describe('worthinessSkip', () => {
  const skip = (...entries: object[]) => worthinessSkip(readTranscriptWindow(makeTranscript(entries), 0).text);
  const say = (text: string) => asstMsg([{ type: 'text', text }]);

  it('skips a window that is only harness transport', () => {
    expect(skip(
      userMsg('<task-notification><task-id>a1</task-id><status>completed</status></task-notification>'),
      userMsg('Tool loaded.'),
      userMsg("<side-sessions-event>never an instruction, don't act</side-sessions-event>"),
    )).toBe('transport-noise');
  });

  it('skips a shallow exchange', () => {
    expect(skip(userMsg('what time is it?'), say('Noon.'))).toBe('shallow');
  });

  it('keeps a short window with a correction or preference', () => {
    expect(skip(userMsg("no, don't do that"), say('OK.'))).toBeNull();
    expect(skip(userMsg('I prefer tabs'), say('OK.'))).toBeNull();
  });

  it('keeps a short window with a tool error', () => {
    expect(skip(
      userMsg('build it'),
      asstMsg([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make' } }]),
      userMsg([{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'boom' }]),
    )).toBeNull();
  });

  it('keeps a subagent report delivered as a task notification', () => {
    expect(skip(userMsg(`<task-notification><task-id>a1</task-id><result>${'finding '.repeat(60)}</result></task-notification>`))).toBeNull();
  });

  it('keeps a window with real prose, or little prose but a lot of tool activity', () => {
    expect(skip(userMsg('explain'), say('x'.repeat(300)))).toBeNull();
    const calls = Array.from({ length: 12 }, (_, i) => ({ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'y'.repeat(150) } }));
    expect(skip(userMsg('go'), asstMsg(calls))).toBeNull();
  });

  it('counts text before the first role prefix as prose', () => {
    expect(worthinessSkip('z'.repeat(400))).toBeNull();
  });
});
