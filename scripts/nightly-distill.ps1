# Wrapper for the nightly memory trim: a consolidate pass, then the distill sweep.
#
# Run via `pwsh -NonInteractive -NoProfile -File` rather than an inline -Command:
# Task Scheduler delivers a console control signal to powershell.exe when it hosts
# a long-running native process, killing the child with STATUS_CONTROL_C_EXIT
# (0xC000013A). pwsh + -NonInteractive + an explicit `exit 0` avoids that.
#
# Consolidate runs first: it supersedes exact-ish duplicates cheaply, so distill
# then clusters a smaller, cleaner corpus. They run in sequence, never together —
# both supersede memories and neither sees the other's in-flight decisions.
#
# Distill merges through the configured extraction model (Haiku). The local
# gemma3:12b route was dropped: the model vanished from Ollama and every run from
# 2026-09-14 parked on it for its whole budget, and when it did run it returned
# malformed merges often enough to abort chunks.

Set-Location -LiteralPath 'C:\Fran\claude-nexus'

$logDir = Join-Path (Get-Location) '.flow\distill-logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir ("sweep-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmm'))

& node scripts/consolidate-run.mjs *>&1 | Out-File -FilePath $log -Encoding utf8

# Session digests for sessions that never fired SessionEnd (long-open app sessions).
# ~1 min per session; 50 keeps the distill sweep's start from slipping.
& node dist/cli/index.js digest --limit 50 *>&1 | Out-File -FilePath $log -Encoding utf8 -Append

& node scripts/distill-sweep.mjs `
	--limit 300 `
	--max-chunks 60 `
	--max-runtime-min 300 *>&1 | Out-File -FilePath $log -Encoding utf8 -Append

# Prune logs older than 30 days so the directory does not grow without bound.
Get-ChildItem $logDir -Filter 'sweep-*.log' -ErrorAction SilentlyContinue |
	Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } |
	Remove-Item -Force -ErrorAction SilentlyContinue

# Always succeed: a non-zero exit would show as a task failure even when the sweep
# stopped for a legitimate reason (time budget, GPU never freed).
exit 0
