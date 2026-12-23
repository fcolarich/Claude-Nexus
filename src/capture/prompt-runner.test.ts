import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawnSync } from 'child_process';
import { alertReachesUser, followUpContext, loadInjected, saveInjected } from './prompt-runner.js';

describe('recall-state file (injected-memory tracking)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nexus-recall-state-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('loadInjected returns an empty map for a missing file', () => {
    const result = loadInjected('no-such-session', dir);
    expect(result.size).toBe(0);
  });

  it('saveInjected then loadInjected round-trips ids with evaluated:false by default', () => {
    saveInjected('sess-1', new Map([['mem-a', false], ['mem-b', false]]), dir);
    const result = loadInjected('sess-1', dir);
    expect(result.get('mem-a')).toBe(false);
    expect(result.get('mem-b')).toBe(false);
  });

  it('loadInjected migrates a legacy flat string[] file to {evaluated:false} entries', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sess-legacy.json'), JSON.stringify(['mem-x', 'mem-y']));
    const result = loadInjected('sess-legacy', dir);
    expect(result.get('mem-x')).toBe(false);
    expect(result.get('mem-y')).toBe(false);
  });

  it('saveInjected preserves evaluated:true entries', () => {
    saveInjected('sess-2', new Map([['mem-a', true], ['mem-b', false]]), dir);
    const raw = JSON.parse(readFileSync(join(dir, 'sess-2.json'), 'utf-8'));
    expect(raw.find((e: { id: string }) => e.id === 'mem-a').evaluated).toBe(true);
    expect(raw.find((e: { id: string }) => e.id === 'mem-b').evaluated).toBe(false);
  });

  it('loadInjected on a corrupt file returns an empty map', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sess-bad.json'), '{not json');
    const result = loadInjected('sess-bad', dir);
    expect(result.size).toBe(0);
  });
});

describe('followUpContext', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-follow-up-'));
  const path = join(dir, 't.jsonl');
  const assistant = (text: string, extra = {}) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
  writeFileSync(path, [
    assistant('older turn'),
    assistant('Fixed the parser. Tests pass.'),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    assistant('subagent text', { isSidechain: true }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'commit and push' } }),
  ].join('\n'));

  it('returns the end of the last main-thread assistant text', () => {
    expect(followUpContext('commit and push', path, 200)).toBe('Fixed the parser. Tests pass.');
    expect(followUpContext('commit and push', path, 11)).toBe('Tests pass.');
  });

  it('skips acknowledgements, single words, commands, markup, a missing transcript and 0 chars', () => {
    for (const p of ['do it', 'yes please', 'commit', '/review the last change', '<task-notification> done now']) {
      expect(followUpContext(p, path, 200), p).toBeNull();
    }
    expect(followUpContext('commit and push', join(dir, 'none.jsonl'), 200)).toBeNull();
    expect(followUpContext('commit and push', undefined, 200)).toBeNull();
    expect(followUpContext('commit and push', path, 0)).toBeNull();
  });

  it('finds the last turn in a transcript larger than the tail it reads', () => {
    const big = join(dir, 'big.jsonl');
    writeFileSync(big, [assistant('x'.repeat(600_000)), assistant('Ready to ship.')].join('\n'));
    expect(followUpContext('commit and push', big, 200)).toBe('Ready to ship.');
  });
});

// Spawns the built hook, so it runs only after `npm run build`.
const builtRunner = join(process.cwd(), 'dist', 'capture', 'prompt-runner.js');
describe.skipIf(!existsSync(builtRunner))('prompt hook capture alert', () => {
  it('emits the auth alert once, even for a prompt too short to recall on', () => {
    const home = mkdtempSync(join(tmpdir(), 'nexus-alert-home-'));
    const mem = join(home, '.claude', 'memories');
    mkdirSync(mem, { recursive: true });
    writeFileSync(join(mem, 'capture-alert.json'), JSON.stringify({ kind: 'auth', since: '2026-12-08T00:00:00.000Z', message: 'Failed to authenticate' }));
    const env = { ...process.env, HOME: home, USERPROFILE: home, NEXUS_NO_CAPTURE: '' };
    const run = () => spawnSync(process.execPath, [builtRunner], { input: JSON.stringify({ prompt: 'ok', session_id: 's1', cwd: home }), env, encoding: 'utf-8', timeout: 15_000 });
    const first = run();
    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toContain('claude /login');
    expect(run().stdout).toBe('');
    rmSync(home, { recursive: true, force: true });
  }, 30_000);
});

describe('alertReachesUser', () => {
  const exclude = { commands: ['harvest-knowledge'], scheduled_tasks: ['nexus-archivist'], cwd_patterns: ['BookVault'] };
  const cwd = 'C:\\Fran\\some-repo';

  it('is true for an ordinary interactive session', () => {
    expect(alertReachesUser({ prompt: 'fix the build', cwd }, exclude, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })).toBe(true);
    expect(alertReachesUser({ prompt: 'fix the build', cwd }, exclude, {})).toBe(true);
  });

  it('is false for headless runs and capture-excluded sessions', () => {
    expect(alertReachesUser({ prompt: 'fix the build', cwd }, exclude, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe(false);
    expect(alertReachesUser({ prompt: 'fix the build', cwd: 'C:\\BookVault\\x' }, exclude, {})).toBe(false);
    expect(alertReachesUser({ prompt: '<scheduled-task name="nexus-archivist">go</scheduled-task>', cwd }, exclude, {})).toBe(false);
    expect(alertReachesUser({ prompt: '/llm-workflow-knowledge:harvest-knowledge url', cwd }, exclude, {})).toBe(false);
  });
});
