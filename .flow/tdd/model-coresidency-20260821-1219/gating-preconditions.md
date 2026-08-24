# Gating Preconditions — task-002 findings

Resolved: 2026-08-21. Read-only investigation. No config files were modified.

---

## 1. llama-swap listen port

**UPDATED 2026-08-22 (task-011/012): `http://127.0.0.1:8091`, NOT 8080.**

Original finding below is now stale — kept for the record, not for downstream tasks.
While restarting llama-swap to pick up the mxbai-embed-large entry and the `retrieval`
group, discovered port 8080 on this host is also claimed by an unrelated, unmanaged
systemd service (`local-ai.service`, LocalAI) inside the Ubuntu WSL distro, forwarded to
Windows `127.0.0.1:8080` via `wslrelay.exe`. Requests to 8080 were nondeterministically
landing on LocalAI (`deepseek-r1`) instead of llama-swap. Per user decision, llama-swap was
moved to a dedicated port rather than trying to kill the WSL service (no passwordless sudo
available to stop it safely). llama-swap now launches with `-listen 127.0.0.1:8091` (also
tightened from the previous all-interfaces default per its own startup warning).

**Action for task-013 (`llamaSwapBase()`) and any downstream task hardcoding a URL:** use
`http://127.0.0.1:8091`, not 8080 and not the architecture doc's original 8091 guess-turned-
coincidence — confirm against the live process, not this file, if in doubt. **uber-db** also
talks to this same llama-swap instance on the old port 8080 and needs its own endpoint
config updated to 8091 — that change is out of scope for this repo/session; flag it to the
user or a uber-db-side task.

Verified live: `GET http://127.0.0.1:8091/v1/models` returns all 5 models
(`phi-4-mini`, `bge-reranker-v2-m3`, `embeddinggemma`, `jina-reranker-v2-base-multilingual`,
`mxbai-embed-large`). `POST /v1/embeddings` for `mxbai-embed-large` returns dim=1024,
L2 norm ≈ 1.0 — confirms `--pooling cls --embd-normalize 2` (D-006) took effect correctly.

---

### Original finding (2026-08-21, superseded by the above)

**`http://127.0.0.1:8080`**

Source: `C:\Fran\tools\llama-swap\llama-swap-out.log`, line 1:

```text
[INFO] llama-swap listening on http://127.0.0.1:8080
```

No `listen:` key is present in `config.yaml`; 8080 is the llama-swap binary default and the port confirmed in the live log.

---

## 2. Existing config.yaml entries (verbatim)

File: `C:\Fran\tools\llama-swap\config.yaml` (32 lines total)

```yaml
models:
  phi-4-mini:
    cmd: >
      "C:\Users\Fran\AppData\Local\Programs\Ollama\lib\ollama\llama-server.exe"
      --port ${PORT}
      --model "C:\Fran\tools\llama-swap\models\phi-4-mini-Q4_K_M.gguf"
      -ngl 999
      -c 16384
      -np 4
    ttl: 300
  bge-reranker-v2-m3:
    cmd: >
      "C:\Users\Fran\AppData\Local\Programs\Ollama\lib\ollama\llama-server.exe"
      --port ${PORT}
      --model "C:\Fran\tools\llama-swap\models\bge-reranker-v2-m3-Q4_K_M.gguf"
      --reranking
      -ngl 999
      -c 8192
    ttl: 300
  embeddinggemma:
    cmd: >
      "C:\Users\Fran\AppData\Local\Programs\Ollama\lib\ollama\llama-server.exe"
      --port ${PORT}
      --model "C:\Fran\tools\llama-swap\models\embeddinggemma-300M-Q8_0.gguf"
      --embeddings
      --pooling mean
      -ngl 999
      -c 2048
      -b 2048
      -ub 2048
    ttl: 300
```

---

## 3. `groups:` structure — D-010 resolution

**CORRECTED 2026-08-21 — the original task-002 conclusion below was wrong.** Verified
against `mostlygeek/llama-swap`'s actual source
(`internal/config/config.go:AddDefaultGroupToConfig`, fetched via `gh api` from the
upstream repo, not inferred from the README):

```go
// rewrites the yaml to include a default group with any orphaned models
func AddDefaultGroupToConfig(config Config) Config {
	...
	defaultGroup := GroupConfig{
		Swap:      true,
		Exclusive: true,
		Members:   []string{},
	}
	// if groups is empty, create a default group and put
	// all models into it
	if len(config.Groups) == 0 {
		for modelName := range config.Models {
			defaultGroup.Members = append(defaultGroup.Members, modelName)
		}
	}
	...
	config.Groups[DEFAULT_GROUP_ID] = defaultGroup
	return config
}
```

**Every model with no explicit `groups:` entry is silently placed into one implicit
`(default)` group with `swap: true` (only one member of the group may run at a time).**
There is no such thing as an "independent slot" for an ungrouped model — that was an
incorrect inference in the original writeup, not a documented llama-swap behavior (the
README/`docs/configuration.md` don't cover `groups:` at all; this is confirmed only from
the Go source).

**Implication for AC-2 (recall latency):** Today, with no `groups:` block, `phi-4-mini`,
`bge-reranker-v2-m3`, and `embeddinggemma` are ALREADY in one implicit swap:true group —
loading any one of them evicts whichever of the other two was running. This has no visible
effect on nexus today only because `mxbai-embed-large` isn't in llama-swap yet (it's still
on Ollama, with independent residency). The moment task-011 adds `mxbai-embed-large` to
`models:` with no explicit group, it lands in that same implicit default group and every
`phi-4-mini` generation would evict it and vice versa — turning `nexus_recall` into a
function of `phi-4-mini` activity, exactly the AC-2 regression D-010/task-012 exists to
prevent. task-012 (explicit `retrieval` group, `swap: false`) is NOT optional and must not
be skipped or deferred past task-011.

**Additional correction — group cross-eviction is bidirectional and needs `persistent`
too.** From `groupSwapper.EvictionFor` in `internal/router/group.go`: when a group's
`exclusive` is `true` (the default, unless set otherwise) and it becomes the swap target,
it evicts every *other* non-persistent group's running members. `phi-4-mini` will remain
in the implicit `(default)` group (`swap: true, exclusive: true`, defaults, since it's
never explicitly grouped). That means: even with `retrieval` set to `swap: false,
exclusive: false` (so retrieval activity never evicts `phi-4-mini`), the reverse still
breaks AC-2 unless `retrieval` is *also* marked `persistent: true` — otherwise a
`phi-4-mini` request evicts the whole retrieval group, because `phi-4-mini`'s own
(default) group is exclusive and only respects a target group's `persistent` flag.

**Action for task-011/task-012 (revised):** Add `mxbai-embed-large` to `models:`, and in
the SAME edit define:
```yaml
groups:
  retrieval:
    swap: false
    exclusive: false
    persistent: true
    members:
      - embeddinggemma
      - bge-reranker-v2-m3
      - mxbai-embed-large
```
`phi-4-mini` stays out of `groups:` entirely (implicit default group, unaffected). Do NOT
land task-011's model entry and task-012's group definition as two separate edits/restarts
— an intermediate state with `mxbai-embed-large` in `models:` but not yet in `retrieval`
would transiently reintroduce the exact regression being guarded against.

---

## 4. local-reranker-mcp — PATCH-IN-PLACE

Verdict: PATCH-IN-PLACE

`C:\Fran\Cloned Repos\local-reranker-mcp` is **not a git repository**. Running `git remote -v` inside that directory yields:

```text
fatal: not a git repository (or any of the parent directories): .git
```

There is no upstream tracking, no remote, and no commit history. The directory is a plain local copy. `server.py` may be modified and the changes committed to the claude-nexus or host repo freely without creating a merge-conflict risk with any upstream.

task-020 should take the PATCH-IN-PLACE branch: edit `server.py` in place to add the `--port` flag or any required HTTP transport changes, without needing a vendored launcher.

---

## 5. task-023 — `/upstream/{id}/rerank` passthrough verbatim (D-007)

**Confirmed 2026-08-22.** `POST http://127.0.0.1:8091/upstream/jina-reranker-v2-base-multilingual/rerank`
with `{"query":"...","documents":[...],"threshold":0.0}` returns HTTP 200 with the
Python reranker's own unaltered `[{index, document, score}]` array — no OpenAI-envelope
wrapping, no path rewriting beyond stripping the `/upstream/{model}` prefix. Safe to
build src/core/reranker.ts's endpoint (task-024) on this route.
