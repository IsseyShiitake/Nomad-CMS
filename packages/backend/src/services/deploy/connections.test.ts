/**
 * Tests for the hosting-platform connection store.
 *
 * Verifies the KV key layout (per admin + platform), that stored tokens are
 * encrypted at rest (raw KV value never contains the plaintext), that
 * decryption round-trips, corrupt records fail closed, and that touch()
 * patches only the requested fields.
 */
import { describe, expect, it } from 'vitest';
import { ConnectionStore } from './connections';
import { encryptSecret, importAesKey } from '../auth/crypto';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';

/** Encrypts a token the way the store does, for hand-built legacy records. */
async function encryptWithKey(key: string, value: string): Promise<string> {
  return encryptSecret(await importAesKey(key), value);
}

/** Minimal in-memory KVNamespace mock (put/get/delete). */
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

/** Direct store access helper — records hold the encrypted token. */
describe('ConnectionStore', () => {
  it('encrypts the token at rest under deploy:<owner>:<platform>', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    await connections.put({
      platform: 'cloudflare',
      owner: 'octocat',
      token: 'cf-plain-secret',
      accountId: 'acc-1',
      accountName: 'My Account',
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });

    const raw = store.get('deploy:octocat:cloudflare');
    expect(raw).toBeDefined();
    expect(raw).not.toContain('cf-plain-secret');

    const decrypted = await connections.get('octocat', 'cloudflare');
    expect(decrypted!.token).toBe('cf-plain-secret');
    expect(decrypted!.accountId).toBe('acc-1');
  });

  it('uses separate keys per admin and platform', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    await connections.put({
      platform: 'vercel',
      owner: 'octocat',
      token: 'v-1',
      accountId: null,
      accountName: null,
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });
    await connections.put({
      platform: 'cloudflare',
      owner: 'octocat',
      token: 'cf-1',
      accountId: 'a',
      accountName: null,
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });
    await connections.put({
      platform: 'vercel',
      owner: 'octopus',
      token: 'v-2',
      accountId: null,
      accountName: null,
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });

    expect(Array.from(store.keys()).sort()).toEqual([
      'deploy:octocat:cloudflare',
      'deploy:octocat:vercel',
      'deploy:octopus:vercel',
    ]);
  });

  it('returns null for missing connections', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    expect(await connections.get('nobody', 'vercel')).toBeNull();
  });

  it('fails closed on corrupt ciphertext', async () => {
    const { kv, store } = mockKv();
    store.set('deploy:octocat:vercel', JSON.stringify({ token: 'AAAA@@@@not-base64' }));
    const connections = new ConnectionStore(kv, KEY);

    expect(await connections.get('octocat', 'vercel')).toBeNull();
  });

  it('delete() reports whether a connection existed', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    expect(await connections.delete('octocat', 'vercel')).toBe(false);

    await connections.put({
      platform: 'vercel',
      owner: 'octocat',
      token: 'v-1',
      accountId: null,
      accountName: null,
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });
    expect(await connections.delete('octocat', 'vercel')).toBe(true);
    expect(await connections.get('octocat', 'vercel')).toBeNull();
  });

  it('touch() patches lastUsedAt and tokenInvalid without losing the token', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    await connections.put({
      platform: 'cloudflare',
      owner: 'octocat',
      token: 'cf-1',
      accountId: 'acc',
      accountName: 'Account',
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });

    await connections.touch('octocat', 'cloudflare', {
      lastUsedAt: '2026-09-02T00:00:00Z',
      tokenInvalid: true,
    });

    const updated = await connections.get('octocat', 'cloudflare');
    expect(updated!.token).toBe('cf-1');
    expect(updated!.lastUsedAt).toBe('2026-09-02T00:00:00Z');
    expect(updated!.tokenInvalid).toBe(true);
  });

  it('toConnection() strips the token and keeps public fields', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    await connections.put({
      platform: 'vercel',
      owner: 'octocat',
      token: 'v-secret',
      refreshToken: 'v-refresh',
      source: 'oauth',
      tokenExpiresAt: '2026-09-03T00:00:00Z',
      accountId: 'team_1',
      accountName: 'My Team',
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
    });
    // Status fields live on their own key since audit 2026-12-14 — touch()
    // is the only writer.
    await connections.touch('octocat', 'vercel', { lastUsedAt: '2026-09-02T00:00:00Z' });

    const record = await connections.get('octocat', 'vercel');
    expect(record!.refreshToken).toBe('v-refresh');
    const connection = connections.toConnection(record!);
    expect(connection).toEqual({
      platform: 'vercel',
      accountName: 'My Team',
      accountId: 'team_1',
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: '2026-09-02T00:00:00Z',
      tokenInvalid: false,
      source: 'oauth',
      tokenExpiresAt: '2026-09-03T00:00:00Z',
    });
    expect(JSON.stringify(connection)).not.toContain('v-secret');
    expect(JSON.stringify(connection)).not.toContain('v-refresh');
  });
});

describe('ConnectionStore status split (audit 2026-12-14)', () => {
  /** Fixture: a put()-able Cloudflare connection record. */
  function cfRecord(overrides: Partial<Parameters<ConnectionStore['put']>[0]> = {}) {
    return {
      platform: 'cloudflare' as const,
      owner: 'octocat',
      token: 'cf-1',
      accountId: 'acc-1',
      accountName: 'My Account',
      createdAt: '2026-09-01T00:00:00Z',
      lastUsedAt: null,
      tokenInvalid: false,
      ...overrides,
    };
  }

  it('touch() reads the credential for existence only and writes only the status key', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    await connections.put(cfRecord());

    // Instrument the KV mock: every access is a racy interleave point.
    const accessed: string[] = [];
    const realGet = kv.get.bind(kv);
    const realPut = kv.put.bind(kv);
    (kv as unknown as { get: unknown }).get = async (key: string) => {
      accessed.push(`get:${key}`);
      return realGet(key);
    };
    (kv as unknown as { put: unknown }).put = async (key: string, value: string) => {
      accessed.push(`put:${key}`);
      return realPut(key, value);
    };

    await connections.touch('octocat', 'cloudflare', {
      lastUsedAt: '2026-12-14T00:00:00Z',
      tokenInvalid: true,
    });

    // The invariants that kill the audit's two races: the credential key
    // is only ever READ (existence check, consensus 2026-12-15 — no
    // orphan status can outlive a deleted credential), and the one write
    // goes to the status key only, so no interleave can revert a token
    // pair a concurrent refresh just stored.
    expect(accessed).toEqual([
      'get:deploy:octocat:cloudflare',
      'get:deploy-status:octocat:cloudflare',
      'put:deploy-status:octocat:cloudflare',
    ]);

    // The merged view still carries the touched status and the token.
    const record = await connections.get('octocat', 'cloudflare');
    expect(record!.token).toBe('cf-1');
    expect(record!.lastUsedAt).toBe('2026-12-14T00:00:00Z');
    expect(record!.tokenInvalid).toBe(true);
  });

  it('a status write cannot revert a token refreshed while it is in flight', async () => {
    const { kv } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    await connections.put(cfRecord({ token: 'cf-1' }));

    // Model the audit's interleave precisely: while touch() is in flight,
    // the concurrent refresh (request B) stores the rotated pair. Under the
    // old design touch() reads the credential key first — the refresh then
    // lands between that read and touch's whole-record write-back, the
    // exact lost update. Under the new design the status write never goes
    // near the credential, so the refresh simply wins.
    const realGet = kv.get.bind(kv);
    let armed = true;
    (kv as unknown as { get: unknown }).get = async (key: string) => {
      const value = await realGet(key);
      if (
        armed &&
        (key === 'deploy:octocat:cloudflare' || key === 'deploy-status:octocat:cloudflare')
      ) {
        armed = false;
        // The concurrent refresh (request B) stores the rotated pair now.
        const snapshot = await connections.get('octocat', 'cloudflare');
        await connections.put({ ...snapshot!, token: 'cf-2' });
      }
      return value;
    };

    await connections.touch('octocat', 'cloudflare', { lastUsedAt: '2026-12-14T00:00:00Z' });

    const after = await connections.get('octocat', 'cloudflare');
    // The rotated token must survive the status write.
    expect(after!.token).toBe('cf-2');
    expect(after!.lastUsedAt).toBe('2026-12-14T00:00:00Z');
  });

  it('reads legacy inline status values when no status key exists', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    // A pre-audit record: status inline in the credential JSON, no status key.
    store.set(
      'deploy:octocat:cloudflare',
      JSON.stringify({
        platform: 'cloudflare',
        owner: 'octocat',
        token: await encryptWithKey(KEY, 'cf-1'),
        accountId: 'acc-1',
        accountName: null,
        createdAt: '2026-09-01T00:00:00Z',
        lastUsedAt: '2026-09-02T00:00:00Z',
        tokenInvalid: true,
      }),
    );

    const record = await connections.get('octocat', 'cloudflare');
    expect(record!.token).toBe('cf-1');
    expect(record!.lastUsedAt).toBe('2026-09-02T00:00:00Z');
    expect(record!.tokenInvalid).toBe(true);
  });

  it('put() writes no status fields and leaves an existing status key untouched', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    await connections.put(cfRecord({ token: 'cf-1' }));
    await connections.touch('octocat', 'cloudflare', {
      lastUsedAt: '2026-12-14T00:00:00Z',
      tokenInvalid: true,
    });

    // A reconnect/refresh replaces the credential.
    await connections.put(cfRecord({ token: 'cf-2' }));

    // The credential record carries no status fields at all…
    const raw = JSON.parse(store.get('deploy:octocat:cloudflare')!) as Record<string, unknown>;
    expect('lastUsedAt' in raw).toBe(false);
    expect('tokenInvalid' in raw).toBe(false);
    // …and the status key it never wrote is untouched.
    const record = await connections.get('octocat', 'cloudflare');
    expect(record!.token).toBe('cf-2');
    expect(record!.lastUsedAt).toBe('2026-12-14T00:00:00Z');
    expect(record!.tokenInvalid).toBe(true);
  });

  it('delete() removes the status key with the credential', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    await connections.put(cfRecord());
    await connections.touch('octocat', 'cloudflare', { tokenInvalid: true });

    expect(await connections.delete('octocat', 'cloudflare')).toBe(true);
    expect(store.has('deploy:octocat:cloudflare')).toBe(false);
    // A reconnect must not inherit the deleted connection's status.
    expect(store.has('deploy-status:octocat:cloudflare')).toBe(false);
  });

  it('delete() removes a corrupt (undecryptable) credential — raw key check, not get() (audit 2026-12-17, item 12c)', async () => {
    // A record whose ciphertext cannot be decrypted (rotated key, tampered
    // value). get() fails closed and returns null — the OLD delete() took
    // that null as "no connection" and returned false WITHOUT deleting
    // anything, leaving an undeletable orphan. The fix checks the RAW
    // credential key for existence (as touch() does) and deletes both keys
    // regardless of decryptability.
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);
    store.set('deploy:octocat:cloudflare', JSON.stringify({ token: 'AAAA@@@@not-base64' }));
    store.set('deploy-status:octocat:cloudflare', JSON.stringify({ tokenInvalid: true }));

    // get() fails closed on the corrupt ciphertext.
    expect(await connections.get('octocat', 'cloudflare')).toBeNull();

    // delete() must still remove both keys and report true.
    expect(await connections.delete('octocat', 'cloudflare')).toBe(true);
    expect(store.has('deploy:octocat:cloudflare')).toBe(false);
    expect(store.has('deploy-status:octocat:cloudflare')).toBe(false);
  });

  it('touch() skips the status write when the credential is gone (no orphan status)', async () => {
    const { kv, store } = mockKv();
    const connections = new ConnectionStore(kv, KEY);

    // A caller read the connection, then a concurrent delete() removed it
    // before touch() ran: the status write must not leave an orphan key.
    await connections.touch('octocat', 'cloudflare', {
      lastUsedAt: '2026-12-14T00:00:00Z',
      tokenInvalid: true,
    });

    expect(store.has('deploy-status:octocat:cloudflare')).toBe(false);

    // A reconnect therefore starts clean: put() never writes the status
    // key, and get() merges the (now absent) status over the record.
    await connections.put(cfRecord({ token: 'cf-2' }));
    const record = await connections.get('octocat', 'cloudflare');
    expect(record!.token).toBe('cf-2');
    expect(record!.lastUsedAt).toBeNull();
    expect(record!.tokenInvalid).toBe(false);
  });
});
