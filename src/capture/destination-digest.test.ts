import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDestinationDigest } from './destination-digest.js';

// Format written by add_adr.py / add_feature.py / add_bug.py.
const record = (id: string, title: string, extra = '') =>
	`---\nid: ${id}\ntitle: ${title}\ntype: adr\ndate: 2026-10-19\nstatus: accepted\nsupersedes: null\ntags: ["capture"]\n${extra}---\n\n**Decision:** body text.\n`;

describe('buildDestinationDigest', () => {
	let root: string;
	let repo: string;
	let inbox: string;
	let opts: { inboxRoot: string; globalClaudeMd: string };

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'digest-'));
		repo = join(root, 'my-repo');
		inbox = join(root, 'inbox');
		mkdirSync(join(repo, '_documents', 'decisions'), { recursive: true });
		opts = { inboxRoot: inbox, globalClaudeMd: join(root, 'none.md') };
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('reads titles from new-style frontmatter and keeps the full id, newest first', () => {
		const d = join(repo, '_documents', 'decisions');
		writeFileSync(join(d, 'adr-20261019225703-02-capture-time-expansion.md'), record('ADR-20261019225703-02', 'Capture-time expansion and session-attributed tool recalls'));
		writeFileSync(join(d, 'adr-20260801000000-aa-older.md'), record('ADR-20260801000000-aa', 'Older decision'));
		const out = buildDestinationDigest(repo, opts);
		expect(out).toContain('- ADR-20261019225703-02: Capture-time expansion and session-attributed tool recalls');
		expect(out.indexOf('ADR-20261019225703-02')).toBeLessThan(out.indexOf('ADR-20260801000000-aa'));
	});

	it('falls back to the heading and filename id for a legacy file', () => {
		writeFileSync(join(repo, '_documents', 'decisions', 'adr-001-initial.md'), '# Initial architecture baseline\n\nbody\n');
		expect(buildDestinationDigest(repo, opts)).toContain('- ADR-001: Initial architecture baseline');
	});

	it('lists only open and in-progress bugs and skips cancelled features', () => {
		const bugs = join(repo, '_documents', 'bugs');
		const features = join(repo, '_documents', 'features');
		mkdirSync(bugs, { recursive: true });
		mkdirSync(features, { recursive: true });
		writeFileSync(join(bugs, 'bug-20261101000000-aa-open-one.md'), record('BUG-20261101000000-aa', 'Open one').replace('accepted', 'open'));
		writeFileSync(join(bugs, 'bug-20261101000001-bb-fixed-one.md'), record('BUG-20261101000001-bb', 'Fixed one').replace('accepted', 'fixed'));
		writeFileSync(join(features, 'feature-20261101000000-cc-live.md'), record('FEAT-20261101000000-cc', 'Live feature').replace('accepted', 'planned'));
		writeFileSync(join(features, 'feature-20261101000001-dd-dead.md'), record('FEAT-20261101000001-dd', 'Dead feature').replace('accepted', 'cancelled'));
		const out = buildDestinationDigest(repo, opts);
		expect(out).toContain('Open one');
		expect(out).not.toContain('Fixed one');
		expect(out).toContain('Live feature [planned]');
		expect(out).not.toContain('Dead feature');
	});

	it('collects bullet rules from project-rules and CLAUDE.md, dropping inbox comments', () => {
		writeFileSync(join(repo, 'CLAUDE.md'), '# Title\n\n- Tabs for indentation\nprose line\n');
		writeFileSync(join(repo, '_documents', 'project-rules.md'), '- Never edit generated indexes <!-- inbox:abc123 -->\n');
		const out = buildDestinationDigest(repo, opts);
		expect(out).toContain('- Never edit generated indexes');
		expect(out).not.toContain('inbox:abc123');
		expect(out).toContain('- Tabs for indentation');
		expect(out).not.toContain('prose line');
	});

	it('shows pending inbox titles for this repo and the Unity KB', () => {
		mkdirSync(join(inbox, 'my-repo', 'bugs'), { recursive: true });
		mkdirSync(join(inbox, 'UnityKB'), { recursive: true });
		writeFileSync(join(inbox, 'my-repo', 'bugs', 'a1.md'), '---\nkind: bug\ntitle: Pending bug title\n---\nbody\n');
		writeFileSync(join(inbox, 'UnityKB', 'b2.md'), '---\nkind: unity-knowledge\ntitle: Pending unity fact\n---\nbody\n');
		const out = buildDestinationDigest(repo, opts);
		expect(out).toContain('- bugs: Pending bug title');
		expect(out).toContain('- unity: Pending unity fact');
	});

	it('keeps every section inside its budget', () => {
		const d = join(repo, '_documents', 'decisions');
		for (let i = 0; i < 80; i++) writeFileSync(join(d, `adr-2026010100${String(i).padStart(4, '0')}-aa-x.md`), record(`ADR-2026010100${String(i).padStart(4, '0')}-aa`, `Decision number ${i} with a reasonably long descriptive title`));
		const section = buildDestinationDigest(repo, opts).split('\n\n').find((s) => s.startsWith('Recorded decisions'))!;
		expect(section.length).toBeLessThanOrEqual(1000 + 'Recorded decisions (ADR/DDR):\n'.length);
		expect(section).toContain('Decision number 79');
	});

	it('returns an empty string when nothing exists and for an undefined repo', () => {
		expect(buildDestinationDigest(join(root, 'missing'), opts)).toBe('');
		expect(buildDestinationDigest(undefined, opts)).toBe('');
	});

	it('keeps short global imperative rules even when project rules are long', () => {
		writeFileSync(join(repo, 'CLAUDE.md'), Array.from({ length: 40 }, (_, i) => `- project rule number ${i} with some padding text to fill the budget`).join('\n'));
		const global = join(root, 'global.md');
		writeFileSync(global, ['- Some descriptive note about caching that is not imperative at all.', '- Never add Co-Authored-By lines or any mention of Claude to commit messages'].join('\n'));
		const out = buildDestinationDigest(repo, { ...opts, globalClaudeMd: global });
		expect(out).toContain('Never add Co-Authored-By');
		expect(out.indexOf('Never add Co-Authored-By')).toBeLessThan(out.indexOf('Some descriptive note'));
	});
});
