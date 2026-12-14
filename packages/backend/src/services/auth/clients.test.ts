/**
 * Tests for the per-access guard record (audit 2026-12-14, D3).
 *
 * A revoke, a delete or a password reset must survive a concurrent client
 * login. The guard key (`client-guard:<id>`) is the durable half of each of
 * those actions: the login path never writes it, so a stale read-modify-
 * write of the record cannot undo it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ClientStore } from './clients';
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
    await store.setGuard('acme-corp', { revoked: true });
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
    expect((await store.get('acme-corp'))!.revoked).toBe(false);
  });

  it('setGuard merges patches so a reset keeps an existing revoke', async () => {
    await store.setGuard('acme-corp', { revoked: true });
    await store.setGuard('acme-corp', { sessionsValidFrom: '2026-12-14T02:00:00Z' });
    const guard = JSON.parse(raw.get('client-guard:acme-corp')!) as {
      revoked?: boolean;
      sessionsValidFrom?: string;
    };
    expect(guard.revoked).toBe(true);
    expect(guard.sessionsValidFrom).toBe('2026-12-14T02:00:00Z');
  });
});
