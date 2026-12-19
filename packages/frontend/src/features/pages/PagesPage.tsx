import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import type { PageSummary, Repository, RepositoryFile } from '@cms/shared';
import { listContents, listPages, ApiClientError } from '@/api';
import { PublishPanel } from '@/features/publish/PublishPanel';
import { useAuth, useGithubLogin } from '@/services/auth';
import { useI18n } from '@/i18n';
import { Card } from '@/ui/components/Card';
import { ErrorBanner } from '@/ui/components/ErrorBanner';
import { Spinner } from '@/ui/components/Spinner';
import { RepoTile } from '@/ui/components/RepoTile';
import { FileIcon, FolderIcon, ArrowRightIcon } from '@/ui/components/icons';
import './Pages.css';

/** Navigation state for this route. */
type NavState = {
  owner: string;
  repo: string;
};

/** HTML files are listed in the Website Pages box, not the contents card. */
function isHtmlFileName(name: string): boolean {
  return /\.html?$/i.test(name);
}

/** Human-readable file size for the contents list (mono, right-aligned). */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Pages page.
 *
 * Lists HTML files discovered in a repository and supports browsing the
 * repository's other contents (non-HTML files) via the contents API.
 *
 * Presentation: a compact kicker/guide header row, then two matched
 * columns — the Website Pages box on the left (the live-site miniature
 * fills it as a backdrop, content floats above as glass) and, on the
 * right, repository contents stacked above the publish panel. Both
 * columns share one height and absorb long lists through internal
 * scrolling.
 */
export function PagesPage() {
  const { m } = useI18n();
  const { owner = '', repo = '' } = useParams<NavState>();
  const { isAuthenticated, isAdmin, isLoading: authLoading, login } = useAuth();
  const { loginError, handleLogin } = useGithubLogin(login);

  const [htmlFiles, setHtmlFiles] = useState<PageSummary[]>([]);
  const [contents, setContents] = useState<RepositoryFile[]>([]);
  const [currentPath, setCurrentPath] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  // Two independent error slots (review 2026-12-15, finding 6): the pages
  // listing and the contents listing fail separately, and neither failure
  // may hide the other — a shared slot let the later failure overwrite the
  // earlier guidance (the empty-repository hint vanished behind a
  // contents error and vice versa). Each load clears only its own slot.
  const [pagesError, setPagesError] = useState<string | null>(null);
  const [contentsError, setContentsError] = useState<string | null>(null);
  // True while a folder's listing is on its way: an empty listing means
  // nothing until it lands (review 2026-12-19, finding 16).
  const [contentsLoading, setContentsLoading] = useState(false);

  // Search filtering.
  const [searchQuery, setSearchQuery] = useState('');

  // The route's owner/repo expressed as a Repository-shaped object so
  // it can be rendered through the shared RepoTile miniature.
  const bannerRepo: Repository = {
    id: 0,
    name: repo,
    owner,
    fullName: `${owner}/${repo}`,
    defaultBranch: 'main',
    description: null,
    isPrivate: false,
    htmlUrl: '',
    updatedAt: '',
  };

  // Out-of-order guards (audit 2026-12-14): each loader numbers its runs,
  // and an answer that is not the latest is ignored — a slow folder listing
  // must never overwrite the folder the user has since navigated to.
  const pagesRequestRef = useRef(0);
  const contentsRequestRef = useRef(0);

  // A repository change re-uses this component instance (same route, other
  // params): reset every piece of per-repository state so the previous
  // repository's files, folder, search and errors never show. Declared
  // before the load effects so a fresh repository starts from zero.
  useEffect(() => {
    setHtmlFiles([]);
    setContents([]);
    setCurrentPath('');
    setSearchQuery('');
    setPagesError(null);
    setContentsError(null);
  }, [owner, repo]);

  // Load discovered HTML files for the repository. Drives the page-level
  // loading state so the spinner reflects a real load. An EMPTY repository
  // gets its own guidance — "modified on the remote" would send the
  // operator hunting for a conflict that does not exist (B3).
  const loadPages = useCallback(async () => {
    if (!isAuthenticated) return;
    const requestId = ++pagesRequestRef.current;
    setIsLoading(true);
    setPagesError(null);
    try {
      const files = await listPages(owner, repo);
      if (requestId !== pagesRequestRef.current) return;
      setHtmlFiles(files);
    } catch (err) {
      if (requestId !== pagesRequestRef.current) return;
      setPagesError(
        err instanceof ApiClientError && err.code === 'repository_empty'
          ? m.pages.emptyRepository
          : m.pages.loadFailed,
      );
    } finally {
      if (requestId === pagesRequestRef.current) setIsLoading(false);
    }
  }, [owner, repo, isAuthenticated, m]);

  // Load directory contents at the current path. Re-runs on directory
  // navigation without toggling the page-level spinner. The listing is
  // cleared while loading and no "empty repository" note shows meanwhile;
  // a failed folder load leaves no stale files.
  const loadContents = useCallback(async () => {
    if (!isAuthenticated) return;
    const requestId = ++contentsRequestRef.current;
    setContents([]);
    setContentsError(null);
    setContentsLoading(true);
    try {
      const result = await listContents(owner, repo, currentPath);
      if (requestId !== contentsRequestRef.current) return;
      setContents(result);
    } catch {
      if (requestId !== contentsRequestRef.current) return;
      setContents([]);
      setContentsError(m.pages.contentsFailed);
    } finally {
      if (requestId === contentsRequestRef.current) setContentsLoading(false);
    }
  }, [owner, repo, currentPath, isAuthenticated, m]);

  useEffect(() => {
    void loadPages();
  }, [loadPages]);

  useEffect(() => {
    void loadContents();
  }, [loadContents]);

  /** Navigates into a directory. Folder navigation clears only the
   * contents error — the pages listing (and its guidance) is untouched. */
  const enterDirectory = (path: string) => {
    setCurrentPath(path);
    setContentsError(null);
  };

  /** Navigates to the parent directory. */
  const goUp = () => {
    const parts = currentPath.split('/').filter(Boolean);
    parts.pop();
    setCurrentPath(parts.join('/'));
    setContentsError(null);
  };

  const directories = contents.filter((file) => file.type === 'dir');
  const showFiles = contents.filter(
    (file) => file.type === 'file' && !isHtmlFileName(file.name),
  );

  /** HTML files matching the current search query. */
  const visibleHtmlFiles = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return htmlFiles;
    return htmlFiles.filter((page) => page.path.toLowerCase().includes(query));
  }, [htmlFiles, searchQuery]);

  if (authLoading) return <Spinner />;
  if (!isAuthenticated) {
    return (
      <section className="auth-card">
        <h2>{m.auth.signInToBrowseTitle}</h2>
        <p>{m.auth.signInToBrowseBody}</p>
        <button type="button" className="btn btn--primary" onClick={handleLogin}>
          {m.header.signInGithub}
        </button>
        {loginError && (
          <p className="auth-card__error" role="alert">
            {loginError}
          </p>
        )}
        <Link className="auth-card__client-link" to="/login">
          {m.auth.clientLink}
        </Link>
      </section>
    );
  }
  // A client edits through their own area, not the admin's page list
  // (review 2026-12-19, finding 14).
  if (!isAdmin) return <Navigate to="/client" replace />;
  if (isLoading) return <Spinner />;

  return (
    <section className="page pages">
      <div className="pages-banner">
        <div className="pages-banner__text">
          <p className="pages-banner__kicker">
            {owner}/{repo}
          </p>
          <h2 className="pages-banner__guide">{m.pages.selectGuide}</h2>
        </div>
        <Link to="/repositories" className="btn pages-banner__back">
          {m.pages.breadcrumb}
        </Link>
      </div>

      {pagesError && (
        <ErrorBanner onDismiss={() => setPagesError(null)}>{pagesError}</ErrorBanner>
      )}
      {contentsError && (
        <ErrorBanner onDismiss={() => setContentsError(null)}>{contentsError}</ErrorBanner>
      )}

      <div className="pages-columns">
        <Card className="pages-card pages-webpages">
          {/* The live-site capture fills the box as its background — cover-fit
              (never stretched), clipped to the card's rounded corners. It is
              pure decoration: no pointer events, hidden from AT. */}
          <div className="pages-webpages__capture" aria-hidden="true">
            <RepoTile repo={bannerRepo} size="tile" className="pages-webpages__capture-tile" />
          </div>

          <div className="pages-webpages__content">
            <div className="pages-drawer__head">
              <h3 className="pages-drawer__sub">
                {m.pages.htmlFiles}
                {htmlFiles.length > 0 && (
                  <span className="pages-drawer__count" aria-hidden="true">
                    {htmlFiles.length}
                  </span>
                )}
              </h3>
              {htmlFiles.length > 0 && (
                <div className="pages-drawer__search">
                  <input
                    type="search"
                    className="pages-toolbar__search"
                    placeholder={m.pages.searchPlaceholder}
                    aria-label={m.pages.searchAria}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                  />
                </div>
              )}
            </div>

            {htmlFiles.length === 0 ? (
              <p className="page-status pages-webpages__status">{m.pages.empty}</p>
            ) : visibleHtmlFiles.length === 0 ? (
              <p className="page-status pages-webpages__status">{m.pages.noMatch}</p>
            ) : (
              <ul
              className={
                'page-list pages-webpages__list' +
                (visibleHtmlFiles.length > 3 ? ' pages-webpages__list--multi' : '')
              }
            >
                {visibleHtmlFiles.map((page, index) => (
                  <li key={page.path} style={{ '--i': index } as CSSProperties}>
                    <Link to={`/repositories/${owner}/${repo}/editor/${encodeURIComponent(page.path)}`}>
                      <span className="page-list__item">
                        <FileIcon />
                        <span className="page-list__path">{page.path}</span>
                        <span className="page-list__go" aria-hidden="true">
                          <ArrowRightIcon />
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>

        <div className="pages-side">
          <Card className="pages-card pages-contents">
            <h3 className="pages-contents__title">{m.pages.repoContents}</h3>

            <div className="pages-contents__body">
              <div className="file-nav">
                {currentPath && (
                  <button type="button" className="file-nav__up" onClick={goUp}>
                    {m.pages.parentDir}
                  </button>
                )}
                <p className="file-nav__path">/{currentPath || ''}</p>
              </div>

              {directories.length > 0 && (
                <>
                  <h4>{m.pages.directories}</h4>
                  <ul className="page-list">
                    {directories.map((dir) => (
                      <li key={dir.path}>
                        <button type="button" className="file-nav__dir" onClick={() => enterDirectory(dir.path)}>
                          <FolderIcon />
                          {dir.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {showFiles.length > 0 && (
                <>
                  <h4>{m.pages.files}</h4>
                  <ul className="page-list">
                    {showFiles.map((file) => (
                      <li key={file.path}>
                        <span className="page-list__item page-list__item--static">
                          <FileIcon />
                          <span className="page-list__path">{file.name}</span>
                          {file.size > 0 && (
                            <span className="page-list__size">{formatBytes(file.size)}</span>
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {contents.length === 0 ? (
                // No verdict while a folder's listing is still on its way.
                contentsLoading ? null : <p className="page-status">{m.pages.emptyRepo}</p>
              ) : directories.length === 0 && showFiles.length === 0 ? (
                <p className="page-status">{m.pages.onlyPages}</p>
              ) : null}
            </div>
          </Card>

          <PublishPanel owner={owner} repo={repo} />
        </div>
      </div>
    </section>
  );
}
