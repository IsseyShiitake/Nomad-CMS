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
import { DomHtmlParser } from '@/services/htmlParser';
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

describe('describeSaveError images_missing (audit 2026-12-17, item 8)', () => {
  it('localizes the missing-uploaded-image save rejection in English and French', () => {
    expect(describeSaveError('images_missing', en)).toBe(
      'A photo you uploaded is missing from the review branch (the earlier change was rejected). Reload the page, or remove the photo and save again.',
    );
    expect(describeSaveError('images_missing', fr)).toBe(
      'Une photo que vous avez téléversée a disparu de la branche de validation (la modification précédente a été rejetée). Rechargez la page, ou retirez la photo et enregistrez à nouveau.',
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

  it('does not say "Live at" when the run settles with one platform failed (review finding 2)', async () => {
    await seedAndDirtyEditor();
    // The trigger started TWO platforms; the run settles as {success, error}.
    vi.mocked(publishRepository).mockResolvedValue({
      deployments: [
        { platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state: 'queued' },
        { platform: 'vercel', projectName: 'site', deploymentId: 'd3', state: 'queued' },
      ],
      failures: [],
    });
    vi.mocked(getDeployRun).mockResolvedValue({
      startedAt: '2026-12-14T00:00:00Z',
      deployments: [
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'success',
          url: 'https://site.pages.dev',
        },
        {
          platform: 'vercel',
          projectName: 'site',
          deploymentId: 'd3',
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

  it('does not say "Live at" when the trigger failed one platform even though the other succeeded (review 2026-12-15, finding 5)', async () => {
    await seedAndDirtyEditor();
    // The trigger started ONE deployment and failed the other platform:
    // publishing did not finish — "Live at" must never print, whatever
    // the started platform settles as.
    vi.mocked(publishRepository).mockResolvedValue({
      deployments: [
        { platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state: 'queued' },
      ],
      failures: [{ platform: 'vercel', error: 'build hook rejected' }],
    });
    vi.mocked(getDeployRun).mockResolvedValue({
      startedAt: '2026-12-15T00:00:00Z',
      deployments: [
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'success',
          url: 'https://site.pages.dev',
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

  it('does not say "Live at" when the polled run carries a failure next to a successful deployment (review 2026-12-15, finding 5)', async () => {
    await seedAndDirtyEditor();
    // The trigger started cleanly, but the run record carries a failure
    // — a successful deployment next to it must not read as live.
    vi.mocked(getDeployRun).mockResolvedValue({
      startedAt: '2026-12-15T00:00:00Z',
      deployments: [
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'success',
          url: 'https://site.pages.dev',
        },
      ],
      failures: [{ platform: 'vercel', error: 'platform token rejected' }],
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

    await screen.findByRole('textbox', { name: 'Image src' }); // the img row is loaded
    const picker = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(picker).not.toBeNull();
    fireEvent.change(picker, {
      target: { files: [new File([new Uint8Array(3 * 1024 * 1024)], 'photo.jpg', { type: 'image/jpeg' })] },
    });
    // Task 3: oversize picks are probed asynchronously before they are queued.
    await waitFor(() => expect(screen.getByText('photo.jpg')).not.toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(screen.getByText('Photo shrunk from 3.0 MB to 0.3 MB.')).not.toBeNull();
    });
  });
});

describe('EditorView save lock (review 2026-12-19)', () => {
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

  it('disables every element control while a save is in flight and re-enables them after', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', sha: 'sha-1', updatedAt: null,
      content: '<!doctype html><html><head></head><body><h1>Hello</h1></body></html>' });
    vi.mocked(listImages).mockResolvedValue([]);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    let finishSave!: (value: never) => void;
    vi.mocked(savePage).mockImplementationOnce(() => new Promise<never>((resolve) => { finishSave = resolve; }));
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
    const textarea = await waitFor(() => { const el = container.querySelector('textarea'); expect(el).not.toBeNull(); return el!; });
    fireEvent.change(textarea, { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(savePage).toHaveBeenCalledTimes(1));
    const panel = textarea.closest('fieldset') as HTMLFieldSetElement | null;
    expect(panel?.disabled).toBe(true);
    finishSave({ success: true, sha: 'sha-2', error: null } as never);
    await waitFor(() => expect(panel?.disabled).toBe(false));
  });

  it('announces its status messages to screen readers (review 2026-12-19, finding 13)', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', sha: 'sha-1', updatedAt: null,
      content: '<!doctype html><html><head></head><body><h1>Hello</h1></body></html>' });
    vi.mocked(listImages).mockResolvedValue([]);
    vi.mocked(getDeployLinks).mockResolvedValue([]);
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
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
    const textarea = await waitFor(() => { const el = container.querySelector('textarea'); expect(el).not.toBeNull(); return el!; });
    fireEvent.change(textarea, { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // "Page saved." must arrive as a status, not as plain text.
    await waitFor(() => {
      expect(screen.getAllByRole('status').some((el) => el.textContent === 'Page saved.')).toBe(true);
    });
  });

  it('tells assistive technology which element mode is active (review 2026-12-19, finding 13)', async () => {
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', sha: 'sha-1', updatedAt: null,
      content: '<!doctype html><html><head></head><body><h1>Hello</h1></body></html>' });
    vi.mocked(listImages).mockResolvedValue([]);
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
    await waitFor(() => { expect(container.querySelector('textarea')).not.toBeNull(); });

    expect(screen.getByRole('button', { name: 'Beacons', pressed: true })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Editable blocks', pressed: false })).not.toBeNull();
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

describe('EditorView rows keyed by uid (audit 2026-12-17)', () => {
  const TWO_IMAGES =
    '<!doctype html><html><head><title>T</title></head><body>' +
    '<img data-editable src="/a.png" alt="a"><img data-editable src="/b.png" alt="b">' +
    '</body></html>';

  const ADMIN_SESSION = {
    user: { id: 1, login: 'octocat', name: null, avatarUrl: null },
    kind: 'admin' as const,
    repoLock: null,
  };

  /** Parser-side expectation: after an img insert above /b.png, its
   * selector id shifts (nth-of-type renumbers) while its uid does not. */
  function bShiftsIdKeepsUid() {
    const standalone = new DomHtmlParser();
    const parsed = standalone.parse(TWO_IMAGES, 'editable');
    const bBefore = parsed.elements[1]!;
    const outcome = standalone.apply(parsed, {
      elementId: bBefore.id,
      type: 'insert-above',
      value: null,
      insertTag: 'img',
    });
    const bIdAfter = outcome.document!.elements.find((e) => e.uid === bBefore.uid)!.id;
    expect(bIdAfter).not.toBe(bBefore.id);
    return { bBefore, bIdAfter };
  }

  /** Renders the editor with two image rows, a picked file on the second
   * row, that row activated, and the preview iframe's inner document
   * stubbed (jsdom renders an empty about:blank frame) with the element's
   * CURRENT preview stamp carrying a scrollIntoView spy. */
  async function setupPickedActiveRow() {
    const { bBefore, bIdAfter } = bShiftsIdKeepsUid();
    vi.mocked(getSession).mockResolvedValue(ADMIN_SESSION);
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: TWO_IMAGES,
      sha: 'sha-1',
      updatedAt: null,
    });
    vi.mocked(listImages).mockResolvedValue([]);

    const { container } = renderEditorViewInRouter(
      <>
        <I18nProvider>
          <AuthProvider>
            <EditorView owner="octocat" repo="site" path="index.html" backTo="/pages" backLabel="Pages" />
          </AuthProvider>
        </I18nProvider>
      </>,
    );

    const srcInputs = await screen.findAllByRole('textbox', { name: 'Image src' });
    expect(srcInputs).toHaveLength(2);

    const stamp = document.createElement('div');
    const scrollSpy = vi.fn();
    (stamp as unknown as { scrollIntoView: typeof scrollSpy }).scrollIntoView = scrollSpy;
    stamp.setAttribute('data-cms-element-id', bBefore.id);
    const fakeDoc = document.implementation.createHTMLDocument('preview');
    fakeDoc.body.appendChild(stamp);
    const iframe = container.querySelector('iframe')!;
    Object.defineProperty(iframe, 'contentDocument', { value: fakeDoc });

    // Pick a file on the second row (/b.png) and activate that row.
    const rows = () => container.querySelectorAll('li.editor-element');
    const fileInput = rows()[1].querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: [new File([new Uint8Array(8)], 'photo.jpg', { type: 'image/jpeg' })] },
    });
    expect(screen.getByText('photo.jpg')).not.toBeNull();
    fireEvent.click(rows()[1]);
    expect(rows()[1].classList.contains('editor-element--active')).toBe(true);

    return { container, rows, bBefore, bIdAfter, stamp, scrollSpy };
  }

  /** Inserts an image ABOVE the second row's element (the row's own insert
   * control, tag switched to img): /b.png's selector id shifts. */
  function insertImageAboveSecondRow(container: HTMLElement) {
    const secondRow = container.querySelectorAll('li.editor-element')[1];
    fireEvent.change(secondRow.querySelector('.editor-element__insert select') as HTMLSelectElement, {
      target: { value: 'img' },
    });
    fireEvent.click(
      secondRow.querySelectorAll('.editor-element__insert button')[0],
    );
  }

  afterEach(() => {
    cleanup();
    vi.mocked(getSession).mockReset();
    vi.mocked(getPage).mockReset();
    vi.mocked(listImages).mockReset();
    vi.mocked(savePage).mockReset();
    vi.mocked(getDeployLinks).mockReset();
    vi.mocked(getDeployRun).mockReset();
    vi.mocked(publishRepository).mockReset();
    vi.mocked(uploadImage).mockReset();
  });

  it('a row that already has a picked file keeps its label across an insert', async () => {
    const { container } = await setupPickedActiveRow();

    insertImageAboveSecondRow(container);

    // The label must still sit on the /b.png row. Keyed by selector id, the
    // inserted element STEALS that key (it becomes the 2nd img), the old
    // row instance is reused for the placeholder, and /b.png's fresh row
    // loses the pick.
    const bRowAfter = Array.from(container.querySelectorAll('li.editor-element')).find(
      (row) =>
        (row.querySelector('input[aria-label="Image src"]') as HTMLInputElement | null)
          ?.value === '/b.png',
    );
    expect(bRowAfter).toBeDefined();
    expect(bRowAfter!.textContent).toContain('photo.jpg');
  });

  it('the active row stays the same element across an insert', async () => {
    const { container } = await setupPickedActiveRow();

    insertImageAboveSecondRow(container);

    const active = container.querySelector('li.editor-element--active');
    const activeSrc = active?.querySelector('input[aria-label="Image src"]') as HTMLInputElement;
    expect(activeSrc?.value).toBe('/b.png');
  });

  it('the preview scroll target follows the same element across an insert', async () => {
    const { container, bIdAfter, stamp, scrollSpy } = await setupPickedActiveRow();

    insertImageAboveSecondRow(container);
    // The reloaded preview re-stamps the shifted element with its NEW id.
    stamp.setAttribute('data-cms-element-id', bIdAfter);
    scrollSpy.mockClear();

    // The panel still scrolls the SAME element into view: the scroll target
    // resolves by uid to the element's current stamp, not the stale id.
    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalled();
    }, { timeout: 3000 });
  });
});
