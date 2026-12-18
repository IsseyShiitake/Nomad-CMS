/**
 * Tests for the platform request wrapper's non-JSON 200 handling (audit
 * 2026-12-14). A gateway or proxy answering 200 with an HTML error page
 * used to surface as a raw SyntaxError; it must shape as a 502
 * PlatformError like every other platform failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformError, platformRequest } from './http';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('platformRequest non-JSON 200 (audit 2026-12-14)', () => {
  it('shapes a non-JSON 200 as a 502 PlatformError, not a raw SyntaxError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>gateway noise</html>', { status: 200 })),
    );

    let error: unknown = null;
    try {
      await platformRequest('https://api.vercel.com/v9/projects', 'token');
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(PlatformError);
    expect((error as PlatformError).status).toBe(502);
    expect((error as PlatformError).message).toBe('non-JSON platform response');
  });

  it('still parses a JSON 200 body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 })),
    );

    const parsed = await platformRequest<{ ok: number }>(
      'https://api.vercel.com/v9/projects',
      'token',
    );
    expect(parsed).toEqual({ ok: 1 });
  });
});
