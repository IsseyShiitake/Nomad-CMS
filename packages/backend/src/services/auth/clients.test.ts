/**
 * Tests for the per-access guard record (audit 2026-12-14, D3).
 *
 * A revoke, a delete or a password reset must survive a concurrent client
 * login. The guard key (`client-guard:<id>`) is the durable half of each of
 * those actions: the login path never writes it, so a stale read-modify-
 * write of the record cannot undo it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ClientStore, resolveLiveClientRecord } from './clients';
import { hashPassword, generateSalt } from './password';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';

/** Minimal in-memory KVNamespace mock. */
function mockKv() {
  const store = new Map<string, string>();
  const kv = {
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options: { prefix?: string }) {
      const keys = [...store.keys()]
        .filter((key) => !options.prefix || key.startsWith(options.prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  } as unknown as KVNamespace;
  return { kv, store };
}

describe('ClientStore guard record (audit 2026-12-14, D3)', () => {
  let kv: KVNamespace;
  let raw: Map<string, string>;
  let store: ClientStore;

  beforeEach(async () => {
    ({ kv, store: raw } = mockKv());
    store = new ClientStore(kv, KEY);
    const salt = generateSalt();
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('pw', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  it('get reports revoked once the guard exists even if the record says otherwise', async () => {
    await store.setGuard('acme-corp', { revoked: true });
    // Simulate a stale login write-back that resurrects the record flag.
    const record = JSON.parse(raw.get('client:acme-corp')!) as { revoked: boolean };
    record.revoked = false;
    raw.set('client:acme-corp', JSON.stringify(record));

    expect((await store.get('acme-corp'))!.revoked).toBe(true);
  });

  it('update writes nothing when the guard says revoked', async () => {
    await store.setGuard('acme-corp', { revoked: true });
    const before = raw.get('client:acme-corp')!;

    const result = await store.update('acme-corp', { label: 'Renamed' });

    expect(result).toBeNull();
    expect(raw.get('client:acme-corp')).toBe(before);
  });

  it('list merges the guard into every record', async () => {
    await store.setGuard('acme-corp', { revoked: true });
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]!.revoked).toBe(true);
  });

  it('create clears a guard left behind by a deleted access', async () => {
    await store.setGuard('acme-corp', { revoked: true, sessionsValidFrom: '2026-12-14T02:00:00Z' });
    const salt = generateSalt();
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('pw', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T01:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
    expect(raw.has('client-guard:acme-corp')).toBe(false);
    expect(raw.has('client-sessions:acme-corp')).toBe(false);
    expect(await store.getGuard('acme-corp')).toBeNull();
    expect((await store.get('acme-corp'))!.revoked).toBe(false);
  });

  it('a reset keeps an existing revoke (one key per field)', async () => {
    await store.setGuard('acme-corp', { revoked: true });
    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-14T02:00:00Z' });

    expect(await store.getGuard('acme-corp')).toEqual({
      revoked: true,
      sessionsValidFrom: '2026-12-14T02:00:00Z',
    });
    // The reset writes only its own key — never the revoke marker.
    expect(raw.has('client-guard:acme-corp')).toBe(true);
    expect(raw.has('client-sessions:acme-corp')).toBe(true);
  });

  it('getWithGuard returns the merged record and both guard fields', async () => {
    await store.setGuard('acme-corp', { revoked: true, sessionsValidFrom: '2026-12-14T02:00:00Z' });

    const { record, guard } = await store.getWithGuard('acme-corp');

    expect(record!.revoked).toBe(true);
    expect(guard).toEqual({ revoked: true, sessionsValidFrom: '2026-12-14T02:00:00Z' });
  });

  it('a revoke that lands while a reset is in flight survives the reset', async () => {
    // The reset's own guard write must never carry a stale copy of the guard:
    // a revoke that lands between the reset's read and its write has to
    // survive. A read-modify-write of one shared key cannot promise that.
    const concurrent = new ClientStore(kv, KEY);
    let revokeLanded = false;
    const originalPut = kv.put.bind(kv) as (key: string, value: string) => Promise<void>;
    Object.assign(kv, {
      put: async (key: string, value: string): Promise<void> => {
        if (!revokeLanded && value.includes('sessionsValidFrom')) {
          revokeLanded = true;
          await concurrent.setGuard('acme-corp', { revoked: true });
        }
        await originalPut(key, value);
      },
    });

    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-14T02:00:00Z' });

    expect(revokeLanded).toBe(true);
    // The access stays revoked, and the reset's cut-off is still recorded.
    expect((await store.get('acme-corp'))!.revoked).toBe(true);
    expect((await store.getGuard('acme-corp'))!.sessionsValidFrom).toBe('2026-12-14T02:00:00Z');
  });
});

describe('resolveLiveClientRecord session cut-off (audit 2026-12-14, D3)', () => {
  let kv: KVNamespace;
  let store: ClientStore;

  beforeEach(async () => {
    ({ kv } = mockKv());
    store = new ClientStore(kv, KEY);
    const salt = generateSalt();
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('pw', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  it('fails closed when sessionsValidFrom is set and createdAt is missing', async () => {
    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-15T00:00:00Z' });

    // A session that cannot prove it was created after the reset is
    // treated as predating it — signed out, not waved through.
    expect(await resolveLiveClientRecord(kv, KEY, { clientId: 'acme-corp' })).toBeNull();
  });

  it('fails closed when sessionsValidFrom is set and createdAt is unparseable', async () => {
    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-15T00:00:00Z' });

    expect(
      await resolveLiveClientRecord(kv, KEY, { clientId: 'acme-corp', createdAt: 'not-a-date' }),
    ).toBeNull();
  });

  it('keeps a session created after the cut-off', async () => {
    // Green pin of the preserved behavior: the cut-off rejects only
    // sessions that predate it (or cannot prove otherwise).
    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-15T00:00:00Z' });
    expect(
      await resolveLiveClientRecord(kv, KEY, { clientId: 'acme-corp', createdAt: '2026-12-16T00:00:00Z' }),
    ).not.toBeNull();
  });

  it('keeps a session without createdAt when no reset ever happened', async () => {
    // Green pin: with no cut-off recorded there is nothing to prove — a
    // session without createdAt stays valid.
    expect(await resolveLiveClientRecord(kv, KEY, { clientId: 'acme-corp' })).not.toBeNull();
  });
});
