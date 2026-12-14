/**
 * Tests for the preview proxy route.
 *
 * Covers: session required, only https github.io targets accepted, the
 * upstream framing guards stripped, <base href> injection anchored at the
 * final URL, and the 404 path for unpublished/non-HTML sites. One
 * integration test goes through handleApiRequest to lock in that the
 * dispatcher does NOT stamp the shared X-Frame-Options: DENY onto the
 * preview response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../env';
import { ClientStore, SessionManager } from '../services/auth';
import { handleApiRequest } from './index';
import type { RouteContext } from './index';
import { previewRoutes } from './preview';

const KEY = 'oDUtY2LrlmkJi0/WHDoEwY9ZfUOFYaFV9qE3QBFLZ7Q=';
const SITE_HTML = [
  '<!doctype html>',
  '<html>',
  '  <head>',
  '    <meta charset="utf-8">',
  '    <link rel="stylesheet" href="/style.css">',
  '  </head>',
  '  <body><h1>Site</h1></body>',
  '</html>',
].join('\n');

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

describe('preview route', () => {
  let ctx: RouteContext;
  let session: string;

  beforeEach(async () => {
    const { kv } = mockKv();
    ctx = { env: makeEnv(kv) };
    const sessions = new SessionManager(kv, KEY);
    session = await sessions.createSession('ghp_preview-token', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function previewRequest(url: string | null, withCookie = true): Request {
    const query = url === null ? '' : `?url=${encodeURIComponent(url)}`;
    return new Request(`http://localhost/api/preview${query}`, {
      headers: withCookie ? { Cookie: `__Host-cms_session=${session}` } : {},
    });
  }

  /** Upstream site response carrying typical framing guards. */
  function upstreamResponse(body: string, status: number, contentType: string): Response {
    return new Response(body, {
      status,
      headers: {
        'Content-Type': contentType,
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'none'",
      },
    });
  }

  it('requires a session', async () => {
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/', false),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it('rejects a missing url parameter', async () => {
    const response = await previewRoutes.handle('', previewRequest(null), ctx);
    expect(response.status).toBe(400);
  });

  it('rejects a malformed url parameter', async () => {
    const response = await previewRoutes.handle('', previewRequest('not a url'), ctx);
    expect(response.status).toBe(400);
  });

  it('rejects non-github.io hosts', async () => {
    const response = await previewRoutes.handle('', previewRequest('https://example.com/'), ctx);
    expect(response.status).toBe(403);
  });

  it('rejects plain-http targets', async () => {
    const response = await previewRoutes.handle(
      '',
      previewRequest('http://octocat.github.io/site/'),
      ctx,
    );
    expect(response.status).toBe(403);
  });

  it('answers 404 when the upstream site is missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => upstreamResponse('not found', 404, 'text/html')));
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/'),
      ctx,
    );
    expect(response.status).toBe(404);
  });

  it('answers 404 when the upstream is not HTML', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => upstreamResponse('{}', 200, 'application/json')));
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/'),
      ctx,
    );
    expect(response.status).toBe(404);
  });

  it('serves the HTML with framing guards stripped and base injected', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => upstreamResponse(SITE_HTML, 200, 'text/html')));
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/'),
      ctx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=600');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('X-Frame-Options')).toBeNull();
    // The sandbox CSP (no allow-scripts) blocks script execution on this
    // origin even when the document is navigated to directly.
    expect(response.headers.get('Content-Security-Policy')).toBe('sandbox');

    const body = await response.text();
    expect(body).toContain('<base href="https://octocat.github.io/site/">');
    expect(body.indexOf('<base href=')).toBeLessThan(body.indexOf('<link rel="stylesheet"'));
  });

  it('rejects a redirect that lands off the allowlisted hosts', async () => {
    // redirect:'follow' resolves to the FINAL url — a .github.io host that
    // bounces to an arbitrary origin must not be re-served from this Worker.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // ResponseInit has no url field; emulate redirect:'follow' by
        // constructing the redirected response the fetch would resolve to.
        const redirected = new Response('<html><body>evil</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
        Object.defineProperty(redirected, 'url', {
          value: 'https://evil.example.com/',
        });
        return redirected;
      }),
    );
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/'),
      ctx,
    );
    expect(response.status).toBe(404);
  });


  it('respects a base tag the site already ships', async () => {
    const withBase = SITE_HTML.replace('<head>', '<head><base href="https://cdn.example/">');
    vi.stubGlobal('fetch', vi.fn(async () => upstreamResponse(withBase, 200, 'text/html')));
    const response = await previewRoutes.handle(
      '',
      previewRequest('https://octocat.github.io/site/'),
      ctx,
    );
    const body = await response.text();
    expect(body.match(/<base /g)).toHaveLength(1);
  });

  it('keeps the response frameable through the real dispatcher', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => upstreamResponse(SITE_HTML, 200, 'text/html')));
    const response = await handleApiRequest(
      '/api/preview',
      previewRequest('https://octocat.github.io/site/'),
      ctx.env,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Frame-Options')).toBeNull();
  });
});

describe('preview route client-session re-check (audit 2026-12-14, D3)', () => {
  let ctx: RouteContext;
  let kv: KVNamespace;
  let clientSession: string;
  const UPSTREAM = 'https://octocat.github.io/site/';

  /** Upstream site response (local twin of the first describe's helper). */
  function upstreamResponse(body: string, status: number, contentType: string): Response {
    return new Response(body, {
      status,
      headers: { 'Content-Type': contentType },
    });
  }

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
      createdAt: '2026-12-14T00:00:00Z',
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => upstreamResponse(SITE_HTML, 200, 'text/html')),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function clientPreviewRequest(): Request {
    return new Request(`http://localhost/api/preview?url=${encodeURIComponent(UPSTREAM)}`, {
      headers: { Cookie: `__Host-cms_session=${clientSession}` },
    });
  }

  it('rejects a revoked access session with 401', async () => {
    const store = new ClientStore(kv, KEY);
    await store.update('acme-corp', { revoked: true });
    const response = await previewRoutes.handle('', clientPreviewRequest(), ctx);
    expect(response.status).toBe(401);
  });

  it('rejects a deleted access session with 401', async () => {
    const store = new ClientStore(kv, KEY);
    await store.delete('acme-corp');
    const response = await previewRoutes.handle('', clientPreviewRequest(), ctx);
    expect(response.status).toBe(401);
  });

  it('rejects a legacy client session without clientId with 401', async () => {
    const sessions = new SessionManager(kv, KEY);
    const legacy = await sessions.createClientSession(
      'ghp_admin',
      { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
      { owner: 'octocat', repo: 'site' },
      'octocat',
      null,
      undefined,
    );
    const response = await previewRoutes.handle(
      '',
      new Request(`http://localhost/api/preview?url=${encodeURIComponent(UPSTREAM)}`, {
        headers: { Cookie: `__Host-cms_session=${legacy}` },
      }),
      ctx,
    );
    expect(response.status).toBe(401);
  });

  it('still serves an admin session unchanged', async () => {
    const sessions = new SessionManager(kv, KEY);
    const admin = await sessions.createSession('ghp_preview-token', {
      id: 1,
      login: 'octocat',
      name: 'Octocat',
      avatarUrl: null,
    });
    const response = await previewRoutes.handle(
      '',
      new Request(`http://localhost/api/preview?url=${encodeURIComponent(UPSTREAM)}`, {
        headers: { Cookie: `__Host-cms_session=${admin}` },
      }),
      ctx,
    );
    expect(response.status).toBe(200);
  });
});
