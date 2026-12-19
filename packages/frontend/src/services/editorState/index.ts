/**
 * Editor state module.
 *
 * Manages the state of the page editor: the current document,
 * unsaved changes, and in-memory editing operations (Milestone 4).
 *
 * Milestone 5 adds persistence: `save` serializes the current
 * document, uploads any pending images, updates their src, and
 * commits the modified HTML back to the repository through the
 * backend proxy. Merge conflicts and upload failures are surfaced
 * through `saveError`.
 */

import { getPage, savePage } from '@/api';
import { ApiClientError } from '@/api/client';
import type { ImageAsset } from '@cms/shared';
import { toPageRelativePath } from '@cms/shared';
import type { ImageManager } from '@/services/images';

/**
 * Backend error codes mapped to machine codes (describeSaveError
 * localizes them). Everything else surfaces the backend/parser message —
 * without this set, French users would see raw English API messages.
 * The two placeholder_* codes are detected locally by the save guard AND
 * enforced server-side by the save route (same codes, same localized copy);
 * image_src_missing is detected locally only.
 */
const MAPPED_SAVE_CODES = new Set([
  'merge_conflict',
  'rate_limited',
  'file_too_large',
  'invalid_content',
  'invalid_path',
  'repo_too_large',
  'placeholder_image',
  'placeholder_text',
  'image_src_missing',
  // Backend-only (audit 2026-12-14): the pending review was merged or
  // rejected while this save was in flight — the editor stays dirty and
  // the next save submits the change anew.
  'review_closed',
  // Backend-only (audit 2026-12-17, item 8): the review branch was rebuilt
  // without an image this session uploaded. Retried once when a pending
  // file can be re-uploaded; otherwise surfaced with its own copy.
  'images_missing',
]);

/**
 * Parser-invariant messages mapped to machine codes so the UI localizes
 * them (audit 2026-11-15 papercut: they used to pass through as raw
 * English to French users). Unknown messages still pass through verbatim.
 */
const PARSER_ERROR_CODES: Record<string, string> = {
  'Element not found.': 'element_not_found',
  'Text value is required.': 'text_value_required',
  'Image src is required.': 'image_src_required',
  'Alt text is only available for images.': 'edit_alt_only_images',
  'Alt value is required.': 'alt_value_required',
  'Text editing is not available for images.': 'text_edit_not_for_images',
  'Image replacement is only available for images.': 'replace_image_only_images',
  'An element type is required for insertion.': 'insert_tag_required',
  'No page loaded.': 'no_page_loaded',
};

/** One flatten-risk record: an element whose edit will replace markup or
 * structure with plain text when saved. tagName + the pre-edit text preview
 * feed the save-time confirmation dialog. */
interface FlattenRisk {
  tagName: string;
  preview: string;
}

import {
  PLACEHOLDER_SRC,
  type EditOperation,
  type EditOutcome,
  type EditableDocument,
  type HtmlParser,
  type ScanMode,
} from '@/services/htmlParser';

/** The current state of the editor for a single page. */
export interface EditorState {
  /** The repository-relative path of the page being edited. */
  pagePath: string;

  /** The parsed editable document. */
  document: EditableDocument | null;

  /** Whether the document has unsaved changes. */
  isDirty: boolean;

  /** Whether a save is currently in progress. */
  isSaving: boolean;

  /** The last save error, if any. */
  saveError: string | null;

  /**
   * Shrink note (D9): the queued file's size vs the committed asset's size
   * of the first photo THIS save shrunk, or null when nothing was shrunk.
   * Cleared at the start of every save attempt; the editor UI renders it.
   */
  imageShrunkNote: { fromBytes: number; toBytes: number } | null;

  /** The repository's existing image assets, for the editor's picker. */
  images: ImageAsset[];

  /**
   * Review mode: the pull-request URL of the pending change after a
   * successful save awaiting approval (null on direct saves / after reload).
   */
  pendingApprovalUrl: string | null;

  /** Whether an undo step is available. */
  canUndo: boolean;
}

/** Actions the editor can perform on its state. */
export interface EditorActions {
  /** Loads a page into the editor and returns the parsed document. */
  loadPage: (pagePath: string, mode: ScanMode) => Promise<EditableDocument>;

  /**
   * Re-parses the current document with a different element mode.
   * Only valid while the document is clean (no unsaved edits): it
   * re-parses `sourceHtml`, which equals the last loaded/saved
   * content, and clears the undo history.
   */
  setMode: (mode: ScanMode) => void;

  /** Updates the document and marks the editor dirty. */
  updateDocument: (document: EditableDocument) => void;

  /** Applies an in-memory edit operation. */
  applyEdit: (operation: EditOperation) => EditOutcome;

  /**
   * Registers a local image file to be uploaded for an element on
   * the next save. The element's src is not changed until the
   * upload succeeds during save.
   */
  registerImageUpload: (elementId: string, file: File) => void;

  /** Refreshes the repository's image listing for the editor's picker. */
  loadImages: () => Promise<void>;

  /** Saves the current document: uploads images, then commits HTML. */
  save: () => Promise<void>;

  /**
   * Reverts the last applied edit operation. Each successful
   * `applyEdit` records a snapshot of the previous document, so
   * undo restores the document to the state before the edit.
   */
  undo: () => void;
}

/** The combined editor state and actions. */
export interface EditorController extends EditorState, EditorActions {}

/** Dependencies required to construct an editor controller. */
export interface EditorControllerDependencies {
  /** DOM-based parser used for parse / serialize / edits. */
  parser: HtmlParser;

  /** Repository owner. */
  owner: string;

  /** Repository name. */
  repo: string;

  /** Image manager used to upload pending images on save. */
  imageManager: ImageManager;
}

/**
 * Editor controller with persistence.
 *
 * Loads page HTML through the backend proxy, parses it into an
 * editable document, applies edit operations in memory, and on
 * `save` uploads pending images and commits the modified HTML.
 */
export class InMemoryEditorController implements EditorController {
  private readonly parser: HtmlParser;
  private readonly owner: string;
  private readonly repo: string;
  private readonly imageManager: ImageManager;

  /** SHA of the last loaded/saved file, used for optimistic concurrency. */
  private fileSha: string | null = null;

  /**
   * element uid → local file awaiting upload on the next save (D5). Keyed by
   * the position-independent uid, not the selector id: structural edits
   * renumber selector ids, and a photo must follow its own image.
   */
  private pendingImageUploads = new Map<string, File>();

  /**
   * element uid → committed image path for images already uploaded in the
   * current save attempt. Kept across retries so a failed save (e.g. a
   * merge conflict on the HTML commit) does not re-upload the same files
   * and orphan duplicate blobs in the repo.
   */
  private committedImagePaths = new Map<string, string>();

  /**
   * Repository paths this editor session uploaded for the CURRENT document
   * (audit 2026-12-17, item 8). Each save declares only the paths the
   * serialized page still references, so the backend can verify each image
   * still exists on the review branch before committing — a rejected review
   * deletes the branch and the next save rebuilds it from production,
   * orphaning earlier uploads. The set itself is session-level: cleared
   * only when a new document is loaded, never pruned by a save. The request
   * is filtered per save (audit 2026-12-18, checkpoint 2c — follow-up A's
   * pruning was reversed: removing the path from the set made a photo that
   * came back via undo undeclared, disabling the item-8 guard; a stale path
   * must still not be re-sent or the 409 copy's second remedy is a dead end).
   */
  private uploadedImagePaths = new Set<string>();

  /**
   * Flatten risks recorded at EDIT time: an element whose pre-edit state had
   * flattenable children (inline markup or structural content) and whose
   * text was changed. Keyed by the element's position-independent uid and
   * carrying its own tagName/preview, the record survives the id shifts that
   * later insert/delete operations cause.
   */
  private flattenRisks = new Map<string, FlattenRisk>();

  /** The repository's existing image assets, for the editor's picker. */
  images: ImageAsset[] = [];

  /**
   * Undo snapshots. Each carries the risk-map era AND COPIES of both image
   * queues alongside the document, so undoing a document change also
   * restores the queued-photo state of the moment before that edit (D5):
   * a photo queued for an element an edit inserted comes back with it, a
   * photo queued for an element an edit deleted stays deleted with it.
   */
  private readonly undoStack: Array<{
    document: EditableDocument;
    risks: Map<string, FlattenRisk>;
    pending: Map<string, File>;
    committed: Map<string, string>;
  }> = [];

  pagePath = '';
  document: EditableDocument | null = null;
  isDirty = false;
  isSaving = false;
  saveError: string | null = null;
  imageShrunkNote: { fromBytes: number; toBytes: number } | null = null;
  pendingApprovalUrl: string | null = null;
  canUndo = false;

  constructor(dependencies: EditorControllerDependencies) {
    this.parser = dependencies.parser;
    this.owner = dependencies.owner;
    this.repo = dependencies.repo;
    this.imageManager = dependencies.imageManager;
  }

  /** Loads a page and returns the freshly parsed document. */
  async loadPage(pagePath: string, mode: ScanMode): Promise<EditableDocument> {
    const page = await getPage(this.owner, this.repo, pagePath);
    const document = this.parser.parse(page.content, mode);

    this.pagePath = page.path;
    this.document = document;
    this.fileSha = page.sha;
    this.isDirty = false;
    this.saveError = null;
    this.pendingApprovalUrl = null;
    this.pendingImageUploads.clear();
    this.committedImagePaths.clear();
    this.uploadedImagePaths.clear();
    this.flattenRisks.clear();
    this.undoStack.length = 0;
    this.canUndo = false;

    return document;
  }

  /** Refreshes the repository's image listing for the editor's picker.
   * Failures leave the previous listing (or empty) — the picker is
   * additive and must not break the editor. */
  async loadImages(): Promise<void> {
    try {
      this.images = await this.imageManager.listImages(this.owner, this.repo);
    } catch {
      this.images = [];
    }
  }

  /** Re-parses the current clean document with a different element mode. */
  setMode(mode: ScanMode): void {
    if (!this.document) return;
    // The caller only invokes this while the document is clean (the UI
    // disables mode switching with unsaved changes), so sourceHtml equals
    // the last loaded/saved content and no edit is lost by re-parsing.
    this.document = this.parser.parse(this.document.sourceHtml, mode);
    // A re-parse assigns all-fresh uids; nothing can still be queued (the
    // document is clean), but pruning keeps that invariant true rather
    // than assumed.
    this.pruneQueuedUploads();
    this.undoStack.length = 0;
    this.canUndo = false;
  }

  /** Replaces the current document in memory. */
  updateDocument(document: EditableDocument): void {
    this.document = document;
    this.isDirty = true;
  }

  /** Applies an edit operation in memory. */
  applyEdit(operation: EditOperation): EditOutcome {
    if (!this.document) {
      return { document: this.document, error: 'No page loaded.' };
    }
    if (this.isSaving) return { document: this.document, error: null };

    const previous = this.document;
    // The pre-edit target: its containsMarkup state decides whether this
    // edit records a flatten risk (edit-text only).
    const target = previous.elements.find((element) => element.id === operation.elementId);
    const outcome = this.parser.apply(this.document, operation);

    if (outcome.error != null) {
      const code = PARSER_ERROR_CODES[outcome.error] ?? outcome.error;
      this.document = outcome.document;
      this.saveError = code;
      return { document: outcome.document, error: code };
    }

    // Successful edits mark the document dirty, push an undo snapshot (with
    // the risk map AND both image queues as they were BEFORE the edit) and —
    // for text edits to elements that carried flattenable children — record
    // the flatten risk.
    this.document = outcome.document;
    this.isDirty = true;
    const risksBefore = new Map(this.flattenRisks);
    const pendingBefore = new Map(this.pendingImageUploads);
    const committedBefore = new Map(this.committedImagePaths);
    if (operation.type === 'delete' && target) {
      // A deleted element's flatten risk must not keep firing the save
      // confirmation for content that no longer exists (N4, false positive).
      this.flattenRisks.delete(target.uid);
    } else if (operation.type === 'edit-text' && target?.containsMarkup) {
      this.flattenRisks.set(target.uid, {
        tagName: target.tagName,
        preview: (target.textContent ?? '').slice(0, 60),
      });
    }
    this.undoStack.push({
      document: previous,
      risks: risksBefore,
      pending: pendingBefore,
      committed: committedBefore,
    });
    this.canUndo = true;
    this.saveError = null;

    // Queued-photo hygiene (D5):
    //  - a manual replace-image (picker or typed src) is the user's later,
    //    explicit choice for this element — any queued file and committed
    //    path for it is cancelled, or the save would commit the earlier one;
    //  - entries whose element is no longer in the document are dropped
    //    (they still live in the undo snapshot this edit just pushed).
    if (operation.type === 'replace-image' && target) {
      this.pendingImageUploads.delete(target.uid);
      this.committedImagePaths.delete(target.uid);
    }
    this.pruneQueuedUploads();
    return { document: outcome.document, error: null };
  }

  /** Drops queued-upload entries whose element is no longer in the
   * document (undo snapshots keep their own copies). */
  private pruneQueuedUploads(): void {
    if (!this.document) return;
    const live = new Set(this.document.elements.map((element) => element.uid));
    for (const uid of [...this.pendingImageUploads.keys()]) {
      if (!live.has(uid)) this.pendingImageUploads.delete(uid);
    }
    for (const uid of [...this.committedImagePaths.keys()]) {
      if (!live.has(uid)) this.committedImagePaths.delete(uid);
    }
  }

  /** Reverts the last edit operation, if any. Blocked while a save is in
   * flight: the save commits its earlier document snapshot, so an undo
   * landing mid-save would be overwritten by that snapshot on success. */
  undo(): void {
    if (this.isSaving) return;
    const previous = this.undoStack.pop();
    if (!previous) {
      this.canUndo = false;
      return;
    }

    this.document = previous.document;
    this.flattenRisks = previous.risks;
    this.isDirty = true;
    this.saveError = null;

    // Undo restores the document together with its queued-photo state (D5):
    // start from the snapshot's copies, then overlay the pre-undo entries
    // whose element is still in the restored document. A later pick for a
    // surviving element wins, a photo for an element the undone edit inserted
    // is dropped (the element is gone), and a photo cancelled by an undone
    // manual replace-image comes back.
    const live = new Set(this.document.elements.map((element) => element.uid));
    const pending = new Map(previous.pending);
    for (const [uid, file] of this.pendingImageUploads) if (live.has(uid)) pending.set(uid, file);
    // A cached upload path belongs to the photo that was queued when the
    // snapshot was taken, so it comes back only with that photo. With a
    // later pick for the same image it would make the next save commit the
    // earlier photo instead of the pick.
    const committed = new Map<string, string>();
    for (const [uid, path] of previous.committed) {
      if (live.has(uid) && pending.get(uid) === previous.pending.get(uid)) committed.set(uid, path);
    }
    for (const [uid, path] of this.committedImagePaths) if (live.has(uid)) committed.set(uid, path);
    this.pendingImageUploads = pending;
    this.committedImagePaths = committed;
    this.canUndo = this.undoStack.length > 0;
  }

  /**
   * Elements whose inline markup or structure the current unsaved edits
   * would flatten: recorded at EDIT time for every text edit whose target
   * carried flattenable children. Each entry names the element and previews
   * its pre-edit text so the editor can ask for an explicit confirmation
   * before saving. Edit-time recording survives the id shifts that later
   * insert/delete operations cause.
   */
  flattenedMarkupEdits(): Array<{ tagName: string; preview: string }> {
    return Array.from(this.flattenRisks.values());
  }

  /**
   * Registers a local file to be uploaded for an element on save. The
   * element's src is not changed until the upload succeeds during save.
   *
   * The element is resolved to its uid at call time (D5): the queue is
   * keyed by identity, so the photo follows this element across later
   * structural edits. Registering a file REPLACES any earlier queued file
   * and any committed path for the same element — the later choice wins.
   */
  registerImageUpload(elementId: string, file: File): void {
    const element = this.document?.elements.find((entry) => entry.id === elementId);
    if (!element) return;
    this.pendingImageUploads.set(element.uid, file);
    this.committedImagePaths.delete(element.uid);
    this.isDirty = true;
    this.saveError = null;
  }

  /**
   * Saves the current document.
   *
   * Two-phase commit:
   *   1. Upload any pending images, collecting elementId → new src.
   *   2. Apply the new srcs to the document, serialize, and commit
   *      the HTML with the message "CMS: Updated {path}".
   *
   * On success the file SHA is refreshed. A queue entry leaves when the attempt
   * uploaded that same file, or when its image has left the page (a stale
   * entry is skipped, then cleared). On failure (upload or merge conflict) the
   * error is surfaced and the document is left untouched so the user can
   * retry.
   */
  /**
   * Save blockers: inserted content still in its template state. A committed
   * placeholder image is a guaranteed 404 on the live site; committed
   * "New p" text is junk copy a visitor would see; a source-less image (the
   * src field can now be cleared) resolves to the page URL. All must be
   * resolved (image uploaded/picked, text edited, or element deleted) before
   * committing.
   */
  private findSaveBlocker(): string | null {
    if (!this.document) return null;
    for (const element of this.document.elements) {
      if (
        element.tagName === 'img' &&
        element.src === PLACEHOLDER_SRC &&
        !this.pendingImageUploads.has(element.uid) &&
        !this.committedImagePaths.has(element.uid)
      ) {
        return 'placeholder_image';
      }
      if (element.tagName === 'img' && element.src === '') {
        return 'image_src_missing';
      }
      if (element.textContent === `New ${element.tagName}`) {
        return 'placeholder_text';
      }
    }
    return null;
  }

  async save(): Promise<void> {
    // Re-entrancy guard: a second save while one is in flight would race
    // the same base sha into GitHub (a false merge conflict for the user
    // whose commit actually landed) and double-fire auto-publish.
    if (this.isSaving) return;
    if (!this.document) {
      this.saveError = 'No page loaded.';
      return;
    }

    // Template-state guard: never commit placeholder content.
    const blocker = this.findSaveBlocker();
    if (blocker) {
      this.saveError = blocker;
      return;
    }

    this.isSaving = true;
    this.saveError = null;
    this.imageShrunkNote = null;

    try {
      try {
        await this.commitSave();
      } catch (error) {
        // Audit 2026-12-17, item 8: a 409 images_missing means the review
        // branch was rebuilt (a rejection landed) without an image this
        // session uploaded. When a pending file can be re-uploaded, drop
        // the committed-path cache and retry ONCE — the re-upload puts the
        // image back on the rebuilt branch. A second images_missing (or
        // nothing pending to re-upload: the missing image was uploaded in
        // an earlier save) propagates and surfaces; never loop.
        if (
          error instanceof ApiClientError &&
          error.code === 'images_missing' &&
          this.pendingImageUploads.size > 0
        ) {
          this.committedImagePaths.clear();
          await this.commitSave();
        } else {
          throw error;
        }
      }
    } catch (error) {
      // Machine codes, not copy: the UI maps codes to localized strings
      // (describeSaveError). Non-API errors (parser invariants, network
      // messages) pass through verbatim — they are already user-meaningful.
      this.saveError =
        error instanceof ApiClientError && MAPPED_SAVE_CODES.has(error.code)
          ? error.code
          : error instanceof Error
            ? error.message
            : 'save_failed';
    } finally {
      this.isSaving = false;
    }
  }

  /** One save attempt: upload pending images, serialize, commit the HTML. */
  private async commitSave(): Promise<void> {
    // Phase 1 — upload pending images. Reuse paths already committed in a
    // prior (failed) attempt so retries are idempotent and do not create
    // duplicate image blobs in the repository. Entries are keyed by uid;
    // an entry whose element is no longer in the document (a stale entry
    // that slipped past pruning) is skipped, never thrown on.
    const queued = [...this.pendingImageUploads];
    const srcUpdates = new Map<string, string>();
    for (const [uid, file] of queued) {
      if (!this.document?.elements.some((element) => element.uid === uid)) continue;
      const existing = this.committedImagePaths.get(uid);
      let path: string;
      if (existing) {
        path = existing;
      } else {
        const asset = await this.imageManager.uploadImage(this.owner, this.repo, file);
        // The manager shrinks oversize photos (D9); a committed asset
        // smaller than the queued file means that happened — the editor
        // tells the person (the original stays only on their device).
        if (asset.size < file.size && !this.imageShrunkNote) {
          this.imageShrunkNote = { fromBytes: file.size, toBytes: asset.size };
        }
        path = asset.path;
        // Item 8: remember every path this session uploaded for the current
        // document — sent with every save as uploadedPaths.
        this.uploadedImagePaths.add(asset.path);
      }
      // A re-pick during this upload replaced the queue entry: the path
      // belongs to the earlier file, so a retry must not reuse it.
      if (this.pendingImageUploads.get(uid) === file) this.committedImagePaths.set(uid, path);
      srcUpdates.set(uid, path);
    }

    // Phase 2 — apply src updates and serialize the final HTML. The src
    // written into the page must be relative to the PAGE's folder: the
    // upload answers with a repository path, which the browser would
    // resolve against the page's folder (audit 2026-12-14, T8). Each
    // element's CURRENT selector id is resolved by uid — structural edits
    // since the upload was queued may have renumbered it.
    let document = this.document!;
    for (const [uid, src] of srcUpdates) {
      const element = document.elements.find((entry) => entry.uid === uid);
      if (!element) continue;
      const outcome = this.parser.apply(document, {
        elementId: element.id,
        type: 'replace-image',
        value: toPageRelativePath(src, this.pagePath),
      });
      if (outcome.error) {
        throw new Error(outcome.error);
      }
      document = outcome.document!;
    }
    const content = this.parser.serialize(document);

    // Audit 2026-12-17, follow-up A, corrected 2026-12-18 (checkpoint 2c):
    // filter the REQUEST to the paths the serialized page STILL references,
    // never the session set itself. The set holds repository paths; the
    // content holds page-relative paths — compare in the page-relative form
    // (a naive content.includes(repoPath) gets subfolder pages wrong). A
    // photo still referenced must stay declared, or the item-8 guard
    // silently stops checking anything; a photo removed from the page must
    // drop out of the request, or every later save re-sends the stale path
    // and the server's 409 images_missing makes the copy's "remove the photo
    // and save again" remedy a dead end. Do not assign this filtered set
    // back: a path that leaves the page can come back via undo, and the undo
    // snapshots do not carry the session set.
    const stillReferenced = new Set<string>();
    if (this.uploadedImagePaths.size > 0) {
      for (const repoPath of this.uploadedImagePaths) {
        if (content.includes(toPageRelativePath(repoPath, this.pagePath))) {
          stillReferenced.add(repoPath);
        }
      }
    }

    // Phase 3 — commit the HTML, declaring this session's uploaded paths
    // (item 8) so a review-mode save can verify them against the branch.
    const result = await savePage(
      this.owner,
      this.repo,
      this.pagePath,
      content,
      this.fileSha,
      [...stillReferenced],
    );

    if (!result.success) {
      throw new Error(result.error ?? 'Failed to save the page.');
    }

    // Success — refresh state. The undo history is kept so the
    // user can continue undoing edits after a successful save.
    this.document = document;
    this.fileSha = result.sha;
    this.pendingApprovalUrl = result.pendingApproval ? (result.prUrl ?? null) : null;
    for (const [uid, file] of queued) {
      if (this.pendingImageUploads.get(uid) === file) this.pendingImageUploads.delete(uid);
    }
    this.committedImagePaths.clear();
    this.isDirty = this.pendingImageUploads.size > 0;
    // NOTE: uploadedImagePaths is NOT cleared here (item 8) — it is
    // session-level for the current document, cleared on loadPage. Each
    // request declares the still-referenced subset (follow-up A, corrected
    // in checkpoint 2c: filter the request, never prune the set, so an
    // undone removal can re-declare the photo).
    // The flattening edits are now committed; the re-parsed elements no
    // longer carry the markup, so the risks are realized and cleared.
    this.flattenRisks.clear();
    // Refresh the picker listing (the save may have uploaded new images).
    void this.loadImages();
  }
}
