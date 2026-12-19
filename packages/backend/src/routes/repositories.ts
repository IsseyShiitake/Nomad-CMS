/**
 * Repository routes.
 *
 * Proxies GitHub repository operations. The Worker holds the
 * GitHub token and calls the GitHub API on behalf of the user;
 * the frontend never sees GitHub credentials.
 *
 * Endpoints:
 *   GET  /                          — list repositories
 *   GET  /:owner/:repo              — repository metadata
 *   GET  /:owner/:repo/contents/:path — list contents at a path
 *   GET  /:owner/:repo/pages        — discover HTML files
 *   GET  /:owner/:repo/pages/:path  — read an HTML file
 *   PUT  /:owner/:repo/pages/:path  — save (commit) an HTML file
 *   GET  /:owner/:repo/images       — list image assets
 *   POST /:owner/:repo/images       — upload an image asset
 */

import type {
  ImageAsset,
  Page,
  PageSummary,
  RepoRef,
  Repository,
  RepositoryFile,
  SavePageResult,
  SessionKind,
} from '@cms/shared';
import {
  basename,
  CMS_PLACEHOLDER_IMAGE_SRC,
  MAX_IMAGE_BYTES,
  MAX_PAGE_BYTES,
  safeListingPath,
  safePagePath,
  safeAssetPath,
  sanitizeImageFileName,
  suffixedImageName,
} from '@cms/shared';
import { readSessionToken, json, jsonError, SECURITY_HEADERS } from '../core/http';
import { ClientStore, SessionManager, resolveEncryptionKey, resolveLiveClientRecord } from '../services/auth';
import type { SessionRecord } from '../services/auth';
import {
  GitHubClient,
  GitHubError,
  gitBlobSha,
  mapGitHubError,
  isValidOwnerRepo,
} from '../services/github';
import type { ErrorFallback } from '../services/github';
import { TreeTruncatedError } from '../services/github';
import type { RouteContext } from './index';
import { resolveDirect, listDirectRepositories } from './vercelDirect';
import type { DirectContext } from './vercelDirect';
import { mapDeployError } from '../services/deploy';

/** Splits a route path into encoded segments. */
function splitPath(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/** Decodes a URL-encoded path segment; malformed escapes degrade to the
 * original text (GitHub then answers a clean 404) instead of throwing. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Resolves the session behind a request: GitHub client, kind, repo lock, login. */
async function resolveSession(
  request: Request,
  ctx: RouteContext,
): Promise<{
  client: GitHubClient;
  kind: SessionKind;
  repoLock: RepoRef | null;
  login: string;
  clientId: string | null;
} | null> {
  const token = readSessionToken(request);
  if (!token) return null;
  const sessions = new SessionManager(ctx.env.SESSION_KV, await resolveEncryptionKey(ctx.env), {
    clientId: ctx.env.GITHUB_CLIENT_ID,
    clientSecret: ctx.env.GITHUB_CLIENT_SECRET,
  });
  const session: SessionRecord | null = await sessions.getSession(token);
  if (!session) return null;
  // Trust-boundary re-check (audit 2026-11-15; guard-hardened 2026-12-14,
  // D3): the access record can be revoked or deleted while the session
  // cookie is still live, and the sliding session is NOT invalidated by
  // either. One shared rule decides: clientId present, record alive, not
  // revoked by record or guard, not predating a password reset. A legacy
  // client session without a clientId is treated as signed out — fail
  // closed, never open.
  if ((session.kind ?? 'admin') === 'client') {
    const live = await resolveLiveClientRecord(
      ctx.env.SESSION_KV,
      await resolveEncryptionKey(ctx.env),
      session,
    );
    if (!live) return null;
  }
  return {
    client: new GitHubClient(session.githubToken),
    kind: session.kind ?? 'admin',
    repoLock: session.repoLock ?? null,
    login: session.user.login,
    clientId: session.clientId ?? null,
  };
}

/** The per-client review branch used by approval mode. */
function reviewBranchName(clientId: string): string {
  return `cms/${clientId}`;
}

/**
 * Loads the LIVE review-mode flag for a client session. The session's own
 * snapshot is stale by design (the admin can toggle at any time); the save
 * and read paths must route by what the record says now.
 * Returns null for admin sessions, clients without a stored access, and
 * accesses with review mode off.
 */
async function resolveReviewMode(
  ctx: RouteContext,
  clientId: string | null,
  kind: SessionKind,
): Promise<{ clientId: string; label: string } | null> {
  if (kind !== 'client' || !clientId) return null;
  const store = new ClientStore(ctx.env.SESSION_KV, await resolveEncryptionKey(ctx.env));
  const record = await store.get(clientId);
  if (!record || !record.requireApproval || record.revoked) return null;
  return { clientId: record.clientId, label: record.label };
}

/**
 * Prepares the review branch for an approval-mode write. Returns the branch
 * name and the already-open pull request (null when none).
 *
 * The returned PR is a pre-commit snapshot only: both the save route and
 * the upload route re-read it after their commit lands (audit 2026-12-14)
 * because an approval or rejection may have closed it mid-write — a stale
 * or dead PR must never be handed back as pending.
 *
 * Lifecycle: when no pull request is open for the branch, the branch is
 * deleted (when present) and re-created from the current default-branch HEAD —
 * commits from a rejected (closed) or already-merged pull request never
 * resurface in the next one, and routine staleness never accumulates.
 */
async function prepareReviewBranch(
  client: GitHubClient,
  owner: string,
  repo: string,
  clientId: string,
): Promise<{ branch: string; openPr: Awaited<ReturnType<GitHubClient['findOpenPullRequest']>> }> {
  const branch = reviewBranchName(clientId);
  const openPr = await client.findOpenPullRequest(owner, repo, branch);
  const head = await client.getBranchHead(owner, repo, branch);
  if (!openPr && head) {
    await client.deleteBranch(owner, repo, branch);
  }
  if (!openPr || !head) {
    const sha = await client.getCommitSha(owner, repo, 'HEAD');
    await client.createBranch(owner, repo, branch, sha);
  }
  return { branch, openPr };
}

/**
 * Missing-image guard for review-mode page saves (audit 2026-12-17, item 8).
 *
 * A rejected review deletes the branch and the next save rebuilds it from
 * production, so an image uploaded to the deleted branch exists nowhere —
 * yet the page can still be committed pointing at it. When the editor
 * declares the paths it uploaded this session (`uploadedPaths`), every entry
 * must be a blob on the (possibly rebuilt) branch BEFORE the page commits.
 *
 * Returns an error Response when the check fails, null when the save may
 * proceed. Absent/empty/non-array input means no check (the guard is
 * opt-in — it protects honest editors from the rejection race, it is not a
 * security boundary). Non-review saves never reach this helper.
 */
async function checkUploadedPathsOnBranch(
  client: GitHubClient,
  owner: string,
  repo: string,
  branch: string,
  uploadedPaths: unknown,
): Promise<Response | null> {
  if (!Array.isArray(uploadedPaths) || uploadedPaths.length === 0) return null;
  const paths: string[] = [];
  for (const entry of uploadedPaths) {
    const safe = typeof entry === 'string' ? safeAssetPath(entry) : null;
    // The base name must clear the same bar the upload route applies to
    // every image it commits.
    if (!safe || !sanitizeImageFileName(basename(safe))) {
      return jsonError('invalid_path', 'Invalid uploaded image path', 400);
    }
    paths.push(safe);
  }
  // One tree read, with the upload path's error narrowing: a truncated tree
  // propagates (repo-size error), a 404 tree (fresh branch) counts as empty.
  let tree: Awaited<ReturnType<GitHubClient['listTree']>> = [];
  try {
    tree = await client.listTree(owner, repo, branch);
  } catch (error) {
    if (error instanceof TreeTruncatedError) throw error;
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  const blobs = new Set(
    tree.filter((item) => item.type === 'blob').map((item) => item.path),
  );
  if (paths.some((path) => !blobs.has(path))) {
    return jsonError(
      'images_missing',
      'An image uploaded in this session is missing from the review branch',
      409,
    );
  }
  return null;
}

/**
 * Ensures exactly one open pull request exists for the review branch and
 * returns its URL. A concurrent create (422) falls back to the existing PR.
 * `known` short-circuits the lookup when the caller just fetched it.
 */
async function ensureReviewPullRequest(
  client: GitHubClient,
  owner: string,
  repo: string,
  clientId: string,
  label: string,
  known?: Awaited<ReturnType<GitHubClient['findOpenPullRequest']>>,
): Promise<string> {
  const branch = reviewBranchName(clientId);
  const existing = known ?? (await client.findOpenPullRequest(owner, repo, branch));
  if (existing) return existing.html_url;

  const repository = await client.getRepository(owner, repo);
  try {
    const created = await client.createPullRequest(
      owner,
      repo,
      branch,
      repository.defaultBranch,
      `CMS changes from ${label}`,
      'Changes saved through the CMS by a client access with review mode on. Merge to publish.',
    );
    return created.html_url;
  } catch (error) {
    if (error instanceof GitHubError && error.status === 422) {
      const raced = await client.findOpenPullRequest(owner, repo, branch);
      if (raced) return raced.html_url;
    }
    throw error;
  }
}

/**
 * The ref an approval-mode client's READS should see: their review branch
 * when it exists (so they see their own pending work), else null (default
 * branch — the branch is created on their first save).
 */
async function reviewReadRef(
  client: GitHubClient,
  review: { clientId: string; label: string } | null,
  owner: string,
  repo: string,
): Promise<string | null> {
  if (!review) return null;
  const branch = reviewBranchName(review.clientId);
  return (await client.getBranchHead(owner, repo, branch)) ? branch : null;
}

/**
 * Enforces the client session's repository lock. Returns a 403 response
 * when a locked session requests any repository other than its own,
 * otherwise null. GitHub logins and repo names are case-insensitive, so
 * both sides compare lowercased.
 */
function ensureRepo(repoLock: RepoRef | null, owner: string, repo: string): Response | null {
  if (
    repoLock &&
    (repoLock.owner.toLowerCase() !== owner.toLowerCase() ||
      repoLock.repo.toLowerCase() !== repo.toLowerCase())
  ) {
    return jsonError('forbidden', 'This account can only access its assigned repository', 403);
  }
  return null;
}

/** Builds the commit message for a page save. */
function pageCommitMessage(pagePath: string): string {
  return `CMS: Updated ${pagePath}`;
}

/** Builds the commit message for an image upload. */
function imageCommitMessage(imagePath: string): string {
  return `CMS: Uploaded ${imagePath}`;
}

/**
 * Plans and performs an image upload against one ref's tree (audit
 * 2026-12-14, D4): an upload NEVER overwrites a different image.
 *
 * Decision table for the requested `images/<name>` path in that tree:
 *  - absent → upload there (a create-PUT, no sha);
 *  - present with the SAME blob sha as the uploaded bytes → nothing to do:
 *    answer with the existing asset, no upload, no commit;
 *  - present with a DIFFERENT sha → a different photo lives there; upload
 *    to `images/<base>-<n>.<ext>` with the smallest n ≥ 2 absent in the
 *    tree.
 *
 * A 422 on the PUT means the chosen path appeared between the tree read
 * and the write (two same-named files in one save): retry with the next
 * free suffix, at most three attempts, then surface the error.
 *
 * Returns the uploaded asset plus `committed` (false for the identical
 * case, so review mode can skip refreshing the pull request).
 */
async function uploadImageToRef(
  client: GitHubClient,
  owner: string,
  repo: string,
  imagePath: string,
  fileName: string,
  bytes: Uint8Array,
  mimeType: string,
  ref: string | null,
): Promise<{ image: ImageAsset; committed: boolean }> {
  // Today's tree lookup and error narrowing: a truncated tree propagates
  // (repo-size error), and a missing tree (empty repository, first upload
  // on a fresh branch) is non-fatal — nothing can collide.
  let tree: Awaited<ReturnType<GitHubClient['listTree']>> = [];
  try {
    tree = await client.listTree(owner, repo, ref ?? 'HEAD');
  } catch (error) {
    if (error instanceof TreeTruncatedError) throw error;
    if (!(error instanceof GitHubError && error.status === 404)) throw error;
  }
  const taken = new Set(tree.filter((item) => item.type === 'blob').map((item) => item.path));
  const existing = taken.has(imagePath)
    ? tree.find((item) => item.type === 'blob' && item.path === imagePath)!
    : null;

  if (existing && existing.sha === (await gitBlobSha(bytes))) {
    return {
      image: {
        path: existing.path,
        name: fileName,
        size: existing.size ?? bytes.byteLength,
        mimeType,
        sha: existing.sha,
        updatedAt: null,
      },
      committed: false,
    };
  }

  // The suffix to try, or null for the plain requested path. On a collision
  // (422 race) each retry moves to the next free number.
  let suffix: number | null = null;
  if (existing) {
    let n = 2;
    while (taken.has(`images/${suffixedImageName(fileName, n)}`)) n += 1;
    suffix = n;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const target = suffix == null ? imagePath : `images/${suffixedImageName(fileName, suffix)}`;
    try {
      const image = await client.uploadImage(
        owner,
        repo,
        target,
        bytes,
        mimeType,
        imageCommitMessage(target),
        null,
        ref ?? undefined,
      );
      return { image, committed: true };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 422 && attempt < 2) {
        // Advance to the next suffix the tree snapshot does NOT list as
        // taken: a taken suffix is a guaranteed second 422 and wastes one
        // of the three attempts (consensus 2026-12-15).
        let next = (suffix ?? 1) + 1;
        while (taken.has(`images/${suffixedImageName(fileName, next)}`)) next += 1;
        suffix = next;
        continue;
      }
      throw error;
    }
  }
  throw new GitHubError(422, 'upload path collision');
}

/**
 * Server-side twin of the editor's template-state save guard (audit
 * 2026-11-15, closing the documented direct-API hole from the 2026-11-09
 * design doc). Detects the editor's placeholder image src (both attribute
 * quote styles) and the untouched "New <tag>" insert text. The editor
 * blocks these before the API is ever called, so a hit here means a direct
 * API save — the same committed-placeholder 404 the client guard prevents.
 *
 * Substring matching is intentionally conservative: the exact placeholder
 * strings the editor generates (`src="/__cms-placeholder__.png"`,
 * `<p>New p</p>`) are what a committed placeholder looks like serialized;
 * prose that merely mentions them is vanishingly rare in real pages.
 */
function findPlaceholderContent(content: string): 'placeholder_image' | 'placeholder_text' | null {
  const src = CMS_PLACEHOLDER_IMAGE_SRC;
  if (content.includes(`src="${src}"`) || content.includes(`src='${src}'`)) {
    return 'placeholder_image';
  }
  if (content.includes('>New h1<') || content.includes('>New h2<') || content.includes('>New p<')) {
    return 'placeholder_text';
  }
  return null;
}

/** Generic extension → MIME table for repository assets (preview proxy + image listings). */
const ASSET_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  txt: 'text/plain',
  xml: 'application/xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
};

/** Resolves the MIME type for a repository asset path via the generic table. */
function imageMimeType(imagePath: string): string {
  const extension = imagePath.split('.').pop()?.toLowerCase() ?? '';
  return ASSET_MIME[extension] ?? 'application/octet-stream';
}

/** Concurrency of the per-repository hasHtml checks in the listing. */
const HTML_CHECK_CONCURRENCY = 6;
/** Cap on hasHtml checks per listing — beyond it the flag stays unknown
 * (repos remain listed) so a very large account cannot turn one page
 * load into an unbounded request burst. */
const HTML_CHECK_LIMIT = 100;

/** Annotates the listing's repositories with `hasHtml` (see Repository).
 *
 * One recursive-tree request per GitHub repository (fixed HEAD ref) run
 * through a small concurrency pool. Virtual vercel/<project> repositories
 * are left unknown — their files live behind the direct store, not GitHub.
 * Any per-repo failure leaves that flag unknown too: only a checked
 * `false` (no HTML anywhere, or an empty repository) marks a repo as
 * HTML-less, so failures never silently hide a repository. */
async function annotateHasHtml(client: GitHubClient, repositories: Repository[]): Promise<void> {
  const targets = repositories
    .filter((repo) => repo.owner !== 'vercel')
    .slice(0, HTML_CHECK_LIMIT);
  let cursor = 0;
  async function checkNext(): Promise<void> {
    while (cursor < targets.length) {
      const repo = targets[cursor]!;
      cursor += 1;
      try {
        repo.hasHtml = await client.hasHtmlFiles(repo.owner, repo.name);
      } catch {
        repo.hasHtml = null;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(HTML_CHECK_CONCURRENCY, targets.length) }, () => checkNext()),
  );
}

/** Route handler for /api/repositories/*. */
export const repositoryRoutes = {
  async handle(path: string, request: Request, ctx: RouteContext): Promise<Response> {
    const resolved = await resolveSession(request, ctx);
    if (!resolved) {
      return jsonError('unauthorized', 'Not authenticated', 401);
    }
    const { client, kind, repoLock, login, clientId } = resolved;

    // Maps a GitHub failure for THIS session's kind: when a client session's
    // backing GitHub token dies, the client keeps its own CMS login and gets
    // a recoverable 403 instead of a session purge + silent bounce
    // (see mapGitHubError).
    const fail = (error: unknown, fallback: ErrorFallback): Response =>
      mapGitHubError(error, fallback, kind);

    // Virtual "vercel/<project>" repositories are served from the admin's
    // Vercel direct storage instead of GitHub. resolveDirect returns null
    // for GitHub owners (fall through) and a Response on direct failures.
    const direct = async (owner: string, repoName: string): Promise<DirectContext | Response | null> =>
      resolveDirect(ctx, login, owner, repoName, kind);

    // GET / — list repositories.
    if (path === '/' || path === '') {
      if (request.method !== 'GET') {
        return jsonError('method_not_allowed', 'Repository listing supports GET only', 405);
      }
      try {
        // Locked client sessions see exactly their assigned repository.
        let repositories: Repository[];
        if (repoLock) {
          repositories = [await client.getRepository(repoLock.owner, repoLock.repo)];
        } else {
          repositories = await client.listRepositories();
          // Admin sessions also see their Vercel-direct projects under the
          // virtual "vercel" owner, so those sites are editable end to end.
          try {
            repositories.push(...(await listDirectRepositories(ctx, login)));
          } catch {
            // Direct projects are additive; a Vercel outage must not hide
            // the GitHub repositories.
          }
        }
        await annotateHasHtml(client, repositories);
        return json(repositories);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to list repositories', status: 502 });
      }
    }

    const segments = splitPath(path);

    // Owner/repo charset guard: decoded segments are interpolated into
    // upstream GitHub API URLs; anything outside [A-Za-z0-9_.-] could
    // reshape the upstream request. The virtual "vercel" owner names a
    // Vercel project (arbitrary charset) and is resolved by the direct
    // store, so it is exempt.
    if (segments.length >= 2) {
      const [ownerSeg, repoSeg] = segments;
      const ownerName = decodeSegment(ownerSeg!);
      const repoName = decodeSegment(repoSeg!);
      if (ownerName !== 'vercel' && !isValidOwnerRepo(ownerName, repoName)) {
        return jsonError('invalid_input', 'Invalid repository reference', 400);
      }
    }

    // GET /:owner/:repo — repository metadata.
    if (segments.length === 2 && request.method === 'GET') {
      const [owner, repo] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      // Virtual Vercel-direct repository: metadata comes from the project.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) return json(resolved.repository);
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        const repository = await client.getRepository(decodeSegment(owner), decodeSegment(repo));
        return json(repository);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to load repository', status: 502 });
      }
    }

    // GET /:owner/:repo/contents[/:path] — list contents at a path (root when omitted).
    if (segments.length >= 3 && segments[2] === 'contents') {
      if (request.method !== 'GET') {
        return jsonError('method_not_allowed', 'Contents listing supports GET only', 405);
      }
      const [owner, repo] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      // The listing path comes from the URL and reaches the GitHub API
      // URL: validate the DECODED remainder (including empty segments the
      // router's segment filter would otherwise swallow — a trailing slash,
      // `a//b`) so no dot-segment can escape the repository
      // (audit 2026-12-14, B1). The raw tail is rebuilt from the route path
      // itself: splitPath filters empties, which would hide them here.
      const contentPath = path
        .split('/')
        .slice(4)
        .map(decodeSegment)
        .join('/');
      if (contentPath !== '') {
        const safeContentPath = safeListingPath(contentPath);
        if (!safeContentPath) {
          return jsonError('invalid_path', 'Path not found', 404);
        }
      }
      // Virtual Vercel-direct repository: contents come from the deployment.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const files = await resolved.store.listContents(contentPath);
          return json(files);
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        // Approval-mode clients browse their review branch so pending work
        // is visible to them; everyone else sees the default branch.
        const review = await resolveReviewMode(ctx, clientId, kind);
        const ref = await reviewReadRef(client, review, decodeSegment(owner), decodeSegment(repo));
        const files: RepositoryFile[] = await client.listContents(
          decodeSegment(owner),
          decodeSegment(repo),
          contentPath,
          ref ?? undefined,
        );
        return json(files);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to list contents', status: 502 });
      }
    }

    // GET /:owner/:repo/raw/:path — proxy a repository file for the editor preview.
    if (segments.length >= 4 && segments[2] === 'raw' && request.method === 'GET') {
      const [owner, repo, , ...pathSegments] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      const assetPath = safeAssetPath(pathSegments.map(decodeSegment).join('/'));
      if (!assetPath) {
        return jsonError('invalid_path', 'Asset not found', 404);
      }
      // Virtual Vercel-direct repository: asset bytes come from the deployment.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const bytes = await resolved.store.readRawFile(assetPath);
          if (!bytes) return jsonError('not_found', 'Asset not found', 404);
          const extension = assetPath.split('.').pop()?.toLowerCase() ?? '';
          return new Response(bytes, {
            headers: {
              ...SECURITY_HEADERS,
              'Content-Type': ASSET_MIME[extension] ?? 'application/octet-stream',
              'Cache-Control': 'private, max-age=300',
            },
          });
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        // Approval-mode clients preview assets from their review branch
        // (newly uploaded images), falling back to the default branch.
        const review = await resolveReviewMode(ctx, clientId, kind);
        const ref = await reviewReadRef(client, review, decodeSegment(owner), decodeSegment(repo));
        let bytes: Uint8Array;
        try {
          bytes = await client.readRawFile(
            decodeSegment(owner),
            decodeSegment(repo),
            assetPath,
            ref ?? undefined,
          );
        } catch (refError) {
          if (ref && refError instanceof GitHubError && refError.status === 404) {
            bytes = await client.readRawFile(decodeSegment(owner), decodeSegment(repo), assetPath);
          } else {
            throw refError;
          }
        }
        const extension = assetPath.split('.').pop()?.toLowerCase() ?? '';
        return new Response(bytes, {
          headers: {
            ...SECURITY_HEADERS,
            'Content-Type': ASSET_MIME[extension] ?? 'application/octet-stream',
            'Cache-Control': 'private, max-age=300',
          },
        });
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to load the asset', status: 502 });
      }
    }

    // GET /:owner/:repo/pages — discover HTML files in the repository.
    if (segments.length === 3 && segments[2] === 'pages' && request.method === 'GET') {
      const [owner, repo] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      // Virtual Vercel-direct repository: pages come from the deployment.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const pages = await resolved.store.listPages();
          return json(pages);
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        // The fixed ref "HEAD" resolves to the repository's default branch,
        // so the tree can be listed without a prior metadata request.
        // Approval-mode clients see their review branch instead.
        const review = await resolveReviewMode(ctx, clientId, kind);
        const ref = await reviewReadRef(client, review, decodeSegment(owner), decodeSegment(repo));
        const tree = await client.listTree(
          decodeSegment(owner),
          decodeSegment(repo),
          ref ?? 'HEAD',
        );

        // Filter the git tree for HTML files. The tree payload already
        // carries each blob's size and sha, so page summaries need no
        // additional GitHub requests; anything richer (title, editable
        // count) would mean one request per page (the request burst that
        // caused 429s).
        const pages: PageSummary[] = tree
          .filter((item) => item.type === 'blob' && /\.html?$/i.test(item.path))
          .map((item) => ({ path: item.path }));

        return json(pages);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to discover HTML files', status: 502 });
      }
    }

    // GET /:owner/:repo/pages/:path — read a single HTML file.
    if (segments.length >= 4 && segments[2] === 'pages' && request.method === 'GET') {
      const [owner, repo, , ...pathSegments] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      const pagePath = pathSegments.map(decodeSegment).join('/');
      const safePath = safePagePath(pagePath);
      if (!safePath) {
        return jsonError('invalid_path', 'Page not found', 404);
      }
      // Virtual Vercel-direct repository: the page is read from the latest
      // deployment. Direct deployments are immutable, so concurrency is
      // last-write-wins rather than sha-checked.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const file = await resolved.store.readFile(safePath);
          if (!file) return jsonError('not_found', 'Page not found', 404);
          const page: Page = {
            path: file.path,
            content: file.content,
            sha: null,
            updatedAt: null,
          };
          return json(page);
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        // Approval-mode clients read their pending version from the review
        // branch; the sha it returns then guards their next save correctly.
        // Pages that exist only on the production branch (added while a
        // change is pending) fall back to it.
        const review = await resolveReviewMode(ctx, clientId, kind);
        const ref = await reviewReadRef(client, review, decodeSegment(owner), decodeSegment(repo));
        let file: Awaited<ReturnType<GitHubClient['readFile']>>;
        try {
          file = await client.readFile(
            decodeSegment(owner),
            decodeSegment(repo),
            safePath,
            ref ?? undefined,
          );
        } catch (refError) {
          if (ref && refError instanceof GitHubError && refError.status === 404) {
            file = await client.readFile(decodeSegment(owner), decodeSegment(repo), safePath);
          } else {
            throw refError;
          }
        }
        const page: Page = {
          path: file.path,
          content: file.content,
          sha: file.sha,
          updatedAt: null,
        };
        return json(page);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to load the page', status: 502 });
      }
    }

    // PUT /:owner/:repo/pages/:path — save (commit) an HTML file.
    if (segments.length >= 4 && segments[2] === 'pages' && request.method === 'PUT') {
      const [owner, repo, , ...pathSegments] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      const pagePath = pathSegments.map(decodeSegment).join('/');
      const safePath = safePagePath(pagePath);
      if (!safePath) {
        return jsonError(
          'invalid_path',
          'Page path must be a .html file with no traversal or hidden segments',
          400,
        );
      }

      // Mirror the upload routes' pre-read gate: reject a declared body far
      // larger than any page could need before buffering it into memory.
      // The small envelope slack matches the image route so a page at the
      // exact limit is judged by the authoritative byte gate below, not by
      // its JSON wrapper.
      const declaredLength = Number.parseInt(request.headers.get('Content-Length') ?? '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PAGE_BYTES + 1024 * 1024) {
        return jsonError('invalid_content', 'Page content is too large', 413);
      }

      const body = (await request.json().catch(() => null)) as {
        content?: unknown;
        sha?: unknown;
        uploadedPaths?: unknown;
      } | null;
      const content = typeof body?.content === 'string' ? body.content : null;
      const sha = typeof body?.sha === 'string' ? body.sha : null;

      if (content == null) {
        return jsonError('invalid_content', 'Page content is required', 400);
      }
      // Byte-accurate gate (string length undercounts multi-byte characters).
      if (new TextEncoder().encode(content).byteLength > MAX_PAGE_BYTES) {
        return jsonError('invalid_content', 'Page content is too large', 413);
      }

      // Placeholder guard (server-side twin of the editor's save guard):
      // reject content still carrying the template placeholder image src or
      // the untouched "New <tag>" insert text.
      const placeholder = findPlaceholderContent(content);
      if (placeholder) {
        return jsonError(placeholder, 'Page still contains template placeholder content', 422);
      }

      // Virtual Vercel-direct repository: saving uploads the changed file
      // and re-deploys with a full manifest (a new immutable deployment).
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const { deploymentId } = await resolved.store.saveFile(
            safePath,
            content,
            pageCommitMessage(safePath),
          );
          const payload: SavePageResult = {
            success: true,
            sha: deploymentId,
            error: null,
          };
          return json(payload);
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'vercel_error',
          message: 'Failed to save the page to Vercel',
          status: 502,
        });
      }
      // Review mode: the client's save lands on their review branch and a
      // pull request — the production branch is untouched until the admin
      // merges (POST /api/review/.../merge).
      const review = await resolveReviewMode(ctx, clientId, kind);
      if (review) {
        try {
          const { branch, openPr } = await prepareReviewBranch(
            client,
            decodeSegment(owner),
            decodeSegment(repo),
            review.clientId,
          );
          // Audit 2026-12-17, item 8: verify the session's uploaded images
          // still exist on the (possibly rebuilt) branch before committing.
          const missingImages = await checkUploadedPathsOnBranch(
            client,
            decodeSegment(owner),
            decodeSegment(repo),
            branch,
            body?.uploadedPaths,
          );
          if (missingImages) return missingImages;
          const result = await client.writeFile(
            decodeSegment(owner),
            decodeSegment(repo),
            safePath,
            content,
            sha,
            pageCommitMessage(safePath),
            branch,
          );
          // Audit 2026-12-14: the PR read before the commit may have been
          // merged or rejected while the commit was in flight. Re-read it
          // once the commit has landed: a dead PR must never be handed back
          // as pending. When it is gone, the save is rejected with
          // review_closed — the editor stays dirty and the next save opens
          // a fresh review (prepareReviewBranch re-anchors from the
          // production HEAD). A save that never had an open PR (the first
          // one) proceeds as before.
          const stillOpen = await client.findOpenPullRequest(
            decodeSegment(owner),
            decodeSegment(repo),
            branch,
          );
          if (openPr && !stillOpen) {
            return jsonError(
              'review_closed',
              'This change was already reviewed while you were saving. Save again to submit it anew.',
              409,
            );
          }
          const prUrl = await ensureReviewPullRequest(
            client,
            decodeSegment(owner),
            decodeSegment(repo),
            review.clientId,
            review.label,
            stillOpen,
          );
          const payload: SavePageResult = {
            success: true,
            sha: result.sha,
            error: null,
            pendingApproval: true,
            prUrl,
          };
          return json(payload);
        } catch (error) {
          return fail(error, {
            code: 'github_error',
            message: 'Failed to save the page for review',
            status: 502,
          });
        }
      }

      try {
        const result = await client.writeFile(
          decodeSegment(owner),
          decodeSegment(repo),
          safePath,
          content,
          sha,
          pageCommitMessage(safePath),
        );

        const payload: SavePageResult = {
          success: true,
          sha: result.sha,
          error: null,
        };
        return json(payload);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to save the page', status: 502 });
      }
    }

    // GET /:owner/:repo/images — list image assets in the repository.
    if (segments.length === 3 && segments[2] === 'images' && request.method === 'GET') {
      const [owner, repo] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      // Virtual Vercel-direct repository: images come from the deployment.
      try {
        const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
        if (resolved instanceof Response) return resolved;
        if (resolved) {
          const assets = await resolved.store.listImages();
          const images: ImageAsset[] = assets.map((asset) => ({
            path: asset.path,
            name: asset.path.split('/').pop() ?? asset.path,
            size: asset.size,
            mimeType: imageMimeType(asset.path),
            sha: null,
            updatedAt: null,
          }));
          return json(images);
        }
      } catch (error) {
        return mapDeployError(error, {
          code: 'deploy_error',
          message: 'Hosting platform request failed',
          status: 502,
        });
      }
      try {
        // "HEAD" resolves to the default branch — no metadata request needed.
        // Approval-mode clients see their review branch (pending uploads).
        const review = await resolveReviewMode(ctx, clientId, kind);
        const ref = await reviewReadRef(client, review, decodeSegment(owner), decodeSegment(repo));
        const tree = await client.listTree(
          decodeSegment(owner),
          decodeSegment(repo),
          ref ?? 'HEAD',
        );

        // Filter the git tree for common image file extensions. The tree
        // payload already includes each blob's real size and sha, so use
        // them instead of the previous hardcoded placeholders.
        const images: ImageAsset[] = tree
          .filter((item) => item.type === 'blob' && /\.(png|jpe?g|gif|svg|webp|avif|ico)$/i.test(item.path))
          .map((item) => ({
            path: item.path,
            name: item.path.split('/').pop() ?? item.path,
            size: item.size ?? 0,
            mimeType: imageMimeType(item.path),
            sha: item.sha,
            updatedAt: null,
          }));

        return json(images);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to list images', status: 502 });
      }
    }

    // POST /:owner/:repo/images — upload an image asset.
    if (segments.length === 3 && segments[2] === 'images' && request.method === 'POST') {
      const [owner, repo] = segments;
      const locked = ensureRepo(repoLock, decodeSegment(owner), decodeSegment(repo));
      if (locked) return locked;
      // Reject oversized uploads before buffering the multipart body into
      // isolate memory. The declared Content-Length may be absent (chunked)
      // — the post-read byteLength check below remains authoritative.
      const declaredLength = Number.parseInt(
        request.headers.get('Content-Length') ?? '',
        10,
      );
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > MAX_IMAGE_BYTES + 1024 * 1024
      ) {
        return jsonError('file_too_large', `Image must be ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB or smaller`, 413);
      }
      try {
        const formData = await request.formData();
        const entry = formData.get('file');
        // The Worker type environment does not expose a global File
        // type, so we use a structural guard: a file is a non-string
        // entry that exposes arrayBuffer().
        if (typeof entry === 'string' || !entry) {
          return jsonError('invalid_file', 'A file is required', 400);
        }
        const file = entry as unknown as {
          arrayBuffer: () => Promise<ArrayBuffer>;
          type: string;
          name: string;
          size?: number;
        };
        if (typeof file.arrayBuffer !== 'function') {
          return jsonError('invalid_file', 'A file is required', 400);
        }
        // Reject oversized uploads on the declared size BEFORE buffering the
        // body into isolate memory. The post-read byteLength check below
        // remains authoritative (a declared size can lie).
        if (typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
          return jsonError('file_too_large', `Image must be ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB or smaller`, 413);
        }

        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          return jsonError('file_too_large', `Image must be ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB or smaller`, 413);
        }
        const safeName = sanitizeImageFileName(file.name);
        if (!safeName) {
          return jsonError(
            'invalid_file',
            'Image must be a png, jpg, jpeg, gif, webp, or avif file',
            400,
          );
        }
        const declaredType = file.type || '';
        if (declaredType && !declaredType.startsWith('image/')) {
          return jsonError('invalid_file', 'File must be an image', 400);
        }
        const mimeType = declaredType || 'application/octet-stream';
        const imagePath = `images/${safeName}`;

        // Virtual Vercel-direct repository: upload the bytes and re-deploy
        // with a full manifest (the image path joins the site's files).
        try {
          const resolved = await direct(decodeSegment(owner), decodeSegment(repo));
          if (resolved instanceof Response) return resolved;
          if (resolved) {
            const { deploymentId, path: writtenPath } = await resolved.store.uploadImage(
              imagePath,
              bytes,
              imageCommitMessage(imagePath),
            );
            const image: ImageAsset = {
              path: writtenPath,
              name: basename(writtenPath),
              size: bytes.byteLength,
              mimeType,
              sha: deploymentId,
              updatedAt: null,
            };
            return json({ success: true, image, error: null }, 201);
          }
        } catch (error) {
          return mapDeployError(error, {
            code: 'deploy_error',
            message: 'Hosting platform request failed',
            status: 502,
          });
        }

        // Review mode: the image lands on the client's review branch (part
        // of the same pending change as their page edits) and the pull
        // request is refreshed. The production branch stays untouched.
        const review = await resolveReviewMode(ctx, clientId, kind);
        if (review) {
          try {
            const { branch, openPr } = await prepareReviewBranch(
              client,
              decodeSegment(owner),
              decodeSegment(repo),
              review.clientId,
            );
            const { image, committed } = await uploadImageToRef(
              client,
              decodeSegment(owner),
              decodeSegment(repo),
              imagePath,
              safeName,
              bytes,
              mimeType,
              branch,
            );
            // Audit 2026-12-14: the PR read before the upload may have been
            // merged or rejected while the blob was in flight — the same
            // race the save route closes. Re-read once the commit landed:
            // a dead PR must never be handed back as pending. An
            // identical-content upload (no commit) keeps the old PR's URL
            // — nothing new raced. A first upload (no open PR before)
            // proceeds to PR creation as before.
            let prUrl: string | null;
            if (committed) {
              const stillOpen = await client.findOpenPullRequest(
                decodeSegment(owner),
                decodeSegment(repo),
                branch,
              );
              if (openPr && !stillOpen) {
                return jsonError(
                  'review_closed',
                  'This change was already reviewed while you were saving. Save again to submit it anew.',
                  409,
                );
              }
              prUrl = await ensureReviewPullRequest(
                client,
                decodeSegment(owner),
                decodeSegment(repo),
                review.clientId,
                review.label,
                stillOpen,
              );
            } else {
              prUrl = openPr?.html_url ?? null;
            }
            return json(
              { success: true, image, error: null, pendingApproval: true, prUrl },
              201,
            );
          } catch (error) {
            return fail(error, {
              code: 'github_error',
              message: 'Failed to upload the image for review',
              status: 502,
            });
          }
        }

        // Default branch: the same never-overwrite planning against the
        // HEAD tree (see uploadImageToRef for the decision table).
        const { image } = await uploadImageToRef(
          client,
          decodeSegment(owner),
          decodeSegment(repo),
          imagePath,
          safeName,
          bytes,
          mimeType,
          null,
        );

        return json({ success: true, image, error: null }, 201);
      } catch (error) {
        return fail(error, { code: 'github_error', message: 'Failed to upload the image', status: 502 });
      }
    }

    return jsonError('not_found', 'Repository route not found', 404);
  },
};
