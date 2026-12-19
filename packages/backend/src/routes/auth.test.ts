/**
 * Tests for the OAuth authorize/exchange state binding and cookie flags.
 *
 * Covers: GET /authorize issues a 64-hex state stored in KV and returns an
 * authorize URL carrying it; POST /exchange requires a live state (missing,
 * unknown, or already-consumed states are rejected with 400 oauth_state); a
 * valid state is consumed exactly once; and Set-Cookie flags follow the
 * deployment mode rather than the request scheme.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { sessionCookie } from '../core/http';
import { ClientStore, GitHubGrantStore, SessionManager, generateSalt, hashPassword } from '../services/auth';
import {
  AUTHORIZE_RATE_LIMIT,
  AUTHORIZE_RATE_WINDOW_SECONDS,
  CLIENT_LOGIN_RATE_LIMIT,
} from '../core/rateLimit';
import { authRoutes } from './auth';
import type { RouteContext } from './index';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';

/** Minimal in-memory KVNamespace mock (put/get/delete/list). */
function mockKv() {
  const store = new Map<string, { value: string }>();
  const kv = {
    async put(key: string, value: string) {
      store.set(key, { value });
    },
    async get(key: string) {
      return store.get(key)?.value ?? null;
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

function makeEnv(kv: KVNamespace): Env {
  return {
    SESSION_KV: kv,
    ASSETS: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) } as unknown as Fetcher,
    GITHUB_CLIENT_ID: 'test-client-id',
    GITHUB_CLIENT_SECRET: 'secret',
    GITHUB_REDIRECT_URI: 'http://localhost:5173/auth/callback',
    SESSION_ENCRYPTION_KEY: KEY,
    ALLOWED_ORIGINS: '',
    OPERATOR_LOGIN: '',
    CLOUDFLARE_OAUTH_CLIENT_ID: '',
    CLOUDFLARE_OAUTH_CLIENT_SECRET: '',
    CLOUDFLARE_OAUTH_REDIRECT_URI: 'http://localhost:8787/auth/platform/cloudflare/callback',
    VERCEL_OAUTH_CLIENT_ID: '',
    VERCEL_OAUTH_CLIENT_SECRET: '',
    VERCEL_OAUTH_REDIRECT_URI: 'http://localhost:8787/auth/platform/vercel/callback',
  };
}

describe('auth routes', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;

  beforeEach(() => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('issues an authorize URL with server-side state', async () => {
    const response = await authRoutes.handle(
      '/authorize',
      new Request('http://localhost/api/auth/authorize'),
      ctx,
    );
    expect(response.status).toBe(200);

    const { url } = ((await response.json()) as { data: { url: string } }).data;
    expect(url.startsWith('https://github.com/login/oauth/authorize?')).toBe(true);
    expect(url).toContain('client_id=test-client-id');
    expect(url).toContain(
      `redirect_uri=${encodeURIComponent('http://localhost:5173/auth/callback')}`,
    );
    expect(url).toContain('scope=repo');

    const state = new URL(url).searchParams.get('state');
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    // The state is bound server-side in KV with a short TTL.
    expect(await kv.get(`oauth-state:${state}`)).toBe('1');
  });

  it('rejects /exchange without a state', async () => {
    const response = await authRoutes.handle(
      '/exchange',
      new Request('http://localhost/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'x' }),
      }),
      ctx,
    );
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: { code: string } };
    expect(error.code).toBe('oauth_state');
  });

  it('rejects /exchange with an unknown state', async () => {
    const response = await authRoutes.handle(
      '/exchange',
      new Request('http://localhost/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'x', state: 'deadbeef' }),
      }),
      ctx,
    );
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: { code: string } };
    expect(error.code).toBe('oauth_state');
  });

  it('exchanges with a planted state and consumes it once', async () => {
    await kv.put('oauth-state:abc123', '1');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: 'gho_token', token_type: 'bearer', scope: 'repo' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 1, login: 'octocat', name: null, avatar_url: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
    );

    const response = await authRoutes.handle(
      '/exchange',
      new Request('http://localhost/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'good-code', state: 'abc123' }),
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    // The delete is fire-and-forget; flush microtasks so it lands before
    // the assertion.
    await Promise.resolve();
    await Promise.resolve();
    expect(await kv.get('oauth-state:abc123')).toBeNull();
  });
});

describe('operator pinning (instance_locked)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;

  // Inert dummy fixtures for the mocked GitHub responses (Mimosa-safe).
  const DUMMY_GH_ACCESS = 'gho_dummy-test-token';

  beforeEach(() => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Runs one /exchange for the given GitHub login with a planted state. */
  async function exchangeAs(login: string): Promise<Response> {
    await kv.put(`oauth-state:st-${login}`, '1');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: DUMMY_GH_ACCESS, token_type: 'bearer', scope: 'repo' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 1, login, name: null, avatar_url: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
    );
    return authRoutes.handle(
      '/exchange',
      new Request('http://localhost/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'good-code', state: `st-${login}` }),
      }),
      ctx,
    );
  }

  it('the first GitHub login claims the operator slot and keeps it', async () => {
    const first = await exchangeAs('octocat');
    expect(first.status).toBe(200);
    expect(await kv.get('operator:login')).toBe('octocat');

    const again = await exchangeAs('octocat');
    expect(again.status).toBe(200);
  });

  it('rejects a different GitHub login with 403 instance_locked and no session', async () => {
    const first = await exchangeAs('octocat');
    expect(first.status).toBe(200);

    const second = await exchangeAs('intruder');
    expect(second.status).toBe(403);
    const { error } = (await second.json()) as { error: { code: string } };
    expect(error.code).toBe('instance_locked');
    // Exactly one session exists (the operator's) — the intruder got none.
    const keys = await kv.list({ prefix: 'session:' });
    expect(keys.keys).toHaveLength(1);
  });

  it('matches the operator claim case-insensitively', async () => {
    const first = await exchangeAs('octocat');
    expect(first.status).toBe(200);

    const again = await exchangeAs('OctoCat');
    expect(again.status).toBe(200);
  });

  it('OPERATOR_LOGIN overrides and rejects any other login before any claim exists', async () => {
    ctx = { env: { ...makeEnv(kv), OPERATOR_LOGIN: 'ravi' } };

    const intruder = await exchangeAs('octocat');
    expect(intruder.status).toBe(403);
    expect(await kv.get('operator:login')).toBeNull();

    const operator = await exchangeAs('ravi');
    expect(operator.status).toBe(200);
    // The pinned operator is mirrored into KV once it first signs in.
    expect(await kv.get('operator:login')).toBe('ravi');
  });

  it('OPERATOR_LOGIN overwrites a stale KV claim from a previous first-login', async () => {
    // An instance that ran unpinned claimed an operator...
    const first = await exchangeAs('octocat');
    expect(first.status).toBe(200);
    expect(await kv.get('operator:login')).toBe('octocat');

    // ...then the env pin arrives: the pinned login still signs in and the
    // stale claim is overwritten (the env var is authoritative).
    ctx = { env: { ...makeEnv(kv), OPERATOR_LOGIN: 'ravi' } };
    const operator = await exchangeAs('ravi');
    expect(operator.status).toBe(200);
    expect(await kv.get('operator:login')).toBe('ravi');
  });
});

describe('cookie deployment mode', () => {
  it('sets Lax+Secure for same-origin deployments (no CORS allowlist)', () => {
    const cookie = sessionCookie('tok', 3600, false);
    expect(cookie).toContain('__Host-cms_session=');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
    expect(cookie).not.toContain('SameSite=None');
  });

  it('sets None+Secure for deployments with a CORS allowlist', () => {
    const cookie = sessionCookie('tok', 3600, true);
    expect(cookie).toContain('SameSite=None');
    expect(cookie).toContain('Secure');
  });

  it('keeps Secure for plain-http local development (localhost is a secure context)', () => {
    const cookie = sessionCookie('tok', 3600, false);
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Secure');
  });
});

describe('client-login Secure default (audit 2026-11-16 F2)', () => {
  let kv: KVNamespace;

  beforeEach(() => {
    ({ kv } = mockKv());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Seeds one live access whose password is `client-password-1`. */
  async function seedClient() {
    const salt = generateSalt();
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('client-password-1', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-11-16T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  }

  /** POST /client-login with the seeded password under the given redirect URI. */
  async function loginWithRedirectUri(redirectUri: string): Promise<Response> {
    const ctx: RouteContext = {
      env: { ...makeEnv(kv), GITHUB_REDIRECT_URI: redirectUri },
    };
    return authRoutes.handle(
      '/client-login',
      new Request('https://cms.example.com/api/auth/client-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'acme-corp', password: 'client-password-1' }),
      }),
      ctx,
    );
  }

  it('sets Secure when GITHUB_REDIRECT_URI is empty (secure by default)', async () => {
    await seedClient();
    const response = await loginWithRedirectUri('');
    expect(response.status).toBe(200);
    const cookie = response.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain('__Host-cms_session=');
    // Empty slot on an https deployment must not emit a __Host- cookie
    // without Secure — browsers silently reject it and login breaks.
    expect(cookie).toContain('Secure');
  });

  it('sets Secure for an https redirect URI', async () => {
    await seedClient();
    const response = await loginWithRedirectUri('https://cms.example.com/auth/callback');
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie') ?? '').toContain('Secure');
  });

  it('keeps Secure for an explicit plain-http redirect URI (localhost accepts Secure)', async () => {
    await seedClient();
    const response = await loginWithRedirectUri('http://localhost:5173/auth/callback');
    expect(response.status).toBe(200);
    const cookie = response.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain('__Host-cms_session=');
    // Browsers reject a __Host- cookie WITHOUT Secure even over http on
    // localhost — dropping it made the documented local setup unable to
    // keep a login (audit 2026-12-14).
    expect(cookie).toContain('Secure');
  });

  it('treats the http scheme case-insensitively (RFC 3986) and still sets Secure', async () => {
    await seedClient();
    // The URI's scheme no longer influences the cookie: localhost is a
    // secure-context host and accepts (requires) Secure __Host- cookies.
    const response = await loginWithRedirectUri('HTTP://localhost:5173/auth/callback');
    expect(response.status).toBe(200);
    const cookie = response.headers.get('Set-Cookie') ?? '';
    expect(cookie).toContain('__Host-cms_session=');
    expect(cookie).toContain('Secure');
  });

  it('sets the 400-day sliding max-age on the session cookie', async () => {
    // Logins must not expire under normal use: the cookie lives at the
    // browser ceiling (400 days, RFC 6265bis) and is re-issued on every
    // /session call, so an active browser never sees it lapse.
    await seedClient();
    const response = await loginWithRedirectUri('https://cms.example.com/auth/callback');
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie') ?? '').toContain('Max-Age=34560000');
  });
});

describe('authorize rate limiting (per-IP KV budget guard)', () => {
  let kv: KVNamespace;
  let kvStore: Map<string, { value: string }>;
  let ctx: RouteContext;

  beforeEach(() => {
    ({ kv, store: kvStore } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Runs one GET /authorize as the given source IP. */
  function authorizeFrom(ip: string): Promise<Response> {
    return authRoutes.handle(
      '/authorize',
      new Request('http://localhost/api/auth/authorize', {
        headers: { 'CF-Connecting-IP': ip },
      }),
      ctx,
    );
  }

  function stateKeyCount(): number {
    return [...kvStore.keys()].filter((key) => key.startsWith('oauth-state:')).length;
  }

  it('allows a legitimate sign-in and still binds the state', async () => {
    const response = await authorizeFrom('203.0.113.10');
    expect(response.status).toBe(200);
    const { url } = ((await response.json()) as { data: { url: string } }).data;
    const state = new URL(url).searchParams.get('state');
    expect(await kv.get(`oauth-state:${state}`)).toBe('1');
  });

  it('answers 429 past the per-IP limit, writing neither state nor counter', async () => {
    // Exhaust the IP's window budget.
    for (let i = 0; i < AUTHORIZE_RATE_LIMIT; i += 1) {
      const response = await authorizeFrom('203.0.113.20');
      expect(response.status).toBe(200);
    }
    const statesBefore = stateKeyCount();
    const totalBefore = kvStore.size;

    const limited = await authorizeFrom('203.0.113.20');
    expect(limited.status).toBe(429);
    const { error } = (await limited.json()) as { error: { code: string } };
    expect(error.code).toBe('rate_limited');
    const retryAfter = Number.parseInt(limited.headers.get('Retry-After') ?? '', 10);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(AUTHORIZE_RATE_WINDOW_SECONDS);

    // The rejected request must not have written anything at all.
    expect(stateKeyCount()).toBe(statesBefore);
    expect(kvStore.size).toBe(totalBefore);
  });

  it('isolates the budget per source IP', async () => {
    for (let i = 0; i < AUTHORIZE_RATE_LIMIT; i += 1) {
      await authorizeFrom('203.0.113.30');
    }
    expect((await authorizeFrom('203.0.113.30')).status).toBe(429);
    // A different source IP has its own budget.
    expect((await authorizeFrom('203.0.113.31')).status).toBe(200);
    // No-header requests (local dev) share one fail-safe bucket.
    const noHeader = await authRoutes.handle(
      '/authorize',
      new Request('http://localhost/api/auth/authorize'),
      ctx,
    );
    expect(noHeader.status).toBe(200);
  });

  it('starts a fresh budget when the window elapses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-06T12:00:00Z'));
    for (let i = 0; i < AUTHORIZE_RATE_LIMIT; i += 1) {
      await authorizeFrom('203.0.113.40');
    }
    expect((await authorizeFrom('203.0.113.40')).status).toBe(429);

    // One millisecond past the window boundary: a new bucket key, a new budget.
    vi.setSystemTime(new Date('2026-10-06T13:00:00.001Z'));
    expect((await authorizeFrom('203.0.113.40')).status).toBe(200);
  });
});

describe('client-login rate limiting (per-IP, audit 2026-11-15)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;

  beforeEach(() => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** One POST /client-login for unknown credentials from the given IP. */
  function loginFrom(ip: string, clientId = 'nobody-0000'): Promise<Response> {
    return authRoutes.handle(
      '/client-login',
      new Request('http://localhost/api/auth/client-login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': ip,
        },
        body: JSON.stringify({ clientId, password: 'whatever' }),
      }),
      ctx,
    );
  }

  it('caps unauthenticated PBKDF2 attempts per source IP with 429', async () => {
    // The per-account lockout cannot enforce a ceiling against parallel or
    // multi-account spraying; this per-IP limit is the real gate.
    for (let i = 0; i < CLIENT_LOGIN_RATE_LIMIT; i += 1) {
      const response = await loginFrom('203.0.113.50');
      expect(response.status).toBe(401);
    }

    const limited = await loginFrom('203.0.113.50');
    expect(limited.status).toBe(429);
    const { error } = (await limited.json()) as { error: { code: string } };
    expect(error.code).toBe('rate_limited');
    const retryAfter = Number.parseInt(limited.headers.get('Retry-After') ?? '', 10);
    expect(retryAfter).toBeGreaterThan(0);
  });

  it('isolates the budget per source IP', async () => {
    for (let i = 0; i < CLIENT_LOGIN_RATE_LIMIT; i += 1) {
      await loginFrom('203.0.113.60');
    }
    expect((await loginFrom('203.0.113.60')).status).toBe(429);
    // A different source IP has its own budget.
    expect((await loginFrom('203.0.113.61')).status).toBe(401);
  });

  it('is enforced before credentials are evaluated (429 even for a valid body)', async () => {
    // Exhaust the IP first.
    for (let i = 0; i < CLIENT_LOGIN_RATE_LIMIT; i += 1) {
      await loginFrom('203.0.113.62');
    }
    // A request with a VALID-shaped body is still limited — the PBKDF2 burn
    // never runs for over-limit IPs.
    const limited = await loginFrom('203.0.113.62', 'some-valid-id');
    expect(limited.status).toBe(429);
  });
});

describe('GET /session revocation check (audit 2026-11-15 follow-up)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;
  let clientSession: string;

  beforeEach(async () => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: 'hash',
      salt: 'salt',
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-11-15T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
    clientSession = await sessions.createClientSession(
      'ghp_admin',
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      'acme-corp',
    );
  });

  /** GET /session with the client session cookie. */
  function sessionRequest(): Promise<Response> {
    return authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${clientSession}` },
      }),
      ctx,
    );
  }

  it('a live access gets its session info (with the live review flag)', async () => {
    await patchAccess({ requireApproval: true });
    const response = await sessionRequest();
    expect(response.status).toBe(200);
    const info = ((await response.json()) as { data: { kind: string; reviewRequired?: boolean } }).data;
    expect(info.kind).toBe('client');
    expect(info.reviewRequired).toBe(true);
  });

  it('a language change applies on the next session check, like the review flag (review 2026-12-19, finding 16)', async () => {
    await patchAccess({ language: 'fr' });
    const response = await sessionRequest();
    expect(response.status).toBe(200);
    const info = ((await response.json()) as { data: { language: string | null } }).data;
    expect(info.language).toBe('fr');
  });

  it('a revoked access is answered as signed out (data: null)', async () => {
    await patchAccess({ revoked: true });
    const response = await sessionRequest();
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: unknown }).data).toBeNull();
  });

  it('a deleted access is answered as signed out (data: null)', async () => {
    const store = new ClientStore(kv, KEY);
    await store.delete('acme-corp');
    const response = await sessionRequest();
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: unknown }).data).toBeNull();
  });

  /** Local helper: patch the access record. */
  async function patchAccess(patch: { revoked?: boolean; requireApproval?: boolean; language?: 'en' | 'fr' }): Promise<void> {
    const store = new ClientStore(kv, KEY);
    await store.update('acme-corp', patch);
  }
});

describe('exchange grant + re-anchor', () => {
  let kv: KVNamespace;
  let storeMap: Map<string, { value: string }>;
  let ctx: RouteContext;

  beforeEach(() => {
    ({ kv, store: storeMap } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** Runs /exchange with the given OAuth payload and returns the response. */
  async function exchange(exchangePayload: Record<string, unknown>): Promise<Response> {
    await kv.put('oauth-state:stx', '1');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(exchangePayload))
        .mockResolvedValueOnce(
          jsonResponse({ id: 1, login: 'octocat', name: null, avatar_url: null }),
        ),
    );
    return authRoutes.handle(
      '/exchange',
      new Request('http://localhost/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'good-code', state: 'stx' }),
      }),
      ctx,
    );
  }

  function sessionTokenFrom(response: Response): string {
    const cookie = response.headers.get('Set-Cookie') ?? '';
    const match = /cms_session=([0-9a-f]{64})/.exec(cookie);
    if (!match) throw new Error(`no session cookie in: ${cookie}`);
    return match[1]!;
  }

  it('exchange stores the grant and the session expiry', async () => {
    const before = Date.now();
    const response = await exchange({
      access_token: 'gho_dummy-a',
      token_type: 'bearer',
      scope: 'repo',
      expires_in: 28800,
      refresh_token: 'ghr_dummy-r',
      refresh_token_expires_in: 15897600,
    });
    const after = Date.now();
    expect(response.status).toBe(200);
    const raw = await kv.get('github-grant:octocat');
    expect(raw).not.toBeNull();
    expect(raw).not.toContain('gho_dummy-a');
    expect(raw).not.toContain('ghr_dummy-r');
    const session = await new SessionManager(kv, KEY).getSession(sessionTokenFrom(response));
    expect(session?.githubTokenExpiresAt).toBeGreaterThanOrEqual(before + 28800_000);
    expect(session?.githubTokenExpiresAt).toBeLessThanOrEqual(after + 28800_000);
  });

  it('exchange re-anchors every access created by the admin, merge-safe', async () => {
    const store = new ClientStore(kv, KEY);
    const salt = generateSalt();
    const base = {
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('client-password-1', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin_old'),
      createdAt: '2026-11-16T00:00:00Z',
      lastUsedAt: null as string | null,
      failedAttempts: 0,
      lockedUntil: null as string | null,
    };
    await store.create({ clientId: 'keep-approval', label: 'Keep', ...base, requireApproval: true, revoked: false, language: 'fr' as const });
    await store.create({ clientId: 'revoked-one', label: 'Rev', ...base, requireApproval: false, revoked: true });
    await store.create({ clientId: 'other-owner', label: 'Other', ...base, createdBy: 'someone-else', requireApproval: false, revoked: false });
    const keepBefore = JSON.parse(storeMap.get('client:keep-approval')!.value) as Record<string, unknown>;
    const revokedBefore = JSON.parse(storeMap.get('client:revoked-one')!.value) as Record<string, unknown>;
    const otherBeforeRaw = storeMap.get('client:other-owner')!.value;

    const response = await exchange({
      access_token: 'gho_dummy-new',
      token_type: 'bearer',
      scope: 'repo',
      expires_in: 28800,
      refresh_token: 'ghr_dummy-r',
      refresh_token_expires_in: 15897600,
    });
    expect(response.status).toBe(200);

    const keepAfter = JSON.parse(storeMap.get('client:keep-approval')!.value) as Record<string, unknown>;
    const revokedAfter = JSON.parse(storeMap.get('client:revoked-one')!.value) as Record<string, unknown>;
    for (const before of [keepBefore, revokedBefore]) {
      const after = before === keepBefore ? keepAfter : revokedAfter;
      expect(after.githubToken).not.toBe(before.githubToken);
      expect(after.githubTokenExpiresAt).toBeGreaterThan(Date.now() + 28700_000);
      for (const field of [
        'passwordHash',
        'salt',
        'requireApproval',
        'revoked',
        'failedAttempts',
        'lockedUntil',
        'label',
        'repo',
        'createdBy',
        'createdAt',
        'language',
        'lastUsedAt',
      ] as const) {
        if (field === 'language' && before.language === undefined && after.language === undefined) continue;
        expect(after[field]).toEqual(before[field]);
      }
    }
    expect(storeMap.get('client:other-owner')!.value).toBe(otherBeforeRaw);
  });

  it('exchange with a non-expiring pair stores a grant without refresh token', async () => {
    const response = await exchange({ access_token: 'gho_dummy-a', token_type: 'bearer', scope: 'repo' });
    expect(response.status).toBe(200);
    const grant = await new GitHubGrantStore(kv, KEY).load('octocat');
    expect(grant?.accessToken).toBe('gho_dummy-a');
    expect(grant?.refreshToken).toBeNull();
    expect(grant?.accessExpiresAt).toBeNull();
    const session = await new SessionManager(kv, KEY).getSession(sessionTokenFrom(response));
    expect(session?.githubTokenExpiresAt).toBeNull();
  });

  it('re-anchor failure does not break admin login', async () => {
    vi.spyOn(ClientStore.prototype, 'list').mockRejectedValueOnce(new Error('kv down'));
    const response = await exchange({
      access_token: 'gho_dummy-a',
      token_type: 'bearer',
      scope: 'repo',
      expires_in: 28800,
      refresh_token: 'ghr_dummy-r',
      refresh_token_expires_in: 15897600,
    });
    expect(response.status).toBe(200);
    const session = await new SessionManager(kv, KEY).getSession(sessionTokenFrom(response));
    expect(session?.githubToken).toBe('gho_dummy-a');
    expect(await kv.get('github-grant:octocat')).not.toBeNull();
  });
});

describe('client login grant resolution', () => {
  let kv: KVNamespace;
  let storeMap: Map<string, { value: string }>;
  let ctx: RouteContext;

  beforeEach(() => {
    ({ kv, store: storeMap } = mockKv());
    ctx = { env: makeEnv(kv) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function rotatedResponse() {
    return jsonResponse({
      access_token: 'gho_dummy-b',
      token_type: 'bearer',
      scope: 'repo',
      expires_in: 28800,
      refresh_token: 'ghr_dummy-r2',
      refresh_token_expires_in: 15897600,
    });
  }

  /** Seeds one live access whose password is `client-password-1`. */
  async function seed(overrides: Record<string, unknown> = {}) {
    const salt = generateSalt();
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('client-password-1', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin_old'),
      createdAt: '2026-11-16T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
      ...overrides,
    } as never);
  }

  function login(clientId: string, password: string): Promise<Response> {
    return authRoutes.handle(
      '/client-login',
      new Request('http://localhost/api/auth/client-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, password }),
      }),
      ctx,
    );
  }

  function sessionTokenFrom(response: Response): string {
    const cookie = response.headers.get('Set-Cookie') ?? '';
    const match = /cms_session=([0-9a-f]{64})/.exec(cookie);
    if (!match) throw new Error(`no session cookie in: ${cookie}`);
    return match[1]!;
  }

  it('legacy record without expiry logs in unchanged', async () => {
    await seed();
    const fetchMock = vi.fn(async () => {
      throw new Error('must not fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    const response = await login('acme-corp', 'client-password-1');
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    const session = await new SessionManager(kv, KEY).getSession(sessionTokenFrom(response));
    expect(session?.githubToken).toBe('ghp_admin_old');
    expect(session?.githubTokenExpiresAt ?? null).toBeNull();
  });

  it('near-expiry record refreshes through the grant and updates its cache', async () => {
    const expiry = Date.now() + 60_000;
    await seed({ githubTokenExpiresAt: expiry, requireApproval: true });
    const beforeRaw = storeMap.get('client:acme-corp')!.value;
    const before = JSON.parse(beforeRaw) as Record<string, unknown>;
    await new GitHubGrantStore(kv, KEY).save('octocat', {
      accessToken: 'gho_dummy-a',
      refreshToken: 'ghr_dummy-r',
      accessExpiresAt: Date.now() - 1000,
      refreshExpiresAt: Date.now() + 15897600_000,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(rotatedResponse()));
    const beforeMs = Date.now();
    const response = await login('acme-corp', 'client-password-1');
    const afterMs = Date.now();
    expect(response.status).toBe(200);
    const after = JSON.parse(storeMap.get('client:acme-corp')!.value) as Record<string, unknown>;
    expect(after.githubToken).not.toBe(before.githubToken);
    expect(after.githubTokenExpiresAt).toBeGreaterThanOrEqual(beforeMs + 28800_000);
    expect(after.githubTokenExpiresAt).toBeLessThanOrEqual(afterMs + 28800_000);
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.salt).toBe(before.salt);
    expect(after.requireApproval).toBe(before.requireApproval);
    const session = await new SessionManager(kv, KEY).getSession(sessionTokenFrom(response));
    expect(session?.githubToken).toBe('gho_dummy-b');
  });

  it('expired record with a dead grant returns 403 backing_token_invalid', async () => {
    await seed({ githubTokenExpiresAt: Date.now() - 1000 });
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
    const response = await login('acme-corp', 'client-password-1');
    expect(response.status).toBe(403);
    const { error } = (await response.json()) as { error: { code: string } };
    expect(error.code).toBe('backing_token_invalid');
    expect(error.code).not.toBe('invalid_credentials');
  });

  it('wrong password still 401 and increments failedAttempts', async () => {
    await seed();
    const response = await login('acme-corp', 'wrong-password');
    expect(response.status).toBe(401);
    const { error } = (await response.json()) as { error: { code: string } };
    expect(error.code).toBe('invalid_credentials');
    const after = JSON.parse(storeMap.get('client:acme-corp')!.value) as { failedAttempts: number };
    expect(after.failedAttempts).toBe(1);
  });

  it('revoked access still 401 revoked', async () => {
    await seed({ revoked: true });
    const response = await login('acme-corp', 'client-password-1');
    expect(response.status).toBe(401);
    const { error } = (await response.json()) as { error: { code: string } };
    expect(error.code).toBe('revoked');
  });
});

describe('durable revoke and password reset (audit 2026-12-14, B7/B4, D3)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;
  let raw: Map<string, { value: string }>;

  beforeEach(async () => {
    ({ kv, store: raw } = mockKv());
    ctx = { env: makeEnv(kv) };
    const store = new ClientStore(kv, KEY);
    const salt = await generateSalt();
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('horse-battery', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  /** Reads a raw KV value through the mock's { value } envelope. */
  function readRaw(key: string): Record<string, unknown> {
    return JSON.parse(raw.get(key)!.value) as Record<string, unknown>;
  }

  /** Writes a raw KV value through the mock's { value } envelope. */
  function writeRaw(key: string, value: unknown): void {
    raw.set(key, { value: JSON.stringify(value) });
  }

  async function login(clientId = 'acme-corp', password = 'horse-battery'): Promise<Response> {
    return authRoutes.handle(
      '/client-login',
      new Request('http://localhost/api/auth/client-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, password }),
      }),
      ctx,
    );
  }

  function sessionCookieOf(response: Response): string {
    const set = response.headers.get('Set-Cookie') ?? '';
    return /__Host-cms_session=([^;]+)/.exec(set)![1]!;
  }

  it('B7 model (i): a login whose record read is pre-revoke still answers 401 revoked and writes nothing', async () => {
    const preRevoke = raw.get('client:acme-corp')!.value;
    const store = new ClientStore(kv, KEY);
    await store.setGuard('acme-corp', { revoked: true });
    // Also flip the record so the revoke is fully durable in both places.
    await store.update('acme-corp', { revoked: true });
    raw.set('client:acme-corp', { value: preRevoke }); // the login's stale view

    const response = await login();

    expect(response.status).toBe(401);
    const body = (await response.json()) as { error?: { code: string } };
    expect(body.error?.code).toBe('revoked');
    // No write-back resurrected the record.
    expect(readRaw('client:acme-corp').revoked).toBe(false);
    // ...but the merged view still reports the access as revoked.
    expect((await new ClientStore(kv, KEY).get('acme-corp'))!.revoked).toBe(true);
  });

  it('B7 model (ii): a landed write-back of revoked:false still lists as revoked and the session is rejected', async () => {
    const ok = await login();
    expect(ok.status).toBe(200);
    const cookie = sessionCookieOf(ok);

    const store = new ClientStore(kv, KEY);
    await store.update('acme-corp', { revoked: true });
    await store.setGuard('acme-corp', { revoked: true });
    // The racing login's write-back lands AFTER the revoke: the record flag
    // is resurrected by last-write-wins…
    const resurrected = readRaw('client:acme-corp');
    resurrected.revoked = false;
    writeRaw('client:acme-corp', resurrected);

    // GET /api/clients (admin session) lists the access as revoked anyway.
    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const clientsRoute = await import('./clients');
    const listed = await clientsRoute.clientsRoutes.handle(
      '/',
      new Request('http://localhost/api/clients', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );
    const accesses = ((await listed.json()) as { data: Array<{ clientId: string; revoked: boolean }> }).data;
    expect(accesses.find((a) => a.clientId === 'acme-corp')!.revoked).toBe(true);

    // The stale login's session is rejected on the repositories route.
    const reposRoute = await import('./repositories');
    const repos = await reposRoute.repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: `__Host-cms_session=${cookie}` },
      }),
      ctx,
    );
    expect(repos.status).toBe(401);
  });

  it('B4 inverted: reset-password invalidates existing sessions; the new password works', async () => {
    const first = await login();
    expect(first.status).toBe(200);
    const oldCookie = sessionCookieOf(first);

    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const clientsRoute = await import('./clients');
    const reset = await clientsRoute.clientsRoutes.handle(
      '/acme-corp/reset-password',
      new Request('http://localhost/api/clients/acme-corp/reset-password', {
        method: 'POST',
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );
    expect(reset.status).toBe(200);
    const newPassword = ((await reset.json()) as { data: { password: string } }).data.password;

    // The OLD cookie: rejected on the repositories route, null from /session.
    const reposRoute = await import('./repositories');
    const repos = await reposRoute.repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: `__Host-cms_session=${oldCookie}` },
      }),
      ctx,
    );
    expect(repos.status).toBe(401);

    const sessionCheck = await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${oldCookie}` },
      }),
      ctx,
    );
    expect(((await sessionCheck.json()) as { data: unknown }).data).toBeNull();

    // A login with the NEW password works and its session is accepted.
    const second = await login('acme-corp', newPassword);
    expect(second.status).toBe(200);
    const newCookie = sessionCookieOf(second);
    const accepted = await reposRoute.repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: `__Host-cms_session=${newCookie}` },
      }),
      ctx,
    );
    expect(accepted.status).not.toBe(401);
  });

  it('a deleted access cannot be resurrected by a login in flight', async () => {
    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const clientsRoute = await import('./clients');
    const del = await clientsRoute.clientsRoutes.handle(
      '/acme-corp',
      new Request('http://localhost/api/clients/acme-corp', {
        method: 'DELETE',
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );
    expect(del.status).toBe(200);
    expect(raw.has('client:acme-corp')).toBe(false);
    expect(raw.has('client-guard:acme-corp')).toBe(true);

    // Even a login that reads a pre-delete copy of the record cannot get in:
    // simulate by restoring the record bytes the login would have seen.
    const store = new ClientStore(kv, KEY);
    void store;
    writeRaw('client:acme-corp', {
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('horse-battery', 'AAAAAAAAAAAAAAAAAAAAAA=='),
      salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });

    const response = await login();
    expect(response.status).toBe(401);
  });

  it('re-creating an access id that was deleted before works (the guard is cleared)', async () => {
    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const clientsRoute = await import('./clients');
    await clientsRoute.clientsRoutes.handle(
      '/acme-corp',
      new Request('http://localhost/api/clients/acme-corp', {
        method: 'DELETE',
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );

    // The admin re-creates an access under the same id (the service create
    // clears the guard).
    const store = new ClientStore(kv, KEY);
    const salt = await generateSalt();
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('horse-battery', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });

    const response = await login();
    expect(response.status).toBe(200);
    const cookie = sessionCookieOf(response);
    const sessionCheck = await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${cookie}` },
      }),
      ctx,
    );
    expect(((await sessionCheck.json()) as { data: { kind: string } }).data.kind).toBe('client');
  });

  it('legacy client session without clientId is answered as signed out', async () => {
    const sessions = new SessionManager(kv, KEY);
    const legacy = await sessions.createClientSession(
      'ghp_admin',
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      undefined,
    );
    const response = await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${legacy}` },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: unknown }).data).toBeNull();
  });
});

describe('KV budget: hashed keys, anonymous reads, cheap logout (audit 2026-12-14, D1/B5)', () => {
  let kv: KVNamespace;
  let reads: string[];
  let deletes: string[];
  let writes: string[];
  let ctx: RouteContext;

  /** A KV that records every read, write and delete. */
  function countingKv(): { kv: KVNamespace; store: Map<string, { value: string }> } {
    const store = new Map<string, { value: string }>();
    reads = [];
    deletes = [];
    writes = [];
    const counting = {
      async put(key: string, value: string) {
        writes.push(key);
        store.set(key, { value });
      },
      async get(key: string) {
        reads.push(key);
        return store.get(key)?.value ?? null;
      },
      async delete(key: string) {
        deletes.push(key);
        store.delete(key);
      },
      async list(options: { prefix?: string }) {
        reads.push(`list:${options.prefix ?? ''}`);
        return {
          keys: [...store.keys()]
            .filter((key) => !options.prefix || key.startsWith(options.prefix))
            .map((name) => ({ name })),
          list_complete: true,
        };
      },
    } as unknown as KVNamespace;
    return { kv: counting, store };
  }

  beforeEach(async () => {
    ({ kv } = countingKv());
    ctx = { env: makeEnv(kv) };
    // Each test starts with a cold encryption-key cache (the module-level
    // cache is per-isolate in production; the seam resets it per test).
    const { resetEncryptionKeyCache } = await import('../services/auth');
    resetEncryptionKeyCache();
  });

  it('logout with a made-up cookie performs no KV delete', async () => {
    const sessions = new SessionManager(kv, KEY);
    const real = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    // Warm the key cache so the counting below isolates the logout call.
    await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${real}` },
      }),
      ctx,
    );
    reads = [];

    const response = await authRoutes.handle(
      '/logout',
      new Request('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: '__Host-cms_session=' + 'f'.repeat(64) },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(deletes).toHaveLength(0);
  });

  it('logout of a live session deletes exactly the hashed key', async () => {
    const sessions = new SessionManager(kv, KEY);
    const real = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const response = await authRoutes.handle(
      '/logout',
      new Request('http://localhost/api/auth/logout', {
        method: 'POST',
        headers: { Cookie: `__Host-cms_session=${real}` },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatch(/^session:[0-9a-f]{64}$/);
  });

  it('anonymous GET /session spends no KV read once the key cache is warm', async () => {
    // Warm the per-isolate cache with one request.
    await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session'),
      ctx,
    );
    reads = [];

    const anonymous = await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session'),
      ctx,
    );
    expect(anonymous.status).toBe(200);
    expect(((await anonymous.json()) as { data: unknown }).data).toBeNull();
    expect(reads).toHaveLength(0);
  });

  it('GET /api/auth/platform/status spends no KV read once warm', async () => {
    await authRoutes.handle('/platform/status', new Request('http://localhost/api/auth/platform/status'), ctx);
    reads = [];

    const status = await authRoutes.handle(
      '/platform/status',
      new Request('http://localhost/api/auth/platform/status'),
      ctx,
    );
    expect(status.status).toBe(200);
    expect(reads).toHaveLength(0);
  });

  it('with SESSION_ENCRYPTION_KEY set, a second request performs no bootstrap read', async () => {
    const { kv: kv2, store: raw2 } = countingKv();
    const env2 = { ...makeEnv(kv2), SESSION_ENCRYPTION_KEY: KEY };
    const ctx2: RouteContext = { env: env2 };

    const first = await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session'),
      ctx2,
    );
    expect(first.status).toBe(200);
    const bootstrapReadsFirst = raw2 && reads.filter((key) => key === 'bootstrap:session-key').length;
    expect(bootstrapReadsFirst).toBe(1);

    reads = [];
    await authRoutes.handle(
      '/session',
      new Request('http://localhost/api/auth/session'),
      ctx2,
    );
    expect(reads.filter((key) => key === 'bootstrap:session-key')).toHaveLength(0);
  });

  it('the key cache: same namespace + same secret → same key, no further read; a different secret → the other key', async () => {
    const { resolveEncryptionKey, resetEncryptionKeyCache } = await import('../services/auth');

    // Same namespace and secret twice: one bootstrap read total.
    const a1 = await resolveEncryptionKey(ctx.env);
    const readsAfterFirst = reads.filter((key) => key === 'bootstrap:session-key').length;
    const a2 = await resolveEncryptionKey(ctx.env);
    expect(a1).toBe(a2);
    expect(reads.filter((key) => key === 'bootstrap:session-key').length).toBe(readsAfterFirst);

    // A different secret on the same namespace: the other key, after the
    // reset seam (per-isolate cache).
    resetEncryptionKeyCache();
    const otherEnv = { ...makeEnv(kv), SESSION_ENCRYPTION_KEY: 'A'.repeat(43) + '=' };
    const b1 = await resolveEncryptionKey(otherEnv);
    expect(b1).not.toBe(a1);

    // A different namespace: resolved independently (self-provisioned).
    resetEncryptionKeyCache();
    const { kv: kv3, store: raw3 } = countingKv();
    const cEnv = { ...makeEnv(kv3), SESSION_ENCRYPTION_KEY: '' };
    const c1 = await resolveEncryptionKey(cEnv);
    expect(typeof c1).toBe('string');
    expect(c1.length).toBeGreaterThan(0);
    // The self-provisioned key was stored for the next cold isolate.
    expect(raw3.get('bootstrap:session-key')).toBeDefined();
  });
});

describe('the session cookie is always Secure (audit 2026-12-14)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;

  beforeEach(async () => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
    const salt = generateSalt();
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: await hashPassword('client-password-1', salt),
      salt,
      githubToken: await store.encryptGitHubToken('ghp_admin'),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  /** Asserts the full __Host- contract on a Set-Cookie value. */
  function expectHostCookieContract(cookie: string): void {
    expect(cookie).toContain('__Host-cms_session=');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toContain('Domain=');
  }

  it('a client login over a plain-http localhost deployment sets the full contract', async () => {
    const response = await authRoutes.handle(
      '/client-login',
      new Request('http://localhost:8787/api/auth/client-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: 'acme-corp', password: 'client-password-1' }),
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expectHostCookieContract(response.headers.get('Set-Cookie') ?? '');
  });

  it('a /session refresh keeps the full contract over plain http', async () => {
    const sessions = new SessionManager(kv, KEY);
    const token = await sessions.createSession('ghp_admin', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const response = await authRoutes.handle(
      '/session',
      new Request('http://localhost:8787/api/auth/session', {
        headers: { Cookie: `__Host-cms_session=${token}` },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expectHostCookieContract(response.headers.get('Set-Cookie') ?? '');
  });

  it('logout clearing keeps the full contract over plain http', async () => {
    const response = await authRoutes.handle(
      '/logout',
      new Request('http://localhost:8787/api/auth/logout', {
        method: 'POST',
      }),
      ctx,
    );
    expect(response.status).toBe(200);
    expectHostCookieContract(response.headers.get('Set-Cookie') ?? '');
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0');
  });
});
