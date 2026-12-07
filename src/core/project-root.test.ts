import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const execFileSyncMock = vi.fn();
vi.mock('child_process', () => ({ execFileSync: (...args: unknown[]) => execFileSyncMock(...args) }));

const { findGitRoot, resolveGitProjectRoot, resolveProjectSlug, cwdToProjectSlug, sideSessionParentCwd } = await import('./project-root.js');

describe('findGitRoot', () => {
  beforeEach(() => execFileSyncMock.mockReset());

  it('returns the repo root for a git cwd', () => {
    execFileSyncMock.mockReturnValue('../.git\n');
    expect(findGitRoot('C:\\Fran\\claude-nexus\\src')).toBe('C:\\Fran\\claude-nexus');
  });

  it('returns null when git fails (non-git dir)', () => {
    execFileSyncMock.mockImplementationOnce(() => { throw new Error('fatal: not a git repository'); });
    expect(findGitRoot('C:\\tmp\\local_abc')).toBeNull();
  });

  it('returns null on empty git output', () => {
    execFileSyncMock.mockReturnValue('\n');
    expect(findGitRoot('C:\\tmp\\x')).toBeNull();
  });
});

describe('resolveGitProjectRoot', () => {
  beforeEach(() => execFileSyncMock.mockReset());

  it('resolves to the cwd itself when cwd is the repo root', () => {
    execFileSyncMock.mockReturnValue('.git\n');
    expect(resolveGitProjectRoot('C:\\Fran\\Voodoo Magic')).toBe('C:\\Fran\\Voodoo Magic');
  });

  it('resolves a subdirectory up to the repo root', () => {
    execFileSyncMock.mockReturnValue('../.git\n');
    expect(resolveGitProjectRoot('C:\\Fran\\Voodoo Magic\\tools')).toBe('C:\\Fran\\Voodoo Magic');
  });

  it('collapses a worktree onto the main checkout via an absolute common-dir', () => {
    execFileSyncMock.mockReturnValue('C:\\Fran\\Voodoo Magic\\.git\n');
    expect(resolveGitProjectRoot('C:\\Fran\\Voodoo Magic\\.worktrees\\refactor-x')).toBe('C:\\Fran\\Voodoo Magic');
  });

  it('falls back to cwd when git fails or cwd is not a repo', () => {
    execFileSyncMock.mockImplementationOnce(() => { throw new Error('fatal: not a git repository'); });
    expect(resolveGitProjectRoot('C:\\Fran\\NotARepo')).toBe('C:\\Fran\\NotARepo');
  });
});

describe('resolveProjectSlug', () => {
  beforeEach(() => execFileSyncMock.mockReset());

  it('composes git-root resolution with slugging', () => {
    execFileSyncMock.mockReturnValue('../.git\n');
    expect(resolveProjectSlug('C:\\Fran\\Voodoo Magic\\tools')).toBe('C--Fran-Voodoo-Magic');
  });

  it('falls back to plain cwd slugging when not a git repo', () => {
    execFileSyncMock.mockImplementationOnce(() => { throw new Error('not a git repository'); });
    expect(resolveProjectSlug('C:\\Fran\\Voodoo Magic')).toBe('C--Fran-Voodoo-Magic');
  });
});

describe('cwdToProjectSlug (unchanged, moved here)', () => {
  it('converts a Windows absolute path', () => {
    expect(cwdToProjectSlug('C:\\Fran\\Monster-Hotel')).toBe('C--Fran-Monster-Hotel');
  });
});

describe('desktop side-session notes folders', () => {
  const id = 'local_14b5f711-b016-4ef4-aa9e-bc7b464d0922';
  const profile = () => {
    const root = mkdtempSync(join(tmpdir(), 'nexus-side-'));
    mkdirSync(join(root, 'side-session-notes', id, 'tp-probe'), { recursive: true });
    return root;
  };
  const record = (root: string, cwd: string) => {
    const dir = join(root, 'claude-code-sessions', 'acct', 'org');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ sessionId: id, cwd }));
  };
  const notGit = () => { throw new Error('fatal: not a git repository'); };
  beforeEach(() => execFileSyncMock.mockReset());
  afterEach(() => execFileSyncMock.mockReset());

  it("resolves a notes folder (and a subfolder) to its session's cwd", () => {
    const root = profile();
    record(root, 'C:\\Fran\\_Unity\\unity-workflow-optimization');
    expect(sideSessionParentCwd(join(root, 'side-session-notes', id))).toBe('C:\\Fran\\_Unity\\unity-workflow-optimization');
    expect(sideSessionParentCwd(join(root, 'side-session-notes', id, 'tp-probe'))).toBe('C:\\Fran\\_Unity\\unity-workflow-optimization');
    expect(sideSessionParentCwd('C:\\Fran\\claude-nexus')).toBeNull();
  });

  it('slugs and git-roots a notes folder as its parent project', () => {
    const root = profile();
    record(root, 'C:\\Fran\\claude-nexus');
    // Notes folder: not a repo; parent folder: a repo root.
    execFileSyncMock.mockImplementationOnce(notGit).mockReturnValueOnce('.git\n')
      .mockImplementationOnce(notGit).mockReturnValueOnce('.git\n');
    expect(resolveProjectSlug(join(root, 'side-session-notes', id))).toBe('C--Fran-claude-nexus');
    expect(findGitRoot(join(root, 'side-session-notes', id))).toBe('C:\\Fran\\claude-nexus');
  });

  it('keeps a real git repo inside a notes folder', () => {
    const root = profile();
    record(root, 'C:\\Fran\\claude-nexus');
    execFileSyncMock.mockReturnValue('.git\n');
    const repo = join(root, 'side-session-notes', id, 'tp-probe');
    expect(findGitRoot(repo)).toBe(repo);
  });

  it('gives no project when the session record is missing', () => {
    const root = profile();
    execFileSyncMock.mockImplementation(notGit);
    expect(resolveProjectSlug(join(root, 'side-session-notes', id))).toBeNull();
    expect(findGitRoot(join(root, 'side-session-notes', id))).toBeNull();
  });
});
