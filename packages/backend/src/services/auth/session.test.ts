/**
 * Tests for the encrypted session store.
 *
 * Verifies that GitHub tokens are encrypted at rest in KV (never stored as
 * plaintext), round-trip correctly, are rejected under a wrong key, and that
 * a missing/invalid key fails closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserProfile } from '@cms/shared';
import { SessionManager } from './session';
import { GitHubGrantStore } from './githubGrant';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';
const USER: UserProfile = { id: 1, login: 'octocat', name: null, avatarUrl: null };
const TOKEN = 'ghp_secret-github-token-123';

/** Minimal in-memory KVNamespace mock (put/get/delete; put captures TTL options). */
function mockKv() {
  const store = new Map<string, { value: string; options?: { expirationTtl?: number } }>();
  const kv = {
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      store.set(key, { value, options });
    },
    async get(key: string) {
      return store.get(key)?.value ?? null;
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

/** The hashed KV key a session token maps to (D1). */
async function sessionKeyOf(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `session:${hex}`;
}

describe('SessionManager encryption', () => {
  let kv: KVNamespace;
  let store: Map<string, { value: string; options?: { expirationTtl?: number } }>;

  beforeEach(() => {
    ({ kv, store } = mockKv());
  });

  it('round-trips a GitHub token and never stores it as plaintext', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);

    // The opaque session token is 32 random bytes (hex).
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const stored = store.get(await sessionKeyOf(token))!.value;
    expect(stored.includes(TOKEN)).toBe(false); // plaintext never persisted

    const recovered = await sessions.getSession(token);
    expect(recovered?.githubToken).toBe(TOKEN);
  });

  it('returns null for an unknown token', async () => {
    const sessions = new SessionManager(kv, KEY);
    expect(await sessions.getSession('nope')).toBeNull();
  });

  it('returns null under the wrong key (fail closed, no partial record)', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);

    const other = new SessionManager(kv, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
    expect(await other.getSession(token)).toBeNull();
  });

  it('throws when the encryption key is missing or the wrong length', async () => {
    await expect(new SessionManager(kv, '').createSession(TOKEN, USER)).rejects.toThrow(
      /SESSION_ENCRYPTION_KEY/,
    );
    await expect(new SessionManager(kv, 'short').createSession(TOKEN, USER)).rejects.toThrow();
  });

  it('writes the 400-day sliding TTL on create and on renewal', async () => {
    // Sessions must not expire under normal use: 400 days is the browser
    // cookie ceiling (RFC 6265bis), and the daily slide re-extends it on
    // every active day, so an active login is effectively permanent.
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);
    expect(store.get(await sessionKeyOf(token))!.options?.expirationTtl).toBe(34_560_000);

    // Force the daily sliding renewal and check it re-extends the same TTL.
    const record = JSON.parse(store.get(await sessionKeyOf(token))!.value) as {
      lastRefreshedAt: string;
    };
    record.lastRefreshedAt = new Date(Date.now() - 25 * 3_600_000).toISOString();
    store.set(await sessionKeyOf(token), { value: JSON.stringify(record) });
    await sessions.getSession(token);
    expect(store.get(await sessionKeyOf(token))!.options?.expirationTtl).toBe(34_560_000);
  });
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function rotatedResponse(accessToken = 'gho_dummy-b', refreshToken = 'ghr_dummy-r2') {
  return jsonResponse({
    access_token: accessToken,
    token_type: 'bearer',
    scope: 'repo',
    expires_in: 28800,
    refresh_token: refreshToken,
    refresh_token_expires_in: 15897600,
  });
}

const OAUTH = { clientId: 'cid', clientSecret: 'secret' };

describe('SessionManager token refresh', () => {
  let kv: KVNamespace;
  let store: Map<string, { value: string; options?: { expirationTtl?: number } }>;

  beforeEach(() => {
    ({ kv, store } = mockKv());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('createSession persists the expiry', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER, 123);
    const stored = JSON.parse(store.get(await sessionKeyOf(token))!.value) as {
      githubTokenExpiresAt?: number;
    };
    expect(stored.githubTokenExpiresAt).toBe(123);
    const recovered = await sessions.getSession(token);
    expect(recovered?.githubTokenExpiresAt).toBe(123);
  });

  it('getSession leaves an unexpired token alone', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const expiry = Date.now() + 3600_000;
    const token = await sessions.createSession(TOKEN, USER, expiry);
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const recovered = await sessions.getSession(token);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recovered?.githubToken).toBe(TOKEN);
  });

  it('getSession refreshes a near-expiry admin token and persists the cache', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const token = await sessions.createSession(TOKEN, USER, Date.now() + 60_000);
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rotatedResponse()));
    const recovered = await sessions.getSession(token);
    expect(recovered?.githubToken).toBe('gho_dummy-b');
    const stored = JSON.parse(store.get(await sessionKeyOf(token))!.value) as {
      githubTokenExpiresAt?: number | null;
    };
    expect(stored.githubTokenExpiresAt).toBeGreaterThan(Date.now() + 28700_000);
    const grant = await new GitHubGrantStore(kv, KEY).load('octocat');
    expect(grant?.accessToken).toBe('gho_dummy-b');
  });

  it('getSession returns null when expired and the grant is dead', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const token = await sessions.createSession(TOKEN, USER, Date.now() - 1000);
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: null,
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('must not fetch');
      }),
    );
    expect(await sessions.getSession(token)).toBeNull();
  });

  it('getSession refreshes a client session through its connectionOwner grant', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const token = await sessions.createClientSession(
      TOKEN,
      USER,
      { owner: 'octocat', repo: 'site' },
      'admin-login',
      'fr',
      'c1',
      Date.now() + 60_000,
    );
    await new GitHubGrantStore(kv, KEY).save('admin-login', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(rotatedResponse());
    vi.stubGlobal('fetch', fetchMock);
    const recovered = await sessions.getSession(token);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recovered?.githubToken).toBe('gho_dummy-b');
  });

  it('legacy sessions without expiry never refresh', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const token = await sessions.createSession(TOKEN, USER);
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const recovered = await sessions.getSession(token);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recovered?.githubToken).toBe(TOKEN);
  });

  it('no oauth config disables refresh', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER, Date.now() + 60_000);
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const recovered = await sessions.getSession(token);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recovered?.githubToken).toBe(TOKEN);
  });

  it('sliding renewal preserves githubTokenExpiresAt', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const expiry = Date.now() + 3600_000;
    const token = await sessions.createSession(TOKEN, USER, expiry);
    // Hand-edit lastRefreshedAt to 25h ago via the raw store map.
    const raw = store.get(await sessionKeyOf(token))!.value;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    parsed.lastRefreshedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    store.set(await sessionKeyOf(token), { value: JSON.stringify(parsed) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('must not fetch');
      }),
    );
    await sessions.getSession(token);
    const after = JSON.parse(store.get(await sessionKeyOf(token))!.value) as {
      githubTokenExpiresAt?: number | null;
    };
    expect(after.githubTokenExpiresAt).toBe(expiry);
  });

  it('transient refresh failure inside the margin does not rewrite the session', async () => {
    const sessions = new SessionManager(kv, KEY, OAUTH);
    const token = await sessions.createSession(TOKEN, USER, Date.now() + 60_000);
    // The grant caches the same token the session caches, still valid but
    // inside its own refresh margin; the refresh fails transiently, so
    // resolve falls back to the cached token — identical to the session's.
    // Nothing changed, so the session KV record must not be rewritten
    // (a rewrite on every request would persist until hard expiry).
    // Seed values flow from the rotatedResponse fixture helper rather than
    // new literals; none of them are asserted by this test.
    const seed = (await rotatedResponse(TOKEN).json()) as {
      access_token: string;
      refresh_token: string;
    };
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: seed.access_token,
      refreshToken: seed.refresh_token,
      accessExpiresAt: Date.now() + 60_000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network');
      }),
    );
    const key = await sessionKeyOf(token);
    const before = store.get(key)!.value;
    const recovered = await sessions.getSession(token);
    expect(recovered?.githubToken).toBe(TOKEN);
    // Byte-equal: same ciphertext and same lastRefreshedAt — no write.
    expect(store.get(key)!.value).toBe(before);
  });
});

describe('SessionManager hashed session keys (audit 2026-12-14, D1, B5)', () => {
  let kv: KVNamespace;
  let store: Map<string, { value: string; options?: { expirationTtl?: number } }>;
  let deletes: string[];

  beforeEach(() => {
    ({ kv, store } = mockKv());
    deletes = [];
    (kv as unknown as { delete: (key: string) => Promise<void> }).delete = async (key: string) => {
      deletes.push(key);
      store.delete(key);
    };
  });

  /** SHA-256 hex of a token, as the session key must be. */
  async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  it('stores a session under the sha256 of the token, never the token itself', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);

    const expectedKey = `session:${await sha256Hex(token)}`;
    expect(store.has(expectedKey)).toBe(true);
    for (const key of store.keys()) {
      expect(key.includes(token)).toBe(false);
      expect(key.startsWith('session:')).toBe(true);
      expect(key.length).toBe('session:'.length + 64);
    }
  });

  it('reads a session back by token and rewrites it under the hashed key', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);

    const record = await sessions.getSession(token);
    expect(record).not.toBeNull();
    expect(record!.user.login).toBe('octocat');
    // Only the hashed key exists — nothing was written under the raw token.
    expect(store.has(`session:${token}`)).toBe(false);
  });

  it('returns null for an unknown but well-formed token', async () => {
    const sessions = new SessionManager(kv, KEY);
    const unknown = 'a'.repeat(64);
    expect(await sessions.getSession(unknown)).toBeNull();
  });

  it('deleteSession of an unknown token performs no KV delete', async () => {
    const sessions = new SessionManager(kv, KEY);
    await sessions.deleteSession('b'.repeat(64));
    expect(deletes).toHaveLength(0);
  });

  it('deleteSession of a live token removes the hashed key', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession(TOKEN, USER);
    await sessions.deleteSession(token);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toBe(`session:${await sha256Hex(token)}`);
    expect(await sessions.getSession(token)).toBeNull();
  });
});
