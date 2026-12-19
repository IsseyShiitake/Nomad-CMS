/**
 * Tests for the repository contents route.
 *
 * Covers the root listing regression: GET /:owner/:repo/contents (no path)
 * must match the contents branch and return 200, not fall through to the
 * 404 "Repository route not found" branch. Also covers nested paths and
 * unauthenticated requests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { ClientStore, SessionManager } from '../services/auth';
import { repositoryRoutes } from './repositories';
import { handleApiRequest } from './index';
import type { RouteContext } from './index';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';
const ADMIN_TOKEN = 'ghp_admin-github-token';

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
    GITHUB_CLIENT_ID: 'id',
    GITHUB_CLIENT_SECRET: 'secret',
    GITHUB_REDIRECT_URI: 'http://localhost:5173/auth/callback',
    ASSETS: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) } as unknown as Fetcher,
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

/** Unwraps the `{ data: ... }` envelope used by every route. */
async function data<T>(response: Response): Promise<T> {
  return ((await response.json()) as { data: T }).data;
}

/** Unwraps the `{ error: ... }` envelope used by API failures. */
async function errorBody(
  response: Response,
): Promise<{ error?: { code: string; message: string } }> {
  return (await response.json()) as { error?: { code: string; message: string } };
}

describe('repository contents route', () => {
  let ctx: RouteContext;
  let adminSession: string;

  const GITHUB_ENTRIES = [
    {
      path: 'docs',
      name: 'docs',
      type: 'dir',
      size: 0,
      sha: 'dir-sha',
    },
    {
      path: 'index.html',
      name: 'index.html',
      type: 'file',
      size: 512,
      sha: 'file-sha',
    },
  ];

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify(GITHUB_ENTRIES), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists the repository root at /:owner/:repo/contents', async () => {
    const fetchSpy = vi.mocked(fetch);

    const response = await repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![0]).toContain(
      'https://api.github.com/repos/octocat/site/contents',
    );
    const files = await data<Array<{ path: string; name: string; type: string; size: number; sha: string }>>(response);
    expect(files).toEqual([
      { path: 'docs', name: 'docs', type: 'dir', size: 0, sha: 'dir-sha' },
      { path: 'index.html', name: 'index.html', type: 'file', size: 512, sha: 'file-sha' },
    ]);
  });

  it('still lists nested paths at /:owner/:repo/contents/:path', async () => {
    const fetchSpy = vi.mocked(fetch);

    const response = await repositoryRoutes.handle(
      '/octocat/site/contents/docs',
      new Request('http://localhost/api/repositories/octocat/site/contents/docs', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(fetchSpy.mock.calls[0]![0]).toContain(
      'https://api.github.com/repos/octocat/site/contents/docs',
    );
  });

  it('rejects unauthenticated requests with 401', async () => {
    const response = await repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents'),
      ctx,
    );
    expect(response.status).toBe(401);
  });
});

/** Creates a LIVE client access record and a session bound to it
 * (audit 2026-12-14, D3: legacy sessions without a clientId are now
 * signed out, so tests exercising client behavior need a real access). */
async function liveClientSession(
  kv: KVNamespace,
  sessions: SessionManager,
  token = 'ghp_client-github-token',
  ownerLogin: string | null = 'octocat',
): Promise<string> {
  const store = new ClientStore(kv, KEY);
  await store.create({
    clientId: 'acme-corp',
    label: 'ACME Corp',
    repo: { owner: 'octocat', repo: 'site' },
    createdBy: 'octocat',
    passwordHash: 'hash',
    salt: 'salt',
    githubToken: await store.encryptGitHubToken(token),
    createdAt: '2026-12-14T00:00:00Z',
    lastUsedAt: null,
    revoked: false,
    failedAttempts: 0,
    lockedUntil: null,
  });
  return sessions.createClientSession(
    token,
    { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
    { owner: 'octocat', repo: 'site' },
    ownerLogin,
    null,
    'acme-corp',
  );
}

describe('raw asset proxy route', () => {
  let ctx: RouteContext;
  let adminSession: string;
  let clientSession: string;

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    clientSession = await liveClientSession(kv, sessions);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeRequest(path: string, session?: string): Request {
    return new Request(`http://localhost/api/repositories${path}`, {
      headers: session ? { Cookie: `__Host-cms_session=${session}` } : undefined,
    });
  }

  it('serves a css asset with a text/css content type', async () => {
    const cssBytes = new TextEncoder().encode('body { color: red; }');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(cssBytes, { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      ),
    );

    const response = await repositoryRoutes.handle(
      '/octocat/site/raw/style.css',
      makeRequest('/octocat/site/raw/style.css', adminSession),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/css');
    expect(await response.text()).toBe('body { color: red; }');
    // The asset fetch goes straight to raw.githubusercontent.com via the
    // fixed HEAD ref (no prior repository-metadata request).
    expect(vi.mocked(fetch).mock.calls).toHaveLength(1);
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain(
      'https://raw.githubusercontent.com/octocat/site/HEAD/style.css',
    );
  });


  it('rejects encoded traversal paths with 404', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const response = await repositoryRoutes.handle(
      '/octocat/site/raw/..%2Fwrangler.toml',
      makeRequest('/octocat/site/raw/..%2Fwrangler.toml', adminSession),
      ctx,
    );

    expect(response.status).toBe(404);
  });

  it('rejects unauthenticated requests with 401', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const response = await repositoryRoutes.handle(
      '/octocat/site/raw/style.css',
      makeRequest('/octocat/site/raw/style.css'),
      ctx,
    );

    expect(response.status).toBe(401);
  });

  it('rejects client sessions locked to another repository with 403', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const response = await repositoryRoutes.handle(
      '/octocat/other/raw/style.css',
      makeRequest('/octocat/other/raw/style.css', clientSession),
      ctx,
    );

    expect(response.status).toBe(403);
  });

  it('locks the page-read route too (GET /:owner/:repo/pages/:path)', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const response = await repositoryRoutes.handle(
      '/octocat/other/pages/index.html',
      makeRequest('/octocat/other/pages/index.html', clientSession),
      ctx,
    );

    // Regression pin: this route computed the lock but never returned it —
    // a client could read any repository's HTML.
    expect(response.status).toBe(403);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

describe('session purge middleware', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;
  let adminSession: string;
  let deletedKeys: string[];

  beforeEach(async () => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
    deletedKeys = [];
    const originalDelete = kv.delete.bind(kv);
    (kv as unknown as { delete: (key: string) => Promise<void> }).delete = async (key: string) => {
      deletedKeys.push(key);
      await originalDelete(key);
    };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('purges the session when GitHub reports the token invalid', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad credentials', { status: 401 })),
    );

    const response = await handleApiRequest(
      '/api/repositories/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx.env,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('x-cms-github-token-invalid')).toBe('1');
    // The dead session is gone so the next /session returns null.
    expect(deletedKeys.length).toBeGreaterThan(0);
    const sessions = new SessionManager(kv, KEY);
    expect(await sessions.getSession(adminSession)).toBeNull();
  });

  it('keeps client sessions alive when the backing GitHub token is invalid', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad credentials', { status: 401 })),
    );

    const sessions = new SessionManager(kv, KEY);
    const clientSession = await liveClientSession(kv, sessions, ADMIN_TOKEN);
    // Baseline after setup: creating the live access clears any stale guard
    // key, which the delete-tracking mock records — the assertion below is
    // about deletes made DURING the request.
    const deletesBefore = deletedKeys.length;

    const response = await handleApiRequest(
      '/api/repositories/octocat/site/pages',
      new Request('http://localhost/api/repositories/octocat/site/pages', {
        headers: { Cookie: `__Host-cms_session=${clientSession}` },
      }),
      ctx.env,
    );

    expect(response.status).toBe(403);
    expect((await errorBody(response)).error?.code).toBe('backing_token_invalid');
    // No marker and no KV delete: the client's own login survives so the UI
    // can explain the problem instead of bouncing to the sign-in screen.
    expect(response.headers.get('x-cms-github-token-invalid')).toBeNull();
    expect(deletedKeys.slice(deletesBefore)).toHaveLength(0);
    expect(await sessions.getSession(clientSession)).not.toBeNull();
  });

  it('does not purge on unauthenticated 401s', async () => {
    const response = await handleApiRequest(
      '/api/repositories/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents'),
      ctx.env,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('x-cms-github-token-invalid')).toBeNull();
    expect(deletedKeys).toHaveLength(0);
  });

  it('returns 401 (not 500) for a malformed session cookie', async () => {
    const response = await handleApiRequest(
      '/api/repositories/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        headers: { Cookie: '__Host-cms_session=%ZZ' },
      }),
      ctx.env,
    );

    expect(response.status).toBe(401);
    expect(deletedKeys).toHaveLength(0);
  });
});

describe('path decoding and method guards', () => {
  let ctx: RouteContext;
  let adminSession: string;

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('answers a clean 4xx (not 500) for a malformed percent escape in the path', async () => {
    // The escape fails to decode; the charset guard then rejects the raw
    // segment with 400 — never an unhandled URIError 500.
    const response = await handleApiRequest(
      '/api/repositories/octocat/%E0%A4/contents',
      new Request('http://localhost/api/repositories/octocat/%E0%A4/contents', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx.env,
    );
    expect(response.status).toBe(400);
  });

  it('rejects non-GET methods on read routes with 405', async () => {
    const response = await repositoryRoutes.handle(
      '/octocat/site/contents',
      new Request('http://localhost/api/repositories/octocat/site/contents', {
        method: 'POST',
        headers: { Cookie: `__Host-cms_session=${adminSession}`, 'X-CSRF-Token': 'x' },
      }),
      ctx,
    );
    expect(response.status).toBe(405);
  });

  it('rejects owner/repo names outside the GitHub charset with 400', async () => {
    const response = await repositoryRoutes.handle(
      '/octocat%3F/site/contents',
      new Request('http://localhost/api/repositories/octocat%3F/site/contents', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );
    expect(response.status).toBe(400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('rejects an oversized page save with 413 before any GitHub call', async () => {
    const huge = 'x'.repeat(10 * 1024 * 1024 + 1);
    const declared = await repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          Cookie: `__Host-cms_session=${adminSession}`,
          'X-CSRF-Token': 'x',
          'Content-Length': String(huge.length + 64),
        },
        body: JSON.stringify({ content: huge }),
      }),
      ctx,
    );
    expect(declared.status).toBe(413);

    const actual = await repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          Cookie: `__Host-cms_session=${adminSession}`,
          'X-CSRF-Token': 'x',
        },
        body: JSON.stringify({ content: huge }),
      }),
      ctx,
    );
    expect(actual.status).toBe(413);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('rejects non-GET methods on the root listing with 405', async () => {
    const response = await repositoryRoutes.handle(
      '/',
      new Request('http://localhost/api/repositories/', {
        method: 'POST',
        headers: { Cookie: `__Host-cms_session=${adminSession}`, 'X-CSRF-Token': 'x' },
      }),
      ctx,
    );
    expect(response.status).toBe(405);
  });
});

describe('repository listing hasHtml annotation', () => {
  let ctx: RouteContext;
  let adminSession: string;

  /** Shared GitHub repo fields for listing fixtures. */
  const REPO_BASE = {
    owner: { login: 'octocat', avatar_url: null },
    default_branch: 'main',
    description: null,
    private: false,
    homepage: null,
    html_url: 'https://github.com/octocat/repo',
    updated_at: '2026-09-01T00:00:00Z',
  };

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('flags each repository: html found / empty repository / check failure stays unknown', async () => {
    const fetchSpy = vi.fn();
    fetchSpy
      // Repository listing (single short page ends the pagination loop).
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            { id: 1, name: 'with-html', full_name: 'octocat/with-html', ...REPO_BASE },
            { id: 2, name: 'no-html', full_name: 'octocat/no-html', ...REPO_BASE },
            { id: 3, name: 'broken', full_name: 'octocat/broken', ...REPO_BASE },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // Tree probes in listing order (the pool starts one worker per repo
      // and each issues its fetch synchronously before awaiting).
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tree: [{ path: 'index.html', type: 'blob', sha: 'sha', size: 10 }],
            truncated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // Empty repository → GitHub 409 → hasHtml false.
      .mockResolvedValueOnce(new Response('{"message":"Git Repository is empty."}', { status: 409 }))
      // Probe failure → hasHtml null (repo stays listed).
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchSpy);

    const response = await repositoryRoutes.handle(
      '/',
      new Request('http://localhost/api/repositories', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    const repos = await data<Array<{ fullName: string; hasHtml: boolean | null }>>(response);
    expect(repos.map((repo) => [repo.fullName, repo.hasHtml])).toEqual([
      ['octocat/with-html', true],
      ['octocat/no-html', false],
      ['octocat/broken', null],
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});

describe('revoked and deleted client sessions (audit 2026-11-15 must-fix)', () => {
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
      githubToken: await store.encryptGitHubToken(ADMIN_TOKEN),
      createdAt: '2026-11-15T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
    clientSession = await sessions.createClientSession(
      ADMIN_TOKEN,
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      'acme-corp',
    );
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function pageRequest(): Request {
    return new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
      headers: { Cookie: `__Host-cms_session=${clientSession}` },
    });
  }

  it('rejects a revoked client access with 401 while the session cookie is still live', async () => {
    const before = await repositoryRoutes.handle('/octocat/site/pages/index.html', pageRequest(), ctx);
    expect(before.status).not.toBe(401); // the live access works

    const store = new ClientStore(kv, KEY);
    await store.update('acme-corp', { revoked: true });
    vi.mocked(fetch).mockClear();

    // Same untouched cookie, now revoked: 401 on every repository route.
    const after = await repositoryRoutes.handle('/octocat/site/pages/index.html', pageRequest(), ctx);
    expect(after.status).toBe(401);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('rejects a deleted client access with 401 while the session cookie is still live', async () => {
    const store = new ClientStore(kv, KEY);
    await store.delete('acme-corp');

    const response = await repositoryRoutes.handle('/octocat/site/pages/index.html', pageRequest(), ctx);
    expect(response.status).toBe(401);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('a revoked approval-mode access can no longer save (no direct-to-main fallback)', async () => {
    const store = new ClientStore(kv, KEY);
    await store.update('acme-corp', { revoked: true, requireApproval: true });

    const response = await repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          Cookie: `__Host-cms_session=${clientSession}`,
          'X-CSRF-Token': 'test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content: '<h1>Edited</h1>', sha: 'file-sha' }),
      }),
      ctx,
    );
    // 401 beats everything: the revoked session never reaches a write path.
    expect(response.status).toBe(401);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

describe('server-side placeholder guard (audit 2026-11-15)', () => {
  let ctx: RouteContext;
  let adminSession: string;

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ content: { path: 'index.html', sha: 'new-sha', size: 10, name: 'index.html' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function putContent(content: string): Promise<Response> {
    return repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          Cookie: `__Host-cms_session=${adminSession}`,
          'X-CSRF-Token': 'x',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ content, sha: 'file-sha' }),
      }),
      ctx,
    );
  }

  it('rejects a save still carrying the placeholder image src (double-quoted)', async () => {
    const response = await putContent('<p>Hi</p><img src="/__cms-placeholder__.png" alt="">');
    expect(response.status).toBe(422);
    expect((await errorBody(response)).error?.code).toBe('placeholder_image');
  });

  it('rejects the single-quoted attribute form too', async () => {
    const response = await putContent("<img src='/__cms-placeholder__.png' alt=''>");
    expect(response.status).toBe(422);
    expect((await errorBody(response)).error?.code).toBe('placeholder_image');
  });

  it('accepts a real site file that happens to be named placeholder.png (review 2026-12-19, finding 9)', async () => {
    // /images/placeholder.png is a common lazy-load filler name; the editor's
    // marker moved to a path no site uses, so this page is ordinary content.
    const response = await putContent('<p>Hi</p><img src="/images/placeholder.png" alt="">');
    expect(response.status).toBe(200);
  });

  it('rejects a save still carrying untouched insert text', async () => {
    const response = await putContent('<h1>Hi</h1><p>New p</p>');
    expect(response.status).toBe(422);
    expect((await errorBody(response)).error?.code).toBe('placeholder_text');
  });

  it('allows normal content through to the commit', async () => {
    const response = await putContent('<h1>Hi</h1><p>Mentions New p in prose? No — plain copy.</p>');
    // prose mentions are fine: only the exact serialized form is rejected.
    expect(response.status).toBe(200);
  });
});

describe('image upload tree lookup error narrowing (audit 2026-11-15)', () => {
  it('surfaces a GitHub 5xx from the existingSha tree lookup instead of degrading to a create-PUT', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });

    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push(`${method} ${url}`);
        if (url.includes('/git/trees/')) {
          return new Response('{"message":"boom"}', { status: 500 });
        }
        return new Response('{"message":"unmocked"}', { status: 500 });
      }),
    );

    const bytes = new Uint8Array([137, 80, 78, 71]); // PNG-ish bytes
    const response = await repositoryRoutes.handle(
      '/octocat/site/images',
      new Request('http://localhost/api/repositories/octocat/site/images', {
        method: 'POST',
        headers: {
          Cookie: `__Host-cms_session=${adminSession}`,
          'X-CSRF-Token': 'x',
          'Content-Type': 'multipart/form-data; boundary=x',
        },
        body: formDataWithPng(bytes),
      }),
      ctx,
    );

    // The tree failure surfaced as 502 and NO contents-PUT was attempted.
    expect(response.status).toBe(502);
    expect(calls.some((call) => call.startsWith('PUT '))).toBe(false);
    vi.unstubAllGlobals();
  });
});

/** Builds a minimal multipart body carrying one PNG file field. */
function formDataWithPng(bytes: Uint8Array): string {
  const boundary = 'x';
  return (
    `--${boundary}\r\n` +
    'Content-Disposition: form-data; name="file"; filename="pic.png"\r\n' +
    'Content-Type: image/png\r\n' +
    '\r\n' +
    Buffer.from(bytes).toString('latin1') +
    `\r\n--${boundary}--\r\n`
  );
}

describe('session purge on every route family (audit 2026-11-15)', () => {
  let kv: KVNamespace;
  let ctx: RouteContext;
  let adminSession: string;
  let deletedKeys: string[];

  beforeEach(async () => {
    ({ kv } = mockKv());
    ctx = { env: makeEnv(kv) };
    deletedKeys = [];
    const originalDelete = kv.delete.bind(kv);
    (kv as unknown as { delete: (key: string) => Promise<void> }).delete = async (key: string) => {
      deletedKeys.push(key);
      await originalDelete(key);
    };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession('ghp_dead-admin-token', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    // The review queue enumerates client accesses' repositories; a record
    // makes the route actually call GitHub (which answers 401 below).
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: 'hash',
      salt: 'salt',
      githubToken: await store.encryptGitHubToken('ghp_dead-admin-token'),
      createdAt: '2026-11-15T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a legacy client session without clientId with 401 (audit 2026-12-14, D3)', async () => {
    // Fail-closed per family: the shared rule signs legacy sessions out on
    // repository reads too, before any GitHub call.
    const sessions = new SessionManager(kv, KEY);
    const legacy = await sessions.createClientSession(
      'ghp_dead-admin-token',
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      undefined,
    );
    const response = await repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        headers: { Cookie: `__Host-cms_session=${legacy}` },
      }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it('purges the session when a review route reports the token invalid', async () => {
    // The queue listing swallows per-repo failures (one dead repo must not
    // hide the rest), so exercise the merge action, which maps the upstream
    // 401 to the marker-carrying response.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad credentials', { status: 401 })),
    );

    const response = await handleApiRequest(
      '/api/review/octocat/site/7/merge',
      new Request('http://localhost/api/review/octocat/site/7/merge', {
        method: 'POST',
        headers: { Cookie: `__Host-cms_session=${adminSession}`, 'X-CSRF-Token': 'x' },
      }),
      ctx.env,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('x-cms-github-token-invalid')).toBe('1');
    expect(deletedKeys.length).toBeGreaterThan(0);
    const sessions = new SessionManager(kv, KEY);
    expect(await sessions.getSession(adminSession)).toBeNull();
  });
});

describe('upload size gates (audit 2026-12-14, D7)', () => {
  const MiB = 1024 * 1024;

  async function adminCtx(): Promise<{ ctx: RouteContext; session: string }> {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    const session = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    return { ctx, session };
  }

  it('rejects a 1 MiB + 1 byte image upload with 413 file_too_large mentioning 1 MiB', async () => {
    const { ctx, session } = await adminCtx();
    const fetchSpy = vi.fn(async () => new Response('{"message":"unmocked"}', { status: 500 }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const bytes = new Uint8Array(MiB + 1);
      const response = await repositoryRoutes.handle(
        '/octocat/site/images',
        new Request('http://localhost/api/repositories/octocat/site/images', {
          method: 'POST',
          headers: {
            Cookie: `__Host-cms_session=${session}`,
            'X-CSRF-Token': 'x',
            'Content-Type': 'multipart/form-data; boundary=x',
          },
          body: formDataWithPng(bytes),
        }),
        ctx,
      );

      expect(response.status).toBe(413);
      const body = await errorBody(response);
      expect(body.error?.code).toBe('file_too_large');
      expect(body.error?.message).toContain('1 MiB');
      // The rejection happens before any upstream call.
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('lets a 5 MiB page save pass the size gates', async () => {
    const { ctx, session } = await adminCtx();
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            content: { path: 'index.html', name: 'index.html', size: 5 * MiB, sha: 'sha-save' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const content = '<p>' + 'a'.repeat(5 * MiB) + '</p>';
      const response = await repositoryRoutes.handle(
        '/octocat/site/pages/index.html',
        new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
          method: 'PUT',
          headers: {
            Cookie: `__Host-cms_session=${session}`,
            'X-CSRF-Token': 'x',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ content }),
        }),
        ctx,
      );

      expect(response.status).toBe(200);
      const payload = await data<{ success: boolean }>(response);
      expect(payload.success).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('image upload never overwrites a different image (audit 2026-12-14, D4)', () => {
  // Blob shas of the two fixed payloads used below (git blob header included).
  const SHA_TEN_A = '1a4ef0a13676bd250bc7a339220069966d340462'; // "aaaaaaaaaa"
  const TEN_A_BYTES = new TextEncoder().encode('aaaaaaaaaa');
  const OTHER_BYTES = new TextEncoder().encode('different');

  /** A tree item as GitHub returns it. */
  function blob(path: string, sha: string, size = 10) {
    return { path, type: 'blob', sha, size, mode: '100644' };
  }

  /**
   * URL-dispatching fetch stub for the GitHub API. `tree` answers every
   * recursive tree read; `onPut` receives the target path and body.
   */
  function githubStub(
    tree: Array<ReturnType<typeof blob>>,
    onPut: (path: string, body: Record<string, unknown>, call: number) => Response,
  ) {
    let putCalls = 0;
    const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/git/trees/') && method === 'GET') {
        return new Response(JSON.stringify({ sha: 'tree-sha', tree, truncated: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/contents/images/') && method === 'PUT') {
        putCalls += 1;
        const path = url.slice(url.indexOf('/contents/') + '/contents/'.length).split('?')[0]!;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return onPut(decodeURIComponent(path), body, putCalls);
      }
      // Review-branch scaffolding: one open PR and an existing branch.
      if (url.includes('/pulls?') && method === 'GET') {
        return new Response(
          JSON.stringify([{ number: 7, html_url: 'https://github.com/octocat/site/pull/7', state: 'open' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/branches/') && method === 'GET') {
        return new Response(JSON.stringify({ name: 'x', commit: { sha: 'branch-sha' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{"message":"unmocked"}', { status: 500 });
    });
    return { spy, putCount: () => putCalls };
  }

  function putOk(path: string, name: string): Response {
    return new Response(
      JSON.stringify({
        content: { path, name, size: 10, sha: 'sha-uploaded' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  async function adminSession(kv: KVNamespace): Promise<string> {
    const sessions = new SessionManager(kv, KEY);
    return sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
  }

  async function reviewSession(kv: KVNamespace): Promise<string> {
    const sessions = new SessionManager(kv, KEY);
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'acme-corp',
      label: 'ACME Corp',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: 'hash',
      salt: 'salt',
      githubToken: await store.encryptGitHubToken(ADMIN_TOKEN),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      requireApproval: true,
      failedAttempts: 0,
      lockedUntil: null,
    });
    return sessions.createClientSession(
      ADMIN_TOKEN,
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      'acme-corp',
    );
  }

  async function upload(session: string, bytes: Uint8Array, ctx: RouteContext) {
    return repositoryRoutes.handle(
      '/octocat/site/images',
      new Request('http://localhost/api/repositories/octocat/site/images', {
        method: 'POST',
        headers: {
          Cookie: `__Host-cms_session=${session}`,
          'X-CSRF-Token': 'x',
          'Content-Type': 'multipart/form-data; boundary=x',
        },
        body: multipart('photo.jpg', 'image/jpeg', bytes),
      }),
      ctx,
    );
  }

  /** Minimal multipart body with a named file field. */
  function multipart(name: string, type: string, bytes: Uint8Array): string {
    return (
      '--x\r\n' +
      `Content-Disposition: form-data; name="file"; filename="${name}"\r\n` +
      `Content-Type: ${type}\r\n` +
      '\r\n' +
      Buffer.from(bytes).toString('latin1') +
      '\r\n' +
      '--x--\r\n'
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uploads to images/photo-2.jpg with no sha when a different photo.jpg exists', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await adminSession(kv);
    const { spy } = githubStub([blob('images/photo.jpg', SHA_TEN_A)], () =>
      putOk('images/photo-2.jpg', 'photo-2.jpg'),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string } }>(response);
    expect(payload.image.path).toBe('images/photo-2.jpg');
    const putUrl = String(spy.mock.calls.find((c) => String(c[0]).includes('/contents/images/'))![0]);
    expect(putUrl).toContain('/contents/images/photo-2.jpg');
    const putBody = JSON.parse(
      String(spy.mock.calls.find((c) => String(c[0]).includes('/contents/images/'))![1]!.body),
    ) as Record<string, unknown>;
    expect('sha' in putBody).toBe(false);
  });

  it('skips to photo-3.jpg when photo-2.jpg is also taken', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await adminSession(kv);
    const { spy } = githubStub(
      [blob('images/photo.jpg', SHA_TEN_A), blob('images/photo-2.jpg', 'other-sha')],
      (path) => putOk(path, path.split('/').pop()!),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string } }>(response);
    expect(payload.image.path).toBe('images/photo-3.jpg');
  });

  it('answers 201 with the existing asset and never PUTs identical content', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await adminSession(kv);
    const { spy, putCount } = githubStub([blob('images/photo.jpg', SHA_TEN_A, 10)], () =>
      putOk('images/photo.jpg', 'photo.jpg'),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, TEN_A_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string; sha: string; size: number } }>(response);
    expect(payload.image.path).toBe('images/photo.jpg');
    expect(payload.image.sha).toBe(SHA_TEN_A);
    expect(payload.image.size).toBe(10);
    expect(putCount()).toBe(0);
  });

  it('retries with the next suffix when the PUT loses a race (422)', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await adminSession(kv);
    const { spy } = githubStub(
      [blob('images/photo.jpg', SHA_TEN_A)],
      (_path, _body, call) => {
        if (call === 1) {
          // The path appeared between the tree read and this write.
          return new Response('{"message":"sha was not provided"}', { status: 422 });
        }
        return putOk('images/photo-3.jpg', 'photo-3.jpg');
      },
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string } }>(response);
    expect(payload.image.path).toBe('images/photo-3.jpg');
  });

  it('a 422 retry skips suffixes already present in the tree snapshot', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await adminSession(kv);
    // The tree read: photo-2 and photo-3 exist, the requested photo.jpg
    // does not (it appears mid-flight — the 422). A create-PUT without a
    // sha to any path that already exists is a 422, exactly like GitHub.
    const { spy } = githubStub(
      [blob('images/photo-2.jpg', SHA_TEN_A), blob('images/photo-3.jpg', SHA_TEN_A)],
      (path, body) => {
        const exists = new Set(['images/photo.jpg', 'images/photo-2.jpg', 'images/photo-3.jpg']);
        if (body.sha == null && exists.has(path)) {
          return new Response('{"message":"sha was not provided"}', { status: 422 });
        }
        return putOk(path, 'photo.jpg');
      },
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string } }>(response);
    // The retry must not waste its three attempts on photo-2/photo-3 —
    // the tree snapshot already said they are taken.
    expect(payload.image.path).toBe('images/photo-4.jpg');
  });

  // The same three core cases against the REVIEW branch's tree.
  it('suffixes and omits sha on the review branch tree', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await reviewSession(kv);
    const { spy } = githubStub([blob('images/photo.jpg', SHA_TEN_A)], (path) =>
      putOk(path, path.split('/').pop()!),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string }; pendingApproval: boolean }>(response);
    expect(payload.image.path).toBe('images/photo-2.jpg');
    expect(payload.pendingApproval).toBe(true);
    // The tree read targeted the review branch, not HEAD.
    const treeUrl = String(spy.mock.calls.find((c) => String(c[0]).includes('/git/trees/'))![0]);
    expect(treeUrl).toContain('cms%2Facme-corp');
    const putCall = spy.mock.calls.find((c) => String(c[0]).includes('/contents/images/'))!;
    const putBody = JSON.parse(String(putCall[1]!.body)) as Record<string, unknown>;
    expect(putBody.branch).toBe('cms/acme-corp');
    expect('sha' in putBody).toBe(false);
  });

  it('never PUTs identical content on the review branch', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await reviewSession(kv);
    const { spy, putCount } = githubStub([blob('images/photo.jpg', SHA_TEN_A)], () =>
      putOk('images/photo.jpg', 'photo.jpg'),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, TEN_A_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string; sha: string } }>(response);
    expect(payload.image.path).toBe('images/photo.jpg');
    expect(payload.image.sha).toBe(SHA_TEN_A);
    expect(putCount()).toBe(0);
  });

  it('skips to the next free suffix on the review branch tree', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const session = await reviewSession(kv);
    const { spy } = githubStub(
      [blob('images/photo.jpg', SHA_TEN_A), blob('images/photo-2.jpg', 'other')],
      (path) => putOk(path, path.split('/').pop()!),
    );
    vi.stubGlobal('fetch', spy);

    const response = await upload(session, OTHER_BYTES, ctx);
    expect(response.status).toBe(201);
    const payload = await data<{ image: { path: string } }>(response);
    expect(payload.image.path).toBe('images/photo-3.jpg');
  });
});

describe('contents route path traversal (audit 2026-12-14, B1)', () => {
  /**
   * A fetch stub that behaves like a real HTTP client stack: the URL is
   * parsed with the WHATWG URL parser (which removes dot segments exactly
   * like fetch does) and routed by the resulting path. The admin's private
   * repos live at /user/repos — the attack target.
   */
  function realisticGithub(seen: string[]) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      const url = new URL(raw);
      seen.push(url.href);
      if (url.pathname === '/user/repos') {
        return new Response(
          JSON.stringify([
            { name: 'secret-private-project', full_name: 'octocat/secret-private-project', private: true, size: 4096 },
            { name: 'personal-invoices', full_name: 'octocat/personal-invoices', private: true, size: 2048 },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname.startsWith('/repos/octocat/site/contents')) {
        return new Response(
          JSON.stringify([{ path: 'index.html', name: 'index.html', type: 'file', size: 1, sha: 'x' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{"message":"unmocked"}', { status: 404 });
    });
  }

  async function lockedClientCookie(kv: KVNamespace): Promise<string> {
    const store = new ClientStore(kv, KEY);
    await store.create({
      clientId: 'elisabeth-abcd',
      label: 'Elisabeth',
      repo: { owner: 'octocat', repo: 'site' },
      createdBy: 'octocat',
      passwordHash: 'x',
      salt: 'y',
      githubToken: await store.encryptGitHubToken(ADMIN_TOKEN),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      failedAttempts: 0,
      lockedUntil: null,
    });
    const sessions = new SessionManager(kv, KEY);
    return sessions.createClientSession(
      ADMIN_TOKEN,
      { id: 0, login: 'Elisabeth', name: 'Elisabeth', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      'fr',
      'elisabeth-abcd',
      null,
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('B1 inverted: dot-segment traversal answers 404 invalid_path and never leaves the repository', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const cookie = await lockedClientCookie(kv);
    const seen: string[] = [];
    vi.stubGlobal('fetch', realisticGithub(seen));

    const attack = '/api/repositories/octocat/site/contents/%2E%2E/%2E%2E/%2E%2E/%2E%2E/user/repos';
    const response = await repositoryRoutes.handle(
      attack.replace('/api/repositories', ''),
      new Request(`http://localhost${attack}`, {
        headers: { Cookie: `__Host-cms_session=${cookie}` },
      }),
      ctx,
    );

    expect(response.status).toBe(404);
    const body = await errorBody(response);
    expect(body.error?.code).toBe('invalid_path');
    // Nothing reached GitHub at all, and no URL outside the repository was
    // ever requested.
    expect(seen.every((href) => href.startsWith('https://api.github.com/repos/octocat/site/'))).toBe(true);
    expect(seen.some((href) => href.includes('/user/repos'))).toBe(false);
    const text = await new Response(JSON.stringify(body)).text();
    expect(text).not.toContain('secret-private-project');
  });

  it('B1 variant sweep: every traversal shape is rejected', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const cookie = await lockedClientCookie(kv);
    const seen: string[] = [];
    vi.stubGlobal('fetch', realisticGithub(seen));

    const variants = [
      '/api/repositories/octocat/site/contents/..',
      '/api/repositories/octocat/site/contents/%2E%2E',
      '/api/repositories/octocat/site/contents/a/%2E%2E/%2E%2E/b',
      '/api/repositories/octocat/site/contents/..%2F..',
      '/api/repositories/octocat/site/contents/%5C..',
      '/api/repositories/octocat/site/contents/a%2F%2Fb',
      '/api/repositories/octocat/site/contents/docs/',
      '/api/repositories/octocat/site/contents/%00',
    ];
    for (const attack of variants) {
      const response = await repositoryRoutes.handle(
        attack.replace('/api/repositories', ''),
        new Request(`http://localhost${attack}`, {
          headers: { Cookie: `__Host-cms_session=${cookie}` },
        }),
        ctx,
      );
      expect(response.status, attack).toBe(404);
      const body = await errorBody(response);
      expect(body.error?.code, attack).toBe('invalid_path');
    }
    expect(seen.some((href) => !href.startsWith('https://api.github.com/repos/octocat/site/'))).toBe(false);
  });

  it('B1 double-encoded %252E%252E names a literal file and reaches GitHub re-encoded', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const cookie = await lockedClientCookie(kv);
    const seen: string[] = [];
    vi.stubGlobal('fetch', realisticGithub(seen));

    const attack = '/api/repositories/octocat/site/contents/%252E%252E';
    const response = await repositoryRoutes.handle(
      '/octocat/site/contents/%252E%252E',
      new Request(`http://localhost${attack}`, {
        headers: { Cookie: `__Host-cms_session=${cookie}` },
      }),
      ctx,
    );

    expect(response.status).toBe(200);
    const sent = seen.at(-1)!;
    expect(sent).toContain('/contents/%252E%252E');
    expect(sent).not.toContain('..');
  });

  it('controls: raw and pages reject the same input; a normal listing answers 200', async () => {
    const { kv } = mockKv();
    const ctx: RouteContext = { env: makeEnv(kv) };
    const cookie = await lockedClientCookie(kv);
    const seen: string[] = [];
    vi.stubGlobal('fetch', realisticGithub(seen));

    for (const attack of [
      '/api/repositories/octocat/site/raw/%2E%2E/%2E%2E/user/repos',
      '/api/repositories/octocat/site/pages/%2E%2E/%2E%2E/user/repos',
    ]) {
      const response = await repositoryRoutes.handle(
        attack.replace('/api/repositories', ''),
        new Request(`http://localhost${attack}`, {
          headers: { Cookie: `__Host-cms_session=${cookie}` },
        }),
        ctx,
      );
      expect(response.status, attack).toBe(404);
    }

    const ok = await repositoryRoutes.handle(
      '/octocat/site/contents/docs',
      new Request('http://localhost/api/repositories/octocat/site/contents/docs', {
        headers: { Cookie: `__Host-cms_session=${cookie}` },
      }),
      ctx,
    );
    expect(ok.status).toBe(200);
  });
});

describe('review-mode save vs merge race (audit 2026-12-14)', () => {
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
      githubToken: await store.encryptGitHubToken(ADMIN_TOKEN),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      requireApproval: true,
      failedAttempts: 0,
      lockedUntil: null,
    });
    clientSession = await sessions.createClientSession(
      ADMIN_TOKEN,
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      'acme-corp',
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('answers 409 review_closed when the PR is gone by the time the commit lands', async () => {
    // First findOpenPullRequest (branch preparation) answers the PR; the
    // second (after the commit) answers none — the admin merged in between.
    let pullLookups = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/pulls?') && method === 'GET') {
          pullLookups += 1;
          return new Response(
            pullLookups === 1
              ? JSON.stringify([{ number: 7, html_url: 'https://github.com/octocat/site/pull/7', head: { ref: 'cms/acme-corp' }, base: { ref: 'main' }, state: 'open' }])
              : '[]',
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/branches/') && method === 'GET') {
          return new Response(JSON.stringify({ commit: { sha: 'branch-sha' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/commits/HEAD')) {
          return new Response(JSON.stringify({ sha: 'head-sha' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'PUT' && url.includes('/contents/')) {
          return new Response(
            JSON.stringify({ content: { path: 'index.html', name: 'index.html', sha: 'new-sha', size: 10 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{"message":"unmocked"}', { status: 500 });
      }),
    );

    const response = await repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `__Host-cms_session=${clientSession}`,
          'X-CSRF-Token': 'test',
        },
        body: JSON.stringify({ content: '<h1>Edited</h1>', sha: 'file-sha' }),
      }),
      ctx,
    );

    expect(response.status).toBe(409);
    const body = await errorBody(response);
    expect(body.error?.code).toBe('review_closed');
    const text = JSON.stringify(body);
    // The dead PR's URL is never handed back as pending.
    expect(text).not.toContain('pull/7');
  });

  it('review-mode upload: answers 409 review_closed when the PR is gone by the time the upload lands', async () => {
    // Same race through the IMAGE upload route: branch preparation reads
    // the open PR, the blob commit lands, and the admin's approval closes
    // the PR in between — the second lookup answers none.
    let pullLookups = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/pulls?') && method === 'GET') {
          pullLookups += 1;
          return new Response(
            pullLookups === 1
              ? JSON.stringify([
                  {
                    number: 7,
                    html_url: 'https://github.com/octocat/site/pull/7',
                    head: { ref: 'cms/acme-corp' },
                    base: { ref: 'main' },
                    state: 'open',
                  },
                ])
              : '[]',
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/branches/') && method === 'GET') {
          return new Response(JSON.stringify({ commit: { sha: 'branch-sha' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/git/trees/') && method === 'GET') {
          return new Response(JSON.stringify({ sha: 'tree-sha', tree: [], truncated: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'PUT' && url.includes('/contents/')) {
          return new Response(
            JSON.stringify({
              content: { path: 'images/pic.png', name: 'pic.png', sha: 'blob-sha', size: 4 },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{"message":"unmocked"}', { status: 500 });
      }),
    );

    const response = await repositoryRoutes.handle(
      '/octocat/site/images',
      new Request('http://localhost/api/repositories/octocat/site/images', {
        method: 'POST',
        headers: {
          Cookie: `__Host-cms_session=${clientSession}`,
          'X-CSRF-Token': 'test',
          'Content-Type': 'multipart/form-data; boundary=x',
        },
        body: formDataWithPng(new Uint8Array([137, 80, 78, 71])),
      }),
      ctx,
    );

    expect(response.status).toBe(409);
    const body = await errorBody(response);
    expect(body.error?.code).toBe('review_closed');
    // The dead PR's URL is never handed back as pending.
    expect(JSON.stringify(body)).not.toContain('pull/7');
  });
});

describe('empty repository (B3, audit 2026-12-14)', () => {
  let ctx: RouteContext;
  let adminSession: string;

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const pagesRequest = () =>
    repositoryRoutes.handle(
      '/octocat/site/pages',
      new Request('http://localhost/api/repositories/octocat/site/pages', {
        headers: { Cookie: `__Host-cms_session=${adminSession}` },
      }),
      ctx,
    );

  it("answers repository_empty with guidance when GitHub's 409 says the repository is empty", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ message: 'Git Repository is empty.' }), { status: 409 }),
      ),
    );

    const response = await pagesRequest();

    expect(response.status).toBe(409);
    const body = await errorBody(response);
    expect(body.error?.code).toBe('repository_empty');
    expect(body.error?.message).toContain('index.html');
  });

  it('keeps merge_conflict for a sha-mismatch 409', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ message: 'The file was modified on the remote.' }), {
          status: 409,
        }),
      ),
    );

    const response = await pagesRequest();

    expect(response.status).toBe(409);
    expect((await errorBody(response)).error?.code).toBe('merge_conflict');
  });
});

describe('review-save missing-image guard (audit 2026-12-17, item 8)', () => {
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
      githubToken: await store.encryptGitHubToken(ADMIN_TOKEN),
      createdAt: '2026-12-14T00:00:00Z',
      lastUsedAt: null,
      revoked: false,
      requireApproval: true,
      failedAttempts: 0,
      lockedUntil: null,
    });
    clientSession = await sessions.createClientSession(
      ADMIN_TOKEN,
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      'acme-corp',
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const OPEN_PR = [
    {
      number: 7,
      html_url: 'https://github.com/octocat/site/pull/7',
      head: { ref: 'cms/acme-corp' },
      base: { ref: 'main' },
      state: 'open',
    },
  ];

  /** Fetch mock for a review-mode page save; records tree reads and commits. */
  function mockReviewSave(tree: unknown[], calls: { puts: string[]; trees: string[] }) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.includes('/pulls?') && method === 'GET') return jsonResponse(OPEN_PR);
        if (url.includes('/branches/') && method === 'GET') {
          return jsonResponse({ commit: { sha: 'branch-sha' } });
        }
        if (url.includes('/git/trees/') && method === 'GET') {
          calls.trees.push(url);
          return jsonResponse({ sha: 'tree-sha', tree, truncated: false });
        }
        if (method === 'PUT' && url.includes('/contents/')) {
          calls.puts.push(url);
          return jsonResponse({
            content: { path: 'index.html', name: 'index.html', sha: 'new-sha', size: 10 },
          });
        }
        return new Response('{"message":"unmocked"}', { status: 500 });
      }),
    );
  }

  function saveRequest(body: unknown, session = clientSession) {
    return repositoryRoutes.handle(
      '/octocat/site/pages/index.html',
      new Request('http://localhost/api/repositories/octocat/site/pages/index.html', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `__Host-cms_session=${session}`,
          'X-CSRF-Token': 'test',
        },
        body: JSON.stringify(body),
      }),
      ctx,
    );
  }

  it('answers 409 images_missing and commits nothing when an uploaded path is missing from the branch', async () => {
    const calls = { puts: [] as string[], trees: [] as string[] };
    // The rebuilt branch carries the page but not the uploaded image.
    mockReviewSave([{ path: 'index.html', type: 'blob', sha: 'a', size: 1 }], calls);

    const response = await saveRequest({
      content: '<h1>Edited</h1>',
      sha: 'file-sha',
      uploadedPaths: ['images/pic.png'],
    });

    expect(response.status).toBe(409);
    expect((await errorBody(response)).error?.code).toBe('images_missing');
    expect(calls.puts).toHaveLength(0); // nothing committed
    expect(calls.trees).toHaveLength(1); // the branch tree listed exactly once
    expect(calls.trees[0]).toContain(encodeURIComponent('cms/acme-corp'));
  });

  it('commits when every uploaded path is a blob on the branch', async () => {
    const calls = { puts: [] as string[], trees: [] as string[] };
    mockReviewSave(
      [
        { path: 'index.html', type: 'blob', sha: 'a', size: 1 },
        { path: 'images/pic.png', type: 'blob', sha: 'b', size: 4 },
      ],
      calls,
    );

    const response = await saveRequest({
      content: '<h1>Edited</h1>',
      sha: 'file-sha',
      uploadedPaths: ['images/pic.png'],
    });

    expect(response.status).toBe(200);
    const body = await data<{ success: boolean; pendingApproval?: boolean }>(response);
    expect(body.success).toBe(true);
    expect(body.pendingApproval).toBe(true);
    expect(calls.puts).toHaveLength(1);
  });

  it('answers 400 for an uploaded path that fails safeAssetPath, before any tree read', async () => {
    const calls = { puts: [] as string[], trees: [] as string[] };
    mockReviewSave([], calls);

    const response = await saveRequest({
      content: '<h1>Edited</h1>',
      sha: 'file-sha',
      uploadedPaths: ['../secret.png'],
    });

    expect(response.status).toBe(400);
    expect(calls.trees).toHaveLength(0);
    expect(calls.puts).toHaveLength(0);
  });

  it('answers 400 for an uploaded path whose base name is not an image file name', async () => {
    const calls = { puts: [] as string[], trees: [] as string[] };
    mockReviewSave([], calls);

    const response = await saveRequest({
      content: '<h1>Edited</h1>',
      sha: 'file-sha',
      uploadedPaths: ['images/evil.txt'],
    });

    expect(response.status).toBe(400);
    expect(calls.trees).toHaveLength(0);
    expect(calls.puts).toHaveLength(0);
  });

  it('does not check uploadedPaths on a non-review save', async () => {
    const sessions = new SessionManager(kv, KEY);
    const adminSession = await sessions.createSession(ADMIN_TOKEN, {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const calls = { puts: [] as string[], trees: [] as string[] };
    mockReviewSave([], calls);

    const response = await saveRequest(
      {
        content: '<h1>Edited</h1>',
        sha: 'file-sha',
        uploadedPaths: ['images/missing.png'],
      },
      adminSession,
    );

    expect(response.status).toBe(200);
    expect(calls.trees).toHaveLength(0); // no tree read outside review mode
    expect(calls.puts).toHaveLength(1);
  });
});
