/**
 * The scheduled (cron) handler, shared by BOTH Worker entry points
 * (audit 2026-12-14): the monorepo build (src/index.ts) and the single-file
 * bundle (src/index-single.ts). The single-file entry used to export no
 * scheduled handler and its template carried no [triggers] — an instance
 * installed from the bundle never rotated its GitHub grants, so a login
 * with no traffic for about six months lost its token although the docs
 * promise a dormant login never lapses.
 */

import type { Env } from './env';
import { keepAliveGrants, resolveEncryptionKey } from './services/auth';

/**
 * Daily cron (wrangler.toml [triggers] on both builds): keeps dormant
 * logins alive by rotating any GitHub grant whose refresh token nears its
 * six-month expiry. Sessions themselves slide on use; this covers the
 * no-traffic case so neither admin nor client is ever asked to sign in
 * again merely because time passed.
 */
export async function scheduled(
  _event: ScheduledEvent,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  const summary = await keepAliveGrants(env.SESSION_KV, await resolveEncryptionKey(env), {
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: env.GITHUB_CLIENT_SECRET,
  });
  console.log('Grant keep-alive:', JSON.stringify(summary));
}
