/**
 * Component tests for the element editor row.
 *
 * Verifies the Phase 2 UI contract: text elements render an auto-growing
 * multi-line <textarea> that forwards newlines to onEditText, images keep
 * their single-line src field plus a localized browse button that opens
 * the hidden native file picker, and the queued-file placeholder is
 * localized in both locales.
 */
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditableElement } from '@/services/htmlParser';
import { I18nProvider, useI18n } from '@/i18n';
import { ElementEditor, type ElementEditorCallbacks } from './ElementEditor';

const TEXT_ELEMENT: EditableElement = {
  id: 'el--p',
  uid: 'u-text',
  tagName: 'p',
  textContent: 'Hello',
  src: null,
  alt: null,
  containsMarkup: false,
  selector: 'p',
};

const IMAGE_ELEMENT: EditableElement = {
  id: 'el--img',
  uid: 'u-image',
  tagName: 'img',
  textContent: null,
  src: '/old.png',
  alt: null,
  containsMarkup: false,
  selector: 'img',
};

function makeCallbacks(): ElementEditorCallbacks {
  return {
    onEditText: vi.fn(),
    onReplaceImage: vi.fn(),
    onImageFile: vi.fn(),
    onEditAlt: vi.fn(),
    onInsertAbove: vi.fn(),
    onInsertBelow: vi.fn(),
    onDelete: vi.fn(),
  };
}

/** Switches the provider's locale on mount (localStorage is unavailable in tests). */
function LocaleSetter({ locale, children }: { locale: 'en' | 'fr'; children: ReactNode }) {
  const { setLocale } = useI18n();
  useEffect(() => {
    setLocale(locale);
  }, [setLocale, locale]);
  return <>{children}</>;
}

function renderElement(
  element: EditableElement,
  locale: 'en' | 'fr' = 'en',
  isActive = false,
  onActivate: (id: string) => void = () => {},
) {
  return render(
    <I18nProvider>
      <LocaleSetter locale={locale}>
        <ul>
          <ElementEditor
            element={element}
            callbacks={makeCallbacks()}
            images={[]}
            isActive={isActive}
            onActivate={onActivate}
          />
        </ul>
      </LocaleSetter>
    </I18nProvider>,
  );
}

const MARKUP_ELEMENT: EditableElement = {
  id: 'el--p-link',
  uid: 'u-markup',
  tagName: 'p',
  textContent: 'Call +33 1 or write to a@b.fr.',
  src: null,
  alt: null,
  containsMarkup: true,
  selector: 'p:nth-of-type(2)',
};

/** Builds an oversize JPEG whose header lets Task 2's probe bound the decode. */
function oversizeJpegWithHeader(name: string, width: number, height: number): File {
  const header = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0,
    11,
    8,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    1,
    1,
    0x11,
    0,
    0xff,
    0xda,
  ]);
  return new File([header, new Uint8Array(1024 * 1024 + 1)], name, { type: 'image/jpeg' });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ElementEditor text elements', () => {
  it('renders a multi-line textarea and forwards newlines', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={TEXT_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const field = screen.getByRole('textbox');
    expect(field.tagName).toBe('TEXTAREA');

    fireEvent.change(field, { target: { value: 'Line1\nLine2' } });
    expect(callbacks.onEditText).toHaveBeenCalledWith('el--p', 'Line1\nLine2');
  });

  it('shows the current content as the textarea value', () => {
    renderElement(TEXT_ELEMENT);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Hello');
  });
});

describe('ElementEditor image elements', () => {
  it('keeps the src field as a single-line input', () => {
    renderElement(IMAGE_ELEMENT);

    const field = screen.getByRole('textbox', { name: 'Image src' });
    expect(field.tagName).toBe('INPUT');
    expect((field as HTMLInputElement).value).toBe('/old.png');
  });

  it('opens the hidden native picker from the localized browse button (EN)', () => {
    const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    renderElement(IMAGE_ELEMENT);

    // Localized visible label…
    expect(screen.getByText('Browse…')).not.toBeNull();
    // …and the empty-file placeholder.
    expect(screen.getByText('No file selected')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Upload image' }));
    expect(clickSpy).toHaveBeenCalledOnce();

    clickSpy.mockRestore();
  });

  it('localizes the browse button and placeholder in French', () => {
    renderElement(IMAGE_ELEMENT, 'fr');

    expect(screen.getByText('Parcourir…')).not.toBeNull();
    expect(screen.getByText('Aucun fichier sélectionné')).not.toBeNull();
  });

  it('queues the selected file under its element id', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['bytes'], 'photo.png', { type: 'image/png' });
    fireEvent.change(picker, { target: { files: [file] } });

    expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', file);
    // The queued filename replaces the placeholder.
    expect(screen.getByText('photo.png')).not.toBeNull();
  });
});

describe('ElementEditor existing-image picker (audit 2026-11-15)', () => {
  const IMAGES = [
    { path: 'images/hero.png', name: 'hero.png', size: 10, mimeType: 'image/png', sha: 'a', updatedAt: null },
    { path: 'images/logo.png', name: 'logo.png', size: 5, mimeType: 'image/png', sha: 'b', updatedAt: null },
  ];

  it('defaults the insert tag to p (audit papercut: was h1)', () => {
    renderElement(TEXT_ELEMENT);
    const insertSelect = screen.getByRole('combobox', { name: 'Insert type' }) as HTMLSelectElement;
    expect(insertSelect.value).toBe('p');
  });

  it('lists existing repository images and forwards the picked path', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={IMAGES}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const select = screen.getByRole('combobox', { name: 'Pick an existing image from the repository' });
    expect(select.tagName).toBe('SELECT');
    // Options: the placeholder plus one per existing image.
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.value);
    expect(options).toEqual(['', 'images/hero.png', 'images/logo.png']);

    fireEvent.change(select, { target: { value: 'images/logo.png' } });
    expect(callbacks.onReplaceImage).toHaveBeenCalledWith('el--img', 'images/logo.png');
  });

  it('is hidden when the repository has no images yet', () => {
    renderElement(IMAGE_ELEMENT);
    // The row still has the insert-type select; the PICKER must be absent.
    expect(screen.queryByRole('combobox', { name: 'Pick an existing image from the repository' })).toBeNull();
  });
});

describe('ElementEditor active state', () => {
  it('marks the row active only when isActive is set', () => {
    const { container, unmount } = renderElement(TEXT_ELEMENT, 'en', true);
    expect(container.querySelector('.editor-element--active')).not.toBeNull();
    unmount();

    const inactive = renderElement(TEXT_ELEMENT);
    expect(inactive.container.querySelector('.editor-element--active')).toBeNull();
  });

  it('calls onActivate with the element id when the row is clicked', () => {
    const onActivate = vi.fn();
    const { container } = renderElement(TEXT_ELEMENT, 'en', false, onActivate);
    fireEvent.click(container.querySelector('.editor-element')!);
    expect(onActivate).toHaveBeenCalledWith('el--p');
  });

  it('still calls onActivate when the click lands on a child control', () => {
    const onActivate = vi.fn();
    renderElement(TEXT_ELEMENT, 'en', false, onActivate);
    fireEvent.click(screen.getByRole('textbox'));
    expect(onActivate).toHaveBeenCalledWith('el--p');
  });
});

describe('ElementEditor inline-markup warning', () => {
  it('shows the contains-formatting badge only for markup elements', () => {
    renderElement(MARKUP_ELEMENT);
    expect(screen.getByText(/contains a link/i)).toBeTruthy();
    // No warning yet: the text has not been edited.
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns once the markup element\u2019s text is edited', () => {
    const view = renderElement(MARKUP_ELEMENT);
    expect(screen.queryByRole('alert')).toBeNull();

    // The parent re-renders the row with the edited (flattened) text.
    view.rerender(
      <I18nProvider>
        <LocaleSetter locale="en">
          <ul>
            <ElementEditor
              element={{ ...MARKUP_ELEMENT, textContent: 'Call us.', containsMarkup: false }}
              callbacks={makeCallbacks()}
              images={[]}
              isActive={false}
              onActivate={() => {}}
            />
          </ul>
        </LocaleSetter>
      </I18nProvider>,
    );
    expect(screen.getByRole('alert').textContent).toMatch(/plain text/i);
  });

  it('never shows the badge for plain elements', () => {
    renderElement(TEXT_ELEMENT);
    expect(screen.queryByText(/contains a link/i)).toBeNull();
  });
});

describe('ElementEditor file size gate (audit 2026-12-14, D7 + D9 shrink-at-save)', () => {
  it('queues an oversize JPEG pick — the browser shrinks it at save time (D9)', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4000, height: 3000, close: vi.fn() }) as unknown as ImageBitmap),
    );
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const oversize = new File([new Uint8Array(1024 * 1024 + 1)], 'photo.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(picker, { target: { files: [oversize] } });

    await waitFor(() => expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', oversize));
    expect(screen.queryByText('Image must be 1 MiB or smaller.')).toBeNull();
    expect(screen.getByText('photo.jpg')).not.toBeNull();
  });

  it('refuses an undecodable oversize JPEG at pick time with the unreadable copy', async () => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        throw new Error('decode failed');
      }),
    );
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const broken = new File([new Uint8Array(1024 * 1024 + 1)], 'broken.jpg', {
      type: 'image/jpeg',
    });
    fireEvent.change(picker, { target: { files: [broken] } });

    await screen.findByText(
      'This photo could not be read as an image. Try a JPG or PNG export.',
    );
    expect(callbacks.onImageFile).not.toHaveBeenCalled();
    expect(screen.queryByText('broken.jpg')).toBeNull();
  });

  it('probes an oversize photo with Task 2 bounded decode and closes the bitmap', async () => {
    const close = vi.fn();
    const decoder = vi.fn(
      async (_file: Blob, options?: ImageBitmapOptions) =>
        ({
          width: options?.resizeWidth ?? 4000,
          height: options?.resizeHeight ?? 3000,
          close,
        }) as unknown as ImageBitmap,
    );
    vi.stubGlobal('createImageBitmap', decoder);
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const oversize = oversizeJpegWithHeader('photo.jpg', 4000, 3000);
    fireEvent.change(picker, { target: { files: [oversize] } });

    await waitFor(() => expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', oversize));
    expect(decoder).toHaveBeenCalledWith(oversize, {
      imageOrientation: 'from-image',
      resizeWidth: 2000,
      resizeHeight: 1500,
      resizeQuality: 'high',
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('queues only the second file when a slow first probe resolves later', async () => {
    const pending = new Map<
      File,
      { resolve: (bitmap: ImageBitmap) => void; reject: (error: Error) => void }
    >();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        (file: Blob) =>
          new Promise<ImageBitmap>((resolve, reject) => {
            pending.set(file as File, { resolve, reject });
          }),
      ),
    );
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const first = new File([new Uint8Array(1024 * 1024 + 1)], 'first.jpg', {
      type: 'image/jpeg',
    });
    const second = new File([new Uint8Array(1024 * 1024 + 1)], 'second.jpg', {
      type: 'image/jpeg',
    });

    fireEvent.change(picker, { target: { files: [first] } });
    await waitFor(() => expect(pending.has(first)).toBe(true));
    fireEvent.change(picker, { target: { files: [second] } });
    await waitFor(() => expect(pending.has(second)).toBe(true));
    expect(screen.queryByText('first.jpg')).toBeNull();

    pending.get(second)!.resolve({ width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap);
    await waitFor(() => expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', second));
    pending.get(first)!.resolve({ width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(callbacks.onImageFile).toHaveBeenCalledOnce();
    expect(screen.getByText('second.jpg')).not.toBeNull();
    expect(screen.queryByText('first.jpg')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not show a stale probe failure after a newer under-cap pick', async () => {
    let failFirst: ((error: Error) => void) | undefined;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn((file: Blob) => {
        if ((file as File).name !== 'first.jpg') {
          return Promise.resolve({ width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap);
        }
        if (failFirst) return Promise.reject(new Error('decode failed'));
        return new Promise<ImageBitmap>((_resolve, reject) => {
          failFirst = reject;
        });
      }),
    );
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const first = new File([new Uint8Array(1024 * 1024 + 1)], 'first.jpg', {
      type: 'image/jpeg',
    });
    const small = new File(['bytes'], 'small.png', { type: 'image/png' });

    fireEvent.change(picker, { target: { files: [first] } });
    await waitFor(() => expect(failFirst).toBeDefined());
    fireEvent.change(picker, { target: { files: [small] } });
    expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', small);
    failFirst!(new Error('decode failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(callbacks.onImageFile).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('small.png')).not.toBeNull();
  });

  it('ignores a probe result that resolves after the row unmounts', async () => {
    let resolveProbe: ((bitmap: ImageBitmap) => void) | undefined;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(
        () =>
          new Promise<ImageBitmap>((resolve) => {
            resolveProbe = resolve;
          }),
      ),
    );
    const callbacks = makeCallbacks();
    const { unmount } = render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const oversize = new File([new Uint8Array(1024 * 1024 + 1)], 'photo.jpg', {
      type: 'image/jpeg',
    });

    fireEvent.change(picker, { target: { files: [oversize] } });
    await waitFor(() => expect(resolveProbe).toBeDefined());
    unmount();
    resolveProbe!({ width: 4000, height: 3000, close: vi.fn() } as unknown as ImageBitmap);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(callbacks.onImageFile).not.toHaveBeenCalled();
  });

  it('queues an under-cap file without touching createImageBitmap', () => {
    const decoder = vi.fn(async () => ({ width: 100, height: 100, close: vi.fn() }) as unknown as ImageBitmap);
    vi.stubGlobal('createImageBitmap', decoder);
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const under = new File(['bytes'], 'small.png', { type: 'image/png' });

    fireEvent.change(picker, { target: { files: [under] } });

    expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', under);
    expect(screen.getByText('small.png')).not.toBeNull();
    expect(decoder).not.toHaveBeenCalled();
  });

  it('still refuses an oversize GIF pick with imageTooLarge (a re-encode would drop the animation)', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const tooLargeGif = new File([new Uint8Array(1024 * 1024 + 1)], 'cat.gif', {
      type: 'image/gif',
    });
    fireEvent.change(picker, { target: { files: [tooLargeGif] } });

    expect(screen.getByText('Image must be 1 MiB or smaller.')).not.toBeNull();
    expect(callbacks.onImageFile).not.toHaveBeenCalled();
  });

  it('still queues a file at exactly 1 MiB', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    const atLimit = new File([new Uint8Array(1024 * 1024)], 'photo.png', {
      type: 'image/png',
    });
    fireEvent.change(picker, { target: { files: [atLimit] } });

    expect(callbacks.onImageFile).toHaveBeenCalledWith('el--img', atLimit);
  });
});

describe('ElementEditor picker writes page-relative paths (audit 2026-12-14, T8)', () => {
  const IMAGES = [
    { path: 'images/old.png', name: 'old.png', size: 10, mimeType: 'image/png', sha: 'a', updatedAt: null },
  ];

  it('converts the picked repository path relative to a nested page', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={IMAGES}
            pagePath="blog/post.html"
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const select = screen.getByRole('combobox', { name: 'Pick an existing image from the repository' });
    fireEvent.change(select, { target: { value: 'images/old.png' } });
    expect(callbacks.onReplaceImage).toHaveBeenCalledWith('el--img', '../images/old.png');
  });

  it('keeps the repository path verbatim on a root page', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={IMAGES}
            pagePath="index.html"
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const select = screen.getByRole('combobox', { name: 'Pick an existing image from the repository' });
    fireEvent.change(select, { target: { value: 'images/old.png' } });
    expect(callbacks.onReplaceImage).toHaveBeenCalledWith('el--img', 'images/old.png');
  });

  it('keeps a hand-typed src verbatim on a nested page', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={IMAGES}
            pagePath="blog/post.html"
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const field = screen.getByRole('textbox', { name: 'Image src' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'images/typed.png' } });
    expect(callbacks.onReplaceImage).toHaveBeenCalledWith('el--img', 'images/typed.png');
  });

  it('offers a labeled alternative-text input that forwards edits (accessibility)', () => {
    const callbacks = makeCallbacks();
    render(
      <I18nProvider>
        <ul>
          <ElementEditor
            element={IMAGE_ELEMENT}
            callbacks={callbacks}
            images={[]}
            isActive={false}
            onActivate={() => {}}
          />
        </ul>
      </I18nProvider>,
    );

    const alt = screen.getByRole('textbox', { name: 'Alternative text (accessibility)' });
    fireEvent.change(alt, { target: { value: 'Studio portrait' } });
    expect(callbacks.onEditAlt).toHaveBeenCalledWith('el--img', 'Studio portrait');
  });
});
