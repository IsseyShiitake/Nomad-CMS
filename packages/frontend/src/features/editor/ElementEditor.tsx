import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { MAX_IMAGE_BYTES, sanitizeImageFileName, toPageRelativePath } from '@cms/shared';
import type { ImageAsset } from '@cms/shared';
import type { EditableElement, InsertableTag } from '@/services/htmlParser';
import { decodeImage } from '@/services/images/shrink';
import { ConfirmDialog } from '@/ui/components/ConfirmDialog';
import { fmt, useI18n } from '@/i18n';
import type { Messages } from '@/i18n';

/** Element types available for insertion. */
const INSERTABLE_TAGS: InsertableTag[] = ['h1', 'h2', 'p', 'img'];

/** Human label + color class per known tag (beacon badges). */
const TAG_META: Record<string, { label: keyof Messages['editor']; className: string }> = {
  h1: { label: 'tagH1', className: 'badge--h1' },
  h2: { label: 'tagH2', className: 'badge--h2' },
  p: { label: 'tagP', className: 'badge--p' },
  img: { label: 'tagImg', className: 'badge--img' },
};

/** Callbacks wired to the editor controller. */
export interface ElementEditorCallbacks {
  onEditText: (elementId: string, value: string) => void;
  onReplaceImage: (elementId: string, src: string) => void;
  /** Registers a local image file for upload on the next save. */
  onImageFile: (elementId: string, file: File) => void;
  /** Sets the image's alternative text (accessibility, audit 2026-12-14). */
  onEditAlt: (elementId: string, value: string) => void;
  onInsertAbove: (elementId: string, tag: InsertableTag) => void;
  onInsertBelow: (elementId: string, tag: InsertableTag) => void;
  onDelete: (elementId: string) => void;
}

/**
 * A single editable element row.
 *
 * Text elements expose an auto-growing multi-line textarea; images expose a
 * src input plus a file picker that queues a local image for upload on
 * the next save. Every row also offers delete and insert above/below
 * with a tag selector (h1, h2, p, img). All edits are applied in
 * memory and reflected immediately in the live preview.
 *
 * Each row carries a color-coded, human-labeled badge (a beacon) so
 * non-technical users can tell at a glance what each block is.
 */
export function ElementEditor({
  element,
  callbacks,
  images,
  pagePath = '',
  isActive,
  onActivate,
}: {
  element: EditableElement;
  callbacks: ElementEditorCallbacks;
  /** Existing repository images, for the reuse picker (empty hides it). */
  images: ImageAsset[];
  /**
   * Repository path of the page being edited. The picker's repository paths
   * must be converted relative to this page's folder before they are
   * written into the src (a hand-typed src stays verbatim). Absent means
   * the repository root.
   */
  pagePath?: string;
  /** True when this row matches the element last clicked (preview or panel). */
  isActive: boolean;
  /** Marks this row active (preview scrolls to the matching area). */
  onActivate: (elementId: string) => void;
}) {
  const { m } = useI18n();
  const isImage = element.tagName === 'img';
  const [insertTag, setInsertTag] = useState<InsertableTag>('p');
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Per-pick token: a newer pick or unmount invalidates an in-flight probe.
  const pickTokenRef = useRef(0);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      pickTokenRef.current += 1;
    };
  }, []);

  // Captured on mount: whether this element arrived with inline markup. The
  // parser recomputes containsMarkup on every parse (false after the first
  // edit), so the "edit will flatten" warning must remember the original.
  const hadInlineMarkup = useRef(element.containsMarkup);
  const originalText = useRef(element.textContent);
  const markupWarningVisible =
    hadInlineMarkup.current && element.textContent !== originalText.current;

  /** Refs: hidden image picker, auto-growing textarea, and the row itself. */
  const textAreaRef = useRef<HTMLTextAreaElement>(null);
  const liRef = useRef<HTMLLIElement | null>(null);

  const meta = TAG_META[element.tagName];
  const typeLabel = meta ? m.editor[meta.label] : element.tagName;
  const badgeClass = meta ? `editor-element__type badge ${meta.className}` : 'editor-element__type';

  // The textarea's controlled value (line breaks preserved via <br> round-trip).
  const textValue = isImage ? null : (element.textContent ?? '');

  // Auto-grow the textarea to fit its content (on mount + value/id change).
  useLayoutEffect(() => {
    const el = textAreaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [textValue, element.id]);

  // Center the row in the viewport when activated — by a preview click or
  // a direct panel click (optional call — jsdom lacks scrollIntoView).
  useLayoutEffect(() => {
    if (isActive) liRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [isActive]);

  /** Handles a selected local image file.
   *
   * The extension allowlist and the GIF-over-cap refusal are checked
   * synchronously before any await (the SVG ban depends on the allowlist;
   * a GIF re-encode would silently drop the animation). At/under-cap files
   * are queued synchronously without a probe. An oversize non-GIF file is
   * probed with Task 2's bounded decode (orientation-1/absent photos bounded
   * to 2000 px; rotated/unprobeable photos on the existing fallback) and
   * refused here with imageUnreadable if the browser cannot decode it; the
   * bitmap is closed and the original File is queued for the save-time
   * shrink. A newer pick or unmount invalidates the pending probe. */
  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    // Reset synchronously so selecting the same file again re-triggers change.
    event.target.value = '';
    if (!file) return;
    const pickToken = pickTokenRef.current + 1;
    pickTokenRef.current = pickToken;
    const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name);
    if (file.size > MAX_IMAGE_BYTES && isGif) {
      setFileName(null);
      setFileError(m.editor.imageTooLarge);
      return;
    }
    if (!sanitizeImageFileName(file.name)) {
      setFileName(null);
      setFileError(m.editor.imageTypeRejected);
      return;
    }
    if (file.size <= MAX_IMAGE_BYTES) {
      setFileName(file.name);
      setFileError(null);
      callbacks.onImageFile(element.id, file);
      return;
    }
    // Show nothing as queued until the decode probe resolves.
    setFileName(null);
    setFileError(null);
    let readable = false;
    try {
      const bitmap = await decodeImage(file);
      bitmap.close();
      readable = true;
    } catch {
      readable = false;
    }
    if (pickTokenRef.current !== pickToken) return;
    if (!readable) {
      setFileName(null);
      setFileError(m.editor.imageUnreadable);
      return;
    }
    setFileName(file.name);
    setFileError(null);
    callbacks.onImageFile(element.id, file);
  };

  return (
    <li
      ref={liRef}
      className={`editor-element editor-mood__row${isActive ? ' editor-element--active' : ''}`}
      key={element.id}
      onClick={() => onActivate(element.id)}
    >
      <div className="editor-element__top">
        <span className={badgeClass}>{typeLabel}</span>
        {hadInlineMarkup.current && (
          <span className="editor-element__markup" title={m.editor.containsFormatting}>
            {m.editor.containsFormatting}
          </span>
        )}
        <button
          type="button"
          className="editor-element__delete"
          onClick={() => setIsDeleteConfirmOpen(true)}
          title={m.editor.deleteTitle}
        >
          {m.common.delete}
        </button>
      </div>

      <div className="editor-element__body">
        {isImage ? (
          <>
            <div className="editor-element__image-row">
              <input
                className="editor-element__input"
                type="text"
                value={element.src ?? ''}
                placeholder={m.editor.imageSrc}
                aria-label={m.editor.imageSrc}
                onChange={(event) => callbacks.onReplaceImage(element.id, event.target.value)}
              />
              <button
                type="button"
                className="editor-element__browse"
                aria-label={m.editor.uploadImage}
                onClick={() => fileInputRef.current?.click()}
              >
                {m.editor.browseFile}
              </button>
              {/* Every photo needs the chance to be more than decoration:
                  the alt field is the only way a screen reader can describe
                  it (accessibility, audit 2026-12-14). */}
              <input
                className="editor-element__input"
                type="text"
                value={element.alt ?? ''}
                placeholder={m.editor.imageAlt}
                aria-label={m.editor.imageAlt}
                onChange={(event) => callbacks.onEditAlt(element.id, event.target.value)}
              />
            </div>
            {images.length > 0 && (
              <select
                className="editor-element__tag"
                value=""
                aria-label={m.editor.pickExistingAria}
                onChange={(event) => {
                  const path = event.target.value;
                  if (path) {
                    // The picker answers in repository paths; the src must be
                    // relative to THIS page's folder or the browser resolves
                    // it against the wrong directory (audit 2026-12-14, T8).
                    callbacks.onReplaceImage(element.id, toPageRelativePath(path, pagePath));
                  }
                }}
              >
                <option value="">{m.editor.pickExisting}</option>
                {images.map((image) => (
                  <option key={image.path} value={image.path}>
                    {image.path}
                  </option>
                ))}
              </select>
            )}
            <span className="editor-element__filename">
              {fileName ?? m.editor.noFileSelected}
            </span>
            {fileError && (
              <span className="editor-element__filename editor-element__file-error" role="alert">
                {fileError}
              </span>
            )}
            <input
              ref={fileInputRef}
              className="editor-element__file"
              type="file"
              // The shared backend allowlist (SVG deliberately excluded —
              // stored-XSS risk): restrict the picker so invalid picks are
              // mostly impossible instead of failing at save time.
              accept=".png,.jpg,.jpeg,.gif,.webp,.avif"
              tabIndex={-1}
              onChange={handleFileChange}
            />
          </>
        ) : (
          <>
            <textarea
              ref={textAreaRef}
              className="editor-element__textarea"
              rows={1}
              value={textValue ?? ''}
              placeholder={fmt(m.editor.textPlaceholder, { tag: element.tagName })}
              aria-label={fmt(m.editor.textPlaceholder, { tag: element.tagName })}
              onChange={(event) => callbacks.onEditText(element.id, event.target.value)}
            />
            {markupWarningVisible && (
              <span className="editor-element__filename editor-element__file-error" role="alert">
                {m.editor.markupWarning}
              </span>
            )}
          </>
        )}
      </div>

      <div className="editor-element__insert">
        <select
          className="editor-element__tag"
          value={insertTag}
          aria-label={m.editor.insertType}
          onChange={(event) => setInsertTag(event.target.value as InsertableTag)}
        >
          {INSERTABLE_TAGS.map((tag) => (
            <option key={tag} value={tag}>
              {tag}
            </option>
          ))}
        </select>
        <button type="button" onClick={() => callbacks.onInsertAbove(element.id, insertTag)}>
          {m.editor.insertAbove}
        </button>
        <button type="button" onClick={() => callbacks.onInsertBelow(element.id, insertTag)}>
          {m.editor.insertBelow}
        </button>
      </div>

      <ConfirmDialog
        open={isDeleteConfirmOpen}
        title={m.editor.deleteTitle}
        message={fmt(m.editor.deleteMessage, { tag: typeLabel })}
        confirmLabel={m.common.delete}
        cancelLabel={m.common.cancel}
        onConfirm={() => {
          setIsDeleteConfirmOpen(false);
          callbacks.onDelete(element.id);
        }}
        onCancel={() => setIsDeleteConfirmOpen(false)}
      />
    </li>
  );
}
