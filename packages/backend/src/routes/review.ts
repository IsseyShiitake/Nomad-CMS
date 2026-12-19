/**
 * Review workflow routes (admin only).
 *
 * The approval queue for client saves made in review mode: those saves land
 * on a `cms/<clientId>` branch with one open pull request to the production
 * branch. Nothing here is reachable by client sessions.
 *
 * Endpoints (all under /api/review):
 *   GET  /                                — open review pull requests
 *   POST /:owner/:repo/:number/merge      — approve: merge, then publish
 *   POST /:owner/:repo/:number/close      — reject: close PR, reset branch
 */

import type { ReviewMergeResult, ReviewPullRequest } from '@cms/shared';
import { json, jsonError, readSessionToken } from '../core/http';
import { ClientStore, SessionManager, resolveEncryptionKey } from '../services/auth';
import type { GitHubPullRequest } from '../services/github';
import {
  GitHubClient,
  GitHubError,
  MergeConflictError,
  mapGitHubError,
  isValidOwnerRepo,
} from '../services/github';
import { triggerProductionDeploy } from '../services/deploy';
import type { RouteContext } from './index';

/** Answered when the change on GitHub is no longer the version the admin looked at. */
const REVIEW_STALE_MESSAGE =
  'The change was updated after it was loaded. Review the new version, then approve again.';

/**
 * True when `sha` is the merge commit a branch update creates on top of
 * `reviewed`: exactly two parents, the reviewed head first. A client save is
 * an ordinary commit with one parent, so it never passes.
 */
async function isBranchUpdate(
  client: GitHubClient,
  owner: string,
  repo: string,
  sha: string | undefined,
  reviewed: string,
): Promise<boolean> {
  if (!sha) return false;
  const parents = await client.getCommitParents(owner, repo, sha);
  return parents.length === 2 && parents[0] === reviewed;
}

/** Resolves the session and enforces the admin-only guard. */
async function requireAdmin(
  request: Request,
  ctx: RouteContext,
): Promise<{ githubToken: string; login: string } | Response> {
  const token = readSessionToken(request);
  if (!token) return jsonError('unauthorized', 'Not authenticated', 401);

  const sessions = new SessionManager(ctx.env.SESSION_KV, await resolveEncryptionKey(ctx.env), {
    clientId: ctx.env.GITHUB_CLIENT_ID,
    clientSecret: ctx.env.GITHUB_CLIENT_SECRET,
  });
  const session = await sessions.getSession(token);
  if (!session) return jsonError('unauthorized', 'Not authenticated', 401);
  if ((session.kind ?? 'admin') !== 'admin') {
    return jsonError('admin_only', 'Only administrators can review client changes', 403);
  }
  return { githubToken: session.githubToken, login: session.user.login };
}

/** Route handler for /api/review/*. */
export const reviewRoutes = {
  async handle(path: string, request: Request, ctx: RouteContext): Promise<Response> {
    const admin = await requireAdmin(request, ctx);
    if (admin instanceof Response) return admin;
    const { githubToken, login } = admin;
    const client = new GitHubClient(githubToken);
    const store = new ClientStore(ctx.env.SESSION_KV, await resolveEncryptionKey(ctx.env));

    const segments = path
      .split('/')
      .filter(Boolean)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return '';
        }
      });

    // GET / — every open cms/* pull request across client accesses.
    //
    // ALL accesses are enumerated, not only approval-mode ones (audit
    // 2026-11-15): toggling approval off (or revoking) must not hide an open
    // pull request — it stays open on GitHub and the admin still needs to
    // approve or reject it. Deleted accesses are the one gap: their record
    // (and with it their repository) is gone from KV, so an orphaned cms/*
    // PR only surfaces if another access shares that repository.
    if (segments.length === 0 && request.method === 'GET') {
      const records = await store.list();
      // One listing per distinct repository, not per access. The key is
      // LOWER-CASED (audit 2026-12-17, item 12b): GitHub resolves
      // owner/repo case-insensitively, so 'Octocat/Site' and 'octocat/site'
      // are the same repository — keying by the raw spelling listed the
      // same repo (and its PRs) once per case variant.
      const repos = new Map<string, { owner: string; repo: string }>();
      for (const record of records) {
        const key = `${record.repo.owner}/${record.repo.repo}`.toLowerCase();
        if (!repos.has(key)) {
          repos.set(key, { owner: record.repo.owner, repo: record.repo.repo });
        }
      }
      const pulls: ReviewPullRequest[] = [];
      // Dedupe key set (audit 2026-12-17, item 12b): the same pull request
      // must never appear twice in the queue, whatever spelling of the
      // repository produced it.
      const seen = new Set<string>();
      const failures: unknown[] = [];
      for (const { owner, repo } of repos.values()) {
        let open: GitHubPullRequest[];
        try {
          open = await client.listOpenPullRequests(owner, repo);
        } catch (error) {
          failures.push(error);
          continue; // one unreachable repo must not hide the rest of the queue
        }
        for (const pr of open) {
          if (!pr.head.ref.startsWith('cms/')) continue;
          const dedupeKey = `${owner}/${repo}#${pr.number}`.toLowerCase();
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
          const clientId = pr.head.ref.slice('cms/'.length);
          const record = records.find((entry) => entry.clientId === clientId) ?? null;
          pulls.push({
            owner,
            repo,
            number: pr.number,
            title: pr.title,
            url: pr.html_url,
            branch: pr.head.ref,
            baseBranch: pr.base.ref,
            updatedAt: pr.updated_at,
            clientId: record ? clientId : null,
            label: record?.label ?? null,
            headSha: pr.head.sha ?? '',
          });
        }
      }
      // A queue that is empty only because every listing failed is NOT empty
      // (review 2026-12-19, finding 6): surface the first failure — a dead
      // admin token signs out, a rate limit asks for a retry — the same rule
      // as the deploy routes.
      if (pulls.length === 0 && failures.length > 0) {
        return mapGitHubError(failures[0], {
          code: 'github_error',
          message: 'Failed to load the review queue',
          status: 502,
        });
      }
      return json(pulls);
    }

    // POST /:owner/:repo/:number/merge — approve and publish.
    if (
      segments.length === 4 &&
      segments[3] === 'merge' &&
      request.method === 'POST' &&
      Number.isInteger(Number(segments[2]))
    ) {
      const [owner, repo, numberSegment] = segments;
      const number = Number(numberSegment);
      if (!isValidOwnerRepo(owner, repo)) {
        return jsonError('invalid_input', 'Invalid repository reference', 400);
      }
      // The version the admin looked at: the queue's headSha. A direct API
      // call may omit it; anything else must be a full commit sha.
      const body = (await request.json().catch(() => null)) as { headSha?: unknown } | null;
      const requested = body?.headSha;
      if (requested != null && (typeof requested !== 'string' || !/^[0-9a-f]{40}$/.test(requested))) {
        return jsonError('invalid_input', 'Invalid head sha', 400);
      }
      const headSha = typeof requested === 'string' ? requested : null;

      // Audit 2026-12-14: the number from the queue must belong to a review
      // PR that is still open, still on a cms/* branch, and still aimed at
      // the production branch — a closed, retargeted, or foreign PR is
      // never merged through the review queue.
      let pr: GitHubPullRequest;
      let defaultBranch: string;
      try {
        pr = await client.getPullRequest(owner, repo, number);
        defaultBranch = (await client.getRepository(owner, repo)).defaultBranch;
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) {
          return jsonError('not_found', 'Pull request not found', 404);
        }
        return mapGitHubError(error, {
          code: 'github_error',
          message: 'Failed to merge the change',
          status: 502,
        });
      }
      if (pr.state !== 'open' || !pr.head.ref.startsWith('cms/') || pr.base.ref !== defaultBranch) {
        return jsonError(
          'invalid_review_target',
          'This pull request is no longer an open review change against the production branch.',
          409,
        );
      }

      // Approve merges only the version the admin saw (review 2026-12-19,
      // finding 7): a client save that landed since the queue loaded must
      // not go live unreviewed. The one other head accepted is the merge
      // commit an earlier branch update left behind. `pinned` is the head
      // the merge is tied to; without a headSha nothing is pinned.
      let pinned = headSha;

      try {
        if (pinned && pr.head.sha !== pinned) {
          if (!(await isBranchUpdate(client, owner, repo, pr.head.sha, pinned))) {
            return jsonError('review_stale', REVIEW_STALE_MESSAGE, 409);
          }
          pinned = pr.head.sha ?? pinned;
        }
        // Routine staleness first: merge the production branch into the review
        // branch so the merge itself succeeds. A no-op update and a real
        // conflict both answer 422 here — the merge below is the verdict.
        await client.updatePullRequestBranch(owner, repo, number, pinned ?? undefined).catch(() => {});
        if (pinned) {
          // The update replaced the head with a merge commit. Re-read it and
          // accept only that commit — a client save that landed meanwhile
          // sits on top of it and is refused.
          const updated = await client.getPullRequest(owner, repo, number);
          if (updated.head.sha !== pinned) {
            if (!(await isBranchUpdate(client, owner, repo, updated.head.sha, pinned))) {
              return jsonError('review_stale', REVIEW_STALE_MESSAGE, 409);
            }
            pinned = updated.head.sha ?? pinned;
          }
        }
        try {
          await client.mergePullRequest(owner, repo, number, pinned ?? undefined);
        } catch (error) {
          // With a pinned sha GitHub's 409 means the head changed during the
          // call (a content conflict is a 405): the same verdict as the
          // checks above, so the admin looks again instead of hunting a
          // conflict that is not there.
          if (pinned && error instanceof MergeConflictError) {
            return jsonError('review_stale', REVIEW_STALE_MESSAGE, 409);
          }
          throw error;
        }
        // The merged review branch is deleted BEST-EFFORT (consensus
        // 2026-12-15, superseding Task 11's propagate-then-502 ruling):
        // the merge already succeeded, so every delete failure — a
        // missing branch (404), branch protection, an upstream blip — is
        // logged and the approval continues to the publish; the admin must
        // not see a failed merge over a change that merged. A branch that
        // survives the delete is fail-closed: the next client save runs
        // through prepareReviewBranch, which resets the branch from
        // production HEAD once no open PR remains, so nothing of the
        // merged review resurfaces.
        await client.deleteBranch(owner, repo, pr.head.ref).catch((error: unknown) => {
          console.warn(
            `review branch delete failed after merge (${owner}/${repo} ${pr.head.ref}): ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        // Note: a 409 from a pinned merge is handled above as review_stale
        // (MergeConflictError). A 409 from an unpinned merge is shaped as
        // MergeConflictError (not a GitHubError) by the client and lands in
        // mapGitHubError below — this branch is about 405/422 "not
        // mergeable / conflict" verdicts only.
        if (error instanceof GitHubError && (error.status === 405 || error.status === 422)) {
          return jsonError(
            'review_conflict',
            'This change conflicts with the current site content. Resolve it on GitHub, then merge.',
            409,
          );
        } else {
          return mapGitHubError(error, {
            code: 'github_error',
            message: 'Failed to merge the change',
            status: 502,
          });
        }
      }

      // Merged. Publish the same way the admin editor's auto-publish does;
      // git-integrated platforms deploy from the default branch on their own.
      let published = false;
      const failures: Array<{ platform: string; error: string }> = [];
      try {
        const outcome = await triggerProductionDeploy({
          env: ctx.env,
          githubToken,
          connectionOwner: login,
          owner,
          repo,
          message: `CMS: approved change for ${owner}/${repo}`,
        });
        published = outcome.deployments.length > 0;
        failures.push(...outcome.failures);
      } catch (error) {
        // The merge already succeeded; a platform outage must not read as a
        // failed approval. It is reported as a deploy failure instead (audit
        // 2026-12-14 — the old code swallowed it) and the manual publish
        // button remains available.
        failures.push({
          platform: 'deploy',
          error: error instanceof Error ? error.message : 'publish failed',
        });
      }

      const payload: ReviewMergeResult = {
        success: true,
        published,
        failures,
        error: null,
      };
      return json(payload);
    }

    // POST /:owner/:repo/:number/close — reject and reset the branch.
    if (
      segments.length === 4 &&
      segments[3] === 'close' &&
      request.method === 'POST' &&
      Number.isInteger(Number(segments[2]))
    ) {
      const [owner, repo, numberSegment] = segments;
      const number = Number(numberSegment);
      if (!isValidOwnerRepo(owner, repo)) {
        return jsonError('invalid_input', 'Invalid repository reference', 400);
      }

      try {
        // Audit 2026-12-14: the same guard as merge (minus the base check) —
        // only an open cms/* review PR can be rejected through the queue.
        const pr = await client.getPullRequest(owner, repo, number);
        if (pr.state !== 'open' || !pr.head.ref.startsWith('cms/')) {
          return jsonError(
            'invalid_review_target',
            'This pull request is no longer an open review change.',
            409,
          );
        }
        await client.closePullRequest(owner, repo, number);
        // Reset the branch so the client's NEXT save starts fresh from the
        // production HEAD — rejected commits never resurface. The delete
        // is BEST-EFFORT (consensus 2026-12-15): the rejection already
        // succeeded, so every delete failure is logged instead of failing
        // a change that was in fact closed. Only cms/* review branches
        // ever reach this delete (the guard above), and a surviving
        // branch is reset by prepareReviewBranch at the next save.
        await client.deleteBranch(owner, repo, pr.head.ref).catch((error: unknown) => {
          console.warn(
            `review branch delete failed after close (${owner}/${repo} ${pr.head.ref}): ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) {
          return jsonError('not_found', 'Pull request not found', 404);
        }
        return mapGitHubError(error, {
          code: 'github_error',
          message: 'Failed to close the change',
          status: 502,
        });
      }
      return json({ success: true });
    }

    return jsonError('not_found', 'Review route not found', 404);
  },
};
