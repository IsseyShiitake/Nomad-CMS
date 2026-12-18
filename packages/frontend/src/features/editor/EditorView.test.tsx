/**
 * Unit tests for the preview click hit-test.
 *
 * The click listener runs inside the preview iframe's document, so the
 * resolver receives the raw event target and walks up to the nearest
 * stamped editable element via `closest`. These tests use real parsed
 * documents (real `closest`/`getAttribute`) to verify the walk.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en, fr } from '@/i18n/messages';
import { I18nProvider } from '@/i18n';
import { AuthProvider } from '@/services/auth';
import { describeSaveError, EditorView, resolveClickedElementId } from './EditorView';
import {
  getDeployLinks,
  getDeployRun,
  getPage,
  getSession,
  listImages,
  publishRepository,
  savePage,
  uploadImage,
} from '@/api';

vi.mock('@/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getPage: vi.fn(),
  savePage: vi.fn(),
  getSession: vi.fn(),
  getDeployLinks: vi.fn(),
  publishRepository: vi.fn(),
  getDeployRun: vi.fn(),
  listImages: vi.fn(),
  uploadImage: vi.fn(),
}));

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

describe('resolveClickedElementId', () => {
  it('returns the stamped id when the target is inside a stamped element', () => {
    const doc = parse(
      '<html><body><div data-cms-element-id="el--x"><span>hi</span></div></body></html>',
    );
    expect(resolveClickedElementId(doc.querySelector('span'))).toBe('el--x');
  });

  it('returns the stamped id when the target is the stamped element itself', () => {
    const doc = parse(
      '<html><body><p data-cms-element-id="el--html > body > p">text</p></body></html>',
    );
    expect(resolveClickedElementId(doc.querySelector('p'))).toBe('el--html > body > p');
  });

  it('returns null when the target has no stamped ancestor', () => {
    const doc = parse('<html><body><footer>foot</footer></body></html>');
    expect(resolveClickedElementId(doc.querySelector('footer'))).toBeNull();
  });

  it('returns null for a null target', () => {
    expect(resolveClickedElementId(null)).toBeNull();
  });

  it('returns null for a non-Element target (e.g. the document itself)', () => {
    const doc = parse('<html><body><span>hi</span></body></html>');
    expect(resolveClickedElementId(doc)).toBeNull();
  });
});

describe('describeSaveError review_closed (audit 2026-12-14)', () => {
  it('localizes the review-closed save rejection in English and French', () => {
    expect(describeSaveError('review_closed', en)).toBe(
      'This change was already reviewed while you were saving. Save again to submit it anew.',
    );
    expect(describeSaveError('review_closed', fr)).toBe(
      'Cette modification a déjà été examinée pendant votre enregistrement. Enregistrez à nouveau pour la soumettre une nouvelle fois.',
    );
  });
});

describe('describeSaveError image_unreadable (audit follow-up, D9)', () => {
  it('localizes the unreadable-image save failure in English and French', () => {
    expect(describeSaveError('image_unreadable', en)).toBe(
      'This photo could not be read as an image. Try a JPG or PNG export.',
    );
    expect(describeSaveError('image_unreadable', fr)).toBe(
      "Cette photo n'a pas pu être lue comme image. Essayez un export JPG ou PNG.",
    );
  });
});

describe('EditorView autoPublish run tracking (audit 2026-12-14)', () => {
  const EDITABLE_FIXTURE =
    '<!doctype html><html><head><title>T</title></head><body><p data-editable>Hi</p></body></html>';

  const ADMIN_SESSION = {
    user: { id: 1, login: 'octocat', name: null, avatarUrl: null },
    kind: 'admin' as const,
    repoLock: null,
  };

  function renderEditorView() {
    const router = createMemoryRouter(
      [
        {
          path: '/editor',
          element: (
            <I18nProvider>
              <AuthProvider>
                <EditorView
                  owner="octocat"
                  repo="site"
                  path="index.html"
                  backTo="/pages"
                  backLabel="Pages"
                />
              </AuthProvider>
            </I18nProvider>
          ),
        },
        { path: '/pages', element: <div>pages</div> },
      ],
      { initialEntries: ['/editor'] },
    );
    return render(<RouterProvider router={router} />);
  }

  /** Seeds the session + page mocks shared by both tests. */
  async function seedAndDirtyEditor() {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: EDITABLE_FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    vi.mocked(getDeployLinks).mockResolvedValue([
      {
        platform: 'cloudflare',
        projectName: 'site',
        mode: 'git',
        url: 'https://old-site.pages.dev',
        latest: null,
      },
    ]);
    vi.mocked(publishRepository).mockResolvedValue({
      deployments: [
        { platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state: 'queued' },
      ],
      failures: [],
    });

    const { container } = renderEditorView();
    const textarea = await screen.findByRole('textbox');
    fireEvent.change(textarea, { target: { value: 'Changed text' } });
    await waitFor(() => {
      expect(container.querySelector('.editor-page__unsaved')).not.toBeNull();
    });
    return container;
  }

  afterEach(() => {
    cleanup();
    vi.mocked(getSession).mockReset();
    vi.mocked(getPage).mockReset();
    vi.mocked(savePage).mockReset();
    vi.mocked(getDeployLinks).mockReset();
    vi.mocked(publishRepository).mockReset();
    vi.mocked(getDeployRun).mockReset();
  });

  it('never says "Live at" while the started run is still building', async () => {
    await seedAndDirtyEditor();
    // The run's deployment is still building — an older successful
    // deployment must not read as live (the old code printed "Live at"
    // as soon as the trigger was accepted).
    vi.mocked(getDeployRun).mockResolvedValue({
      startedAt: '2026-12-14T00:00:00Z',
      deployments: [
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'building',
          url: null,
        },
      ],
      failures: [],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // Past the trigger AND the first run poll: still "Publishing…".
    await waitFor(() => {
      expect(getDeployRun).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(screen.getByText('Publishing…')).not.toBeNull();
    });
    expect(screen.queryByText(/Live at/)).toBeNull();
  });

  it('does not say "Live at" when the run fails; it points to the pages list', async () => {
    await seedAndDirtyEditor();
    vi.mocked(getDeployRun).mockResolvedValue({
      startedAt: '2026-12-14T00:00:00Z',
      deployments: [
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'error',
          url: null,
        },
      ],
      failures: [],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(
        screen.getByText(/Publishing did not finish/),
      ).not.toBeNull();
    });
    expect(screen.queryByText(/Live at/)).toBeNull();
  });
});

describe('EditorView shrink note (audit follow-up, D9)', () => {
  const SHRINK_FIXTURE =
    '<!doctype html><html><head><title>T</title></head><body><img data-editable src="/old.png" alt="old"></body></html>';

  const ADMIN_SESSION = {
    user: { id: 1, login: 'octocat', name: null, avatarUrl: null },
    kind: 'admin' as const,
    repoLock: null,
  };

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.mocked(getSession).mockReset();
    vi.mocked(getPage).mockReset();
    vi.mocked(savePage).mockReset();
    vi.mocked(getDeployLinks).mockReset();
    vi.mocked(getDeployRun).mockReset();
    vi.mocked(publishRepository).mockReset();
    vi.mocked(listImages).mockReset();
    vi.mocked(uploadImage).mockReset();
  });

  it('tells the person the photo was shrunk, with the sizes', async () => {
    // jsdom has neither createImageBitmap nor a 2D canvas: the shrink runs
    // for real against the same stubs the browser would satisfy.
    const context = {
      imageSmoothingQuality: '',
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    };
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (callback: (blob: Blob | null) => void) => {
        callback(new Blob([new Uint8Array(315000)], { type: 'image/jpeg' }));
      },
    };
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) =>
      tagName === 'canvas'
        ? (canvas as unknown as HTMLCanvasElement)
        : realCreateElement(tagName)) as typeof document.createElement);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() }) as unknown as ImageBitmap),
    );

    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: SHRINK_FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    vi.mocked(listImages).mockResolvedValue([]);
    vi.mocked(getDeployLinks).mockResolvedValue([]); // admin: auto-publish finds nothing
    vi.mocked(uploadImage).mockResolvedValue({
      success: true,
      image: {
        path: 'images/photo.jpg',
        name: 'photo.jpg',
        size: 315000,
        mimeType: 'image/jpeg',
        sha: 'sha',
        updatedAt: null,
      },
      error: null,
    });

    const { container } = renderEditorViewInRouter(
      <>
        <I18nProvider>
          <AuthProvider>
            <EditorView
              owner="octocat"
              repo="site"
              path="index.html"
              backTo="/pages"
              backLabel="Pages"
            />
          </AuthProvider>
        </I18nProvider>
      </>,
    );

    await screen.findByRole('textbox'); // the img row's src field — the page is loaded
    const picker = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(picker).not.toBeNull();
    fireEvent.change(picker, {
      target: { files: [new File([new Uint8Array(3 * 1024 * 1024)], 'photo.jpg', { type: 'image/jpeg' })] },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(screen.getByText('Photo shrunk from 3.0 MB to 0.3 MB.')).not.toBeNull();
    });
  });
});

/** Renders children under a memory router at /editor (useBlocker requires a data router). */
function renderEditorViewInRouter(children: ReactNode) {
  const router = createMemoryRouter(
    [{ path: '/editor', element: children }, { path: '/pages', element: <div>pages</div> }],
    { initialEntries: ['/editor'] },
  );
  return render(<RouterProvider router={router} />);
}
