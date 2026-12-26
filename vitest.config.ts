import { ChildProcess } from 'node:child_process';
import { defineConfig } from 'vitest/config';

// Tinypool kills a worker again after 1 s. On a busy Windows machine the worker is then often
// already ending, the kill fails with EPERM, and Node's 'error' event ends the whole run. Drop
// that one event: tinypool still waits for the worker to exit.
const kill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function (signal) {
  const emit = this.emit;
  this.emit = ((event: string, ...args: unknown[]) =>
    event === 'error' && (args[0] as NodeJS.ErrnoException)?.code === 'EPERM' ? false : emit.call(this, event, ...args)) as typeof emit;
  try {
    return kill.call(this, signal);
  } finally {
    this.emit = emit;
  }
};

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // The legacy reflect() tests inject the legacy extractor; routing tests pass deps.routing explicitly.
    env: { NEXUS_ROUTING: 'off' },
  },
});
