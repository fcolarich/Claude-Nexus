/**
 * Busy-retry wrapper for single-statement better-sqlite3 calls made from the
 * daemon's async HTTP handlers. Only call this from a context where a short
 * blocking delay between attempts is acceptable (i.e. inside an async
 * handler, awaited by the caller) — NEVER inside a db.transaction()
 * callback, where better-sqlite3 requires the callback to run to completion
 * synchronously and a blocking sleep would stall the whole process for no
 * reason (the transaction already holds the lock it's waiting to re-acquire).
 *
 * Deliberately NOT used inside consolidateMemories/distillMemories — their
 * many autocommit statements have no transaction to retry, and a mid-job
 * abort under contention is an acceptable, rare, and safely-resumable
 * failure mode (see the daemon design review). This helper covers only the
 * handful of single-statement request routes: remember/feedback/set_init/
 * verify/mark_promoted.
 */

export interface RetryOptions { retries?: number; delayMs?: number }

function isSqliteBusy(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === 'SQLITE_BUSY';
}

export function runWithBusyRetry<T>(fn: () => T, opts: RetryOptions = {}): T {
  const retries = opts.retries ?? 3;
  const delayMs = opts.delayMs ?? 50;
  let attempt = 0;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!isSqliteBusy(err) || attempt >= retries) throw err;
      attempt++;
      const until = Date.now() + delayMs;
      while (Date.now() < until) { /* brief synchronous backoff */ }
    }
  }
}
