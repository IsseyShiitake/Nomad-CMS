import { apiRequest } from './client';
import { encodePath } from '@cms/shared';
import type {
  GetPageResponse,
  ListPagesResponse,
  ListRepositoriesResponse,
  Page,
  PageSummary,
  Repository,
  RepositoryFile,
  SavePageRequest,
  SavePageResponse,
  SavePageResult,
} from '@cms/shared';

/**
 * Repository API endpoints.
 *
 * All GitHub interactions are proxied through the backend so the frontend
 * never holds GitHub credentials. Authentication is via the HttpOnly session
 * cookie (sent automatically); no token is passed explicitly.
 */

/** Lists repositories the authenticated user can access. */
export async function listRepositories(): Promise<Repository[]> {
  return apiRequest<ListRepositoriesResponse>('/api/repositories', {});
}

/** Lists files and directories at a repository path. */
export async function listContents(
  owner: string,
  repo: string,
  path: string,
): Promise<RepositoryFile[]> {
  const suffix = path ? `/${encodePath(path)}` : '';
  return apiRequest<RepositoryFile[]>(`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${suffix}`, {});
}

/** Discovers all HTML files in a repository. */
export async function listPages(owner: string, repo: string): Promise<PageSummary[]> {
  return apiRequest<ListPagesResponse>(`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pages`, {});
}

/** Fetches a single page's raw HTML. */
export async function getPage(owner: string, repo: string, path: string): Promise<Page> {
  return apiRequest<GetPageResponse>(
    `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pages/${encodePath(path)}`,
    {},
  );
}

/**
 * Saves (commits) a page's HTML back to the repository.
 *
 * `uploadedPaths` (audit 2026-12-17, item 8) carries the repository paths
 * this editor session uploaded for the current document; the backend checks
 * them against the review branch before committing a review-mode save.
 */
export async function savePage(
  owner: string,
  repo: string,
  path: string,
  content: string,
  sha: string | null,
  uploadedPaths?: string[],
): Promise<SavePageResult> {
  const body: SavePageRequest = { content, sha, uploadedPaths };
  return apiRequest<SavePageResponse>(
    `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pages/${encodePath(path)}`,
    {
      method: 'PUT',
      body: JSON.stringify(body),
    },
  );
}
