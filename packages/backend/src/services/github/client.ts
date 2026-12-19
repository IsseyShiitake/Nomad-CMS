/**
 * GitHub API client.
 *
 * Server-side wrapper around the GitHub REST API. The Worker is
 * the only component that holds GitHub tokens; this client is
 * instantiated per-request with the user's stored token.
 *
 * SECURITY: tokens are passed in the Authorization header and
 * never logged or returned to the frontend.
 */

import { encodePath, MAX_PAGE_BYTES, safeListingPath } from '@cms/shared';
import type {
  ImageAsset,
  Repository,
  RepositoryFile,
  UserProfile,
} from '@cms/shared';
import { base64ToBytes, bytesToBase64 } from '../../core/encoding';

/**
 * Thrown when a repository path is unsafe (traversal, empty segments,
 * absolute, control characters) — rejected BEFORE any `fetch`
 * (audit 2026-12-14, B1). No caller can smuggle a path out of the
 * repository through any client method; the routes map this to
 * 400 invalid_path.
 */
export class UnsafePathError extends Error {
  constructor() {
    super('Unsafe repository path');
    this.name = 'UnsafePathError';
  }
}

/** Rejects an unsafe repository path before it can reach a URL. The empty
 * path is the repository root — a legitimate listing target. */
function assertSafePath(path: string): void {
  if (path !== '' && safeListingPath(path) === null) {
    throw new UnsafePathError();
  }
}

/**
 * Computes the git blob sha of raw bytes: SHA-1 over
 * `blob <byteLength>\0` + bytes (WebCrypto). The GitHub tree carries blob
 * shas, so comparing the upload's blob sha with the tree item's sha tells
 * identical content from a DIFFERENT image stored under the same name —
 * an upload must never overwrite the latter (audit 2026-12-14, D4).
 */
export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const payload = new Uint8Array(header.length + bytes.byteLength);
  payload.set(header);
  payload.set(bytes, header.length);
  const digest = await crypto.subtle.digest('SHA-1', payload);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** GitHub user object from the API. */
interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
}

/** GitHub repository object from the API. */
interface GitHubRepo {
  id: number;
  name: string;
  owner: { login: string; avatar_url: string | null };
  full_name: string;
  default_branch: string;
  description: string | null;
  private: boolean;
  homepage?: string | null;
  html_url: string;
  updated_at: string;
}

/** GitHub contents entry from the API. */
interface GitHubContentEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number;
  sha: string;
}

/** GitHub file object from the contents API. */
interface GitHubFile {
  name: string;
  path: string;
  sha: string;
  size: number;
  encoding: string;
  content: string;
  type: 'file';
}

/** Git tree item from the trees API. */
interface GitHubTreeItem {
  path: string;
  type: 'blob' | 'tree';
  sha: string;
  size?: number;
}

/** Git tree response. */
interface GitHubTree {
  tree: GitHubTreeItem[];
  truncated: boolean;
}

/** Response from the contents write API. */
interface GitHubWriteResponse {
  content: {
    name: string;
    path: string;
    sha: string;
    size: number;
  };
}

/** Pull request shape (only the fields the review workflow uses). */
export interface GitHubPullRequest {
  number: number;
  title: string;
  html_url: string;
  /** 'open' | 'closed' — the review routes validate a PR is still open. */
  state: string;
  /** `sha` is the head commit — the version an approval is pinned to. */
  head: { ref: string; sha?: string };
  base: { ref: string };
  updated_at: string | null;
}

/** Upper bound on upstream API latency before the request is aborted. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Valid characters for a GitHub owner or repository name segment. */
const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+$/;

/** True when owner/repo are safe to interpolate into GitHub API URLs. */
export function isValidOwnerRepo(owner: string, repo: string): boolean {
  return OWNER_REPO_RE.test(owner) && OWNER_REPO_RE.test(repo);
}

/** A decoded file read from a repository. */
export interface ReadFileResult {
  path: string;
  content: string;
  sha: string | null;
}

/**
 * Thrown when a write fails because the file changed on the remote
 * since it was read (GitHub returns HTTP 409). The caller should
 * surface this to the user as a merge conflict.
 */
export class MergeConflictError extends Error {
  constructor(message = 'The file was modified on the remote.') {
    super(message);
    this.name = 'MergeConflictError';
  }
}

/** A GitHub REST API error carrying the upstream HTTP status. */
export class GitHubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GitHubError';
  }
}

/** GitHub rate limit (HTTP 429, or 403 with X-RateLimit-Remaining: 0). */
export class RateLimitError extends GitHubError {
  readonly retryAfter: number | null;
  constructor(retryAfter: number | null) {
    super(429, 'GitHub rate limit exceeded');
    this.name = 'RateLimitError';
    this.retryAfter = retryAfter;
  }
}

/** Thrown when the recursive git tree is truncated (the repo is too large to enumerate fully). */
export class TreeTruncatedError extends Error {
  constructor(message = 'Repository tree is truncated; some files are omitted.') {
    super(message);
    this.name = 'TreeTruncatedError';
  }
}

/** Thrown when the git repository has no commits yet: GitHub answers 409
 * "Git Repository is empty" for every contents/tree call. Distinct from a
 * sha-mismatch 409 so the UI can guide the operator (audit 2026-12-14, B3). */
export class RepositoryEmptyError extends Error {
  constructor(message = 'The repository is empty — add an index.html on GitHub first.') {
    super(message);
    this.name = 'RepositoryEmptyError';
  }
}

/** GitHub API client bound to a single user token. */
export class GitHubClient {
  private static readonly API_BASE = 'https://api.github.com';

  /** User-Agent sent with every GitHub API request.
   *
   * GitHub rejects requests that omit a User-Agent header (HTTP 403
   * "Request forbidden by administrative rules"). A stable, unique
   * app identifier is the recommended value — not a browser string. */
  private static readonly USER_AGENT = 'static-site-cms';

  constructor(private readonly token: string) {}

  /** Performs a JSON request against the GitHub API. */
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${GitHubClient.API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': GitHubClient.USER_AGENT,
        ...(init.headers ?? {}),
      },
      // Bounded latency: a hung upstream surfaces as an error instead of
      // pinning the request (and the frontend's own 30s abort) forever.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      // A 409 from the contents API is either a sha mismatch (merge
      // conflict) or an EMPTY repository — GitHub answers every contents
      // call on a commitless repo with 409 "Git Repository is empty".
      // The two need different guidance, so the body decides (B3).
      if (response.status === 409) {
        const detail = await response.text().catch(() => '');
        if (/empty/i.test(detail)) {
          throw new RepositoryEmptyError();
        }
        throw new MergeConflictError();
      }
      // GitHub signals rate limiting with HTTP 429, or 403 plus
      // X-RateLimit-Remaining: 0 (primary limit) / a Retry-After header
      // (secondary limit). Surface these distinctly so the route can
      // return 429 with Retry-After instead of a generic 502.
      if (response.status === 429 || response.headers.get('X-RateLimit-Remaining') === '0') {
        const retryHeader = response.headers.get('Retry-After');
        const parsed = retryHeader ? Number.parseInt(retryHeader, 10) : NaN;
        throw new RateLimitError(Number.isFinite(parsed) ? parsed : null);
      }
      const body = await response.text();
      throw new GitHubError(response.status, `GitHub API ${response.status}: ${body.slice(0, 300)}`);
    }
    // 204 No Content (e.g. ref deletion) has no body to parse.
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }

  /** Fetches the authenticated user's public profile. */
  async getUser(): Promise<UserProfile> {
    const user: GitHubUser = await this.request('/user');
    return {
      id: user.id,
      login: user.login,
      name: user.name,
      avatarUrl: user.avatar_url,
    };
  }

  /** Lists repositories the user can access.
   *
   * Pages through the full listing (a single per_page=100 call silently
   * truncates at 100 repos); a short page ends the loop. The 20-page bound
   * guards against a misbehaving endpoint, matching the platform clients. */
  async listRepositories(perPage = 100): Promise<Repository[]> {
    const out: GitHubRepo[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = await this.request<GitHubRepo[]>(
        `/user/repos?per_page=${perPage}&page=${page}&sort=updated&affiliation=owner,collaborator`,
      );
      out.push(...batch);
      if (batch.length < perPage) break;
    }
    return out.map((repo) => this.mapRepository(repo));
  }

  /** Fetches a single repository's metadata. */
  async getRepository(owner: string, repo: string): Promise<Repository> {
    const data: GitHubRepo = await this.request(`/repos/${owner}/${repo}`);
    return this.mapRepository(data);
  }

  /** Recursively lists every file in a repository's default branch. */
  async listTree(owner: string, repo: string, branch: string): Promise<GitHubTreeItem[]> {
    const data: GitHubTree = await this.request(
      `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    if (data.truncated) {
      throw new TreeTruncatedError();
    }
    return data.tree;
  }

  /** Whether the repository's default branch contains any HTML file.
   *
   * One recursive-tree request against the fixed HEAD ref. A truncated
   * tree that already shows an HTML blob is a definite yes; truncated
   * with no hit is inconclusive, so it still reports yes (a repo is
   * never hidden on a technicality). GitHub answers HTTP 409 for an
   * empty repository — request() shapes that as MergeConflictError (sha
   * conflicts) or RepositoryEmptyError (a commitless repo) — either is a
   * definite no. */
  async hasHtmlFiles(owner: string, repo: string): Promise<boolean> {
    let data: GitHubTree;
    try {
      data = await this.request<GitHubTree>(
        `/repos/${owner}/${repo}/git/trees/HEAD?recursive=1`,
      );
    } catch (error) {
      if (error instanceof MergeConflictError || error instanceof RepositoryEmptyError) {
        return false;
      }
      throw error;
    }
    const hasHtml = data.tree.some(
      (item) => item.type === 'blob' && /\.html?$/i.test(item.path),
    );
    return hasHtml || data.truncated;
  }

  /** Lists files and directories at a repository path (optionally at a ref). */
  async listContents(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ): Promise<RepositoryFile[]> {
    assertSafePath(path);
    const encodedPath = path ? `/${encodePath(path)}` : '';
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const data: GitHubContentEntry[] = await this.request(
      `/repos/${owner}/${repo}/contents${encodedPath}${refQuery}`,
    );
    return data.map((entry) => ({
      path: entry.path,
      name: entry.name,
      type: entry.type,
      size: entry.size,
      sha: entry.sha,
    }));
  }

  /** Reads a file's raw decoded content from a repository (optionally at a ref). */
  async readFile(owner: string, repo: string, path: string, ref?: string): Promise<ReadFileResult> {
    assertSafePath(path);
    const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const data: GitHubFile = await this.request(
      `/repos/${owner}/${repo}/contents/${encodePath(path)}${refQuery}`,
    );

    // GitHub's contents API returns HTTP 200 with an EMPTY content string
    // for files between 1 MB and 100 MB (only the raw media type carries
    // the bytes). Serving that empty string would make the editor load the
    // page as blank — and a save would commit the blank over the real
    // file. Fall back to the raw host in that case.
    if (data.size > 0 && !data.content) {
      // The fallback must resolve the SAME ref the contents call used. In
      // review mode that is the client's cms/<clientId> branch: fetching
      // HEAD here would pair production content with the review-branch sha,
      // and the next save would overwrite pending review work (audit
      // 2026-11-15, must-fix). readRawFile below shows the same pattern.
      const response = await fetch(
        `https://raw.githubusercontent.com/${owner}/${repo}/${ref ? encodeURIComponent(ref) : 'HEAD'}/${encodePath(path)}`,
        {
          headers: {
            Authorization: `Bearer ${this.token}`,
            'User-Agent': GitHubClient.USER_AGENT,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new GitHubError(response.status, `raw fetch ${response.status}`);
      }
      // Cap the raw read at the save gate: a page larger than MAX_PAGE_BYTES
      // can never be committed by the CMS (the save route rejects it), so
      // buffering it is pure memory pressure. The declared Content-Length can
      // lie, so the post-read byteLength check stays authoritative.
      const declaredLength = Number.parseInt(response.headers.get('Content-Length') ?? '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_PAGE_BYTES) {
        throw new GitHubError(413, `raw fetch body too large (declared ${declaredLength})`);
      }
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > MAX_PAGE_BYTES) {
        throw new GitHubError(413, `raw fetch body too large (${buffer.byteLength})`);
      }
      const content = new TextDecoder().decode(buffer);
      return { path: data.path, content, sha: data.sha };
    }

    const content = this.decodeBase64(data.content);
    return { path: data.path, content, sha: data.sha };
  }

  /**
   * Reads a repository file as raw bytes (default branch, or a given ref).
   *
   * Unlike `readFile` this returns binary content untouched (no base64
   * round-trip, no UTF-8 decode), so it serves images, fonts, and any
   * other asset the editor preview needs. Token auth makes it work for
   * private repositories too. The fixed ref "HEAD" resolves to the
   * repository's default branch without a prior metadata request.
   */
  async readRawFile(owner: string, repo: string, path: string, ref?: string): Promise<Uint8Array> {
    assertSafePath(path);
    const response = await fetch(
      `https://raw.githubusercontent.com/${owner}/${repo}/${ref ? encodeURIComponent(ref) : 'HEAD'}/${encodePath(path)}`,
      {
        headers: {
          Authorization: `Bearer ${this.token}`,
          'User-Agent': GitHubClient.USER_AGENT,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new GitHubError(response.status, `raw fetch ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  /**
   * Writes (creates or updates) a text file in a repository.
   *
   * Uses the GitHub contents API. When `sha` is provided the write
   * is optimistic: GitHub rejects it with a 409 (surfaced as a
   * MergeConflictError) if the remote file has changed. An optional
   * `branch` targets a non-default branch (the review workflow writes to
   * `cms/<clientId>` branches this way).
   */
  async writeFile(
    owner: string,
    repo: string,
    path: string,
    content: string,
    sha: string | null,
    message: string,
    branch?: string,
  ): Promise<{ path: string; sha: string }> {
    assertSafePath(path);
    const body: Record<string, string> = {
      message,
      content: this.encodeBase64(content),
    };
    if (sha) {
      body.sha = sha;
    }
    if (branch) {
      body.branch = branch;
    }

    const data: GitHubWriteResponse = await this.request(
      `/repos/${owner}/${repo}/contents/${encodePath(path)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );

    return { path: data.content.path, sha: data.content.sha };
  }

  /**
   * Uploads a binary image to a repository.
   *
   * The image bytes are base64-encoded and committed via the
   * contents API. When `existingSha` carries the current blob's sha
   * (the images listing provides it) the upload REPLACES the file; without
   * it GitHub answers 422 once the path exists. A stale sha surfaces as a
   * 409 merge conflict, same as page saves.
   */
  async uploadImage(
    owner: string,
    repo: string,
    path: string,
    bytes: Uint8Array,
    mimeType: string,
    message: string,
    existingSha: string | null = null,
    branch?: string,
  ): Promise<ImageAsset> {
    assertSafePath(path);
    const body: Record<string, string> = {
      message,
      content: this.encodeBase64Bytes(bytes),
    };
    if (existingSha) {
      body.sha = existingSha;
    }
    if (branch) {
      body.branch = branch;
    }

    const data: GitHubWriteResponse = await this.request(
      `/repos/${owner}/${repo}/contents/${encodePath(path)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );

    return {
      path: data.content.path,
      name: data.content.name,
      size: data.content.size,
      mimeType,
      sha: data.content.sha,
      updatedAt: null,
    };
  }
  /**
   * Review-workflow branch and pull-request helpers.
   *
   * These power the approval mode: client saves land on a `cms/<clientId>`
   * branch and surface through one open pull request to the default branch.
   */

  /** The commit sha a ref (branch name or HEAD) currently points at. */
  async getCommitSha(owner: string, repo: string, ref = 'HEAD'): Promise<string> {
    const data: { sha: string } = await this.request(
      `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
    );
    return data.sha;
  }

  /** A branch's head commit sha, or null when the branch does not exist. */
  async getBranchHead(owner: string, repo: string, branch: string): Promise<string | null> {
    try {
      const data: { commit: { sha: string } } = await this.request(
        `/repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
      );
      return data.commit.sha;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  /** Creates a branch pointing at the given commit sha. */
  async createBranch(owner: string, repo: string, branch: string, sha: string): Promise<void> {
    await this.request(`/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
    });
  }

  /** Deletes a branch (used to reset a review branch after rejection). */
  async deleteBranch(owner: string, repo: string, branch: string): Promise<void> {
    await this.request(
      `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`,
      { method: 'DELETE' },
    );
  }

  /** The open pull request for a head branch, or null. */
  async findOpenPullRequest(owner: string, repo: string, branch: string): Promise<GitHubPullRequest | null> {
    const data: GitHubPullRequest[] = await this.request(
      `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    );
    return data[0] ?? null;
  }

  /** A single pull request by number (any state). */
  async getPullRequest(owner: string, repo: string, number: number): Promise<GitHubPullRequest> {
    return this.request<GitHubPullRequest>(`/repos/${owner}/${repo}/pulls/${number}`);
  }

  /** All open pull requests (the admin's review queue lists cms/* ones).
   *
   * Pages through the full listing — a single per_page=100 call silently
   * truncates at 100 open PRs; a short page ends the loop. The 20-page
   * bound guards against a misbehaving endpoint, matching listRepositories. */
  async listOpenPullRequests(owner: string, repo: string, perPage = 100): Promise<GitHubPullRequest[]> {
    const out: GitHubPullRequest[] = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = await this.request<GitHubPullRequest[]>(
        `/repos/${owner}/${repo}/pulls?state=open&per_page=${perPage}&page=${page}`,
      );
      out.push(...batch);
      if (batch.length < perPage) break;
    }
    return out;
  }

  /** Opens a pull request from `head` into `base`. */
  async createPullRequest(
    owner: string,
    repo: string,
    head: string,
    base: string,
    title: string,
    body: string,
  ): Promise<GitHubPullRequest> {
    return this.request<GitHubPullRequest>(`/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, body, head, base }),
    });
  }

  /**
   * Merges the base branch into a pull request's branch (best-effort
   * staleness clearance before merging). `expectedHeadSha` is sent ONLY
   * when given: sending null is rejected by GitHub (422) on every call,
   * which made this step dead (audit 2026-11-15). With a sha the update
   * aborts (422) if the head moved in the meantime. A no-op update or a
   * conflict still surface as GitHubError 422 — the caller proceeds to
   * merge and lets a real conflict fail there.
   */
  async updatePullRequestBranch(
    owner: string,
    repo: string,
    number: number,
    expectedHeadSha?: string,
  ): Promise<void> {
    await this.request(`/repos/${owner}/${repo}/pulls/${number}/update-branch`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(expectedHeadSha ? { expected_head_sha: expectedHeadSha } : {}),
    });
  }

  /**
   * Merges a pull request with a merge commit. Throws GitHubError 405 when
   * the pull request is not mergeable (conflicts) — the caller maps that to
   * a "resolve on GitHub" response. With `headSha` GitHub refuses (409) any
   * other head, so only the reviewed version can merge.
   */
  async mergePullRequest(
    owner: string,
    repo: string,
    number: number,
    headSha?: string,
  ): Promise<void> {
    await this.request(`/repos/${owner}/${repo}/pulls/${number}/merge`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merge_method: 'merge', ...(headSha ? { sha: headSha } : {}) }),
    });
  }

  /** The parent shas of one commit, oldest first. */
  async getCommitParents(owner: string, repo: string, sha: string): Promise<string[]> {
    const data = await this.request<{ parents: Array<{ sha: string }> }>(
      `/repos/${owner}/${repo}/commits/${encodeURIComponent(sha)}`,
    );
    return data.parents.map((parent) => parent.sha);
  }

  /** Closes a pull request without merging (the reject action). */
  async closePullRequest(owner: string, repo: string, number: number): Promise<void> {
    await this.request(`/repos/${owner}/${repo}/pulls/${number}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'closed' }),
    });
  }

  /** Maps a GitHub repo object to the shared Repository type. */
  private mapRepository(repo: GitHubRepo): Repository {
    return {
      id: repo.id,
      name: repo.name,
      owner: repo.owner.login,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      description: repo.description,
      isPrivate: repo.private,
      homepage: repo.homepage ?? null,
      htmlUrl: repo.html_url,
      updatedAt: repo.updated_at,
    };
  }

  /** Decodes GitHub's base64 file content into a UTF-8 string. */
  private decodeBase64(value: string): string {
    const clean = value.replace(/\s/g, '');
    return new TextDecoder().decode(base64ToBytes(clean));
  }

  /** Encodes a UTF-8 string to base64 for the contents API. */
  private encodeBase64(value: string): string {
    const bytes = new TextEncoder().encode(value);
    return this.encodeBase64Bytes(bytes);
  }

  /** Encodes raw bytes to base64 for the contents API (core/encoding). */
  private encodeBase64Bytes(bytes: Uint8Array): string {
    return bytesToBase64(bytes);
  }
}
