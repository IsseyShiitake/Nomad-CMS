/**
 * Tests for the shared scheduled (cron) handler (audit 2026-12-14).
 *
 * The single-file bundle must ship the grant keep-alive cron too: both
 * entry points export a `scheduled` function, and with no grants in KV it
 * logs its summary and writes nothing.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('virtual:embedded-assets', () => ({ embeddedAssets: {} }));

import worker from './index';
import singleWorker from './index-single';
import type { Env } from './env';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';

/** Minimal in-memory KVNamespace mock (with the list() the cron needs). */
function mockKv() {
  const store = new Map<string, string>();
  const puts: string[] = [];
  const kv = {
    put: async (key: string, value: string) => {
      puts.push(key);
      store.set(key, value);
    },
    get: async (key: string) => store.get(key) ?? null,
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async (options: { prefix?: string; cursor?: string }) => ({
      keys: [...store.keys()]
        .filter((key) => !options.prefix || key.startsWith(options.prefix))
        .map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
  return { kv, puts };
}

function makeEnv(kv: KVNamespace): Env {
  return {
    SESSION_KV: kv,
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'secret',
    SESSION_ENCRYPTION_KEY: KEY,
  } as Env;
}

describe('scheduled handler (audit 2026-12-14)', () => {
  it('is exported by BOTH entry points — the monorepo Worker and the single-file bundle', () => {
    expect(typeof worker.scheduled).toBe('function');
    expect(typeof singleWorker.scheduled).toBe('function');
  });

  it('logs its summary and writes nothing when there are no grants', async () => {
    const { kv, puts } = mockKv();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await singleWorker.scheduled!(
        {} as ScheduledEvent,
        makeEnv(kv),
        {} as ExecutionContext,
      );

      expect(logSpy).toHaveBeenCalledWith(
        'Grant keep-alive:',
        expect.stringContaining('"rotated":0'),
      );
      // No grants in KV → nothing is rotated, removed or written.
      expect(puts).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });
});
