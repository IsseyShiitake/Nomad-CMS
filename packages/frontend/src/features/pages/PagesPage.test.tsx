/**
 * Component tests for the repository pages workspace.
 *
 * Pins the reorganized presentation: the Website Pages box uses the
 * capture miniature as its backdrop, the contents card lists only
 * non-HTML files beside the publish panel, and the search still filters
 * the page list.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
} from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listPages, listContents, getDeployLinks, getSession, ApiClientError } from '@/api';
import { AuthProvider } from '@/services/auth';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/services/theme';
import { PagesPage } from './PagesPage';
vi.mock('@/api', () => ({
  listPages: vi.fn(),
  listContents: vi.fn(),
  getDeployLinks: vi.fn(),
  getSession: vi.fn(),
  logout: vi.fn(),
  setUnauthorizedHandler: vi.fn(),
  startOAuthLogin: vi.fn(),
  ApiClientError: class ApiClientError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

// jsdom cannot run the real capture pipeline (IntersectionObserver,
// preflight fetch); the stub surfaces the repo name the hero is titled with.
vi.mock('@/ui/components/RepoTile', () => ({
  RepoTile: ({ repo }: { repo: { name: string } }) => (
    <div data-testid="pages-hero">{repo.name}</div>
  ),
}));

const ADMIN_SESSION = {
  user: { id: 1, login: 'octocat', name: 'octocat', avatarUrl: null },
  kind: 'admin' as const,
  repoLock: null,
};

const PAGES = [{ path: 'index.html' }, { path: 'about.html' }];

const CONTENTS = [
  { path: 'assets', name: 'assets', type: 'dir' as const, size: 0, sha: null },
  { path: 'index.html', name: 'index.html', type: 'file' as const, size: 900, sha: 'a' },
  { path: 'about.HTML', name: 'about.HTML', type: 'file' as const, size: 800, sha: 'b' },
  { path: 'style.css', name: 'style.css', type: 'file' as const, size: 700, sha: 'c' },
  { path: 'logo.png', name: 'logo.png', type: 'file' as const, size: 600, sha: 'd' },
];

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/repositories/octocat/site']}>
      <I18nProvider>
        <ThemeProvider>
          <AuthProvider>
            <Routes>
              <Route path="/repositories/:owner/:repo" element={<PagesPage />} />
            </Routes>
          </AuthProvider>
        </ThemeProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
});

// Mock hygiene (review 2026-12-15, finding 6): every test seeds the api
// mocks it needs, and nothing leaks from a previous test — the
// empty-repository test used to inherit an earlier test's listContents
// implementation and crashed when run alone.
beforeEach(() => {
  vi.mocked(getSession).mockReset();
  vi.mocked(listPages).mockReset();
  vi.mocked(listContents).mockReset();
  vi.mocked(getDeployLinks).mockReset();
});

describe('PagesPage', () => {
  it('combines the capture hero and the page list in the Website Pages box', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    vi.mocked(listContents).mockResolvedValue(CONTENTS);
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    renderPage();

    // The capture backdrop renders the repo miniature; the head panel
    // carries the "Web Pages" title.
    await waitFor(() => {
      expect(screen.getByTestId('pages-hero').textContent).toBe('site');
    });
    expect(screen.getByRole('heading', { level: 3, name: 'Web Pages' })).not.toBeNull();
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      expect.arrayContaining([
        '/repositories/octocat/site/editor/index.html',
        '/repositories/octocat/site/editor/about.html',
      ]),
    );
    // Publishing sits in the side column (admin session, nothing linked).
    await screen.findByText('No hosting platform is linked to this repository yet.');
  });

  it('lists only non-HTML files in the repository contents card', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    vi.mocked(listContents).mockResolvedValue(CONTENTS);
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    renderPage();

    const contentsCard = (await screen.findByText('Repository contents')).closest(
      '.pages-contents',
    );
    expect(contentsCard).not.toBeNull();
    const contents = within(contentsCard as HTMLElement);
    expect(contents.getByText('style.css')).not.toBeNull();
    expect(contents.getByText('logo.png')).not.toBeNull();
    expect(contents.getByRole('button', { name: 'assets' })).not.toBeNull();
    // HTML files (any casing) live in the Website Pages box, not here.
    expect(contents.queryByText('index.html')).toBeNull();
    expect(contents.queryByText('about.HTML')).toBeNull();
  });

  it('filters the page list by the search field', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    vi.mocked(listContents).mockResolvedValue(CONTENTS);
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    renderPage();

    const search = await screen.findByRole('searchbox');

    // No page matches a stray query…
    fireEvent.change(search, { target: { value: 'zzz' } });
    await waitFor(() => {
      expect(screen.getByText('No pages match your search.')).not.toBeNull();
    });

    // …and a matching query narrows the list to the page it names.
    fireEvent.change(search, { target: { value: 'index' } });
    await waitFor(() => {
      expect(screen.getByText('index.html')).not.toBeNull();
    });
    expect(screen.queryByText('about.html')).toBeNull();
  });

  it('switches the page list to two columns only past three pages', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listContents).mockResolvedValue(CONTENTS);
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    vi.mocked(listPages).mockResolvedValue(PAGES);
    const { container } = renderPage();
    let list: HTMLElement | null = await waitFor(() => {
      const el = container.querySelector('.pages-webpages__list');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(list.classList.contains('pages-webpages__list--multi')).toBe(false);
    cleanup();

    const FOUR_PAGES = [...PAGES, { path: 'c.html' }, { path: 'd.html' }];
    vi.mocked(listPages).mockResolvedValue(FOUR_PAGES);
    renderPage();
    await waitFor(() => {
      list = document.querySelector('.pages-webpages__list');
      expect(list?.classList.contains('pages-webpages__list--multi')).toBe(true);
    });
  });
});

const ROOT_CONTENTS = [
  { path: 'assets', name: 'assets', type: 'dir' as const, size: 0, sha: null },
  { path: 'blog', name: 'blog', type: 'dir' as const, size: 0, sha: null },
  { path: 'style.css', name: 'style.css', type: 'file' as const, size: 700, sha: 'c' },
];
const ASSETS_CONTENTS = [
  { path: 'assets/old.css', name: 'old.css', type: 'file' as const, size: 10, sha: 'a' },
];

describe('PagesPage stale loaders (audit 2026-12-14)', () => {
  function seedRepoData() {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
  }

  it('ignores a stale folder answer that arrives after the user navigated on', async () => {
    seedRepoData();
    let resolveAssets: (value: typeof ASSETS_CONTENTS) => void = () => {};
    const assetsPending = new Promise<typeof ASSETS_CONTENTS>((resolve) => {
      resolveAssets = resolve;
    });
    vi.mocked(listContents).mockImplementation(async (_owner, _repo, path: string) => {
      if (path === 'assets') return assetsPending;
      return ROOT_CONTENTS;
    });

    renderPage();
    const assetsButton = await screen.findByRole('button', { name: 'assets' });
    fireEvent.click(assetsButton);
    // Navigate back to the root while the assets listing is still pending.
    fireEvent.click(await screen.findByRole('button', { name: '↑ Parent directory' }));
    await screen.findByText('style.css');

    // The late assets answer must NOT replace the root listing.
    resolveAssets(ASSETS_CONTENTS);
    await waitFor(() => {
      expect(screen.queryByText('old.css')).toBeNull();
    });
    expect(screen.getByText('style.css')).not.toBeNull();
    expect(screen.getByText('/')).not.toBeNull();
  });

  it("clears the previous folder's files when the folder load fails", async () => {
    seedRepoData();
    vi.mocked(listContents).mockImplementation(async (_owner, _repo, path: string) => {
      if (path === 'assets') throw new Error('listing failed');
      return ROOT_CONTENTS;
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'assets' }));

    await waitFor(() => {
      expect(screen.getByText('Failed to list repository contents.')).not.toBeNull();
    });
    // The previous folder's files are gone, not stuck on screen.
    expect(screen.queryByText('style.css')).toBeNull();
  });

  it('resets the page state when the route changes repository', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    vi.mocked(listPages).mockImplementation(async (_owner, _repo) =>
      _repo === 'site' ? PAGES : [{ path: 'other.html' }],
    );
    vi.mocked(listContents).mockImplementation(async (_owner, _repo) =>
      _repo === 'site' ? ROOT_CONTENTS : [],
    );

    const providers = (element: ReactNode) => (
      <I18nProvider>
        <ThemeProvider>
          <AuthProvider>{element}</AuthProvider>
        </ThemeProvider>
      </I18nProvider>
    );
    const router = createMemoryRouter(
      [
        { path: '/repositories/:owner/:repo', element: providers(<PagesPage />) },
      ],
      { initialEntries: ['/repositories/octocat/site'] },
    );
    render(<RouterProvider router={router} />);
    fireEvent.change(await screen.findByLabelText('Search pages'), {
      target: { value: 'style' },
    });
    await screen.findByText('style.css');

    router.navigate('/repositories/octocat/other');
    await waitFor(() => {
      expect(screen.queryByText('style.css')).toBeNull();
    });
    // The stale repository's state is gone: path, search, and list all reset.
    expect(screen.getByText('/')).not.toBeNull();
    expect((screen.getByLabelText('Search pages') as HTMLInputElement).value).toBe('');
    await waitFor(() => {
      expect(screen.getByText('other.html')).not.toBeNull();
    });
  });

  it('explains an empty repository instead of the generic load failure (audit 2026-12-14)', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    vi.mocked(listContents).mockResolvedValue(ROOT_CONTENTS);
    vi.mocked(listPages).mockRejectedValue(
      new ApiClientError(409, 'repository_empty', 'The repository is empty.'),
    );

    renderPage();

    await waitFor(() => {
      expect(
        screen.getByText(
          'This repository is empty — add an index.html on GitHub first, then come back.',
        ),
      ).not.toBeNull();
    });
    expect(screen.queryByText('Failed to discover HTML files.')).toBeNull();
  });
});

describe('PagesPage independent listing errors (review 2026-12-15, finding 6)', () => {
  it('keeps the empty-repository guidance when the contents listing also fails', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    vi.mocked(listPages).mockRejectedValue(
      new ApiClientError(409, 'repository_empty', 'The repository is empty.'),
    );
    let rejectContents: (reason?: Error) => void = () => {};
    vi.mocked(listContents).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectContents = reject;
        }),
    );

    renderPage();

    // The pages guidance lands first…
    await waitFor(() => {
      expect(
        screen.getByText(
          'This repository is empty — add an index.html on GitHub first, then come back.',
        ),
      ).not.toBeNull();
    });
    // …then the contents listing fails too: BOTH messages must stay
    // visible — the contents failure may not overwrite the guidance.
    rejectContents(new Error('contents failed'));
    await waitFor(() => {
      expect(screen.getByText('Failed to list repository contents.')).not.toBeNull();
    });
    expect(
      screen.getByText(
        'This repository is empty — add an index.html on GitHub first, then come back.',
      ),
    ).not.toBeNull();
  });

  it('keeps the contents failure when the pages listing also fails afterwards', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    vi.mocked(listContents).mockRejectedValue(new Error('contents failed'));
    let rejectPages: (reason?: Error) => void = () => {};
    vi.mocked(listPages).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectPages = reject;
        }),
    );

    renderPage();

    // The contents failure lands while the pages listing is still pending.
    // Both loaders start only once the session has resolved, so wait for
    // the pages call before rejecting it.
    await waitFor(() => {
      expect(listPages).toHaveBeenCalled();
    });
    rejectPages(new ApiClientError(409, 'repository_empty', 'The repository is empty.'));
    await waitFor(() => {
      expect(
        screen.getByText(
          'This repository is empty — add an index.html on GitHub first, then come back.',
        ),
      ).not.toBeNull();
    });
    // …and BOTH messages are visible — the pages failure may not overwrite
    // the contents failure either.
    expect(screen.getByText('Failed to list repository contents.')).not.toBeNull();
  });
});

describe('PagesPage session and loading states (review 2026-12-19)', () => {
  const CLIENT_SESSION = {
    user: { id: 0, login: 'acme', name: 'acme', avatarUrl: null },
    kind: 'client' as const,
    repoLock: { owner: 'octocat', repo: 'site' },
  };

  /** Shows the router's current path. */
  function LocationProbe() {
    return <div data-testid="location">{useLocation().pathname}</div>;
  }

  it('sends a client to their own area instead of the admin pages (finding 14)', async () => {
    vi.mocked(getSession).mockResolvedValue(CLIENT_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    vi.mocked(listContents).mockResolvedValue(CONTENTS);
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    render(
      <MemoryRouter initialEntries={['/repositories/octocat/site']}>
        <I18nProvider>
          <ThemeProvider>
            <AuthProvider>
              <LocationProbe />
              <Routes>
                <Route path="/repositories/:owner/:repo" element={<PagesPage />} />
                <Route path="/client" element={<p>client area</p>} />
              </Routes>
            </AuthProvider>
          </ThemeProvider>
        </I18nProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('location').textContent).toBe('/client');
    });
    expect(screen.getByText('client area')).not.toBeNull();
  });

  it('does not flash "This repository appears to be empty" while a folder is loading (finding 16)', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(listPages).mockResolvedValue(PAGES);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(listContents)
      .mockResolvedValueOnce(CONTENTS)
      .mockImplementationOnce(() =>
        gate.then(() => [
          { path: 'assets/logo.png', name: 'logo.png', type: 'file' as const, size: 10, sha: 'x' },
        ]),
      );
    vi.mocked(getDeployLinks).mockResolvedValue([]);

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /assets/ }));

    // The folder's listing is still on its way: no verdict about the repository yet.
    expect(screen.queryByText('This repository appears to be empty.')).toBeNull();
    release();
    await waitFor(() => {
      expect(screen.getByText('logo.png')).not.toBeNull();
    });
    expect(screen.queryByText('This repository appears to be empty.')).toBeNull();
  });
});
