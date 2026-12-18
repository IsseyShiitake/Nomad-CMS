/**
 * Tests for the OAuth refresh wiring (audit 2026-12-14 coverage).
 *
 * refresh.ts's behavior is UNCHANGED by the audit — these tests pin it:
 * an expired access token is refreshed before the call, a mid-call 401
 * refreshes and retries exactly once, a failed refresh rethrows the
 * original 401, a rotated refresh token is persisted, and pasted-token
 * connections never take any of these paths.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Env } from '../../env';
import { ConnectionStore } from './connections';
import type { ConnectionRecord } from './connections';
import { runWithConnection } from './refresh';
import { PlatformError } from './http';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';

/** Minimal in-memory KVNamespace mock. */
function mockKv() {
  const store = new Map<string, string>();
  const kv = {
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    get: async (key: string) => store.get(key) ?? null,
    delete: async (key: string) => {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

/** Env with the platform OAuth client credentials the refresh needs. */
function makeEnv(kv: KVNamespace): Env {
  return {
    SESSION_KV: kv,
    CLOUDFLARE_OAUTH_CLIENT_ID: 'cf-client-id',
    CLOUDFLARE_OAUTH_CLIENT_SECRET: 'cf-client-secret',
    VERCEL_OAUTH_CLIENT_ID: 'v-client-id',
    VERCEL_OAUTH_CLIENT_SECRET: 'v-client-secret',
  } as Env;
}

/** Fixture: an OAuth Cloudflare connection (fresh access token). */
function oauthRecord(overrides: Partial<ConnectionRecord> = {}): ConnectionRecord {
  return {
    platform: 'cloudflare',
    owner: 'octocat',
    token: 'cf-old-access',
    refreshToken: 'cf-old-refresh',
    source: 'oauth',
    tokenExpiresAt: '2099-01-01T00:00:00Z',
    accountId: 'acc-1',
    accountName: null,
    createdAt: '2026-09-01T00:00:00Z',
    lastUsedAt: null,
    tokenInvalid: false,
    ...overrides,
  };
}

/** A JSON response for the Cloudflare OAuth token endpoint. */
function tokenResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A Cloudflare Pages projects listing (for calls made through clients). */
function projectsResponse(): Response {
  return new Response(
    JSON.stringify({
      success: true,
      result: [
        {
          id: 'p1',
          name: 'site',
          subdomain: 'site-abc',
          domains: [],
          created_on: '2026-08-01T00:00:00Z',
          canonical_deployment: null,
          source: {
            type: 'github',
            config: { owner: 'octocat', repo_name: 'site', production_branch: 'main' },
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('runWithConnection refresh wiring', () => {
  let kv: KVNamespace;
  let env: Env;
  let store: ConnectionStore;
  let fetchMock: Mock;

  beforeEach(() => {
    const mocked = mockKv();
    kv = mocked.kv;
    env = makeEnv(kv);
    store = new ConnectionStore(kv, KEY);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes an expired access token BEFORE the call', async () => {
    const record = oauthRecord({ tokenExpiresAt: '2020-01-01T00:00:00Z' });
    await store.put(record);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ access_token: 'cf-new-access', expires_in: 3600 });
      }
      if (url.startsWith('https://api.cloudflare.com/')) return projectsResponse();
      throw new Error(`unexpected fetch: ${url}`);
    });

    const projects = await runWithConnection(env, store, record, ({ cloudflare }) =>
      cloudflare!.listProjects(),
    );

    expect(projects).toHaveLength(1);
    // The refresh happened BEFORE the platform call…
    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://dash.cloudflare.com/oauth2/token');
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/pages/projects');
    // …and the call rode the NEW token.
    const platformHeaders = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((platformHeaders.headers as Record<string, string>).Authorization).toBe(
      'Bearer cf-new-access',
    );
    // The refreshed pair is persisted for later requests.
    const persisted = await store.get('octocat', 'cloudflare');
    expect(persisted!.token).toBe('cf-new-access');
    expect(Date.parse(persisted!.tokenExpiresAt!)).toBeGreaterThan(Date.now());
  });

  it('refreshes and retries exactly once on a mid-call 401', async () => {
    const record = oauthRecord();
    await store.put(record);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ access_token: 'cf-new-access', expires_in: 3600 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    let calls = 0;

    const result = await runWithConnection(env, store, record, async ({ cloudflare }) => {
      calls += 1;
      if (calls === 1) throw new PlatformError(401, null, 'unauthorized');
      return `ok via ${cloudflare!.constructor.name}`;
    });

    expect(result).toBe('ok via CloudflarePagesClient');
    expect(calls).toBe(2); // retried exactly once
    expect(fetchMock).toHaveBeenCalledTimes(1); // one refresh
  });

  it('does not retry a second 401 — the retry error propagates', async () => {
    const record = oauthRecord();
    await store.put(record);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ access_token: 'cf-new-access', expires_in: 3600 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    let calls = 0;

    await expect(
      runWithConnection(env, store, record, async () => {
        calls += 1;
        throw new PlatformError(401, null, 'unauthorized');
      }),
    ).rejects.toThrow('unauthorized');
    expect(calls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh rethrows the ORIGINAL 401', async () => {
    const record = oauthRecord();
    await store.put(record);
    // The token endpoint rejects the refresh.
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ error: 'invalid_grant' }, 400);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const original = new PlatformError(401, null, 'original unauthorized');

    await expect(
      runWithConnection(env, store, record, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
  });

  it('persists a rotated refresh token', async () => {
    const record = oauthRecord({ tokenExpiresAt: '2020-01-01T00:00:00Z' });
    await store.put(record);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({
          access_token: 'cf-new-access',
          refresh_token: 'cf-rotated-refresh',
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    await runWithConnection(env, store, record, async () => 'ok');

    const persisted = await store.get('octocat', 'cloudflare');
    expect(persisted!.token).toBe('cf-new-access');
    expect(persisted!.refreshToken).toBe('cf-rotated-refresh');
  });

  it('a pasted-token connection never refreshes — not proactively, not on 401', async () => {
    const record = oauthRecord({ source: 'token', refreshToken: null, tokenExpiresAt: '2020-01-01T00:00:00Z' });
    await store.put(record);
    let calls = 0;

    const result = await runWithConnection(env, store, record, async () => {
      calls += 1;
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toBe(1);

    // A 401 propagates immediately: no refresh, no retry.
    const original = new PlatformError(401, null, 'unauthorized');
    await expect(
      runWithConnection(env, store, record, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retries with the stored token when a concurrent refresh already rotated it (audit 2026-12-17, item 12a)', async () => {
    // A concurrent request refreshed the connection while this one was in
    // flight: the store now holds token B / refresh R2, but this request
    // still holds the stale record (token A / refresh R1). The platform
    // 401s token A, and this request's own refresh fails — R1 was rotated
    // away. The old code propagated the 401; the fix re-reads the store,
    // sees a different token, and retries once with the fresh record.
    const staleRecord = oauthRecord({ token: 'cf-token-a', refreshToken: 'cf-refresh-r1' });
    await store.put(staleRecord);

    // The concurrent refresh lands BEFORE this request's 401 handling.
    await store.put({
      ...staleRecord,
      token: 'cf-token-b',
      refreshToken: 'cf-refresh-r2',
    });

    // This request's own refresh attempt fails: R1 was rotated to R2.
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ error: 'invalid_grant' }, 400);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    let calls = 0;
    const result = await runWithConnection(env, store, staleRecord, async ({ cloudflare }) => {
      calls += 1;
      if (calls === 1) throw new PlatformError(401, null, 'unauthorized');
      return `ok via ${cloudflare!.constructor.name}`;
    });

    expect(result).toBe('ok via CloudflarePagesClient');
    expect(calls).toBe(2); // retried once with the fresh record
  });

  it('propagates the 401 when the stored token is unchanged after a failed refresh (audit 2026-12-17, item 12a)', async () => {
    // No concurrent refresh happened: the store still holds the same token.
    // A failed refresh must still propagate the original 401 (no spurious
    // retry with the same doomed token).
    const record = oauthRecord({ token: 'cf-token-a', refreshToken: 'cf-refresh-r1' });
    await store.put(record);

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://dash.cloudflare.com/oauth2/token') {
        return tokenResponse({ error: 'invalid_grant' }, 400);
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const original = new PlatformError(401, null, 'original unauthorized');
    let calls = 0;
    await expect(
      runWithConnection(env, store, record, async () => {
        calls += 1;
        throw original;
      }),
    ).rejects.toBe(original);
    expect(calls).toBe(1); // no retry — the stored token is the same one that 401'd
  });
});
