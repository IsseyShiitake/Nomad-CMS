/**
 * Client access store.
 *
 * Persists client credential records in the same KV namespace as sessions
 * (prefix `client:`). Each record holds a PBKDF2 password hash and the
 * admin's GitHub token encrypted with the same AES-GCM scheme as sessions.
 * Plaintext passwords are never stored and never retrievable after create /
 * reset.
 */

import type { ClientAccess, RepoRef } from '@cms/shared';
import { decryptSecret, encryptSecret, importAesKey } from './crypto';

/** KV key prefix for client records. */
const CLIENT_PREFIX = 'client:';

/** KV key prefix for per-access guard records (audit 2026-12-14, D3). */
const GUARD_PREFIX = 'client-guard:';

/**
 * The per-access guard record (audit 2026-12-14, D3): the durable half of a
 * revoke, a delete or a password reset. The client record is written by
 * read-modify-write from many places (login counters, token refresh,
 * language/approval toggles), so a flag that lives ONLY in the record is
 * lost the moment a concurrent writer merges an older copy back — a login
 * in flight resurrects a revoked access. The guard key is written ONLY by
 * the revoke / reset-password / delete actions and cleared only by create,
 * so no login-path write can undo it.
 */
export interface ClientGuard {
  /** The access is revoked; wins over any record flag. */
  revoked?: true;
  /** Sessions created before this ISO time are invalid (password reset). */
  sessionsValidFrom?: string;
}

/** A client access record stored in KV. */
export interface ClientRecord {
  clientId: string;
  label: string;
  repo: RepoRef;
  /** Admin login that created the access. */
  createdBy: string;
  /** PBKDF2-SHA256 hash of the password (base64). */
  passwordHash: string;
  /** PBKDF2 salt (base64). */
  salt: string;
  /** Admin's GitHub token, AES-GCM encrypted (base64 of iv||ciphertext). */
  githubToken: string;
  /** ISO timestamp. */
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
  /** Preferred UI language for this client ('en' | 'fr'); optional, absent on legacy records. */
  language?: 'en' | 'fr';
  /** Review mode (saves to a review branch + pull request); absent = direct saves. */
  requireApproval?: boolean;
  /** Failed sign-in attempts since the last success / lock reset. */
  failedAttempts: number;
  /** ISO timestamp until which sign-in is blocked, or null. */
  lockedUntil: string | null;
  /** Cached access-token expiry; refresh chain lives in the admin grant, never here. */
  githubTokenExpiresAt?: number | null;
}

/** Client access store backed by a KV namespace. */
export class ClientStore {
  private cryptoKey: Promise<CryptoKey> | null = null;

  constructor(
    private readonly kv: KVNamespace,
    private readonly encryptionKey: string,
  ) {}

  /** Imports the AES-GCM key once and caches the promise. */
  private getKey(): Promise<CryptoKey> {
    if (!this.cryptoKey) {
      this.cryptoKey = importAesKey(this.encryptionKey);
    }
    return this.cryptoKey;
  }

  /** Encrypts the admin's GitHub token for at-rest storage. */
  async encryptGitHubToken(plaintext: string): Promise<string> {
    return encryptSecret(await this.getKey(), plaintext);
  }

  /** Decrypts the admin's GitHub token. */
  async decryptGitHubToken(payload: string): Promise<string> {
    return decryptSecret(await this.getKey(), payload);
  }

  /** Stores a new client record. */
  /** Stores a new client record and clears any guard a deleted access left
   * under the same id (a re-created id starts unguarded). */
  async create(record: ClientRecord): Promise<void> {
    await this.kv.put(`${CLIENT_PREFIX}${record.clientId}`, JSON.stringify(record));
    await this.kv.delete(`${GUARD_PREFIX}${record.clientId}`);
  }

  /** Reads the raw record (no guard merge). */
  private async getRecord(clientId: string): Promise<ClientRecord | null> {
    const value = await this.kv.get(`${CLIENT_PREFIX}${clientId}`);
    if (!value) return null;
    try {
      return JSON.parse(value) as ClientRecord;
    } catch {
      return null;
    }
  }

  /** Reads the per-access guard, or null when none exists. */
  async getGuard(clientId: string): Promise<ClientGuard | null> {
    const value = await this.kv.get(`${GUARD_PREFIX}${clientId}`);
    if (!value) return null;
    try {
      return JSON.parse(value) as ClientGuard;
    } catch {
      return null;
    }
  }

  /** Merges a patch into the guard (a reset keeps an existing revoke). */
  async setGuard(clientId: string, patch: ClientGuard): Promise<void> {
    const existing = await this.getGuard(clientId);
    await this.kv.put(
      `${GUARD_PREFIX}${clientId}`,
      JSON.stringify({ ...existing, ...patch } satisfies ClientGuard),
    );
  }

  /** Fetches a client record merged with its guard (revoked is true when
   * either says so), or null if missing/corrupt. */
  async get(clientId: string): Promise<ClientRecord | null> {
    const [record, guard] = await Promise.all([this.getRecord(clientId), this.getGuard(clientId)]);
    if (!record) return null;
    if (guard?.revoked) {
      return { ...record, revoked: true };
    }
    return record;
  }

  /** Lists all client records, newest first. */
  async list(): Promise<ClientRecord[]> {
    // Page through the full listing — a single kv.list call silently
    // truncates at 1000 keys. Records within one page are fetched in
    // parallel (Promise.all preserves the listing's key order).
    const records: ClientRecord[] = [];
    let cursor: string | undefined;
    do {
      const listing = await this.kv.list({ prefix: CLIENT_PREFIX, cursor });
      const page = await Promise.all(
        listing.keys.map((key) => this.get(key.name.slice(CLIENT_PREFIX.length))),
      );
      records.push(...page.filter((record): record is ClientRecord => record !== null));
      cursor = listing.list_complete ? undefined : listing.cursor;
    } while (cursor !== undefined);
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return records;
  }

  /**
   * Merges a patch into an existing record (read-modify-write, no TTL).
   *
   * WHY REVOCATION CANNOT LIVE ONLY IN THE RECORD (audit 2026-12-14, D3):
   * this write is last-write-wins over the whole record — a login in flight
   * that read a pre-revoke copy merges its stale `revoked: false` back and
   * un-revokes the access. When the guard says revoked, this method writes
   * NOTHING and returns null: nothing on the login path can undo the guard.
   */
  async update(clientId: string, patch: Partial<ClientRecord>): Promise<ClientRecord | null> {
    const guard = await this.getGuard(clientId);
    if (guard?.revoked) return null;
    const record = await this.getRecord(clientId);
    if (!record) return null;
    const updated: ClientRecord = { ...record, ...patch };
    await this.kv.put(`${CLIENT_PREFIX}${clientId}`, JSON.stringify(updated));
    return updated;
  }

  /**
   * Deletes a client record AND writes the guard first: a login in flight
   * (or a stale write-back of the record) cannot resurrect a deleted
   * access — the guard keeps saying revoked until a create clears it.
   */
  async delete(clientId: string): Promise<void> {
    await this.setGuard(clientId, { revoked: true });
    await this.kv.delete(`${CLIENT_PREFIX}${clientId}`);
  }

  /** Strips secrets from a record for API responses. */
  toAccess(record: ClientRecord): ClientAccess {
    return {
      clientId: record.clientId,
      label: record.label,
      repo: record.repo,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      revoked: record.revoked,
      language: record.language,
      requireApproval: record.requireApproval,
    };
  }
}

/** The session fields the client-session validity check needs. */
interface SessionIdentity {
  /** The access id; absent on legacy client sessions. */
  clientId?: string | null;
  /** ISO timestamp of the session's creation. */
  createdAt?: string;
}

/**
 * Decides whether a CLIENT session is currently valid (audit 2026-12-14,
 * D3) — the one shared rule every route family applies:
 *
 *  - `clientId` must be present (a legacy client session without one is
 *    treated as signed out — the old checks skipped the re-check entirely
 *    for exactly those sessions);
 *  - the record must exist and not be revoked — by the record OR the guard;
 *  - the session must not predate `guard.sessionsValidFrom` (a password
 *    reset invalidates every earlier session).
 *
 * Returns the live (guard-merged) record when valid, null when not.
 */
export async function resolveLiveClientRecord(
  kv: KVNamespace,
  encryptionKey: string,
  session: SessionIdentity,
): Promise<ClientRecord | null> {
  if (!session.clientId) return null;
  const store = new ClientStore(kv, encryptionKey);
  const [record, guard] = await Promise.all([
    store.get(session.clientId),
    store.getGuard(session.clientId),
  ]);
  if (!record || record.revoked) return null;
  if (guard?.sessionsValidFrom) {
    const validFrom = Date.parse(guard.sessionsValidFrom);
    const createdAt = Date.parse(session.createdAt ?? '');
    if (Number.isFinite(validFrom) && Number.isFinite(createdAt) && createdAt < validFrom) {
      return null;
    }
  }
  return record;
}
