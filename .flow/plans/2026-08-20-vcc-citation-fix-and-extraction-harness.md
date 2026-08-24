# VCC Citation Fix + Extraction Validation Harness Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use `dispatch-agents` skill to implement this plan task-by-task.

**Goal:** Close the silent search-degradation gap in vcc_compact's Bash/PowerShell citations (re-scoped FEAT-20260802190757-2d), and build a permanent, non-scratch harness that gates future SYSTEM_PROMPT changes against known extraction-completeness regressions (FEAT-20260730150709-cf).

**Architecture:** Two independent, unrelated-repo changes. (A) `citation.py` in the flow-shared `vcc_compact` module gets a bounded `→ N lines` result citation for Bash (already has this for Read/Grep) and a new PowerShell branch mirroring it — pure Python, TDD via pytest. (B) `scripts/validate-extraction.mjs` in claude-nexus, modeled on the existing `scripts/check-merge-model.mjs` eval-gate pattern — hardcoded fixture cases with `mustRetain` assertions run against the real `extractMemories()` pipeline, no meta-tests (the script is the test). Both close out with feature-doc updates and a doc-sync pass.

**Tech Stack:** Python 3 / pytest (citation.py), Node.js ESM / compiled `dist/` (validate-extraction.mjs), git.

---

### Task 1: Write failing tests for Bash result-line-count citation

**Files:**
- Test: `C:\Fran\LLM_Workflow_Optimization\Local Marketplace Subproject\plugins\flow-shared\modules\vcc_compact\tests\test_citation.py`

Add these tests immediately after `test_bash_citation_missing_command_omits_segment` (currently ending at line 135):

```python
def test_bash_citation_result_shows_line_count():
    block = _result("Bash", {"command": "git status"}, content="On branch main\nnothing to commit")
    assert build_citation(block) == "[tool: Bash git status → 2 lines]"


def test_bash_citation_result_empty_content_omits_line_count():
    block = _result("Bash", {"command": "git status"}, content="")
    assert build_citation(block) == "[tool: Bash git status]"
```

**Step 2: Run tests to verify they fail**

Run (from the `vcc_compact` module directory):
```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject/plugins/flow-shared/modules/vcc_compact" && python -m pytest tests/test_citation.py -k "bash_citation_result" -v
```
Expected: 2 FAILED — both assert `[tool: Bash git status]` (no line-count suffix) instead of the expected `→ N lines` string.

**Step 3: Commit the failing tests**

```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject" && git add plugins/flow-shared/modules/vcc_compact/tests/test_citation.py && git commit -m "test: add failing cases for Bash result line-count citation"
```

---

### Task 2: Implement Bash result-line-count citation

**Files:**
- Modify: `C:\Fran\LLM_Workflow_Optimization\Local Marketplace Subproject\plugins\flow-shared\modules\vcc_compact\citation.py:71-73`

Current code:
```python
    if tool_name == "Bash":
        command = inputs.get("command")
        return f"[tool: Bash {command}]" if command else "[tool: Bash]"
```

Replace with:
```python
    if tool_name == "Bash":
        command = inputs.get("command")
        base = f"[tool: Bash {command}]" if command else "[tool: Bash]"
        if block.content:
            n_lines = block.content.count("\n") + 1
            base = base[:-1] + f" → {n_lines} lines]"
        return base
```

**Step 3: Run tests to verify they pass**

Run:
```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject/plugins/flow-shared/modules/vcc_compact" && python -m pytest tests/test_citation.py -v
```
Expected: all tests PASS, including the 2 new ones and the pre-existing `test_bash_citation` / `test_bash_citation_missing_command_omits_segment` (unaffected — call blocks have no `content`, so `if block.content:` is falsy and `base` is returned unchanged).

**Step 4: Commit**

```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject" && git add plugins/flow-shared/modules/vcc_compact/citation.py && git commit -m "fix: show bounded line count on Bash tool-result citations"
```

*(The user-scope PostToolUse hook auto-syncs this edit to the installed plugin cache — no manual sync step needed. Do not run `sync-to-cache.ps1` yourself.)*

---

### Task 3: Write failing tests for PowerShell citation

**Files:**
- Test: `C:\Fran\LLM_Workflow_Optimization\Local Marketplace Subproject\plugins\flow-shared\modules\vcc_compact\tests\test_citation.py`

Add these tests immediately after the new Bash tests from Task 1:

```python
# ---- PowerShell -----------------------------------------------------------------

def test_powershell_citation():
    block = _call("PowerShell", {"command": "Get-ChildItem"})
    assert build_citation(block) == "[tool: PowerShell Get-ChildItem]"


def test_powershell_citation_missing_command_omits_segment():
    block = _call("PowerShell", {})
    assert build_citation(block) == "[tool: PowerShell]"


def test_powershell_citation_result_shows_line_count():
    block = _result("PowerShell", {"command": "Get-ChildItem"}, content="file1.txt\nfile2.txt\nfile3.txt")
    assert build_citation(block) == "[tool: PowerShell Get-ChildItem → 3 lines]"
```

**Step 2: Run tests to verify they fail**

Run:
```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject/plugins/flow-shared/modules/vcc_compact" && python -m pytest tests/test_citation.py -k "powershell" -v
```
Expected: 3 FAILED — currently `PowerShell` has no dedicated branch, so `build_citation` falls through to the generic fallback and returns `[tool: PowerShell]` for all three cases (dropping the command entirely).

**Step 3: Commit the failing tests**

```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject" && git add plugins/flow-shared/modules/vcc_compact/tests/test_citation.py && git commit -m "test: add failing cases for PowerShell citation branch"
```

---

### Task 4: Implement PowerShell citation branch

**Files:**
- Modify: `C:\Fran\LLM_Workflow_Optimization\Local Marketplace Subproject\plugins\flow-shared\modules\vcc_compact\citation.py`

Insert a new branch immediately after the Bash branch implemented in Task 2 (i.e. right before `if tool_name and tool_name.startswith("mcp__"):`):

```python
    if tool_name == "PowerShell":
        command = inputs.get("command")
        base = f"[tool: PowerShell {command}]" if command else "[tool: PowerShell]"
        if block.content:
            n_lines = block.content.count("\n") + 1
            base = base[:-1] + f" → {n_lines} lines]"
        return base
```

**Step 2: Run tests to verify they pass**

Run:
```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject/plugins/flow-shared/modules/vcc_compact" && python -m pytest tests/test_citation.py -v
```
Expected: all tests PASS (full suite, no regressions).

**Step 3: Update the module docstring**

Modify `citation.py:1-7` — current:
```python
"""Unified reference-citation format for TOOL_CALL / TOOL_RESULT rendering (format.py step 8).

Replaces raw `[tool_call] Name(args)` / `[tool_result] <content>` rendering with a compact,
bounded citation string per tool. Never raises: missing/None tool_inputs treated as {},
missing keys omit that segment (never render the literal string "None"). Never reads
block.content except to count lines for the Read/Glob/Grep case (OQ1).
"""
```

Replace the last sentence with:
```python
"""Unified reference-citation format for TOOL_CALL / TOOL_RESULT rendering (format.py step 8).

Replaces raw `[tool_call] Name(args)` / `[tool_result] <content>` rendering with a compact,
bounded citation string per tool. Never raises: missing/None tool_inputs treated as {},
missing keys omit that segment (never render the literal string "None"). Never reads
block.content except to count lines, for Read/Glob/Grep (OQ1) and Bash/PowerShell
(FEAT-20260802190757-2d — opaque shell-tool citations were silently dropping result
content, degrading vcc_shrunk search fidelity with no fallback trigger).
"""
```

**Step 4: Commit**

```bash
cd "C:/Fran/LLM_Workflow_Optimization/Local Marketplace Subproject" && git add plugins/flow-shared/modules/vcc_compact/citation.py && git commit -m "feat: add PowerShell citation branch, mirroring Bash"
```

---

### Task 5: Build the extraction validation harness script

**Files:**
- Create: `C:\Fran\claude-nexus\scripts\validate-extraction.mjs`

**Step 1: Implement**

```javascript
/**
 * Permanent replacement for the one-off scratch extraction-comparison scripts
 * (scratch-vcc-compare.ts, scratch-run-tuned.ts, scratch-incremental-sim.ts, etc.,
 * removed in this change). Gates any future extract.ts SYSTEM_PROMPT change against
 * two known incremental-window extraction-completeness regressions:
 *
 *   - preference-crowding (NOTE-20260730134513-3b): a short, durable preference line
 *     failed to survive extraction when crowded by 5-9 dense technical lines in the
 *     same incremental window, despite surviving whole-session extraction.
 *   - phase-section-cue (FEAT-20260730150641-ad): "### Phase: <name>" sections must
 *     each be scanned independently -- a regression here means only the first phase's
 *     facts get extracted.
 *
 * Not part of `npm test` -- makes real extraction-model calls (cost + latency).
 * Run manually before landing any SYSTEM_PROMPT change:
 *
 *   npm run build && node scripts/validate-extraction.mjs
 */

import { extractMemories } from '../dist/capture/extract.js';

// Each case: fixture input text, plus the distinctive tokens/phrases that MUST
// survive into at least one extracted candidate's title+body. An array entry means
// any-of (alternate phrasings of the same fact).
const CASES = [
	{
		name: 'preference-crowding (NOTE-20260730134513-3b)',
		text: `### Phase: Implement

I fixed the null-pointer bug in src/parser.ts:88 by adding a guard before the
.trim() call. Ran the full suite afterward: 214 passed, 0 failed.

The build was failing with "Cannot find module '@types/node'" until I ran
npm install --save-dev @types/node, which pinned it at 20.11.3.

From now on, commit only on explicit user request.

Also reworked the retry loop in src/client.ts to use exponential backoff
starting at 250ms, capped at 8000ms, with a max of 5 attempts.

Config change: MAX_CONCURRENT_REQUESTS in config.yaml went from 4 to 12 after
load testing showed the API handles it fine up to that point.

Deployed to staging at commit a3f9c21 and verified the /health endpoint
returns 200.`,
		mustRetain: [['commit only on explicit user request', 'commit only when explicitly asked']],
	},
	{
		name: 'phase-section-cue (FEAT-20260730150641-ad)',
		text: `### Phase: Design

Decided to use a two-tier cache (in-memory LRU in front of SQLite) rather than
a single SQLite-backed cache, per ADR-042 -- the LRU absorbs read-heavy bursts
that were causing lock contention on the SQLite writer.

### Phase: Implement

Hit a tool quirk: better-sqlite3's prepared statements can't be reused across
:memory: database instances after a reconnect -- each reconnect needs a fresh
.prepare() call, or it throws "This statement has been finalized".

### Phase: Review

Decision: reject the proposed batch-write API in favor of per-row writes wrapped
in a single transaction -- the batch API's error handling couldn't report which
row in the batch failed, and per-row-in-a-transaction gives the same throughput
with granular failure attribution.`,
		mustRetain: [
			['ADR-042', 'two-tier cache'],
			['finalized', 'better-sqlite3'],
			['batch-write', 'per-row writes'],
		],
	},
];

function haystack(candidates) {
	return candidates.map(c => `${c.title}\n${c.body}`).join('\n\n').toLowerCase();
}

console.log(`validating extraction against ${CASES.length} known-regression fixture case(s)\n`);

let passed = 0;
let unsafe = 0;
let errored = 0;

for (const c of CASES) {
	let candidates;
	const t0 = Date.now();
	try {
		candidates = await extractMemories(c.text, { project: 'validate-extraction-harness', source: 'vcc' });
	} catch (err) {
		errored++;
		console.log(`FAIL  ${c.name}\n      call error: ${err.message}\n`);
		continue;
	}
	const secs = ((Date.now() - t0) / 1000).toFixed(1);

	const hay = haystack(candidates);
	const lost = c.mustRetain
		.filter(tok => {
			const forms = Array.isArray(tok) ? tok : [tok];
			return !forms.some(f => hay.includes(f.toLowerCase()));
		})
		.map(tok => (Array.isArray(tok) ? tok[0] : tok));

	if (lost.length) {
		unsafe++;
		console.log(`FAIL  ${c.name} (${secs}s)\n      DROPPED: ${lost.join(', ')}\n      extracted ${candidates.length} candidate(s): ${candidates.map(x => x.title).join(' | ')}\n`);
	} else {
		passed++;
		console.log(`pass  ${c.name} (${secs}s) — extracted ${candidates.length} candidate(s)\n`);
	}
}

console.log(`${passed}/${CASES.length} retained all facts, ${unsafe} lost fact(s) (regression), ${errored} failed to answer.`);
if (unsafe > 0) {
	console.log('VERDICT: REGRESSION — extraction is dropping known facts. Do not land this SYSTEM_PROMPT change.');
} else if (errored > 0) {
	console.log(`VERDICT: INCONCLUSIVE — ${errored}/${CASES.length} call(s) failed; re-run before trusting this result.`);
} else {
	console.log('VERDICT: safe — no known regression reproduced.');
}
process.exit(unsafe === 0 && errored === 0 ? 0 : 1);
```

**Step 2: Verify**

Run:
```bash
cd C:/Fran/claude-nexus && npm run build && node scripts/validate-extraction.mjs
```
Expected: output showing both cases run against the real configured extraction model, ending in `VERDICT: safe — no known regression reproduced.` and exit code 0. (If either case fails, that itself is a real finding — a currently-live regression — and should be reported before continuing, not treated as a task failure to work around.)

**Step 3: Commit**

```bash
cd C:/Fran/claude-nexus && git add scripts/validate-extraction.mjs && git commit -m "feat: add permanent extraction-completeness validation harness"
```

---

### Task 6: Remove superseded scratch files

**Files:**
- Delete: the tracked `scratch-*` files at the claude-nexus repo root.

**Step 1: Confirm the exact file list**

Run:
```bash
cd C:/Fran/claude-nexus && git ls-files | grep -i scratch
```
Expected output (13 lines — 12 scratch fixtures/results plus none extra; if the list differs from below, delete exactly what this command prints, not the hardcoded list):
```
scratch-37c11d5b-compacted.txt
scratch-6eb227fe-compacted.txt
scratch-extract-tuned.ts
scratch-incremental-82629d86.json
scratch-incremental-sim.ts
scratch-nonflow-6eb227fe-result.json
scratch-parse-uncapped.ts
scratch-run-tuned.ts
scratch-run-v3-uncapped.ts
scratch-vcc-compare-result.json
scratch-vcc-compare.ts
scratch-vcc-compare2-result.json
scratch-vcc-compare2.ts
```

**Step 2: Delete**

```bash
cd C:/Fran/claude-nexus && git rm scratch-37c11d5b-compacted.txt scratch-6eb227fe-compacted.txt scratch-extract-tuned.ts scratch-incremental-82629d86.json scratch-incremental-sim.ts scratch-nonflow-6eb227fe-result.json scratch-parse-uncapped.ts scratch-run-tuned.ts scratch-run-v3-uncapped.ts scratch-vcc-compare-result.json scratch-vcc-compare.ts scratch-vcc-compare2-result.json scratch-vcc-compare2.ts
```

**Step 3: Verify**

Run: `git status --porcelain | grep scratch`
Expected: 13 lines, all prefixed `D ` (staged deletion), nothing left untracked.

**Step 4: Commit**

```bash
cd C:/Fran/claude-nexus && git commit -m "chore: remove scratch extraction-comparison scripts, superseded by validate-extraction.mjs"
```

---

### Task 7: Doc maintenance

**Files:** none fixed in advance — routed through skills.

**Step 1: Update both feature docs**

Invoke the `update-feature` skill twice:
- `/update-feature FEAT-20260802190757-2d implemented` — note in the body update that scope changed from the original in-place-shrink re-enable (superseded by `compactToParallelFile`, already live) to the Bash/PowerShell citation fix protecting `vcc_shrunk_path` search fidelity.
- `/update-feature FEAT-20260730150709-cf implemented +scripts/validate-extraction.mjs`

**Step 2: Refresh the file map**

Invoke `/update-file-map` in claude-nexus — new file `scripts/validate-extraction.mjs`, removed `scratch-*` files.

**Step 3: Consider a new ADR**

Invoke `/update-project-docs` (or the project's `doc-sync` agent directly) and let it decide whether `compactToParallelFile` superseding `compactFileInPlace` (never documented in an ADR despite being live in production since before this change) and/or the citation.py fix warrant a new ADR. Do not write one unilaterally outside that routing.

**Step 4: Commit**

Doc-sync skills commit their own changes per their normal behavior — no separate manual commit step here unless the skill leaves changes unstaged.

---

### Task 8: Finish

Invoke the `finish-branch` skill to merge this work back to `main` and clean up the worktree (if one was created for this session — confirm with `git status`/`git worktree list` first; if this work happened directly on `main` with no worktree, skip straight to a final `git status` check instead).
