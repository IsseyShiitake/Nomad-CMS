/**
 * Hosting-platform connection store.
 *
 * Persists per-administrator Cloudflare/Vercel credentials in the Worker's
 * KV namespace (prefix `deploy:`). Platform API tokens are AES-GCM
 * encrypted at rest with the same key and scheme as session GitHub tokens,
 * so namespace read access alone never exposes them. Records are keyed by
 * the admin's GitHub login: each administrator connects their own platform
 * accounts, and publishing rides the connection of the admin whose repo
 * link is being used.
 *
 * Status fields (lastUsedAt, tokenInvalid) live on their OWN key
 * (prefix `deploy-status:`, audit 2026-12-14): touch() writes only that
 * key and never reads or writes a token, so a status write can never
 * revert a token pair a concurrent refresh just stored — the old touch()
 * wrote the whole record it had read back, and a publish overlapping a
 * refresh while the token was expiring silently reverted the new pair.
 */

import type { DeployConnection, DeployPlatform } from '@cms/shared';
import { decryptSecret, encryptSecret, importAesKey } from '../auth/crypto';

/** KV key prefix for platform connections (credentials only). */
const PREFIX = 'deploy:';

/** KV key prefix for per-connection status (no secrets). */
const STATUS_PREFIX = 'deploy-status:';

/** The mutable status of one connection — kept away from the credentials. */
interface ConnectionStatus {
  lastUsedAt?: string;
  tokenInvalid?: boolean;
}

/** A stored platform connection record. */
export interface ConnectionRecord {
  platform: DeployPlatform;
  /** Admin GitHub login that owns the connection. */
  owner: string;
  /** Platform API token, AES-GCM encrypted (base64 of iv||ciphertext). */
  token: string;
  /**
   * OAuth refresh token, AES-GCM encrypted. Null for pasted-token
   * connections and when the platform issued no refresh token.
   */
  refreshToken?: string | null;
  /** How the connection was established: a pasted API token or an OAuth login. */
  source?: 'token' | 'oauth';
  /** ISO timestamp when the OAuth access token expires, when known. */
  tokenExpiresAt?: string | null;
  /** Cloudflare account id, or Vercel team id, or null. */
  accountId: string | null;
  /** Account/team display name resolved at connect time. */
  accountName: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** Set when the last API call failed with 401/403 — surfaced in the UI. */
  tokenInvalid: boolean;
}

/** KV-backed connection store with at-rest token encryption. */
export class ConnectionStore {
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

  /** KV key for one admin's connection to one platform. */
  private key(owner: string, platform: DeployPlatform): string {
    return `${PREFIX}${owner}:${platform}`;
  }

  /** KV key for one connection's status (lastUsedAt, tokenInvalid). */
  private statusKey(owner: string, platform: DeployPlatform): string {
    return `${STATUS_PREFIX}${owner}:${platform}`;
  }

  /**
   * Stores (or replaces) a connection's credentials, encrypting the tokens.
   * Status fields are NEVER written (audit 2026-12-14): an existing status
   * key is left untouched, so a reconnect or refresh cannot clobber the
   * connection's tracked state — and cannot resurrect a stale one either.
   */
  async put(record: Omit<ConnectionRecord, 'token'> & { token: string }): Promise<void> {
    const { lastUsedAt: _lastUsedAt, tokenInvalid: _tokenInvalid, ...credentials } = record;
    await this.kv.put(
      this.key(record.owner, record.platform),
      JSON.stringify({
        ...credentials,
        token: await encryptSecret(await this.getKey(), record.token),
        // Encrypt the refresh token when present; never store it in the clear.
        ...(record.refreshToken
          ? { refreshToken: await encryptSecret(await this.getKey(), record.refreshToken) }
          : {}),
      }),
    );
  }

  /** Fetches a connection, decrypting its token. Null when absent/corrupt. */
  async get(owner: string, platform: DeployPlatform): Promise<ConnectionRecord | null> {
    const value = await this.kv.get(this.key(owner, platform));
    if (!value) return null;
    let parsed: ConnectionRecord;
    try {
      parsed = JSON.parse(value) as ConnectionRecord;
    } catch {
      return null;
    }
    try {
      parsed.token = await decryptSecret(await this.getKey(), parsed.token);
      if (parsed.refreshToken) {
        parsed.refreshToken = await decryptSecret(await this.getKey(), parsed.refreshToken);
      }
    } catch {
      // Tampered ciphertext or rotated key — treat as no connection rather
      // than surfacing a partial record.
      return null;
    }
    // Merge the status key over the record's own values (audit 2026-12-14).
    // When the status key is absent — including pre-audit records that
    // carry the values inline — the record's own (legacy) values stand.
    const statusRaw = await this.kv.get(this.statusKey(owner, platform));
    if (statusRaw) {
      try {
        const status = JSON.parse(statusRaw) as ConnectionStatus;
        if ('lastUsedAt' in status) parsed.lastUsedAt = status.lastUsedAt ?? null;
        if ('tokenInvalid' in status) parsed.tokenInvalid = status.tokenInvalid ?? false;
      } catch {
        // A corrupt status key falls back to the record's own values.
      }
    }
    parsed.lastUsedAt = parsed.lastUsedAt ?? null;
    parsed.tokenInvalid = parsed.tokenInvalid ?? false;
    return parsed;
  }

  /** Deletes a connection — the status key dies with the credential, so
   * a reconnect never inherits the old token-invalid flag.
   *
   * Existence is checked on the RAW credential key (as touch() does),
   * never through get() (audit 2026-12-17, item 12c): get() decrypts and
   * fails closed to null on corrupt ciphertext, which the old delete()
   * read as "no connection" — an undecryptable record could never be
   * removed through the API. */
  async delete(owner: string, platform: DeployPlatform): Promise<boolean> {
    if (!(await this.kv.get(this.key(owner, platform)))) return false;
    await this.kv.delete(this.key(owner, platform));
    await this.kv.delete(this.statusKey(owner, platform));
    return true;
  }

  /**
   * Marks the last-use timestamp and token-validity flag. Reads the
   * credential key FIRST for existence (never decrypts or writes it) and
   * skips the status write when it is gone (consensus 2026-12-15): an
   * orphan status key would outlive the credential, and a later reconnect
   * (put() never writes the status key) would inherit its tokenInvalid /
   * lastUsedAt through get()'s merge. When the credential exists, the
   * write goes ONLY to the status key (audit 2026-12-14): the old
   * whole-record write-back could revert a token pair a concurrent refresh
   * had just stored.
   */
  async touch(
    owner: string,
    platform: DeployPlatform,
    patch: { lastUsedAt?: string; tokenInvalid?: boolean },
  ): Promise<void> {
    if (!(await this.kv.get(this.key(owner, platform)))) return;
    const key = this.statusKey(owner, platform);
    let status: ConnectionStatus = {};
    const raw = await this.kv.get(key);
    if (raw) {
      try {
        status = JSON.parse(raw) as ConnectionStatus;
      } catch {
        status = {}; // a corrupt status key starts fresh
      }
    }
    const next: ConnectionStatus = {
      ...status,
      ...('lastUsedAt' in patch ? { lastUsedAt: patch.lastUsedAt! } : {}),
      ...('tokenInvalid' in patch ? { tokenInvalid: patch.tokenInvalid! } : {}),
    };
    await this.kv.put(key, JSON.stringify(next));
  }

  /** Strips the secret for API responses. */
  toConnection(record: ConnectionRecord): DeployConnection {
    return {
      platform: record.platform,
      accountName: record.accountName,
      accountId: record.accountId,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      tokenInvalid: record.tokenInvalid,
      source: record.source,
      tokenExpiresAt: record.tokenExpiresAt ?? null,
    };
  }
}
