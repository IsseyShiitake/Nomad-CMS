/**
 * Tests for the publish-run record (audit 2026-12-14).
 *
 * A publish stores what it actually started — the deployment ids it got
 * back — under `publish-run:<connectionOwner>:<owner>:<repo>` with a short
 * TTL. The run route reads that record to report THOSE deployments' live
 * states; these tests pin the stored shape and the TTL.
 */
import { describe, expect, it } from 'vitest';
import type { Env } from '../../env';
import type { PublishRunRecord } from '@cms/shared';
import { PUBLISH_RUN_TTL_SECONDS, publishRunKey, readPublishRun, recordPublishRun } from './run';

/** KV mock that records every put with its options (the TTL is the subject). */
function mockKv() {
  const store = new Map<string, string>();
  const puts: Array<{ key: string; options?: KVNamespacePutOptions }> = [];
  const kv = {
    put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
      store.set(key, value);
      puts.push({ key, options });
    },
    get: async (key: string) => store.get(key) ?? null,
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store, puts };
}

function makeEnv(kv: KVNamespace): Env {
  return { SESSION_KV: kv } as Env;
}

describe('publish-run record', () => {
  const RECORD: PublishRunRecord = {
    startedAt: '2026-12-14T00:00:00Z',
    deployments: [
      { platform: 'cloudflare', projectName: 'site', deploymentId: 'dep-1' },
      { platform: 'vercel', projectName: 'site', deploymentId: 'dpl_1' },
    ],
    failures: [{ platform: 'vercel', error: 'boom' }],
  };

  it('keys the run by connection owner and repository', () => {
    expect(publishRunKey('octocat', 'octocat', 'site')).toBe('publish-run:octocat:octocat:site');
  });

  it('stores the run with a 15-minute TTL and reads it back in shape', async () => {
    const { kv, puts } = mockKv();
    const key = publishRunKey('octocat', 'octocat', 'site');
    await recordPublishRun(makeEnv(kv), key, RECORD);

    // The TTL is part of the contract: run records must not accumulate.
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toBe(key);
    expect(puts[0]!.options?.expirationTtl).toBe(PUBLISH_RUN_TTL_SECONDS);
    expect(PUBLISH_RUN_TTL_SECONDS).toBe(15 * 60);

    const read = await readPublishRun(makeEnv(kv), key);
    expect(read).toEqual(RECORD);
  });

  it('answers null when no run is recorded (or the record is unreadable)', async () => {
    const { kv, store } = mockKv();
    const env = makeEnv(kv);
    expect(await readPublishRun(env, publishRunKey('octocat', 'octocat', 'site'))).toBeNull();

    // A corrupted record degrades to "no run" rather than throwing.
    store.set(publishRunKey('octocat', 'octocat', 'site'), 'not json');
    expect(await readPublishRun(env, publishRunKey('octocat', 'octocat', 'site'))).toBeNull();
  });
});
