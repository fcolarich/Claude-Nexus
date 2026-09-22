export declare function isLockStale(lockPath: string): boolean;
/**
 * Runs fn() while holding an exclusive cross-process lock at lockPath.
 * Heartbeats the lock's mtime every HEARTBEAT_MS while fn() runs so a long
 * migration isn't mistaken for a dead holder by another process's staleness
 * check. Removes the lock file when fn() settles (success or throw).
 */
export declare function withSchemaLock<T>(lockPath: string, fn: () => T | Promise<T>): Promise<T>;
//# sourceMappingURL=schema-lock.d.ts.map