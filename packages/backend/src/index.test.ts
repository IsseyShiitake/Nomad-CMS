/**
 * Tests for the Worker entry point (audit 2026-12-17, item 12d).
 *
 * The non-/api path must `return await env.ASSETS.fetch(request)` — without
 * the `await`, a rejected assets fetch escapes the try/catch as an
 * unhandled rejection instead of answering the JSON error envelope.
 */
import { describe, expect, it } from 'vitest';
import worker from './index';
import type { Env } from './env';

/** Minimal env — only ASSETS matters for the non-/api path. */
function makeEnv(assetsFetch: (request: Request) => Promise<Response>): Env {
  return {
    ASSETS: { fetch: assetsFetch } as unknown as Fetcher,
  } as Env;
}

describe('Worker entry point (audit 2026-12-17, item 12d)', () => {
  it('answers the JSON 500 envelope when the assets fetch rejects', async () => {
    const env = makeEnv(async () => {
      throw new Error('assets binding exploded');
    });
    const response = await worker.fetch(
      new Request('http://localhost/some/page'),
      env,
    );
    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('internal');
  });

  it('passes the assets response through on success', async () => {
    const env = makeEnv(async () => new Response('<html>ok</html>', { status: 200 }));
    const response = await worker.fetch(new Request('http://localhost/'), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<html>ok</html>');
  });
});
