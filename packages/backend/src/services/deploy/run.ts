/**
 * Publish-run records (audit 2026-12-14).
 *
 * A publish stores what it actually started — the deployment ids the
 * platforms returned — under `publish-run:<connectionOwner>:<owner>:<repo>`
 * with a short TTL. The run route reads that record and reports THOSE
 * deployments' live states, fetched by id. The old status poll read each
 * project's latest deployment instead: while the new build was queued, the
 * first poll saw the previous success and showed the old address as live,
 * and a failed new build was never noticed.
 *
 * The record holds no secrets (ids, project names, mapped error messages),
 * so it is stored as plain JSON; the TTL keeps the namespace clean.
 */

import type { PublishRunRecord } from '@cms/shared';
import type { Env } from '../../env';

/** Run records live 15 minutes — far past the frontend's 5-minute poll. */
export const PUBLISH_RUN_TTL_SECONDS = 15 * 60;

/** KV key for one admin's publish run on one repository. */
export function publishRunKey(connectionOwner: string, owner: string, repo: string): string {
  return `publish-run:${connectionOwner}:${owner}:${repo}`;
}

/** Stores (or replaces) the run record for one publish — one write per publish. */
export async function recordPublishRun(
  env: Env,
  key: string,
  record: PublishRunRecord,
): Promise<void> {
  await env.SESSION_KV.put(key, JSON.stringify(record), {
    expirationTtl: PUBLISH_RUN_TTL_SECONDS,
  });
}

/** Reads the run record; null when absent, expired, or unreadable. */
export async function readPublishRun(env: Env, key: string): Promise<PublishRunRecord | null> {
  const raw = await env.SESSION_KV.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PublishRunRecord;
  } catch {
    // A corrupted record degrades to "no run" rather than throwing.
    return null;
  }
}
