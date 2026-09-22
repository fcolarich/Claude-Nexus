import type Database from 'better-sqlite3';
import { consolidateMemories } from './core/consolidate.js';
import { distillMemories } from './core/distill.js';
export interface DaemonDeps {
    db?: Database.Database;
    consolidateMemoriesFn?: typeof consolidateMemories;
    distillMemoriesFn?: typeof distillMemories;
}
export interface DaemonHandle {
    port: number;
    stop(): Promise<void>;
}
export declare class DaemonListenError extends Error {
    code: string;
    constructor(message: string, code: string);
}
export declare function startDaemon(overrides?: {
    port?: number;
    host?: string;
}, deps?: DaemonDeps): Promise<DaemonHandle>;
//# sourceMappingURL=daemon-server.d.ts.map