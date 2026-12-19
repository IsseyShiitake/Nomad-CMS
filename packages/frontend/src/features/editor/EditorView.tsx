import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker } from 'react-router';
import type { Messages } from '@/i18n';
import type { ImageAsset } from '@cms/shared';
import { encodePath } from '@cms/shared';
import type { EditOperation, EditableElement, InsertableTag, ScanMode } from '@/services/htmlParser';
import { DomHtmlParser } from '@/services/htmlParser';
import { ApiClientError, getDeployLinks, getDeployRun, publishRepository } from '@/api';
import { config } from '@/config';
import { fmt, useI18n } from '@/i18n';
import { useAuth, useGithubLogin } from '@/services/auth';
import {
  PUBLISH_POLL_INTERVAL_MS,
  PUBLISH_POLL_TIMEOUT_MS,
  SETTLED_DEPLOY_STATES,
} from '@/services/publish';
import { buildSrcDoc } from '@/services/preview';
import { InMemoryEditorController } from '@/services/editorState';
import { ApiImageManager } from '@/services/images';
import { ErrorBanner } from '@/ui/components/ErrorBanner';
import { Spinner } from '@/ui/components/Spinner';
import { ConfirmDialog } from '@/ui/components/ConfirmDialog';
import { UndoIcon } from '@/ui/components/icons';
import { ElementEditor, type ElementEditorCallbacks } from './ElementEditor';
import './EditorMood.css';

// Preview device presets: fixed viewport widths scaled to fit the panel.
type DevicePreset = 'desktop' | 'tablet' | 'mobile';

// Fixed viewport widths (px). Each preset renders a true device-width page
// (desktop layout included) scaled down to fit the available panel width.
const DEVICE_WIDTHS: Record<DevicePreset, number> = {
  desktop: 1280,
  tablet: 768,
  mobile: 375,
};

// Preview viewport heights (px). The iframe renders each preset at a true
// device viewport so vh-based layouts (hero sections, full-height headers)
// resolve against a sane height instead of the preview's own.
const PREVIEW_VIEWPORT_HEIGHTS: Record<DevicePreset, number> = {
  desktop: 900,
  tablet: 1024,
  mobile: 667,
};

// Zoom bounds for the manual preview zoom controls.
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;

/**
 * Maps a save-error code from the controller to a localized message.
 * Parser-invariant messages used to pass through verbatim as developer
 * contract strings; since the 2026-11-15 audit they are mapped to codes by
 * the controller and localized here, so French users never see raw English.
 */
export function describeSaveError(code: string | null, m: Messages): string | null {
  if (code == null) return null;
  if (code === 'merge_conflict') return m.editor.modifiedElsewhere;
  if (code === 'review_closed') return m.editor.reviewClosed;
  if (code === 'rate_limited') return m.editor.saveRateLimited;
  if (code === 'image_unreadable') return m.editor.imageUnreadable;
  if (code === 'edit_alt_only_images') return m.editor.editAltOnlyImages;
  if (code === 'alt_value_required') return m.editor.altValueRequired;
  if (code === 'placeholder_image') return m.editor.placeholderImageBlocked;
  if (code === 'placeholder_text') return m.editor.placeholderTextBlocked;
  if (code === 'image_src_missing') return m.editor.imageSrcMissing;
  if (code === 'images_missing') return m.editor.imagesMissing;
  if (code === 'file_too_large' || code === 'invalid_content' || code === 'invalid_path' || code === 'repo_too_large') {
    return m.editor.saveRejected;
  }
  if (code === 'element_not_found') return m.editor.elementNotFound;
  if (code === 'text_value_required') return m.editor.textValueRequired;
  if (code === 'image_src_required') return m.editor.imageSrcRequired;
  if (code === 'text_edit_not_for_images') return m.editor.textEditNotForImages;
  if (code === 'replace_image_only_images') return m.editor.replaceImageOnlyImages;
  if (code === 'insert_tag_required') return m.editor.insertTagRequired;
  if (code === 'no_page_loaded') return m.editor.noPageLoaded;
  if (code === 'save_failed') return m.editor.saveFailed;
  return code;
}

/** Resolves the stamped editable-element id under a preview click target. */
export function resolveClickedElementId(target: EventTarget | null): string | null {
  if (!(target && 'closest' in target)) return null;
  return (
    (target as Element).closest('[data-cms-element-id]')?.getAttribute('data-cms-element-id') ??
    null
  );
}

const BYTES_PER_MB = 1024 * 1024;

/** Formats a byte count as a one-decimal size in the app locale ("3.0 MB" /
 * "3,0 Mo") for the save-time shrink note. */
export function formatShrunkSize(bytes: number, locale: 'en' | 'fr'): string {
  const value = (bytes / BYTES_PER_MB).toLocaleString(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  return `${value} ${locale === 'fr' ? 'Mo' : 'MB'}`;
}

/**
 * Shared editor view used by both the admin editor route and the client
 * workspace. Loads the selected page's HTML through the backend proxy,
 * parses it into an editable document, and lets the user edit text,
 * replace images, delete elements, and insert elements above or below.
 * A live iframe preview renders the current page state with optional
 * editable-area highlighting and device-width presets.
 */
export function EditorView({
  owner,
  repo,
  path,
  backTo,
  backLabel,
}: {
  owner: string;
  repo: string;
  path: string;
  /** Route to return to the page list. */
  backTo: string;
  /** Label for the page-list link in the breadcrumb. */
  backLabel: string;
}) {
  const { m, locale } = useI18n();
  const { isAuthenticated, isLoading: authLoading, isAdmin, login, session } = useAuth();
  const { loginError, handleLogin } = useGithubLogin(login);

  // Auto-publish: after a successful save, trigger production deployments on
  // every platform linked to the repository (admin sessions only; the panel
  // on the pages list offers a manual button for everything else). The note
  // tracks the run the trigger started (audit 2026-12-14): "Live at …" is
  // printed only when the trigger started with NO failures and every
  // deployment of the run settled success — a partial failure at the
  // trigger or in the run reads as "did not finish" (finding 5), and the
  // pages-list panel names the failing platform.
  const [publishNote, setPublishNote] = useState<string | null>(null);
  /** False once the editor unmounted — stops the run-polling note updates. */
  const publishAliveRef = useRef(true);
  useEffect(() => {
    publishAliveRef.current = true;
    return () => {
      publishAliveRef.current = false;
    };
  }, []);
  const autoPublish = useCallback(async () => {
    if (!isAdmin) return;
    setPublishNote(m.deploy.autoPublished);
    try {
      const links = await getDeployLinks(owner, repo);
      if (links.length === 0) {
        setPublishNote(null);
        return;
      }
      const outcome = await publishRepository(owner, repo);
      if (outcome.deployments.length === 0 || outcome.failures.length > 0) {
        // Incomplete at the trigger: nothing started at all, or one
        // platform failed to publish while others were queued. Either way
        // the run can never read as a clean success — "Live at" stays off
        // whatever the started platforms settle as (finding 5); the
        // pages-list panel names the failures.
        setPublishNote(m.deploy.autoPublishIncomplete);
        return;
      }
      setPublishNote(m.deploy.publishing);
      const startedAt = Date.now();
      for (;;) {
        if (!publishAliveRef.current) return;
        if (Date.now() - startedAt > PUBLISH_POLL_TIMEOUT_MS) {
          setPublishNote(m.deploy.autoPublishIncomplete);
          return;
        }
        let run = null;
        try {
          run = await getDeployRun(owner, repo);
        } catch {
          // Transient polling failure: keep watching.
        }
        if (run) {
          const unsettled = run.deployments.filter(
            (deployment) => !SETTLED_DEPLOY_STATES.includes(deployment.state),
          );
          if (unsettled.length === 0) {
            // A failed or canceled deployment — or a failure the run
            // record carries next to them (finding 5) — makes the whole
            // run incomplete: "Live at" must never print while anything
            // failed, even when another platform succeeded (the
            // pages-list panel names the failures).
            const failed =
              run.deployments.some(
                (deployment) => deployment.state === 'error' || deployment.state === 'canceled',
              ) || run.failures.length > 0;
            const live = failed
              ? null
              : (run.deployments.find((deployment) => deployment.state === 'success') ?? null);
            if (live?.url) {
              setPublishNote(fmt(m.deploy.liveAt, { url: live.url }));
            } else {
              setPublishNote(m.deploy.autoPublishIncomplete);
            }
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, PUBLISH_POLL_INTERVAL_MS));
      }
    } catch {
      // Publishing is best-effort after a commit; the pages-list panel
      // surfaces full state. Never block the editor on it — but say that
      // it did not finish rather than staying silent.
      setPublishNote(m.deploy.autoPublishIncomplete);
    }
  }, [isAdmin, owner, repo, m]);

  const controller = useMemo(() => {
    if (!isAuthenticated) return null;
    return new InMemoryEditorController({
      parser: new DomHtmlParser(),
      owner,
      repo,
      imageManager: new ApiImageManager(),
    });
  }, [isAuthenticated, owner, repo]);

  const [elements, setElements] = useState<EditableElement[]>([]);
  const [sourceHtml, setSourceHtml] = useState('');
  const [previewHtml, setPreviewHtml] = useState('');
  // Existing repository images, for the rows' reuse picker.
  const [images, setImages] = useState<ImageAsset[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // Shrink note (D9): localized sizes of the photo the last save shrunk.
  const [shrinkNote, setShrinkNote] = useState<{ from: string; to: string } | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  // Review mode: pull-request URL of this client's pending change.
  const [pendingApprovalUrl, setPendingApprovalUrl] = useState<string | null>(null);
  // Pending flatten confirmation: saving would strip links/formatting from
  // these edited elements (shown with an explicit confirm dialog).
  const [pendingFlatten, setPendingFlatten] = useState<
    Array<{ tagName: string; preview: string }> | null
  >(null);

  // Preview options: beacon highlighting (default on), device width, and
  // manual zoom (null = auto-fit to the panel width).
  const [highlight, setHighlight] = useState(true);
  const [device, setDevice] = useState<DevicePreset>('desktop');
  const [zoom, setZoom] = useState<number | null>(null);
  // The element the user last activated (preview click or panel row click),
  // held as the position-independent UID (audit 2026-12-17): a selector id
  // is renumbered by the next insert, so a uid-keyed selection follows the
  // SAME element while id-keyed one jumped to whichever element inherited
  // the old selector position.
  const [activeElementUid, setActiveElementUid] = useState<string | null>(null);
  // Element whose preview area the iframe should scroll to (set on
  // panel-initiated activations; cleared when highlighting is turned off).
  const [previewScrollUid, setPreviewScrollUid] = useState<string | null>(null);
  // Element mode: editable blocks by default, falling back to beacons when
  // the page has no data-editable markup.
  const [scanMode, setScanMode] = useState<ScanMode>('editable');
  const [fellBack, setFellBack] = useState(false);
  const effectiveMode: ScanMode = fellBack ? 'generic' : scanMode;

  // Same-origin asset base: preview images/CSS/fonts load through the
  // backend proxy with correct MIME types (raw.githubusercontent.com serves
  // text/plain + nosniff, which browsers refuse as stylesheets).
  // config.apiBaseUrl (empty = same-origin) keeps split-domain deployments
  // working.
  const baseHref = useMemo(() => {
    const dir = path.split('/').slice(0, -1).join('/');
    const origin = config.apiBaseUrl ? config.apiBaseUrl.replace(/\/$/, '') : window.location.origin;
    return `${origin}/api/repositories/${owner}/${repo}/raw/${dir ? `${encodePath(dir)}/` : ''}`;
  }, [owner, repo, path]);

  // Measure the preview frame to scale the fixed-width device viewport down
  // to fit while keeping a true desktop rendering.
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [frameHeight, setFrameHeight] = useState(0);
  useEffect(() => {
    const el = frameRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return; // jsdom has none
    const measure = () => {
      setFrameWidth(el.clientWidth);
      setFrameHeight(el.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isLoading]);

  // The i18n messages object changes identity on locale switch; the load
  // effect must NOT re-run for it (it would discard unsaved edits), so
  // reads inside effects go through this ref instead.
  const messagesRef = useRef(m);
  messagesRef.current = m;

  // Unsaved-changes guard: block client-side navigation away from a dirty
  // editor (data router blocker) and warn on hard navigation/refresh
  // (beforeunload). window.confirm keeps this a safety net without a new
  // async UI flow.
  const blocker = useBlocker(() => isDirty && !isSaving);
  useEffect(() => {
    if (blocker.state === 'blocked') {
      if (window.confirm(messagesRef.current.editor.unsavedPrompt)) {
        blocker.proceed();
      } else {
        blocker.reset();
      }
    }
  }, [blocker]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    if (isDirty && !isSaving) window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isDirty, isSaving]);

  // The iframe renders each device preset at a true viewport size: the width
  // drives responsive layout; content taller than the viewport scrolls
  // inside the frame — like a miniature browser window. On the desktop
  // preset at fit zoom the viewport height adapts to the frame, so the
  // preview fills the whole frame box (padding aside) instead of leaving a
  // blank band below a fixed 900px viewport. Manual zoom and the
  // tablet/mobile presets keep their fixed heights (zoom inspection and
  // true-device vh proportions).
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  /** Activates an element: highlights its panel row (and centers it) and,
   * when triggered from the panel, scrolls the preview to its area. Panel
   * rows and preview stamps both speak selector ids; the stored identity is
   * the element's uid so the selection survives structural edits (audit
   * 2026-12-17). */
  const activateElement = useCallback(
    (elementId: string, fromPanel: boolean) => {
      const uid = elements.find((element) => element.id === elementId)?.uid ?? null;
      setActiveElementUid(uid);
      if (fromPanel) setPreviewScrollUid(uid);
    },
    [elements],
  );
  /** Attaches the preview click listener to the inner document — the iframe
   * element's own onClick never sees clicks inside its browsing context. */
  const handleIframeLoad = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return; // jsdom
    doc.addEventListener('click', (event) => {
      const id = resolveClickedElementId(event.target);
      if (id) activateElement(id, false);
    });
  }, [activateElement]);

  const presetWidth = DEVICE_WIDTHS[device];
  const availableWidth = Math.max(0, frameWidth - 16); // .5rem padding per side
  // Fit means the whole page is visible at once: no cap, scale down as far
  // as needed (and up when the panel is wider than the preset).
  const fitScale = availableWidth > 0 ? availableWidth / presetWidth : 1;
  const effectiveScale = zoom ?? fitScale;

  // Desktop at fit zoom: size the viewport so height × scale equals the
  // frame's inner height — the preview fills the frame box completely.
  const availableHeight = Math.max(0, frameHeight - 16); // .5rem padding per side
  const fitFillHeight = Math.max(
    PREVIEW_VIEWPORT_HEIGHTS.desktop,
    Math.round(availableHeight / (effectiveScale || 1)),
  );
  const iframeHeight =
    zoom === null && device === 'desktop'
      ? fitFillHeight
      : PREVIEW_VIEWPORT_HEIGHTS[device];



  // react-router already decodes route params (including %2F → /); decoding
  // again would throw on filenames containing a literal "%" and would turn a
  // literal "%2F" in a filename into a path separator.

  useEffect(() => {
    if (!controller) return;
    let cancelled = false;

    setIsLoading(true);
    setLoadError(null);
    controller
      .loadPage(path, scanMode)
      .then((document) => {
        if (cancelled) return;
        // Editable blocks are the default mode, but pages without any
        // data-editable markup would list nothing — fall back to beacons.
        if (scanMode === 'editable' && document.elements.length === 0) {
          controller.setMode('generic');
          setFellBack(true);
          const effective = controller.document!;
          setElements(effective.elements);
          setSourceHtml(effective.sourceHtml);
        } else {
          setFellBack(false);
          setElements(document.elements);
          setSourceHtml(document.sourceHtml);
        }
        setIsDirty(controller.isDirty);
        setActiveElementUid(null);
        setPreviewScrollUid(null);
        // Refresh the reuse picker (additive — a listing failure just
        // empties it; the load itself already succeeded).
        void controller.loadImages().then(() => {
          if (!cancelled) setImages(controller.images);
        });
      })
      .catch((err) => {
        if (cancelled) return;
        // A client session whose backing GitHub token died keeps its login;
        // explain that instead of the generic load failure.
        setLoadError(
          err instanceof ApiClientError && err.code === 'backing_token_invalid'
            ? messagesRef.current.client.backingTokenInvalid
            : messagesRef.current.editor.loadFailed,
        );
        setActiveElementUid(null);
        setPreviewScrollUid(null);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [controller, path, scanMode]);

  // Debounce the live-preview iframe reload so typing does not re-render the
  // sandboxed iframe on every keystroke. The element inputs update
  // immediately (they read from `elements` state); only the preview lags.
  useEffect(() => {
    const timer = setTimeout(() => setPreviewHtml(sourceHtml), 250);
    return () => clearTimeout(timer);
  }, [sourceHtml]);

  /** Re-syncs React state from the controller's current document. */
  const syncFromController = useCallback(() => {
    const document = controller?.document;
    if (!document) return;
    setElements(document.elements);
    setSourceHtml(document.sourceHtml);
    setIsDirty(controller.isDirty);
    setSaveError(controller.saveError);
    setIsSaving(controller.isSaving);
    setCanUndo(controller.canUndo);
    setPendingApprovalUrl(controller.pendingApprovalUrl);
  }, [controller]);

  /** Applies an operation in memory and refreshes the editor state. */
  const applyAndSync = useCallback(
    (operation: EditOperation) => {
      const outcome = controller?.applyEdit(operation);
      if (outcome?.error) {
        // Localized: parser errors arrive as machine codes now.
        setMessage(describeSaveError(outcome.error, messagesRef.current));
        return;
      }
      setMessage(null);
      syncFromController();
    },
    [controller, syncFromController],
  );

  /** Registers a local image file for upload on the next save. */
  const handleImageFile = useCallback(
    (elementId: string, file: File) => {
      controller?.registerImageUpload(elementId, file);
      setMessage(m.editor.imageQueued);
      syncFromController();
    },
    [controller, syncFromController, m],
  );

  /** Saves the current document. Direct saves auto-publish when the repo is
   * linked; review-mode saves wait for approval instead (nothing is on the
   * production branch yet, so publishing would be a no-op). The synchronous
   * in-flight check keeps a second click from racing the first save. */
  const performSave = useCallback(async () => {
    if (!controller || controller.isSaving || !controller.isDirty) return;
    setMessage(null);
    setShrinkNote(null);
    setIsSaving(true);
    await controller.save();
    syncFromController();
    const note = controller.imageShrunkNote;
    if (note) {
      setShrinkNote({
        from: formatShrunkSize(note.fromBytes, locale),
        to: formatShrunkSize(note.toBytes, locale),
      });
    }
    if (!controller.saveError) {
      if (controller.pendingApprovalUrl) {
        setMessage(messagesRef.current.editor.submittedForApproval);
      } else {
        setMessage(messagesRef.current.editor.saved);
        void autoPublish();
      }
    }
  }, [controller, syncFromController, autoPublish, locale]);

  /** Save entry point: asks for confirmation when edits would strip links. */
  const handleSave = useCallback(() => {
    if (!controller) return;
    const flatten = controller.flattenedMarkupEdits();
    if (flatten.length > 0) {
      setPendingFlatten(flatten);
      return;
    }
    void performSave();
  }, [controller, performSave]);

  /** Reverts the last edit operation. */
  const handleUndo = useCallback(() => {
    if (!controller) return;
    setMessage(null);
    controller.undo();
    syncFromController();
  }, [controller, syncFromController]);

  const callbacks: ElementEditorCallbacks = useMemo(
    () => ({
      onEditText: (elementId, value) =>
        applyAndSync({ elementId, type: 'edit-text', value }),
      onReplaceImage: (elementId, src) =>
        applyAndSync({ elementId, type: 'replace-image', value: src }),
      onImageFile: (elementId, file) => handleImageFile(elementId, file),
      onEditAlt: (elementId, value) =>
        applyAndSync({ elementId, type: 'edit-alt', value }),
      onInsertAbove: (elementId, insertTag: InsertableTag) =>
        applyAndSync({ elementId, type: 'insert-above', value: null, insertTag }),
      onInsertBelow: (elementId, insertTag: InsertableTag) =>
        applyAndSync({ elementId, type: 'insert-below', value: null, insertTag }),
      onDelete: (elementId) =>
        applyAndSync({ elementId, type: 'delete', value: null }),
    }),
    [applyAndSync, handleImageFile],
  );

  const srcDoc = useMemo(
    () =>
      buildSrcDoc(
        previewHtml,
        baseHref,
        highlight
          ? effectiveMode === 'generic'
            ? 'h1,h2,p,img'
            : '[data-editable],[data-editable-block]'
          : null,
      ),
    [previewHtml, baseHref, highlight, effectiveMode],
  );

  // Panel-initiated activation: scroll the matching (stamped) preview area
  // into view inside the iframe. The scroll target is resolved from the
  // stored UID to the element's CURRENT selector id — the stamps carry
  // selector ids, which an insert renumbers (audit 2026-12-17) — and the
  // effect re-runs on every srcDoc reload, so the selection keeps following
  // the same element across edits.
  const previewScrollElement = previewScrollUid
    ? elements.find((element) => element.uid === previewScrollUid) ?? null
    : null;
  useEffect(() => {
    if (!previewScrollElement) return;
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return; // jsdom
    // Exact attribute match (ids embed spaces/`>`, so querySelectorAll +
    // comparison beats any selector-escaping trick).
    const target = Array.from(doc.querySelectorAll('[data-cms-element-id]')).find(
      (el) => el.getAttribute('data-cms-element-id') === previewScrollElement.id,
    );
    target?.scrollIntoView?.({ block: 'center' });
  }, [previewScrollElement, srcDoc]);

  if (authLoading) return <Spinner />;
  if (!isAuthenticated) {
    return (
      <section className="auth-card">
        <h2>{m.auth.signInToEditTitle}</h2>
        <p>{m.auth.signInToEditBody}</p>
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
  if (isLoading) return <Spinner label={m.editor.loadingPage} />;


  return (
    <section className="page editor-page">
      <p className="breadcrumb">
        <Link to={backTo}>{backLabel}</Link> / {owner}/{repo} / {path}
      </p>
      {message && (
        <p className="page-status editor-page__message" role="status">
          {message}
        </p>
      )}
      {shrinkNote && (
        <p className="page-status editor-page__message" role="status">
          {fmt(m.editor.imageShrunk, { from: shrinkNote.from, to: shrinkNote.to })}
        </p>
      )}
      {loadError && <ErrorBanner onDismiss={() => setLoadError(null)}>{loadError}</ErrorBanner>}
      {session?.reviewRequired && !pendingApprovalUrl && (
        <p className="page-status editor-page__message">{m.editor.reviewModeBanner}</p>
      )}
      {pendingApprovalUrl && (
        <p className="page-status editor-page__message">
          {m.editor.submittedForApproval}{' '}
          <a href={pendingApprovalUrl} target="_blank" rel="noreferrer">
            {m.editor.viewPendingChange}
          </a>
        </p>
      )}
      {publishNote && (
        <p
          className="page-status editor-page__message editor-page__publish-note"
          role="status"
        >
          {publishNote}
        </p>
      )}
      {saveError && (
        <ErrorBanner onDismiss={() => setSaveError(null)}>{describeSaveError(saveError, m)}</ErrorBanner>
      )}

      <div className="editor-page__toolbar">
        <button
          type="button"
          className="editor-page__undo"
          onClick={handleUndo}
          disabled={!canUndo || isSaving}
        >
          <UndoIcon />
          {m.editor.undo}
        </button>
        <button
          type="button"
          className="editor-page__save"
          onClick={() => void handleSave()}
          disabled={!isDirty || isSaving}
        >
          {isSaving ? m.editor.saving : m.common.save}
        </button>
        {isDirty && !isSaving && <span className="editor-page__unsaved">{m.editor.unsaved}</span>}
      </div>

      <div className="editor editor-mood editor-mood__enter">
        <div className="editor__panel">
          <h3>{m.editor.elements}</h3>
          {fellBack && <p className="page-status">{m.editor.modeFallback}</p>}
          {elements.length === 0 ? (
            <p className="page-status">{m.editor.noElements}</p>
          ) : (
            <fieldset className="editor__list-set" disabled={isSaving}>
              <ul className="editor__list">
                {elements.map((element) => (
                  <ElementEditor
                    // Keyed by uid (audit 2026-12-17): selector ids renumber on
                    // the next insert, which remounted rows and reset their
                    // local state (a picked file's label) — or handed the old
                    // row's identity to the newly inserted element.
                    key={element.uid}
                    element={element}
                    callbacks={callbacks}
                    images={images}
                    pagePath={path}
                    isActive={element.uid === activeElementUid}
                    onActivate={(id) => activateElement(id, true)}
                  />
                ))}
              </ul>
            </fieldset>
          )}
        </div>

        <div className="editor__panel editor__preview">
          <div className="editor-mood__backdrop" aria-hidden="true" />
          <div className="editor__preview-header editor-mood__dock">
            <h3>{m.editor.livePreview}</h3>
            <div className="scanner__toggle" role="group" aria-label={m.editor.modeAria}>
              <button
                type="button"
                className={`scanner__toggle-btn${effectiveMode === 'generic' ? ' scanner__toggle-btn--active' : ''}`}
                aria-pressed={effectiveMode === 'generic'}
                disabled={isDirty || isSaving}
                onClick={() => {
                  setFellBack(false);
                  setScanMode('generic');
                }}
              >
                {m.editor.modeBeacons}
              </button>
              <button
                type="button"
                className={`scanner__toggle-btn${effectiveMode === 'editable' ? ' scanner__toggle-btn--active' : ''}`}
                aria-pressed={effectiveMode === 'editable'}
                disabled={isDirty || isSaving}
                onClick={() => {
                  setFellBack(false);
                  setScanMode('editable');
                }}
              >
                {m.editor.modeEditable}
              </button>
            </div>
            <label className="editor__highlight">
              <input
                type="checkbox"
                checked={highlight}
                onChange={(event) => {
                  setHighlight(event.target.checked);
                  if (!event.target.checked) {
                    setActiveElementUid(null);
                    setPreviewScrollUid(null);
                  }
                }}
              />
              {m.editor.highlight}
            </label>
            <select
              className="editor__device"
              value={device}
              aria-label={m.editor.deviceAria}
              onChange={(event) => {
                setDevice(event.target.value as DevicePreset);
                setZoom(null); // refit on preset change
              }}
            >
              <option value="desktop">{m.editor.deviceDesktop}</option>
              <option value="tablet">{m.editor.deviceTablet}</option>
              <option value="mobile">{m.editor.deviceMobile}</option>
            </select>
            <div className="editor__zoom" role="group" aria-label={m.editor.zoomAria}>
              <button
                type="button"
                aria-label={m.editor.zoomOut}
                disabled={effectiveScale <= ZOOM_MIN}
                onClick={() =>
                  setZoom(Math.max(ZOOM_MIN, Math.round((effectiveScale - ZOOM_STEP) * 100) / 100))
                }
              >
                −
              </button>
              <span className="editor__zoom-value">{Math.round(effectiveScale * 100)}%</span>
              <button
                type="button"
                aria-label={m.editor.zoomIn}
                disabled={effectiveScale >= ZOOM_MAX}
                onClick={() =>
                  setZoom(Math.min(ZOOM_MAX, Math.round((effectiveScale + ZOOM_STEP) * 100) / 100))
                }
              >
                +
              </button>
              <button
                type="button"
                className="editor__zoom-fit"
                disabled={zoom === null}
                onClick={() => setZoom(null)}
              >
                {m.editor.zoomFit}
              </button>
            </div>
          </div>
          <div className="editor__chrome" aria-hidden="true">
            <span className="editor__chrome-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="editor__chrome-url">
              {owner}/{repo}/{path}
            </span>
          </div>
          <div className="editor__preview-frame" ref={frameRef}>
            <div
              className="editor__preview-sizer"
              style={{ width: presetWidth * effectiveScale, height: iframeHeight * effectiveScale }}
            >
              <iframe
                ref={iframeRef}
                className="editor__iframe"
                title={m.editor.previewTitle}
                srcDoc={srcDoc}
                sandbox="allow-same-origin"
                onLoad={handleIframeLoad}
                style={{
                  width: presetWidth,
                  height: iframeHeight,
                  transform: `scale(${effectiveScale})`,
                  transformOrigin: 'top left',
                }}
              />
            </div>
          </div>
          {highlight && <p className="editor__preview-legend">{m.editor.previewLegend}</p>}
        </div>
      </div>

      <ConfirmDialog
        open={pendingFlatten !== null}
        title={m.editor.confirmFlattenTitle}
        message={
          pendingFlatten !== null
            ? fmt(m.editor.confirmFlattenMsg, {
                count: String(pendingFlatten.length),
                first: pendingFlatten[0]?.preview ?? '',
              })
            : ''
        }
        confirmLabel={m.common.save}
        cancelLabel={m.common.cancel}
        onConfirm={() => {
          setPendingFlatten(null);
          void performSave();
        }}
        onCancel={() => setPendingFlatten(null)}
      />
    </section>
  );
}
