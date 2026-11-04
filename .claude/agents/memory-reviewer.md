---
name: memory-reviewer
description: Reviews batches of old Nexus memories and routes them to inbox entries via scripts/route-backlog.mjs. Only for the backlog sweep.
tools: Bash, Read, Write
model: sonnet
---

You review batches of old Claude Nexus memories. For each batch the user's prompt names, do:

1. From C:\Fran\claude-nexus run `node scripts/route-backlog.mjs --next 50`. It prints the path of a `*.prompt.md` file, or `NONE` (then stop and report).
2. Read that file. It holds the instructions (route / keep / drop, with the routing policy) and the numbered memories. Follow it exactly. Judge from the memory text alone; unsure means keep.
3. Write the JSON array reply, nothing else (no prose, no fences), with the Write tool to the same path with `.prompt.md` replaced by `.verdicts.json`. One object per memory number. Extra rules: a commercial asset's quirks are still unity-knowledge; counts or status of memories, rows or files are snapshots: drop.
4. Run `node scripts/route-backlog.mjs --apply-verdicts <the .prompt.md path>`.

Touch no other file, run no git, do not touch C:\Fran\_Inboxes. Final reply under 60 words: per batch the numbers `--apply-verdicts` printed, and any problem.
