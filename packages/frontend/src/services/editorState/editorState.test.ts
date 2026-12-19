/**
 * Tests for the editor controller's save retry behavior.
 *
 * Invariant: when a save fails AFTER images have been uploaded (e.g. a merge
 * conflict on the HTML commit), retrying must NOT re-upload the same images —
 * otherwise every retry orphans duplicate blobs in the repository. The
 * controller caches committed image paths per save attempt so retries reuse
 * them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPage, savePage } from '@/api';
import { ApiClientError } from '@/api/client';
import type { ImageAsset } from '@cms/shared';
import type { ImageManager } from '@/services/images';
import { DomHtmlParser } from '@/services/htmlParser';
import type { EditableDocument, EditableElement } from '@/services/htmlParser';
import { InMemoryEditorController } from './index';

vi.mock('@/api', () => ({
  getPage: vi.fn(),
  savePage: vi.fn(),
}));

const FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <h1>Hello</h1>
  <img src="/old.png" alt="old" />
</body></html>`;

describe('InMemoryEditorController save retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not re-upload images on retry after a merge conflict', async () => {
    const counter = { count: 0 };
    const imageManager: ImageManager = {
      uploadImage: async (): Promise<ImageAsset> => {
        counter.count += 1;
        return {
          path: 'images/uploaded.png',
          name: 'uploaded.png',
          size: 10,
          mimeType: 'image/png',
          sha: 'sha',
          updatedAt: null,
        };
      },
      listImages: async () => [],
    };

    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });

    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage('index.html', 'generic');
    const img = document.elements.find((element) => element.tagName === 'img')!;
    controller.registerImageUpload(
      img.id,
      new File([new Uint8Array([1])], 'pic.png', { type: 'image/png' }),
    );

    // First save: upload succeeds, HTML commit hits a merge conflict.
    vi.mocked(savePage).mockRejectedValueOnce(
      new ApiClientError(409, 'merge_conflict', 'remote changed'),
    );
    await controller.save();
    expect(controller.saveError).toBe('merge_conflict');
    expect(counter.count).toBe(1);

    // Retry: HTML commit succeeds. The image must NOT be re-uploaded.
    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(counter.count).toBe(1); // idempotent — no duplicate upload
    expect(controller.isDirty).toBe(false);

    // The committed content must reference the uploaded image path.
    const committedContent = vi.mocked(savePage).mock.calls[1]![3];
    expect(committedContent).toContain('images/uploaded.png');
  });
});

describe('InMemoryEditorController dirty state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the dirty flag when a later edit fails', async () => {
    const imageManager: ImageManager = {
      uploadImage: async () => {
        throw new Error('not used');
      },
      listImages: async () => [],
    };

    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });

    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage('index.html', 'generic');
    const h1 = document.elements.find((element) => element.tagName === 'h1')!;
    const img = document.elements.find((element) => element.tagName === 'img')!;

    // A successful edit marks the document dirty.
    const ok = controller.applyEdit({ elementId: h1.id, type: 'edit-text', value: 'Changed' });
    expect(ok.error).toBeNull();
    expect(controller.isDirty).toBe(true);

    // A failed edit must NOT clear the dirty flag — otherwise the Save
    // button (disabled while !isDirty) locks the user out of saving.
    const failed = controller.applyEdit({ elementId: img.id, type: 'edit-text', value: 'x' });
    // Parser messages surface as machine codes the UI localizes.
    expect(failed.error).toBe('text_edit_not_for_images');
    expect(controller.isDirty).toBe(true);
    expect(controller.saveError).toBe('text_edit_not_for_images');
  });
});

describe('InMemoryEditorController save/undo race', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores undo while a save is in flight (the save commits its snapshot)', async () => {
    const imageManager: ImageManager = {
      uploadImage: async () => {
        throw new Error('not used');
      },
      listImages: async () => [],
    };
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });

    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage('index.html', 'generic');
    const h1 = document.elements.find((element) => element.tagName === 'h1')!;
    const img = document.elements.find((element) => element.tagName === 'img')!;

    // Two edits → two undo snapshots.
    controller.applyEdit({ elementId: h1.id, type: 'edit-text', value: 'First' });
    controller.applyEdit({ elementId: img.id, type: 'replace-image', value: 'images/new.png' });
    expect(controller.canUndo).toBe(true);

    // Park the save on a pending promise; undo arrives mid-flight.
    // (ES2022 lib: executor form — Promise.withResolvers is ES2024.)
    let saveResolve!: (value: never) => void;
    const saveDone = new Promise<never>((resolve) => {
      saveResolve = resolve;
    });
    vi.mocked(savePage).mockImplementationOnce(() => saveDone);
    const saving = controller.save();
    expect(controller.isSaving).toBe(true);

    controller.undo();
    // The undo is ignored while saving: the document still holds both edits
    // (what the in-flight save is committing).
    expect(controller.document?.elements.find((e) => e.id === img.id)).toBeDefined();
    expect(controller.canUndo).toBe(true);

    saveResolve({ success: true, sha: 'sha-2', error: null } as never);
    await saving;
    expect(controller.isSaving).toBe(false);
    expect(controller.isDirty).toBe(false);
  });
});

describe('InMemoryEditorController save guards', () => {
  const noUploads: ImageManager = {
    uploadImage: async () => {
      throw new Error('should not upload');
    },
    listImages: async () => [],
  };

  async function loadedController(content: string) {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: noUploads,
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content,
      sha: 'sha-1',
      updatedAt: null,
    });
    await controller.loadPage('index.html', 'generic');
    return controller;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks saving while an inserted image still has the placeholder src', async () => {
    const controller = await loadedController(FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;

    const outcome = controller.applyEdit({
      elementId: img.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();

    await controller.save();
    expect(controller.saveError).toBe('placeholder_image');
    expect(controller.isDirty).toBe(true);
    // Nothing reached the backend.
    expect(savePage).not.toHaveBeenCalled();
  });

  it('allows saving when the placeholder image has a pending upload', async () => {
    const controller = await loadedController(FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });

    // Element ids re-qualify with :nth-of-type once a same-tag sibling is
    // added, so locate the inserted image by its placeholder src.
    const inserted = controller.document!.elements.find(
      (e) => e.src === '/__cms-placeholder__.png',
    )!;
    controller.registerImageUpload(
      inserted.id,
      new File([new Uint8Array([1])], 'pic.png', { type: 'image/png' }),
    );
    const uploadManager: ImageManager = {
      uploadImage: async () => ({
        path: 'images/pic.png',
        name: 'pic.png',
        size: 1,
        mimeType: 'image/png',
        sha: 'sha',
        updatedAt: null,
      }),
      listImages: async () => [],
    };
    (controller as unknown as { imageManager: ImageManager }).imageManager = uploadManager;

    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(savePage).toHaveBeenCalledTimes(1);
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('images/pic.png');
  });

  it('blocks saving while an inserted element still carries its placeholder text', async () => {
    const controller = await loadedController(FIXTURE);
    const h1 = controller.document!.elements.find((e) => e.tagName === 'h1')!;
    const outcome = controller.applyEdit({
      elementId: h1.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();

    await controller.save();
    expect(controller.saveError).toBe('placeholder_text');
    expect(savePage).not.toHaveBeenCalled();
  });

  it('saves normally once the placeholder text is edited', async () => {
    const controller = await loadedController(FIXTURE);
    const h1 = controller.document!.elements.find((e) => e.tagName === 'h1')!;
    controller.applyEdit({ elementId: h1.id, type: 'insert-below', value: null, insertTag: 'p' });
    const inserted = controller.document!.elements.find(
      (e) => e.tagName === 'p' && e.id !== h1.id,
    )!;
    controller.applyEdit({ elementId: inserted.id, type: 'edit-text', value: 'Real content' });

    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(controller.isDirty).toBe(false);
  });
});

describe('InMemoryEditorController flatten detection', () => {
  const MARKUP_FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <h1>Hello</h1>
  <p>Call <a href="tel:+331">+33 1</a> or write to <a href="mailto:a@b.fr">a@b.fr</a>.</p>
</body></html>`;

  const SHIFT_FIXTURE = '<!doctype html><html><head></head><body><h1>Hello</h1><p>Intro</p><p><a href="/x">Call us</a> today</p></body></html>';
  const linkedOf = (c: InMemoryEditorController) => c.document!.elements.find((e) => (e.textContent ?? '').includes('Call us'))!;

  async function markupController(fixture = MARKUP_FIXTURE) {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async () => {
          throw new Error('no uploads here');
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: fixture,
      sha: 'sha-1',
      updatedAt: null,
    });
    await controller.loadPage('index.html', 'generic');
    return controller;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('flags an edit to an element that contained links', async () => {
    const controller = await markupController();
    expect(controller.flattenedMarkupEdits()).toEqual([]);

    const linked = controller.document!.elements.find((e) =>
      e.textContent?.includes('Call'),
    )!;
    controller.applyEdit({ elementId: linked.id, type: 'edit-text', value: 'Call us.' });

    const flagged = controller.flattenedMarkupEdits();
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.tagName).toBe('p');
    expect(flagged[0]!.preview).toContain('Call');
  });

  it('does not flag edits to plain elements or untouched markup elements', async () => {
    const controller = await markupController();
    const h1 = controller.document!.elements.find((e) => e.tagName === 'h1')!;
    controller.applyEdit({ elementId: h1.id, type: 'edit-text', value: 'New heading' });
    // The linked paragraph still has its markup and was not edited.
    expect(controller.flattenedMarkupEdits()).toEqual([]);
  });

  it('clears detection after a successful save (the flattening is committed)', async () => {
    const controller = await markupController();
    const linked = controller.document!.elements.find((e) =>
      e.textContent?.includes('Call'),
    )!;
    controller.applyEdit({ elementId: linked.id, type: 'edit-text', value: 'Call us.' });
    expect(controller.flattenedMarkupEdits()).toHaveLength(1);

    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(controller.flattenedMarkupEdits()).toEqual([]);
  });

  it('survives id shifts from later structural edits (audit 2026-11-15)', async () => {
    const controller = await markupController();
    const linked = controller.document!.elements.find((e) =>
      e.textContent?.includes('Call'),
    )!;
    controller.applyEdit({ elementId: linked.id, type: 'edit-text', value: 'Call us.' });

    // Inserting a paragraph ABOVE shifts every following id (nth-of-type
    // selectors) — the old save-time id matching lost the flagged element.
    const h1 = controller.document!.elements.find((e) => e.tagName === 'h1')!;
    controller.applyEdit({
      elementId: h1.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });

    // The edited element (whose markup will flatten) is STILL flagged.
    const flagged = controller.flattenedMarkupEdits();
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.tagName).toBe('p');
    expect(flagged[0]!.preview).toContain('Call');
  });

  it('flags a text edit to a structural block container (audit 2026-11-15)', async () => {
    // A data-editable-block container holding h1/p/img: one edit replaces
    // the whole subtree with plain text — the save confirm must fire.
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async () => {
          throw new Error('no uploads here');
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content:
        '<html><body><section data-editable-block><h1>Title</h1><p>Copy</p><img src="a.png"></section></body></html>',
      sha: 'sha-1',
      updatedAt: null,
    });
    await controller.loadPage('index.html', 'editable');

    const block = controller.document!.elements.find((e) => e.tagName === 'section')!;
    const outcome = controller.applyEdit({ elementId: block.id, type: 'edit-text', value: 'Plain' });
    expect(outcome.error).toBeNull();

    const flagged = controller.flattenedMarkupEdits();
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.tagName).toBe('section');
    expect(flagged[0]!.preview).toContain('Title');
  });

  it('un-records the flatten risk when the edit is undone', async () => {
    const controller = await markupController();
    const linked = controller.document!.elements.find((e) =>
      e.textContent?.includes('Call'),
    )!;
    controller.applyEdit({ elementId: linked.id, type: 'edit-text', value: 'Call us.' });
    expect(controller.flattenedMarkupEdits()).toHaveLength(1);

    controller.undo();
    expect(controller.flattenedMarkupEdits()).toEqual([]);
    // The document is back to the pre-edit state.
    expect(controller.document!.elements.find((e) => e.textContent?.includes('a@b.fr'))).toBeDefined();
  });

  it('prunes the flatten risk when the edited element is deleted (N4)', async () => {
    const controller = await markupController();
    const linked = controller.document!.elements.find((e) =>
      e.textContent?.includes('Call'),
    )!;
    controller.applyEdit({ elementId: linked.id, type: 'edit-text', value: 'Call us.' });
    expect(controller.flattenedMarkupEdits()).toHaveLength(1);

    // Deleting the edited element removes it from the pending change — the
    // save confirm must not keep asking about markup that is already gone.
    controller.applyEdit({ elementId: linked.id, type: 'delete', value: null });
    expect(controller.flattenedMarkupEdits()).toEqual([]);
  });

  it('keeps the flatten warning when a later-inserted neighbour is deleted', async () => {   // test A
    const controller = await markupController(SHIFT_FIXTURE);
    const linkedId = linkedOf(controller).id;        // captured before the edit changes its text
    controller.applyEdit({ elementId: linkedId, type: 'edit-text', value: 'Plain' });
    expect(controller.flattenedMarkupEdits()).toHaveLength(1);
    controller.applyEdit({ elementId: linkedId, type: 'insert-above', value: null, insertTag: 'p' });
    const inserted = controller.document!.elements.find((e) => e.textContent === 'New p')!;
    // The defect's mechanism: the inserted paragraph now carries the edited one's old id.
    expect(inserted.id).toBe(linkedId);
    controller.applyEdit({ elementId: inserted.id, type: 'delete', value: null });
    expect(controller.document!.elements.some((e) => e.textContent === 'Plain')).toBe(true);
    expect(controller.flattenedMarkupEdits()).toHaveLength(1);
  });

  it('drops the stale flatten warning when the edited element is deleted after an insert', async () => {   // test B
    const controller = await markupController(SHIFT_FIXTURE);
    const linkedId = linkedOf(controller).id;
    controller.applyEdit({ elementId: linkedId, type: 'edit-text', value: 'Plain' });
    controller.applyEdit({ elementId: linkedId, type: 'insert-above', value: null, insertTag: 'p' });
    const edited = controller.document!.elements.find((e) => e.textContent === 'Plain')!;
    controller.applyEdit({ elementId: edited.id, type: 'delete', value: null });
    expect(controller.flattenedMarkupEdits()).toHaveLength(0);
  });
});

describe('InMemoryEditorController cleared image src (audit 2026-11-15 papercut)', () => {
  const noUploads: ImageManager = {
    uploadImage: async () => {
      throw new Error('should not upload');
    },
    listImages: async () => [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lets the src be cleared and blocks committing the source-less image', async () => {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: noUploads,
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    await controller.loadPage('index.html', 'generic');
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;

    // Clearing the src field is accepted (previously rejected with an error).
    const outcome = controller.applyEdit({ elementId: img.id, type: 'replace-image', value: '' });
    expect(outcome.error).toBeNull();
    expect(controller.document!.elements.find((e) => e.id === img.id)?.src).toBe('');

    // But committing a source-less image is blocked with its own code.
    await controller.save();
    expect(controller.saveError).toBe('image_src_missing');
    expect(savePage).not.toHaveBeenCalled();
  });
});

describe('InMemoryEditorController image listing (audit 2026-11-15)', () => {
  it('loads repository images for the reuse picker and survives listing failures', async () => {
    const assets: ImageAsset[] = [
      { path: 'images/hero.png', name: 'hero.png', size: 10, mimeType: 'image/png', sha: 'a', updatedAt: null },
    ];
    let failing = false;
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async () => {
          throw new Error('not used');
        },
        listImages: async () => {
          if (failing) throw new Error('listing down');
          return assets;
        },
      },
    });

    await controller.loadImages();
    expect(controller.images).toEqual(assets);

    failing = true;
    await controller.loadImages();
    expect(controller.images).toEqual([]); // additive: failure just empties it
  });
});

describe('InMemoryEditorController save writes page-relative image srcs (audit 2026-12-14, T8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** A page whose img will get an uploaded photo. */
  const BLOG_FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <img src="/old.png" alt="hero" />
</body></html>`;

  function makeController() {
    const imageManager: ImageManager = {
      uploadImage: async (): Promise<ImageAsset> => ({
        path: 'images/cat.jpg',
        name: 'cat.jpg',
        size: 10,
        mimeType: 'image/jpeg',
        sha: 'sha',
        updatedAt: null,
      }),
      listImages: async () => [],
    };
    return new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });
  }

  async function saveWithUpload(pagePath: string, fixture: string): Promise<string> {
    const controller = makeController();
    vi.mocked(getPage).mockResolvedValue({
      path: pagePath,
      content: fixture,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage(pagePath, 'generic');
    const img = document.elements.find((element) => element.tagName === 'img')!;
    controller.registerImageUpload(
      img.id,
      new File([new Uint8Array([1])], 'cat.jpg', { type: 'image/jpeg' }),
    );
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(controller.saveError).toBeNull();
    return vi.mocked(savePage).mock.calls[0]![3];
  }

  it('commits ../images/cat.jpg on blog/post.html and resolves to the repository root', async () => {
    const committedContent = await saveWithUpload('blog/post.html', BLOG_FIXTURE);

    expect(committedContent).toContain('src="../images/cat.jpg"');
    expect(committedContent).toContain('alt="hero"');
    // The browser resolves the relative src against the page's folder, so
    // the raw asset route at the repository root is what it hits.
    const src = /src="([^"]+)"/.exec(committedContent)![1]!;
    const resolved = new URL(src, 'http://localhost/api/repositories/octocat/site/raw/blog/')
      .pathname;
    expect(resolved.endsWith('/raw/images/cat.jpg')).toBe(true);
  });

  it('commits images/cat.jpg unchanged on a root page', async () => {
    const committedContent = await saveWithUpload('index.html', BLOG_FIXTURE);
    expect(committedContent).toContain('src="images/cat.jpg"');
    expect(committedContent).not.toContain('../images/cat.jpg');
  });

  it('commits ../../images/cat.jpg two folders deep', async () => {
    const committedContent = await saveWithUpload('blog/2026/post.html', BLOG_FIXTURE);
    expect(committedContent).toContain('src="../../images/cat.jpg"');
  });
});

describe('InMemoryEditorController queued photos follow their own image (audit 2026-12-14, D5)', () => {
  /** Upload stub that answers by file name. */
  function imageManagerByFile(): ImageManager {
    return {
      uploadImage: async (_owner: string, _repo: string, file: File): Promise<ImageAsset> => ({
        path: `images/${file.name}`,
        name: file.name,
        size: 10,
        mimeType: 'image/jpeg',
        sha: `sha-${file.name}`,
        updatedAt: null,
      }),
      listImages: async () => [],
    };
  }

  const PAGE_FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <h1>Hello</h1>
  <img src="/old.png" alt="old" />
</body></html>`;

  const GALLERY_FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <figure><img src="/a.png" alt="A"></figure>
  <figure><img src="/b.png" alt="B"></figure>
</body></html>`;

  async function loadedController(
    fixture: string,
    pagePath = 'index.html',
  ): Promise<InMemoryEditorController> {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: imageManagerByFile(),
    });
    vi.mocked(getPage).mockResolvedValue({
      path: pagePath,
      content: fixture,
      sha: 'sha-1',
      updatedAt: null,
    });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.loadPage(pagePath, 'generic');
    return controller;
  }

  function file(name: string): File {
    return new File([new Uint8Array([1])], name, { type: 'image/jpeg' });
  }

  /** Parks the next savePage call; call resolve() to let the save finish. */
  function parkSave() {
    let resolve!: (value: never) => void;
    const parked = new Promise<never>((done) => { resolve = done; });
    vi.mocked(savePage).mockImplementationOnce(() => parked);
    return { resolve: (value: never) => resolve(value) };
  }
  const h1Of = (c: InMemoryEditorController) => c.document!.elements.find((e) => e.tagName === 'h1')!;
  const imgOf = (c: InMemoryEditorController) => c.document!.elements.find((e) => e.tagName === 'img')!;

  /** The element(s) of `doc` whose uid was not in `previous`. */
  function newElements(previous: EditableDocument, doc: EditableDocument): EditableElement[] {
    const before = new Set(previous.elements.map((e) => e.uid));
    return doc.elements.filter((e) => !before.has(e.uid));
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('T1: insert, pick, delete — save succeeds with zero uploads', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const doc = controller.document!;
    const fresh = doc.elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    controller.registerImageUpload(fresh.id, file('cat.jpg'));
    const del = controller.applyEdit({
      elementId: fresh.id, type: 'delete', value: null,
    });
    expect(del.error).toBeNull();

    await controller.save();
    expect(controller.saveError).toBeNull();
    // The placeholder was deleted before the save: no upload, no committed photo.
    expect(savePage).toHaveBeenCalledTimes(1);
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).not.toContain('images/cat.jpg');
    expect(committed).not.toContain('/__cms-placeholder__.png');
  });

  it('T1-undo: insert, pick, delete, undo — the save uploads the file once', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const fresh = controller.document!.elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    controller.registerImageUpload(fresh.id, file('cat.jpg'));
    controller.applyEdit({ elementId: fresh.id, type: 'delete', value: null });
    controller.undo();

    await controller.save();
    expect(controller.saveError).toBeNull();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('images/cat.jpg');
  });

  it('T2: insert, pick, undo — save succeeds with zero uploads and no new image', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const fresh = controller.document!.elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    controller.registerImageUpload(fresh.id, file('cat.jpg'));
    controller.undo();

    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(savePage).toHaveBeenCalledTimes(1);
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).not.toContain('images/cat.jpg');
    expect(committed).not.toContain('/__cms-placeholder__.png');
  });

  it('T2-redo: a re-inserted element is fresh — no queued file follows it', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const fresh = controller.document!.elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    const freshUid = fresh.uid;
    controller.registerImageUpload(fresh.id, file('cat.jpg'));
    controller.undo();
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const redo = controller.document!.elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    expect(redo.uid).not.toBe(freshUid);

    await controller.save();
    // The fresh placeholder has no queued file: the save is blocked by the
    // placeholder guard, and nothing is uploaded.
    expect(controller.saveError).toBe('placeholder_image');
    expect(savePage).not.toHaveBeenCalled();
  });

  it('T3: a picked file, then replace-image — the later choice wins, zero uploads', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.registerImageUpload(img.id, file('cat.jpg'));
    const outcome = controller.applyEdit({
      elementId: img.id, type: 'replace-image', value: 'images/old.png',
    });
    expect(outcome.error).toBeNull();

    await controller.save();
    expect(controller.saveError).toBeNull();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('src="images/old.png"');
    expect(committed).not.toContain('images/cat.jpg');
  });

  it('T4: two queued photos land on their own images in a wrapper grid', async () => {
    const controller = await loadedController(GALLERY_FIXTURE);
    const before = controller.document!;
    const b = before.elements.find((e) => e.src === '/b.png')!;

    // Insert below B, queue cat.jpg for the new row.
    controller.applyEdit({ elementId: b.id, type: 'insert-below', value: null, insertTag: 'img' });
    const afterFirst = controller.document!;
    const below = newElements(before, afterFirst)[0]!;
    controller.registerImageUpload(below.id, file('cat.jpg'));

    // Insert above B (B's id may have shifted; find it by uid), queue dog.png.
    const bNow = controller.document!.elements.find((e) => e.uid === b.uid)!;
    controller.applyEdit({ elementId: bNow.id, type: 'insert-above', value: null, insertTag: 'img' });
    const above = newElements(afterFirst, controller.document!)[0]!;
    controller.registerImageUpload(above.id, file('dog.png'));

    await controller.save();
    expect(controller.saveError).toBeNull();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    const srcs = Array.from(committed.matchAll(/src="([^"]+)"/g)).map((m) => m[1]);
    expect(srcs).toEqual(['/a.png', 'images/dog.png', '/b.png', 'images/cat.jpg']);
    expect(committed).toContain('src="/b.png" alt="B"');
  });

  it('T4b: a second save after filling every placeholder commits exactly once', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'insert-below', value: null, insertTag: 'img' });
    const fresh = controller.document!.elements.find((e) => e.src === '/__cms-placeholder__.png')!;

    await controller.save();
    expect(controller.saveError).toBe('placeholder_image');
    expect(savePage).not.toHaveBeenCalled();

    const imgNow = controller.document!.elements.find((e) => e.src === '/old.png')!;
    controller.registerImageUpload(imgNow.id, file('cat.jpg'));
    controller.registerImageUpload(fresh.id, file('dog.png'));
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(savePage).toHaveBeenCalledTimes(1);
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('images/cat.jpg');
    expect(committed).toContain('images/dog.png');
  });

  it('skips a stale queued entry instead of throwing', async () => {
    const controller = await loadedController(PAGE_FIXTURE);
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.registerImageUpload(img.id, file('cat.jpg'));
    // Replace the document with one that no longer contains the element
    // without going through applyEdit (no pruning ran).
    controller.updateDocument(
      new DomHtmlParser().parse(
        '<!doctype html><html><body><h1>Only</h1></body></html>',
        'generic',
      ),
    );

    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(savePage).toHaveBeenCalledTimes(1);
  });

  it('ignores a text edit made while a save is in flight', async () => {           // test A
    const controller = await loadedController(PAGE_FIXTURE);
    controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'First' });
    const parked = parkSave();
    const saving = controller.save();
    expect(controller.isSaving).toBe(true);
    const typed = controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'First and more' });
    expect(typed.error).toBeNull();
    expect(h1Of(controller).textContent).toBe('First');        // the keystroke never entered the document
    parked.resolve({ success: true, sha: 'sha-2', error: null } as never);
    await saving;
    expect(h1Of(controller).textContent).toBe('First');
    expect(controller.isDirty).toBe(false);
  });

  it('keeps a photo queued during the save and uploads it on the next save', async () => {   // test B
    const controller = await loadedController(PAGE_FIXTURE);
    controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'First' });
    const parked = parkSave();
    const saving = controller.save();
    expect(controller.isSaving).toBe(true);
    controller.registerImageUpload(imgOf(controller).id, file('pic.jpg'));   // picked while GitHub commits
    parked.resolve({ success: true, sha: 'sha-2', error: null } as never);
    await saving;
    expect(controller.isDirty).toBe(true);                     // Save stays enabled
    await controller.save();
    expect(vi.mocked(savePage).mock.calls.at(-1)![3]).toContain('images/pic.jpg');
  });

  it('keeps a photo re-picked for the same image during the save', async () => {   // test C
    let releaseUpload!: () => void;
    const gate = new Promise<void>((done) => { releaseUpload = done; });
    const uploads: string[] = [];
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        // Same asset shape as imageManagerByFile; the first upload waits at the gate.
        uploadImage: async (_owner, _repo, upload: File) => {
          uploads.push(upload.name);
          if (uploads.length === 1) await gate;
          return { path: `images/${upload.name}`, name: upload.name, size: 10, mimeType: 'image/jpeg', sha: `sha-${upload.name}`, updatedAt: null };
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', content: PAGE_FIXTURE, sha: 'sha-1', updatedAt: null });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.loadPage('index.html', 'generic');
    controller.registerImageUpload(imgOf(controller).id, file('first.jpg'));
    const saving = controller.save();                          // parks inside the upload of first.jpg
    expect(controller.isSaving).toBe(true);
    expect(uploads).toEqual(['first.jpg']);
    controller.registerImageUpload(imgOf(controller).id, file('second.jpg'));
    releaseUpload();
    await saving;
    expect(uploads).toEqual(['first.jpg']);
    expect(controller.isDirty).toBe(true);
    await controller.save();
    expect(uploads).toEqual(['first.jpg', 'second.jpg']);
    expect(vi.mocked(savePage).mock.calls.at(-1)![3]).toContain('images/second.jpg');
  });

  it('uploads the re-picked photo when the save is retried after a failed commit', async () => {   // test E
    let releaseUpload!: () => void;
    const gate = new Promise<void>((done) => { releaseUpload = done; });
    const uploads: string[] = [];
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        // Same asset shape as imageManagerByFile; the first upload waits at the gate.
        uploadImage: async (_owner, _repo, upload: File) => {
          uploads.push(upload.name);
          if (uploads.length === 1) await gate;
          return { path: `images/${upload.name}`, name: upload.name, size: 10, mimeType: 'image/jpeg', sha: `sha-${upload.name}`, updatedAt: null };
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', content: PAGE_FIXTURE, sha: 'sha-1', updatedAt: null });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.loadPage('index.html', 'generic');
    controller.registerImageUpload(imgOf(controller).id, file('first.jpg'));
    const saving = controller.save();                          // parks inside the upload of first.jpg
    controller.registerImageUpload(imgOf(controller).id, file('second.jpg'));   // re-picked during that upload
    vi.mocked(savePage).mockRejectedValueOnce(new ApiClientError(502, 'upstream', 'GitHub had a bad moment'));
    releaseUpload();
    await saving;
    expect(controller.saveError).not.toBeNull();               // the first attempt died at the commit
    await controller.save();                                   // the retry
    expect(uploads).toEqual(['first.jpg', 'second.jpg']);
    const committed = vi.mocked(savePage).mock.calls.at(-1)![3];
    expect(committed).toContain('images/second.jpg');
    expect(committed).not.toContain('images/first.jpg');
  });

  it('clears a stale queue entry after a successful save', async () => {            // test D (characterization)
    const controller = await loadedController(PAGE_FIXTURE);
    controller.registerImageUpload(imgOf(controller).id, file('cat.jpg'));
    controller.updateDocument(new DomHtmlParser().parse('<!doctype html><html><body><h1>Only</h1></body></html>', 'generic'));
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(controller.isDirty).toBe(false);
  });

  it('T5: edit, pick for another image, undo — the save uploads the file once', async () => {   // test A
    const controller = await loadedController(PAGE_FIXTURE);
    controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'Changed' });
    controller.registerImageUpload(imgOf(controller).id, file('pic.jpg'));
    controller.undo();
    expect(h1Of(controller).textContent).toBe('Hello');
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[0]![3]).toContain('images/pic.jpg');
  });

  it('T5-repick: the later pick for the same image wins over the snapshot', async () => {      // test B
    const controller = await loadedController(PAGE_FIXTURE);
    controller.registerImageUpload(imgOf(controller).id, file('first.jpg'));
    controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'Changed' });
    controller.registerImageUpload(imgOf(controller).id, file('second.jpg'));
    controller.undo();
    await controller.save();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('images/second.jpg');
    expect(committed).not.toContain('images/first.jpg');
  });

  it('T5-repick after a failed save: undo brings the later pick back without the old path', async () => {
    const uploads: string[] = [];
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async (_owner, _repo, upload: File) => {
          uploads.push(upload.name);
          return { path: `images/${upload.name}`, name: upload.name, size: 10, mimeType: 'image/jpeg', sha: `sha-${upload.name}`, updatedAt: null };
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', content: PAGE_FIXTURE, sha: 'sha-1', updatedAt: null });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.loadPage('index.html', 'generic');
    controller.registerImageUpload(imgOf(controller).id, file('first.jpg'));
    vi.mocked(savePage).mockRejectedValueOnce(new ApiClientError(502, 'upstream', 'GitHub had a bad moment'));
    await controller.save();
    expect(controller.saveError).not.toBeNull();
    controller.applyEdit({ elementId: h1Of(controller).id, type: 'edit-text', value: 'Changed' });
    controller.registerImageUpload(imgOf(controller).id, file('second.jpg'));
    controller.undo();
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(uploads).toEqual(['first.jpg', 'second.jpg']);
    const committed = vi.mocked(savePage).mock.calls.at(-1)![3];
    expect(committed).toContain('images/second.jpg');
    expect(committed).not.toContain('images/first.jpg');
  });

  it('T5-cancel after a failed save: the cached path comes back with its own photo', async () => {
    const uploads: string[] = [];
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async (_owner, _repo, upload: File) => {
          uploads.push(upload.name);
          return { path: `images/${upload.name}`, name: upload.name, size: 10, mimeType: 'image/jpeg', sha: `sha-${upload.name}`, updatedAt: null };
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({ path: 'index.html', content: PAGE_FIXTURE, sha: 'sha-1', updatedAt: null });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.loadPage('index.html', 'generic');
    controller.registerImageUpload(imgOf(controller).id, file('first.jpg'));
    vi.mocked(savePage).mockRejectedValueOnce(new ApiClientError(502, 'upstream', 'GitHub had a bad moment'));
    await controller.save();
    expect(controller.saveError).not.toBeNull();
    controller.applyEdit({ elementId: imgOf(controller).id, type: 'replace-image', value: 'images/repo.jpg' });
    controller.undo();
    await controller.save();
    expect(controller.saveError).toBeNull();
    expect(uploads).toEqual(['first.jpg']);
    const committed = vi.mocked(savePage).mock.calls.at(-1)![3];
    expect(committed).toContain('images/first.jpg');
    expect(committed).not.toContain('images/repo.jpg');
  });

  it('T5-cancel: undoing a manual replace-image brings the cancelled photo back', async () => {   // test C (characterization)
    const controller = await loadedController(PAGE_FIXTURE);
    controller.registerImageUpload(imgOf(controller).id, file('cat.jpg'));
    controller.applyEdit({ elementId: imgOf(controller).id, type: 'replace-image', value: '/chosen.png' });
    controller.undo();
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[0]![3]).toContain('images/cat.jpg');
  });

  it('T5-delete: undo a delete, keep a photo picked meanwhile — both photos are saved', async () => {   // test D
    const controller = await loadedController(GALLERY_FIXTURE);
    const bySrc = (src: string) => controller.document!.elements.find((e) => e.src === src)!;
    controller.registerImageUpload(bySrc('/a.png').id, file('cat.jpg'));
    controller.applyEdit({ elementId: bySrc('/a.png').id, type: 'delete', value: null });
    controller.registerImageUpload(bySrc('/b.png').id, file('dog.jpg'));
    controller.undo();
    await controller.save();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    expect(committed).toContain('images/cat.jpg');
    expect(committed).toContain('images/dog.jpg');
  });
});

describe('InMemoryEditorController text edits do not inject line breaks (audit 2026-12-14, T5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const T5_FIXTURE = `<!doctype html>
<html><head><title>T</title></head><body>
  <p>
    Welcome to our studio. We make things
    with care and ship them worldwide.
  </p>
  <h1>Everything else stays byte-identical</h1>
</body></html>`;

  it('a one-word edit commits the rendered text without <br> and without touching the rest', async () => {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async () => {
          throw new Error('no upload expected');
        },
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: T5_FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    const document = await controller.loadPage('index.html', 'generic');
    const p = document.elements.find((e) => e.tagName === 'p')!;

    // What the textarea shows is what the user edits: fix one word.
    const edited = p.textContent!.replace('We make things', 'We craft things');
    const outcome = controller.applyEdit({ elementId: p.id, type: 'edit-text', value: edited });
    expect(outcome.error).toBeNull();

    await controller.save();
    expect(controller.saveError).toBeNull();
    const committed = vi.mocked(savePage).mock.calls[0]![3];
    // Zero <br> injected into the paragraph, and the corrected wording.
    expect(committed).not.toContain('<br>');
    expect(committed).toContain('We craft things');
    // The file outside the paragraph is byte-identical to the source.
    expect(committed).toBe(
      T5_FIXTURE.replace(
        `<p>
    Welcome to our studio. We make things
    with care and ship them worldwide.
  </p>`,
        '<p>Welcome to our studio. We craft things with care and ship them worldwide.</p>',
      ),
    );
  });
});

describe('InMemoryEditorController review_closed mapping (audit 2026-12-14)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps a review_closed save rejection to a machine code and leaves the editor dirty', async () => {
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager: {
        uploadImage: async () => ({
          path: 'images/pic.png',
          name: 'pic.png',
          size: 10,
          mimeType: 'image/png',
          sha: 'sha',
          updatedAt: null,
        }),
        listImages: async () => [],
      },
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage('index.html', 'generic');
    const h1 = document.elements.find((element) => element.tagName === 'h1')!;
    controller.applyEdit({ elementId: h1.id, type: 'edit-text', value: 'Changed' });
    expect(controller.isDirty).toBe(true);

    // The admin approved or rejected the pending change while this save was
    // in flight: the backend answers 409 review_closed.
    vi.mocked(savePage).mockRejectedValueOnce(
      new ApiClientError(
        409,
        'review_closed',
        'This change was already reviewed while you were saving. Save again to submit it anew.',
      ),
    );
    await controller.save();

    // The code must surface as a machine code (the UI localizes it), never
    // as the raw English backend message.
    expect(controller.saveError).toBe('review_closed');
    // The save did not land: the editor stays dirty so the next save
    // submits the change anew as a fresh review.
    expect(controller.isDirty).toBe(true);
  });
});

describe('InMemoryEditorController shrink note (audit follow-up, D9)', () => {
  function makeController(imageManager: ImageManager): InMemoryEditorController {
    return new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });
  }

  async function loadAndQueue(controller: InMemoryEditorController, file: File) {
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    const document = await controller.loadPage('index.html', 'generic');
    const img = document.elements.find((element) => element.tagName === 'img')!;
    controller.registerImageUpload(img.id, file);
  }

  it('records the shrink sizes when the committed asset is smaller than the queued file', async () => {
    const imageManager: ImageManager = {
      uploadImage: async () => ({
        path: 'images/big.jpg',
        name: 'big.jpg',
        size: 315000,
        mimeType: 'image/jpeg',
        sha: 'sha',
        updatedAt: null,
      }),
      listImages: async () => [],
    };
    const controller = makeController(imageManager);
    await loadAndQueue(
      controller,
      new File([new Uint8Array(3 * 1024 * 1024)], 'big.jpg', { type: 'image/jpeg' }),
    );
    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });

    await controller.save();

    expect(controller.saveError).toBeNull();
    expect(controller.imageShrunkNote).toEqual({ fromBytes: 3 * 1024 * 1024, toBytes: 315000 });
  });

  it('records no note when the committed asset is not smaller than the queued file', async () => {
    const imageManager: ImageManager = {
      uploadImage: async () => ({
        path: 'images/small.png',
        name: 'small.png',
        size: 1024,
        mimeType: 'image/png',
        sha: 'sha',
        updatedAt: null,
      }),
      listImages: async () => [],
    };
    const controller = makeController(imageManager);
    await loadAndQueue(
      controller,
      new File([new Uint8Array(1024)], 'small.png', { type: 'image/png' }),
    );
    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });

    await controller.save();

    expect(controller.saveError).toBeNull();
    expect(controller.imageShrunkNote).toBeNull();
  });
});

describe('InMemoryEditorController missing-image guard (audit 2026-12-17, item 8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // mockClear leaves once-queues and implementations in place; a failed
    // test must not leak its unconsumed mocks into the next one.
    vi.mocked(getPage).mockReset();
    vi.mocked(savePage).mockReset();
  });

  function makeController() {
    const counter = { count: 0 };
    const imageManager: ImageManager = {
      uploadImage: async (): Promise<ImageAsset> => {
        counter.count += 1;
        return {
          path: 'images/uploaded.png',
          name: 'uploaded.png',
          size: 10,
          mimeType: 'image/png',
          sha: 'sha',
          updatedAt: null,
        };
      },
      listImages: async () => [],
    };
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'index.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });
    return { controller, counter };
  }

  async function loadWithPendingUpload(controller: InMemoryEditorController) {
    const document = await controller.loadPage('index.html', 'generic');
    const img = document.elements.find((element) => element.tagName === 'img')!;
    controller.registerImageUpload(
      img.id,
      new File([new Uint8Array([1])], 'pic.png', { type: 'image/png' }),
    );
  }

  it('sends the session uploaded-paths set on every save and keeps it across a successful save', async () => {
    const { controller } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });

    await controller.save();
    expect(vi.mocked(savePage).mock.calls[0]![5]).toEqual(['images/uploaded.png']);

    // A second save with nothing new pending still declares the photo — the
    // photo is still referenced by the page, so the follow-up A per-request
    // filter keeps it in the request (the set is kept and cleared only on
    // loadPage).
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual(['images/uploaded.png']);
  });

  it('clears the session set when a new document is loaded', async () => {
    const { controller } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[0]![5]).toEqual(['images/uploaded.png']);

    await controller.loadPage('index.html', 'generic');
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual([]);
  });

  it('re-uploads a pending file and retries once on 409 images_missing', async () => {
    const { controller, counter } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage)
      .mockRejectedValueOnce(new ApiClientError(409, 'images_missing', 'missing'))
      .mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });

    await controller.save();

    expect(controller.saveError).toBeNull();
    expect(counter.count).toBe(2); // the pending file was re-uploaded
    expect(vi.mocked(savePage)).toHaveBeenCalledTimes(2); // exactly one retry
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual(['images/uploaded.png']);
    expect(controller.isDirty).toBe(false);
  });

  it('surfaces 409 images_missing without retrying when nothing is pending', async () => {
    const { controller, counter } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage).mockResolvedValueOnce({ success: true, sha: 'sha-2', error: null });
    await controller.save(); // an earlier save uploaded the image
    expect(controller.saveError).toBeNull();

    // The next save has nothing pending — the branch was rebuilt without
    // the image uploaded earlier, and there is no local file to re-upload.
    vi.mocked(savePage).mockRejectedValueOnce(
      new ApiClientError(409, 'images_missing', 'missing'),
    );
    await controller.save();

    expect(controller.saveError).toBe('images_missing');
    expect(vi.mocked(savePage)).toHaveBeenCalledTimes(2); // no retry loop
    expect(counter.count).toBe(1); // no re-upload
  });

  it('omits a stale uploaded path from the request once the photo is removed from the page (audit 2026-12-17, follow-up A)', async () => {
    // Upload, save, remove the photo, save again. A stale path must not be
    // sent: the serialized page no longer references it, and the server's
    // 409 images_missing message's "remove the photo and save again" remedy
    // depends on the removed path dropping out of the request.
    const { controller } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });

    await controller.save(); // uploads the photo, src updated
    expect(vi.mocked(savePage).mock.calls[0]![5]).toEqual(['images/uploaded.png']);

    // Remove the photo from the page.
    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'delete', value: null });

    await controller.save(); // second save — the photo is gone from the page
    // The stale path must NOT be sent: the serialized page no longer
    // references it.
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual([]);
  });

  it('re-declares the uploaded path after undoing the removal of the photo (audit 2026-12-18, checkpoint 2c)', async () => {
    // Upload, save, remove the photo (the next save declares nothing), undo
    // the removal, save again. The session set must survive the save that
    // declared nothing: undo snapshots restore the document but not the
    // set, so pruning the set on a save would lose the path forever and
    // the item-8 guard would stop checking a photo the page references again.
    const { controller } = makeController();
    await loadWithPendingUpload(controller);
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });

    await controller.save();
    expect(vi.mocked(savePage).mock.calls[0]![5]).toEqual(['images/uploaded.png']);

    const img = controller.document!.elements.find((e) => e.tagName === 'img')!;
    controller.applyEdit({ elementId: img.id, type: 'delete', value: null });
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual([]);

    controller.undo();
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[2]![5]).toEqual(['images/uploaded.png']);
  });

  it('keeps a still-referenced uploaded path declared on a subfolder page (audit 2026-12-17, follow-up A)', async () => {
    // A page at blog/post.html whose uploaded photo lives at the repo root
    // (images/uploaded.png). The serialized content references it in
    // page-relative form (../images/uploaded.png). The per-request filter
    // must compare in the page-relative form — a naive
    // content.includes(repoPath) gets subfolder cases wrong.
    const counter = { count: 0 };
    const imageManager: ImageManager = {
      uploadImage: async (): Promise<ImageAsset> => {
        counter.count += 1;
        return {
          path: 'images/uploaded.png',
          name: 'uploaded.png',
          size: 10,
          mimeType: 'image/png',
          sha: 'sha',
          updatedAt: null,
        };
      },
      listImages: async () => [],
    };
    const controller = new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner: 'octocat',
      repo: 'site',
      imageManager,
    });
    vi.mocked(getPage).mockResolvedValue({
      path: 'blog/post.html',
      content: FIXTURE,
      sha: 'sha-1',
      updatedAt: null,
    });

    const document = await controller.loadPage('blog/post.html', 'generic');
    const img = document.elements.find((element) => element.tagName === 'img')!;
    controller.registerImageUpload(
      img.id,
      new File([new Uint8Array([1])], 'pic.png', { type: 'image/png' }),
    );
    vi.mocked(savePage).mockResolvedValue({ success: true, sha: 'sha-2', error: null });

    await controller.save();

    // The save must declare the REPOSITORY path (images/uploaded.png), not
    // the page-relative form (../images/uploaded.png) that the content
    // carries — the server checks repo paths against the branch tree.
    expect(vi.mocked(savePage).mock.calls[0]![5]).toEqual(['images/uploaded.png']);
    // Sanity: the serialized content does reference the page-relative form.
    expect(vi.mocked(savePage).mock.calls[0]![3]).toContain('../images/uploaded.png');

    // A second save with the photo still referenced must still declare it —
    // or the item-8 guard would silently stop checking anything.
    await controller.save();
    expect(vi.mocked(savePage).mock.calls[1]![5]).toEqual(['images/uploaded.png']);
  });
});
