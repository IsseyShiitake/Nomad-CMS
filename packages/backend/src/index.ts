/**
 * Cloudflare Worker entry point.
 * Routes /api/* to the API router; everything else is served from the
 * static assets binding (the built frontend, SPA fallback).
 * SECURITY: This Worker is the only component holding GitHub credentials.
 */

import type { Env } from './env';
import { jsonError } from './core/http';
import { handleApiRequest } from './routes';
import { scheduled } from './scheduled';

/** Main fetch handler for the Worker. */
export default {
  // The daily grant keep-alive cron — shared with the single-file bundle.
  scheduled,
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Only /api/* reaches the Worker script (run_worker_first in wrangler.toml);
    // every other path is served from static assets, with unmatched navigation
    // requests falling back to /index.html (SPA routing).
    try {
      if (url.pathname.startsWith('/api')) {
        return await handleApiRequest(url.pathname, request, env);
      }
      // `await` (audit 2026-12-17, item 12d): without it a rejected assets
      // fetch escapes this try/catch as an unhandled rejection instead of
      // answering the JSON error envelope below.
      return await env.ASSETS.fetch(request);
    } catch (error) {
      // Safety net: an unexpected exception must still answer with the
      // JSON error envelope the frontend expects, not the runtime's
      // plain-text 500.
      console.error('Worker error:', error instanceof Error ? error.message : error);
      return jsonError('internal', 'Internal server error', 500);
    }
  },
};