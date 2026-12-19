/**
 * Canonical rotating GitHub OAuth grant store.
 *
 * One grant per admin login lives in KV (`github-grant:<login>`), AES-GCM
 * encrypted with the same scheme as sessions. All refreshes go through the
 * grant because GitHub refresh tokens are single-use rotating — copies in
 * multiple records would desync on the first rotation.
 */

import { decryptSecret, encryptSecret, importAesKey } from './crypto';
import type { GitHubTokenPair } from './oauth';
import { refreshGitHubToken } from './oauth';

/** GitHub OAuth client credentials for refresh calls. */
export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
}

/** Refresh this far before hard expiry (5 minutes). */
export const TOKEN_REFRESH_MARGIN_MS = 300_000;

/**
 * Keep-alive threshold: the daily cron rotates any grant whose refresh
 * token expires within this window (45 days), so a dormant login's
 * six-month refresh chain never lapses. Active grants rotate naturally
 * on use and rarely fall inside the window.
 */
export const GRANT_KEEP_ALIVE_THRESHOLD_MS = 45 * 24 * 60 * 60 * 1000;

/** KV key prefix for grant records. */
const GRANT_PREFIX = 'github-grant:';

/** Stored grant payload (tokens encrypted, expiries absolute epoch ms). */
interface StoredGrant {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: number | null;
  refreshExpiresAt: number | null;
}

/** Canonical rotating grant store backed by a KV namespace. */
export class GitHubGrantStore {
  private cryptoKey: Promise<CryptoKey> | null = null;

  constructor(
    private readonly kv: KVNamespace,
    private readonly encryptionKey: string,
  ) {}

  private getKey(): Promise<CryptoKey> {
    if (!this.cryptoKey) {
      this.cryptoKey = importAesKey(this.encryptionKey);
    }
    return this.cryptoKey;
  }

  /** Loads the grant for a login, or null if missing/corrupt. */
  async load(login: string): Promise<GitHubTokenPair | null> {
    const value = await this.kv.get(`${GRANT_PREFIX}${login}`);
    if (!value) return null;
    try {
      const parsed = JSON.parse(value) as StoredGrant;
      const key = await this.getKey();
      const accessToken = await decryptSecret(key, parsed.accessToken);
      const refreshToken = parsed.refreshToken
        ? await decryptSecret(key, parsed.refreshToken)
        : null;
      return {
        accessToken,
        refreshToken,
        accessExpiresAt: parsed.accessExpiresAt ?? null,
        refreshExpiresAt: parsed.refreshExpiresAt ?? null,
      };
    } catch {
      return null;
    }
  }

  /** Persists the grant, TTL'd to its refresh expiry (min 60s) or no TTL. */
  async save(login: string, pair: GitHubTokenPair): Promise<void> {
    const key = await this.getKey();
    const stored: StoredGrant = {
      accessToken: await encryptSecret(key, pair.accessToken),
      refreshToken: pair.refreshToken ? await encryptSecret(key, pair.refreshToken) : null,
      accessExpiresAt: pair.accessExpiresAt,
      refreshExpiresAt: pair.refreshExpiresAt,
    };
    if (pair.refreshExpiresAt != null) {
      const ttl = Math.max(60, Math.ceil((pair.refreshExpiresAt - Date.now()) / 1000));
      await this.kv.put(`${GRANT_PREFIX}${login}`, JSON.stringify(stored), { expirationTtl: ttl });
    } else {
      await this.kv.put(`${GRANT_PREFIX}${login}`, JSON.stringify(stored));
    }
  }

  /** Returns a fresh access token via the grant, refreshing if near expiry. */
  async resolveFreshAccessToken(
    login: string,
    oauth: GitHubOAuthConfig,
  ): Promise<{ accessToken: string; accessExpiresAt: number | null } | null> {
    const grant = await this.load(login);
    if (!grant) return null;
    const fresh =
      grant.accessExpiresAt == null || Date.now() < grant.accessExpiresAt - TOKEN_REFRESH_MARGIN_MS;
    if (fresh) return { accessToken: grant.accessToken, accessExpiresAt: grant.accessExpiresAt };
    if (!grant.refreshToken) return null;
    try {
      const pair = await refreshGitHubToken(oauth.clientId, oauth.clientSecret, grant.refreshToken);
      await this.save(login, pair);
      return { accessToken: pair.accessToken, accessExpiresAt: pair.accessExpiresAt };
    } catch {
      const reread = await this.load(login);
      if (
        reread &&
        reread.accessToken !== grant.accessToken &&
        (reread.accessExpiresAt == null || Date.now() < reread.accessExpiresAt)
      ) {
        return { accessToken: reread.accessToken, accessExpiresAt: reread.accessExpiresAt };
      }
      // A rejected refresh deletes nothing (review 2026-12-19, finding 8):
      // this request may be the loser of a concurrent rotation reading a
      // stale copy, as the daily cron already assumes (audit 2026-12-17,
      // item 11). A dead record is expired by its TTL or replaced by the
      // next sign-in; until then it costs one failed GitHub call per use.
      return Date.now() < (grant.accessExpiresAt ?? Infinity)
        ? { accessToken: grant.accessToken, accessExpiresAt: grant.accessExpiresAt }
        : null;
    }
  }
}

/**
 * Cron keep-alive: rotates every grant whose refresh token is within
 * GRANT_KEEP_ALIVE_THRESHOLD_MS of expiry, resetting the six-month clock
 * so dormant logins never lapse. A REJECTED refresh is counted as failed
 * and the record is LEFT (audit 2026-12-17, item 11): this read — and any
 * immediate re-read — can be up to about 60 seconds stale, so deleting
 * could remove a grant a login renewed in that window, and a
 * re-read-and-compare reads the same store and closes nothing. The next
 * sign-in overwrites the record and the record's TTL expires it; until
 * then a dead grant is retried daily (one failed GitHub call per day).
 * Transient failures are likewise left for the next daily run. `removed`
 * stays in the summary shape for the cron log line and is always 0 now.
 * Never logs token values.
 */
export async function keepAliveGrants(
  kv: KVNamespace,
  encryptionKey: string,
  oauth: GitHubOAuthConfig,
): Promise<{ rotated: number; removed: number; failed: number }> {
  const grants = new GitHubGrantStore(kv, encryptionKey);
  const summary = { rotated: 0, removed: 0, failed: 0 };
  let cursor: string | undefined;
  do {
    const listing = await kv.list({ prefix: GRANT_PREFIX, cursor });
    for (const key of listing.keys) {
      const login = key.name.slice(GRANT_PREFIX.length);
      const grant = await grants.load(login);
      if (!grant || !grant.refreshToken || grant.refreshExpiresAt == null) continue;
      if (grant.refreshExpiresAt - Date.now() >= GRANT_KEEP_ALIVE_THRESHOLD_MS) continue;
      try {
        const pair = await refreshGitHubToken(oauth.clientId, oauth.clientSecret, grant.refreshToken);
        await grants.save(login, pair);
        summary.rotated += 1;
      } catch {
        // Item 11: never delete here — count the grant as failed and leave
        // the record (see the doc comment above for the ruling).
        summary.failed += 1;
      }
    }
    cursor = listing.list_complete ? undefined : listing.cursor;
  } while (cursor !== undefined);
  return summary;
}
