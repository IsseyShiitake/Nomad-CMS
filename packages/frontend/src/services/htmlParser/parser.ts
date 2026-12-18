/**
 * DOM-based HTML parser (Milestone 4).
 *
 * Converts raw HTML into an editable document model and back using the
 * browser's DOMParser and DOM APIs only — never regex.
 *
 * Source fidelity: the original HTML string is the source of truth. Edits
 * patch only the targeted element's serialized markup inside that string
 * (surgical replacement), so a no-op save round-trips to the exact bytes the
 * page was loaded with, and a text/src edit changes only that element. Every
 * committed splice — surgical edit, delete, insert-above/below, and the
 * tolerant patch — is PROVEN before it is committed (final fix
 * 2026-12-15): the candidate must re-parse to exactly the edited document
 * (doctype, Document-level comments, whole documentElement serialization)
 * and keep every byte outside the real `<html>…</html>` verbatim, because a
 * spelled-once needle can belong to a content-identical twin written in a
 * different attribute form. When no candidate is provable, a TOLERANT
 * matcher locates the element by tag + decoded attribute set and patches
 * only its span (T6, same proof); the whole-document re-serialization path
 * is the last resort for anything still not provable, and it is lossless
 * outside the document element: the source's doctype and everything before
 * the real `<html` and after the real `</html>` — comments containing those
 * strings included — are
 * kept verbatim.
 */

import {
  buildUniqueSelector,
  EDITABLE_SELECTOR,
  GENERIC_SELECTOR,
  type ScanMode,
} from './scanner';
import { CMS_PLACEHOLDER_IMAGE_SRC } from '@cms/shared';

/** A single editable element within a page. */
export interface EditableElement {
  /**
   * The element's selector — the lookup key for EditOperation.elementId.
   * NOT a stable identity: it shifts whenever an insert or delete before
   * the element renumbers its siblings. The stable key is `uid` below.
   */
  id: string;

  /**
   * Position-independent identity of the element (audit 2026-12-14, D5).
   * Every element gets a fresh uid at parse; an edit keeps the uid of
   * every element that is the same DOM node as before (only genuinely new
   * nodes — an insert, the fresh image inside a cloned wrapper unit — get
   * fresh ones). The controller keys queued photos by uid so a photo
   * follows its own image across selector shifts, deletes and undo.
   */
  uid: string;

  /** Tag name, e.g. "h1", "p", "img". */
  tagName: string;

  /** Current text content, if the element holds text. */
  textContent: string | null;

  /** Source attribute, for images. */
  src: string | null;

  /** Alternative text, for images (accessibility, audit 2026-12-14). */
  alt: string | null;

  /**
   * True when the element has element children that a text edit would
   * replace with plain text — inline markup (links, emphasis, spans) and,
   * since the 2026-11-15 audit, any structural child (a data-editable-block
   * container's headings/images). Editing such an element destroys that
   * markup or structure, so the editor warns before the first edit and
   * asks for confirmation at save time. Recomputed on every parse — after
   * an edit it is false because the children are already gone. `<br>` does
   * not count: line breaks are preserved by text edits (newline → `<br>`).
   */
  containsMarkup: boolean;

  /** CSS selector that uniquely locates the element. */
  selector: string;
}

/** The parsed, editable representation of a page. */
export interface EditableDocument {
  /** The (surgically patched) HTML source of the edited page. */
  sourceHtml: string;

  /** The page title, from the <title> tag. */
  title: string | null;

  /** All editable elements found in the document. */
  elements: EditableElement[];

  /** Scan mode used to select the editable elements. */
  mode: ScanMode;
}

/** Supported element types for insertion. */
export type InsertableTag = 'h1' | 'h2' | 'p' | 'img';

/** Operations the editor can perform on a page. */
export interface EditOperation {
  /** Target element id within the document. */
  elementId: string;

  /** What to change. */
  type: 'edit-text' | 'replace-image' | 'edit-alt' | 'delete' | 'insert-above' | 'insert-below';

  /** New text for edit-text; new src for replace-image. */
  value: string | null;

  /** Tag to insert for insert-above / insert-below. */
  insertTag?: InsertableTag;
}

/** Result of applying an edit operation. */
export interface EditOutcome {
  /** The updated editable document, or null when no page is loaded. */
  document: EditableDocument | null;

  /** Error message when the operation failed, otherwise null. */
  error: string | null;
}

/** Operations the HTML parser exposes to the editor. */
export interface HtmlParser {
  /** Parses raw HTML into an editable document model. */
  parse(html: string, mode: ScanMode): EditableDocument;

  /** Serializes an edited document model back to HTML. */
  serialize(document: EditableDocument): string;

  /** Applies an edit operation in memory and returns the updated document. */
  apply(document: EditableDocument, operation: EditOperation): EditOutcome;
}

/** Placeholder src used for inserted images. Exported for the save guard:
 * a committed placeholder is a guaranteed 404 on the live site. Aliased to
 * the shared constant so the backend save route enforces the exact same
 * string. */
export const PLACEHOLDER_SRC = CMS_PLACEHOLDER_IMAGE_SRC;

/**
 * Whether an element's text edit would flatten or destroy children.
 *
 * Any element child counts EXCEPT `<br>` (text edits regenerate line
 * breaks, so br-only children survive). This covers both the inline case
 * (links, emphasis — the original audit item) and the structural case: a
 * data-editable-block container holding `<h1>/<p>/<img>` children used to
 * report false and let one textarea edit silently destroy the block's
 * contents (audit 2026-11-15, must-fix). It also naturally includes the
 * inline tags the old fixed selector missed (abbr, time, mark, sub, sup,
 * q, cite, …).
 */
function hasFlattenableChildren(element: Element): boolean {
  return Array.from(element.children).some((child) => child.tagName !== 'BR');
}

/**
 * Attributes an inserted element copies from its template sibling so new
 * content adopts the block's styling parameters. The site's own CSS stays the
 * single source of design truth — the CMS never injects styles. Identity and
 * behavior attributes (id, data-*, aria-*, style, handlers) are never copied.
 */
const ADOPTED_ATTRIBUTES = ['class'];
/** Extra attributes an inserted <img> copies from its template sibling.
 * width/height are deliberately NOT copied (audit 2026-12-17): they
 * described the OLD photo's dimensions, and a different image has its own
 * aspect ratio — copying them distorts or letterboxes the new one. Only
 * the loading/decoding hints transfer. */
const ADOPTED_IMAGE_ATTRIBUTES = ['loading', 'decoding'];

/**
 * The adoption template for a newly created element: the nearest element
 * with the CREATED element's tag among the anchor and its siblings.
 *
 * The anchor itself is considered first (inserting a paragraph next to a
 * paragraph adopts that paragraph's class), then previous siblings, then
 * next ones. A block with no element of the created tag yields null — the
 * insert stays plain instead of borrowing another tag's styling.
 */
function nearestAdoptionTemplate(target: Element, createdTag: string): Element | null {
  if (target.tagName === createdTag) return target;
  for (
    let prev = target.previousElementSibling;
    prev;
    prev = prev.previousElementSibling
  ) {
    if (prev.tagName === createdTag) return prev;
  }
  for (
    let next = target.nextElementSibling;
    next;
    next = next.nextElementSibling
  ) {
    if (next.tagName === createdTag) return next;
  }
  return null;
}

/** Copies the adopted attributes from a template sibling onto a new element. */
function applySiblingTemplate(created: Element, template: Element): void {
  for (const name of ADOPTED_ATTRIBUTES) {
    const value = template.getAttribute(name);
    if (value !== null) created.setAttribute(name, value);
  }
  if (created.tagName === 'IMG') {
    for (const name of ADOPTED_IMAGE_ATTRIBUTES) {
      const value = template.getAttribute(name);
      if (value !== null) created.setAttribute(name, value);
    }
  }
}

/**
 * Attribute-form variants of a serialized element for surgical matching.
 *
 * DOM serialization writes every attribute as `name="value"`; hand-authored
 * HTML often writes empty-valued attributes bare (`<p data-editable>`). When
 * the serialized form is not found verbatim in the source, these variants
 * retry with the empty-valued attributes written bare, so such pages still
 * get surgical patches instead of a whole-document re-serialization.
 *
 * Capped: an element with more than three empty-valued attributes yields no
 * variants (2^3 = 8 combinations maximum) and falls through to the fallback.
 */
const MAX_BARE_ATTRIBUTES = 3;

/**
 * Empty-valued attribute names on an element AND its descendants (audit
 * 2026-12-17): a cell whose IMAGE carries a bare `data-editable` serializes
 * with `data-editable=""` inside the cell's needle, so the bare-attribute
 * variants must know that name even though the anchor (the cell) does not
 * carry it itself. Deduplicated across the subtree; the MAX_BARE_ATTRIBUTES
 * cap in attributeFormVariants still applies to the total.
 */
function emptyValuedAttributeNames(anchor: Element): string[] {
  const names = new Set<string>();
  for (const element of [anchor, ...Array.from(anchor.querySelectorAll('*'))]) {
    for (const name of element.getAttributeNames()) {
      if (element.getAttribute(name) === '') names.add(name);
    }
  }
  return Array.from(names);
}

/**
 * Matches an attribute value that is an image path (audit 2026-12-17):
 * it ends with an image extension, optionally followed by a query or a
 * fragment. Used to strip a cloned cell's stale links from the OLD photo.
 */
const IMAGE_PATH_VALUE = /\.(?:jpe?g|png|gif|webp|avif|svg)(?:[?#].*)?$/i;

function attributeFormVariants(serialized: string, emptyValuedNames: string[]): string[] {
  if (emptyValuedNames.length === 0 || emptyValuedNames.length > MAX_BARE_ATTRIBUTES) {
    return [];
  }
  const variants: string[] = [];
  const total = 1 << emptyValuedNames.length;
  for (let mask = 1; mask < total; mask++) {
    let variant = serialized;
    for (let i = 0; i < emptyValuedNames.length; i++) {
      if (mask & (1 << i)) {
        variant = variant.replaceAll(` ${emptyValuedNames[i]}=""`, ` ${emptyValuedNames[i]}`);
      }
    }
    if (variant !== serialized) variants.push(variant);
  }
  // Single-quoted authoring style (`attr=''`): one homogeneous variant.
  let singleQuoted = serialized;
  for (const name of emptyValuedNames) {
    singleQuoted = singleQuoted.replaceAll(` ${name}=""`, ` ${name}=''`);
  }
  if (singleQuoted !== serialized) variants.push(singleQuoted);
  return variants.slice(0, 8);
}

/** The position of the `occurrence`-th (0-based) appearance of `needle`. */
function indexOfOccurrence(source: string, needle: string, occurrence: number): number {
  let index = -1;
  for (let i = 0; i <= occurrence; i += 1) {
    index = source.indexOf(needle, i === 0 ? 0 : index + needle.length);
    if (index < 0) return -1;
  }
  return index;
}

/** Replaces only the `occurrence`-th appearance of `needle` in `source`. */
function replaceOccurrence(
  source: string,
  needle: string,
  occurrence: number,
  replacement: string,
): string {
  const index = indexOfOccurrence(source, needle, occurrence);
  if (index < 0) return source;
  return source.slice(0, index) + replacement + source.slice(index + needle.length);
}

/** The 0-based ordinal of `target` among all elements whose serialized markup
 * equals `serialized`, counting only elements BEFORE it in document order. */
function occurrenceOrdinal(dom: Document, target: Element, serialized: string): number {
  let ordinal = 0;
  for (const element of Array.from(dom.querySelectorAll('*'))) {
    if (element === target) return ordinal;
    if (element.outerHTML === serialized) ordinal += 1;
  }
  return -1;
}

/** How many elements in the document serialize to exactly `serialized`. */
function countIdenticalElements(dom: Document, serialized: string): number {
  let count = 0;
  for (const element of Array.from(dom.querySelectorAll('*'))) {
    if (element.outerHTML === serialized) count += 1;
  }
  return count;
}

/**
 * Removes `needle` (its `occurrence`-th appearance) from `sourceHtml`,
 * swallowing the element's whole line (indentation and line breaks) when it
 * sat alone on that line, so deletions never leave whitespace-only lines
 * behind in the committed source. CRLF files lose their whole `\r\n` line,
 * not just the `\n` (audit 2026-11-15: CRLF deletes used to leave an empty
 * line behind).
 */
function removeAloneLineAware(sourceHtml: string, needle: string, occurrence = 0): string {
  const idx = indexOfOccurrence(sourceHtml, needle, occurrence);
  if (idx < 0) return sourceHtml;
  return removeSpanAloneLineAware(sourceHtml, idx, idx + needle.length);
}

/** Span core of `removeAloneLineAware`: removes the bytes `[start, end)` —
 * the needle occurrence, or the target's tolerantly aligned span (final
 * fix 2026-12-15) — swallowing the element's whole line when it sat alone
 * on it. */
function removeSpanAloneLineAware(sourceHtml: string, start: number, end: number): string {
  // Indentation directly before the element, if any.
  let lineStart = start;
  while (lineStart > 0 && (sourceHtml[lineStart - 1] === ' ' || sourceHtml[lineStart - 1] === '\t'))
    lineStart--;
  const newlineBefore = lineStart > 0 && sourceHtml[lineStart - 1] === '\n';
  const crBefore = newlineBefore && lineStart > 1 && sourceHtml[lineStart - 2] === '\r';

  // Trailing spaces/tabs after the element, and whether a line ending follows.
  let scan = end;
  while (scan < sourceHtml.length && (sourceHtml[scan] === ' ' || sourceHtml[scan] === '\t')) scan++;
  const crlfAfter = sourceHtml[scan] === '\r' && sourceHtml[scan + 1] === '\n';
  const newlineAfter = crlfAfter || sourceHtml[scan] === '\n';

  const aloneOnLine =
    (lineStart === 0 || newlineBefore) && (scan === sourceHtml.length || newlineAfter);
  if (!aloneOnLine) {
    return sourceHtml.slice(0, start) + sourceHtml.slice(end);
  }
  // Swallow the whole line, keeping a single line ending when the file
  // continues — in the file's own ending style.
  const prefixEnd = crBefore ? lineStart - 2 : newlineBefore ? lineStart - 1 : 0;
  const keep = newlineBefore ? (crBefore ? '\r\n' : '\n') : '';
  const suffixStart = crlfAfter ? scan + 2 : newlineAfter ? scan + 1 : scan;
  return sourceHtml.slice(0, prefixEnd) + keep + sourceHtml.slice(suffixStart);
}

/**
 * Line context of a needle occurrence, for indent-preserving inserts:
 * whether the needle sits alone on its line, the indentation before it, and
 * the line ending that follows it (LF or CRLF, defaulting to LF).
 */
function lineContext(
  sourceHtml: string,
  idx: number,
  needleLength: number,
): { aloneOnLine: boolean; indent: string; lineEnding: string } {
  let start = idx;
  while (start > 0 && (sourceHtml[start - 1] === ' ' || sourceHtml[start - 1] === '\t')) start--;
  const indent = sourceHtml.slice(start, idx);
  const newlineBefore = start > 0 && sourceHtml[start - 1] === '\n';

  let scan = idx + needleLength;
  while (scan < sourceHtml.length && (sourceHtml[scan] === ' ' || sourceHtml[scan] === '\t')) scan++;
  const crlfAfter = sourceHtml[scan] === '\r' && sourceHtml[scan + 1] === '\n';
  const lineEnding = crlfAfter ? '\r\n' : sourceHtml[scan] === '\n' ? '\n' : '';
  const aloneOnLine = (start === 0 || newlineBefore) && (scan === sourceHtml.length || lineEnding !== '');
  return { aloneOnLine, indent, lineEnding: lineEnding || '\n' };
}

/** Monotonic uid source: fresh values are unique within any document. */
let uidCounter = 0;

/** A fresh element identity (never reused, never derived from position). */
function freshUid(): string {
  uidCounter += 1;
  return `u${uidCounter}`;
}

/**
 * DOM-based parser implementation.
 *
 * All methods are pure: they read or produce EditableDocument values and
 * never hold persistent state. An element's id is its unique selector and
 * the lookup key for EditOperation.elementId; it shifts whenever an insert
 * or delete before the element renumbers its siblings, so the stable
 * identity is `uid`. Element uids (D5) are identity, not position: apply()
 * maps each old element to its DOM node before the edit and keeps the uid
 * of every node that survives it.
 */
export class DomHtmlParser implements HtmlParser {
  /** Parses raw HTML into an editable document model for the given element mode. */
  parse(html: string, mode: ScanMode): EditableDocument {
    const document = new DOMParser().parseFromString(html, 'text/html');
    return toEditableDocument(document, html, mode);
  }

  /** Serializes an edited document model back to HTML. */
  serialize(document: EditableDocument): string {
    return document.sourceHtml;
  }

  /** Applies an edit operation in memory and returns the updated document. */
  apply(document: EditableDocument, operation: EditOperation): EditOutcome {
    const target = document.elements.find((element) => element.id === operation.elementId);
    if (!target) {
      return { document, error: 'Element not found.' };
    }

    const dom = new DOMParser().parseFromString(document.sourceHtml, 'text/html');
    // Node identity map for D5: every old element's uid, keyed by the DOM
    // node its selector locates in the freshly parsed (pre-mutation) DOM.
    // Nodes that survive the edit keep their uid; new nodes (inserts, the
    // fresh image inside a cloned unit) get fresh ones.
    const knownUids = new Map<Element, string>();
    for (const element of document.elements) {
      const node = dom.querySelector(element.selector);
      if (node) knownUids.set(node, element.uid);
    }
    const element = dom.querySelector(target.selector);
    if (!element) {
      return { document, error: 'Element not found.' };
    }

    const oldOuter = element.outerHTML;
    // A text edit whose value equals the element's current (rendered) text
    // is a no-op (T5): without this guard the DOM rebuild would replace the
    // source's own formatting with the collapsed serialization even though
    // nothing changed, so an untouched save would reformat the page.
    // EXCEPTION: elements with flattenable children still apply the edit —
    // an equal-value edit there is the user CONFIRMING the flatten warning,
    // and the markup must actually be removed (audit 2026-11-15 flow).
    if (
      operation.type === 'edit-text' &&
      operation.value === target.textContent &&
      !target.containsMarkup
    ) {
      return { document, error: null };
    }
    // Occurrence data for the default anchor (the target): the switch below
    // mutates the element (text edit, src change, removal), which would
    // break identical-element counting afterwards — so when the needle turns
    // out ambiguous, the DOM-serialization scan must run BEFORE the switch.
    // N3 (perf): the scan serializes every element twice and dominated edit
    // latency on large pages; gate it on the cheap source-side string count
    // and skip it entirely for the common unique-needle case.
    const sourceOccurrences = countOccurrences(document.sourceHtml, oldOuter);
    const baseOrdinal = sourceOccurrences > 1 ? occurrenceOrdinal(dom, element, oldOuter) : -1;
    const baseIdentical = sourceOccurrences > 1 ? countIdenticalElements(dom, oldOuter) : 0;
    // The target's PRE-edit attribute key (T6): the switch below may change
    // the element (a src edit), but the source still holds the old values —
    // tolerant matching must key on them.
    const targetKey = elementAttributeKey(element);
    // Insert results carry the same data, captured before their own DOM
    // mutation (created element / clone); the image-only cell delete
    // (audit 2026-12-17) captures the CELL's numbers the same way, before
    // its own removal.
    let unitOrdinal = -1;
    let unitIdentical = 0;
    let unitOccurrences = 0;
    // The anchor's PRE-mutation serialization, for the one edit whose
    // mutation changes the anchor's own markup (the <picture> replace
    // below): the needle must be the form the SOURCE holds, not the form
    // the edit leaves behind.
    let unitOldOuter: string | null = null;
    let replacement = oldOuter;
    let error: string | null = null;
    let createdHtml: string | null = null;
    let insertPosition: 'above' | 'below' | null = null;
    // The element whose serialized markup the surgical patch splices around:
    // the target itself, the cloned wrapper unit for unit inserts, or the
    // image-only cell for a whole-cell delete.
    let anchor: Element = element;
    // Occurrence data for a splice anchor other than the target, gated by
    // the cheap source-side count (N3) and computed BEFORE the mutation —
    // the same mechanism as insertSibling's anchorOccurrenceData.
    const unitOccurrenceData = (anchorElement: Element): {
      ordinal: number;
      identical: number;
      occurrences: number;
    } => {
      const occurrences = countOccurrences(document.sourceHtml, anchorElement.outerHTML);
      if (occurrences <= 1) {
        return { ordinal: -1, identical: 0, occurrences };
      }
      return {
        ordinal: occurrenceOrdinal(dom, anchorElement, anchorElement.outerHTML),
        identical: countIdenticalElements(dom, anchorElement.outerHTML),
        occurrences,
      };
    };

    switch (operation.type) {
      case 'edit-text':
        error = editText(element, operation.value);
        if (!error) replacement = element.outerHTML;
        break;
      case 'replace-image': {
        // A replace that drops the wrapping <picture>'s <source> children
        // changes markup OUTSIDE the img, so the surgical patch has to splice
        // around the whole picture (ruling 1, 2026-12-18) — an img-only patch
        // would leave the stale sources in the source bytes and fail the
        // proof, forcing the whole-document fallback. The picture's
        // occurrence numbers and its pre-mutation serialization are captured
        // BEFORE replaceImage mutates it, exactly like the image-only cell
        // delete; provesPatch still gates the candidate.
        const picture = element.tagName === 'IMG' ? element.closest('picture') : null;
        const sourcesBefore = picture ? picture.querySelectorAll('source').length : 0;
        if (picture && sourcesBefore > 0) {
          unitOldOuter = picture.outerHTML;
          const data = unitOccurrenceData(picture);
          unitOrdinal = data.ordinal;
          unitIdentical = data.identical;
          unitOccurrences = data.occurrences;
        }
        error = replaceImage(element, operation.value);
        if (!error) {
          if (picture && sourcesBefore > 0 && picture.querySelectorAll('source').length < sourcesBefore) {
            anchor = picture;
            replacement = picture.outerHTML;
          } else {
            replacement = element.outerHTML;
          }
        }
        break;
      }
      case 'edit-alt':
        error = editAlt(element, operation.value);
        if (!error) replacement = element.outerHTML;
        break;
      case 'delete': {
        // An image-only cell loses the WHOLE cell (audit 2026-12-17):
        // deleting just the img would leave an empty husk cell behind. The
        // cell's occurrence data is captured BEFORE the removal (the
        // removal would break identical-element counting), and provesPatch
        // still gates the candidate. A text card, a row container and a
        // bare row lose only the img, as today.
        const cell = element.tagName === 'IMG' ? imageOnlyWrapperUnit(element) : null;
        if (cell) {
          const data = unitOccurrenceData(cell);
          unitOrdinal = data.ordinal;
          unitIdentical = data.identical;
          unitOccurrences = data.occurrences;
          anchor = cell;
          cell.remove();
        } else {
          element.remove();
        }
        replacement = '';
        break;
      }
      case 'insert-above': {
        const result = insertSibling(element, 'above', operation.insertTag, document.mode, document.sourceHtml);
        if (result) {
          createdHtml = result.created.outerHTML;
          insertPosition = 'above';
          anchor = result.anchor;
          unitOrdinal = result.anchorOrdinal;
          unitIdentical = result.anchorIdentical;
          unitOccurrences = result.anchorOccurrences;
        } else {
          error = 'An element type is required for insertion.';
        }
        break;
      }
      case 'insert-below': {
        const result = insertSibling(element, 'below', operation.insertTag, document.mode, document.sourceHtml);
        if (result) {
          createdHtml = result.created.outerHTML;
          insertPosition = 'below';
          anchor = result.anchor;
          unitOrdinal = result.anchorOrdinal;
          unitIdentical = result.anchorIdentical;
          unitOccurrences = result.anchorOccurrences;
        } else {
          error = 'An element type is required for insertion.';
        }
        break;
      }
    }

    if (error) {
      return { document, error };
    }

    // The no-op case keeps the source byte-for-byte; every splice below
    // assigns either its proven candidate or the lossless resort in full.
    let sourceHtml = document.sourceHtml;
    if (replacement !== oldOuter || createdHtml !== null) {
      // Resolve the needle: the anchor's serialized form first, then
      // bare-attribute variants for sources written with shorthand
      // attributes. Unit inserts splice around the wrapper's markup. The
      // variant names come from the anchor AND its descendants (a bare
      // attribute on the cell's image is part of the cell's needle).
      const emptyValuedNames = emptyValuedAttributeNames(anchor);
      let needle = anchor === element ? oldOuter : (unitOldOuter ?? anchor.outerHTML);
      let occurrence = 0;
      // Recount for the anchor===element case is unnecessary — the cheap
      // source-side count was taken pre-switch (N3); unit inserts,
      // whole-cell deletes and the <picture> replace carry theirs from the
      // pre-mutation capture.
      let occurrences = anchor === element ? sourceOccurrences : unitOccurrences;
      if (occurrences !== 1) {
        for (const variant of attributeFormVariants(needle, emptyValuedNames)) {
          const variantOccurrences = countOccurrences(document.sourceHtml, variant);
          if (variantOccurrences === 1) {
            needle = variant;
            occurrences = 1;
            break;
          }
        }
      }
      // Ambiguous needle (duplicate identical markup): disambiguate by
      // occurrence. The k-th needle appearance in the source is the k-th
      // identical element in document order — sound whenever every identical
      // element is written the same way (occurrences === identical count).
      // Otherwise (mixed source formatting, or the needle is not found at
      // all because the DOM normalized the markup) the direct splice has no
      // position to trust.
      //
      // EVERY committed candidate is proven before it is committed (final
      // fix 2026-12-15). A spelled-once needle proves nothing either way —
      // the one verbatim occurrence can belong to a content-identical TWIN
      // written in a different attribute form — so the candidate must
      // re-parse to exactly the edited document AND keep every byte outside
      // the real <html>…</html> verbatim (provesPatch). A failed proof
      // falls through to the tolerant patch, then the whole-document
      // fallback, lossless outside the real <html> boundaries (finding 2).
      // When the document holds several needle-identical elements while the
      // source spells the needle only once, a re-parse cannot arbitrate at
      // all — the survivors serialize identically whatever the splice hit
      // (delete, insert-above) — so the target's own bytes are located
      // FIRST by tolerant alignment: tag + decoded attribute set,
      // census-checked (alignedSpan).
      const applyFallback = (): string => {
        let html = fallbackSerialize(dom, document.sourceHtml);
        if (document.sourceHtml.endsWith('\n') && !html.endsWith('\n')) {
          html += '\n';
        }
        return html;
      };
      let fallback = false;
      if (occurrences > 1) {
        const ordinal = anchor === element ? baseOrdinal : unitOrdinal;
        const identical = anchor === element ? baseIdentical : unitIdentical;
        if (ordinal >= 0 && occurrences === identical) {
          occurrence = ordinal;
        } else {
          fallback = true;
        }
      } else if (occurrences === 0) {
        fallback = true;
      }

      // Twin-hiding alignment (final fix 2026-12-15). A delete of (or an
      // insert beside) an element that shares its tag + attribute key with
      // a sibling cannot be positioned by the spelled-once needle: hitting
      // the sibling can serialize identically, so the proof below would
      // accept the wrong bytes. When the census finds several same-key
      // elements AND the source holds exactly that many tolerantly matching
      // spans, the ordinal-th span IS the target's own bytes — whatever
      // form they were written in — and the splice uses it. A census that
      // cannot be aligned trusts no position: the candidate is dropped and
      // the lossless resorts take over. Surgical edits are excluded: their
      // mis-hits are visible to the proof, and the tolerant patch
      // re-locates them with the same census. Wrapper-unit inserts splice
      // around the unit, not the target, and stay on the verbatim+proof
      // route. Delete removes the target itself, so its census reads a
      // re-parse of the PRE-EDIT source (the mutated dom no longer holds
      // the removed node); inserts keep every pre-edit node alive and census
      // the mutated dom.
      let alignedSpan: { start: number; end: number } | null = null;
      if (
        occurrences === 1 &&
        !fallback &&
        anchor === element &&
        (operation.type === 'delete' || (createdHtml !== null && insertPosition !== null))
      ) {
        const censusDom =
          operation.type === 'delete'
            ? new DOMParser().parseFromString(document.sourceHtml, 'text/html')
            : dom;
        const targetTag = element.tagName.toLowerCase();
        const { ordinal, total } = tolerantOrdinalAndTotal(
          censusDom,
          document.elements,
          target.selector,
          targetTag,
          targetKey,
        );
        if (total > 1) {
          const spans = tolerantSpans(document.sourceHtml, targetTag, targetKey);
          alignedSpan = spans.length === total ? (spans[ordinal] ?? null) : null;
          if (alignedSpan === null) {
            // No trusted position: fall through to the lossless resorts.
            fallback = true;
          }
        }
      }

      let committed: string | null = null;
      if (!fallback) {
        if (createdHtml !== null && insertPosition !== null) {
          // Keep the author's source form for the anchor element; only the
          // new element's markup is added. When the anchor sits alone on its
          // line, the insert gets its own line with the anchor's indentation
          // (in the file's line-ending style) instead of gluing to the line.
          const start =
            alignedSpan !== null
              ? alignedSpan.start
              : indexOfOccurrence(document.sourceHtml, needle, occurrence);
          if (start >= 0) {
            const end = alignedSpan !== null ? alignedSpan.end : start + needle.length;
            const anchorHtml = document.sourceHtml.slice(start, end);
            const line = lineContext(document.sourceHtml, start, end - start);
            const joined = line.aloneOnLine
              ? insertPosition === 'above'
                ? `${createdHtml}${line.lineEnding}${line.indent}${anchorHtml}`
                : `${anchorHtml}${line.lineEnding}${line.indent}${createdHtml}`
              : insertPosition === 'above'
                ? `${createdHtml}${anchorHtml}`
                : `${anchorHtml}${createdHtml}`;
            committed = `${document.sourceHtml.slice(0, start)}${joined}${document.sourceHtml.slice(end)}`;
          }
        } else if (operation.type === 'delete') {
          committed =
            alignedSpan !== null
              ? removeSpanAloneLineAware(document.sourceHtml, alignedSpan.start, alignedSpan.end)
              : removeAloneLineAware(document.sourceHtml, needle, occurrence);
        } else {
          // Surgical patch: replace only this element's markup, leaving the
          // rest of the source byte-for-byte intact (clean git diffs).
          committed =
            alignedSpan !== null
              ? `${document.sourceHtml.slice(0, alignedSpan.start)}${replacement}${document.sourceHtml.slice(alignedSpan.end)}`
              : replaceOccurrence(document.sourceHtml, needle, occurrence, replacement);
        }
        // An unproven candidate is never committed: fall through to the
        // tolerant patch, then the whole-document fallback.
        if (committed !== null && provesPatch(committed, dom, document.sourceHtml)) {
          sourceHtml = committed;
        } else {
          fallback = true;
        }
      }

      if (fallback) {
        // Only surgical edits take the tolerant resort; inserts keep their
        // own anchor machinery and deletes keep alone-line handling. The
        // tolerant patch is gated by the same proof. It re-locates the
        // TARGET's own span and writes `replacement` there, so it is
        // excluded when the anchor is wider than the target (the <picture>
        // replace): a picture-wide replacement belongs at the picture's span,
        // not the img's — that edit goes straight to the lossless fallback.
        let tolerantHtml: string | null = null;
        if (createdHtml === null && replacement !== '' && anchor === element) {
          tolerantHtml = tolerantPatch(
            document.sourceHtml,
            dom,
            document.elements,
            target.selector,
            targetKey,
            replacement,
          );
        }
        sourceHtml = tolerantHtml !== null ? tolerantHtml : applyFallback();
      }
    }

    return { document: toEditableDocument(dom, sourceHtml, document.mode, knownUids), error: null };
  }
}

/** Sets the alternative text of an image (audit 2026-12-14,
 * accessibility). An empty value KEEPS the attribute at alt="" — the
 * attribute is never removed: a missing alt is undecided markup, alt="" is
 * the explicit "decorative image" statement. */
function editAlt(element: Element, value: string | null): string | null {
  if (element.tagName.toLowerCase() !== 'img') {
    return 'Alt text is only available for images.';
  }
  if (value == null) {
    return 'Alt value is required.';
  }
  element.setAttribute('alt', value);
  return null;
}

/** Edits the text content of a non-image element. */
function editText(element: Element, value: string | null): string | null {
  if (element.tagName.toLowerCase() === 'img') {
    return 'Text editing is not available for images.';
  }
  if (value == null) {
    return 'Text value is required.';
  }

  // Whitespace-preserving elements (pre-family tags, inline pre styles)
  // show their text verbatim: newlines typed in the editor become REAL
  // newlines — a <br> inside a <pre> would render as an extra line break
  // (T5).
  if (isWhitespacePreserving(element)) {
    element.textContent = value;
    return null;
  }

  // Whitespace-collapsing elements keep newline → <br>: line breaks typed
  // in the editor are intentional and must survive into the committed HTML;
  // a value without newlines yields a single text node, exactly as before.
  const doc = element.ownerDocument;
  const nodes = value.split('\n').flatMap((segment, index) =>
    index === 0
      ? [doc.createTextNode(segment)]
      : [doc.createElement('br'), doc.createTextNode(segment)],
  );
  element.replaceChildren(...nodes);
  return null;
}

/** Replaces the src of an image element.
 *
 * An empty string is accepted (the field can be cleared — audit papercut);
 * the editor's save guard then blocks committing the source-less image
 * until a file is uploaded or an existing image is picked.
 *
 * A DIFFERENT non-empty src drops the element's `srcset` and `sizes`
 * (audit 2026-12-14, T7): they describe variants of the OLD image, and
 * browsers prefer srcset over src — keeping them would keep showing the
 * old picture after the replace. The new image has no variants. The same
 * holds for the <source> children of a wrapping <picture> (audit
 * 2026-12-17): they outrank src for every browser, so a replace removes
 * them too. */
function replaceImage(element: Element, value: string | null): string | null {
  if (element.tagName.toLowerCase() !== 'img') {
    return 'Image replacement is only available for images.';
  }
  if (value == null) {
    return 'Image src is required.';
  }
  const next = value.trim();
  if (next !== element.getAttribute('src')) {
    element.setAttribute('src', next);
    if (next !== '') {
      element.removeAttribute('srcset');
      element.removeAttribute('sizes');
      const picture = element.closest('picture');
      if (picture) {
        picture.querySelectorAll('source').forEach((source) => source.remove());
      }
    }
  }
  return null;
}

/**
 * The result of a successful insert: the created element (serialized for the
 * surgical patch) and the anchor whose serialized markup the patch splices
 * around — the target itself, or the cloned repeating wrapper unit. The
 * anchor's occurrence-disambiguation numbers are captured BEFORE the DOM is
 * mutated (the created element or clone would otherwise inflate the
 * identical-element count), and only when the anchor needle is ambiguous —
 * the cheap source-side count gates the expensive serialization scan (N3).
 */
interface InsertResult {
  created: Element;
  anchor: Element;
  /** Ordinal of the anchor among elements identical to it, pre-insert (-1 when unambiguous). */
  anchorOrdinal: number;
  /** How many elements were identical to the anchor, pre-insert (0 when unambiguous). */
  anchorIdentical: number;
  /** Source-side occurrence count of the anchor's markup, pre-insert. */
  anchorOccurrences: number;
}

/**
 * Whether `cell` is an IMAGE-ONLY cell around `anchor` (audit 2026-12-17):
 * apart from the anchor image and the wrappers between it and the cell
 * (the elements that contain only that image, plus <source>/<track> inside
 * a <picture>), the cell holds no text other than a caption — a
 * <figcaption> or an element carrying data-editable/data-editable-block.
 * Any other element with non-whitespace text, or any non-whitespace text
 * directly inside the cell, makes it a TEXT CARD.
 */
function isImageOnlyCell(cell: Element, anchor: Element): boolean {
  // The wrapper path from the cell down to the anchor holds only the anchor
  // image (the climb verified every step is textless and single-image), so
  // those elements — and the picture plumbing tags — never count as text.
  const exempt = new Set<Node>([anchor, cell]);
  for (let node = anchor.parentElement; node && node !== cell; node = node.parentElement) {
    exempt.add(node);
  }
  for (const plumbing of Array.from(cell.querySelectorAll('source, track'))) {
    exempt.add(plumbing);
  }
  // No non-whitespace text directly inside the cell.
  for (const child of Array.from(cell.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */ && /\S/.test(child.nodeValue ?? '')) return false;
  }
  // Every OTHER element must be textless or a caption.
  for (const element of Array.from(cell.querySelectorAll('*'))) {
    if (exempt.has(element)) continue;
    if (!/\S/.test(element.textContent ?? '')) continue;
    if (
      element.tagName === 'FIGCAPTION' ||
      element.hasAttribute('data-editable') ||
      element.hasAttribute('data-editable-block')
    ) {
      continue;
    }
    return false;
  }
  return true;
}

/**
 * The image-only repeating cell around an image target, or null (audit
 * 2026-12-17): the wrapper unit the finder returns, ONLY when it is
 * image-only. A text card the finder returns for its direct parent never
 * counts — it keeps today's behaviour (clone on insert, image-only delete).
 */
function imageOnlyWrapperUnit(target: Element): Element | null {
  const unit = repeatingWrapperUnit(target);
  if (!unit) return null;
  return isImageOnlyCell(unit, target) ? unit : null;
}

/**
 * The repeating wrapper unit around an image anchor, or null.
 *
 * Qualifies when a "cell" around the anchor img — an element with at least
 * two same-tag siblings (a row/grid of figure, li, div cells) — contains
 * exactly ONE image (the anchor). Cells holding several images are row
 * containers, not units: adding an image there means adding a direct
 * sibling, which the site CSS already places correctly.
 *
 * Detection climbs (audit 2026-12-17): for <figure><a><img></a></figure>
 * grids the img's direct parent is the link, which has no same-tag
 * siblings, so the old one-level-up look found nothing and the new photo
 * was inserted inside the SAME link. The walk starts at the img's parent
 * and climbs only through PURE wrappers of this image (one img, no text at
 * all). The img's DIRECT parent keeps the old qualification verbatim — a
 * text card there is still the unit (today's clone behaviour) — while a
 * candidate reached by CLIMBING must additionally be image-only (a text
 * card reached by climbing returns null, so the new img lands beside the
 * old one inside the wrapper, as today).
 */
function repeatingWrapperUnit(target: Element): Element | null {
  const start: Element | null = target.parentElement;
  if (!start || start.tagName === 'BODY' || start.tagName === 'HTML') return null;
  let node: Element | null = start;
  while (node !== null && node.tagName !== 'BODY' && node.tagName !== 'HTML') {
    const current: Element = node;
    const parent: Element | null = current.parentElement;
    if (!parent) return null;
    const sameTag = Array.from(parent.children).filter((el) => el.tagName === current.tagName);
    const images = current.querySelectorAll('img');
    if (sameTag.length >= 2) {
      // The candidate cell. Exactly one image (the anchor) or it is a row
      // container — null, at every level (today's rule). The direct parent
      // keeps today's behaviour whatever kind of card it is; a climbed
      // candidate must be image-only.
      if (images.length !== 1 || images[0] !== target) return null;
      if (current !== start && !isImageOnlyCell(current, target)) return null;
      return current;
    }
    // Not a candidate: climb only through a pure wrapper of this image.
    if (images.length !== 1 || images[0] !== target) return null;
    if ((current.textContent ?? '').trim() !== '') return null;
    node = parent;
  }
  return null;
}

/**
 * Inserts a new element above or below the target. Returns the created
 * element and the splice anchor, or null if no tag was supplied.
 *
 * The created element adopts the styling parameters of the nearest same-tag
 * sibling (class, and an image's loading/decoding hints) so new content fits
 * the block it is added to — the site's CSS remains the design authority.
 *
 * Wrapper-based grids (audit 2026-11-15): when the anchor img sits inside a
 * repeating unit (a figure/li cell among same-tag siblings), the unit is
 * CLONED and the fresh image takes the anchor's place inside the clone —
 * inserting the bare img would land inside the existing cell and break the
 * grid. The cloned image is REPLACED FIRST and only then are CMS-marked
 * elements stripped — excluding the fresh image itself (N1: the anchor img
 * in an editable-mode page may itself carry data-editable; stripping before
 * the replacement removed the clone's only image and committed an EMPTY
 * cell). Marked text siblings (captions) are still removed so the new cell
 * does not duplicate the anchor cell's copy; plain unmarked captions are
 * kept (visible junk the client can delete, never silent breakage).
 *
 * In editable mode the created element is marked data-editable so it stays
 * listed after re-parse (the editable selector only matches marked elements).
 */
function insertSibling(
  target: Element,
  position: 'above' | 'below',
  tag: InsertableTag | undefined,
  mode: ScanMode,
  sourceHtml: string,
): InsertResult | null {
  if (tag == null) {
    return null;
  }

  /**
   * Occurrence data for `anchor`'s markup, captured BEFORE any DOM
   * mutation. The expensive identical-element scan runs only when the cheap
   * source-side count shows the needle is ambiguous (N3).
   */
  function anchorOccurrenceData(anchor: Element): {
    ordinal: number;
    identical: number;
    occurrences: number;
  } {
    const occurrences = countOccurrences(sourceHtml, anchor.outerHTML);
    if (occurrences <= 1) {
      return { ordinal: -1, identical: 0, occurrences };
    }
    return {
      ordinal: occurrenceOrdinal(target.ownerDocument, anchor, anchor.outerHTML),
      identical: countIdenticalElements(target.ownerDocument, anchor.outerHTML),
      occurrences,
    };
  }

  const created = target.ownerDocument.createElement(tag);
  if (tag === 'img') {
    created.setAttribute('src', PLACEHOLDER_SRC);
    created.setAttribute('alt', '');
  } else {
    created.textContent = `New ${tag}`;
  }
  if (mode === 'editable') {
    created.setAttribute('data-editable', '');
  }

  // Wrapper-unit cloning for image inserts into repeating cells.
  if (tag === 'img' && target.tagName === 'IMG') {
    const unit = repeatingWrapperUnit(target);
    if (unit) {
      // The anchor image is the adoption template for its own replacement.
      applySiblingTemplate(created, target);
      const anchorData = anchorOccurrenceData(unit);
      const clone = unit.cloneNode(true) as Element;
      // Replace the cloned image FIRST (N1): the anchor img may itself carry
      // data-editable in an editable-mode page, and stripping before the
      // replacement deleted the clone's only image — committing an empty
      // cell.
      const unitImages: Element[] = Array.from(unit.querySelectorAll('img'));
      const cloneImages: Element[] = Array.from(clone.querySelectorAll('img'));
      const cloneImage = cloneImages[unitImages.indexOf(target)];
      if (cloneImage) {
        cloneImage.replaceWith(created);
      }
      // THEN strip the clone's stale identity and media plumbing (audit
      // 2026-12-17): a cloned id repeats the anchor cell's; the anchor's
      // link href and image-path data-* point at the OLD photo; a cloned
      // <figcaption> duplicates the anchor cell's copy; a cloned <source>
      // keeps showing the old picture no matter what the fresh <img> says.
      // class, target, rel and non-image-path data-* survive. The clone
      // itself can BE the link/caption/picture (a direct-parent cell), so
      // the scans include it.
      const stripTargets = (selector: string): Element[] =>
        (clone.matches(selector) ? [clone] : []).concat(
          Array.from(clone.querySelectorAll(selector)),
        );
      clone.removeAttribute('id');
      for (const el of Array.from(clone.querySelectorAll('*'))) {
        el.removeAttribute('id');
      }
      for (const link of stripTargets('a')) {
        if (!link.contains(created)) continue;
        link.removeAttribute('href');
        for (const name of Array.from(link.getAttributeNames())) {
          if (
            name.startsWith('data-') &&
            IMAGE_PATH_VALUE.test(link.getAttribute(name) ?? '')
          ) {
            link.removeAttribute(name);
          }
        }
      }
      for (const caption of stripTargets('figcaption')) {
        if (caption.contains(created)) continue; // never the fresh image's wrapper
        caption.remove();
      }
      for (const picture of stripTargets('picture')) {
        if (!picture.contains(created)) continue;
        picture.querySelectorAll('source').forEach((source) => source.remove());
      }
      // THEN strip CMS-managed text from the clone — never the fresh image
      // (created carries data-editable in editable mode) nor any element
      // that contains it.
      clone.querySelectorAll('[data-editable], [data-editable-block]').forEach((el) => {
        if (el === created || el.contains(created)) return;
        el.remove();
      });
      unit.parentElement?.insertBefore(clone, position === 'above' ? unit : unit.nextSibling);
      // The clone IS the added markup: its serialization carries the fresh
      // image inside a copy of the unit, so the surgical patch splices the
      // whole cell, not a bare img.
      return {
        created: clone,
        anchor: unit,
        anchorOrdinal: anchorData.ordinal,
        anchorIdentical: anchorData.identical,
        anchorOccurrences: anchorData.occurrences,
      };
    }
  }

  // Occurrence data BEFORE the created element joins the DOM.
  const anchorData = anchorOccurrenceData(target);
  const template = nearestAdoptionTemplate(target, tag.toUpperCase());
  if (template) {
    applySiblingTemplate(created, template);
  }

  target.parentElement?.insertBefore(
    created,
    position === 'above' ? target : target.nextSibling,
  );

  return {
    created,
    anchor: target,
    anchorOrdinal: anchorData.ordinal,
    anchorIdentical: anchorData.identical,
    anchorOccurrences: anchorData.occurrences,
  };
}

/**
 * Elements whose text the editor must show VERBATIM (audit 2026-12-14, T5):
 * the whitespace-preserving tags, plus any element whose own inline style
 * sets a pre-family white-space. Everything else is whitespace-collapsing:
 * its text is shown the way a browser renders it.
 *
 * LIMITATION: a white-space rule in the page's own stylesheet (a class like
 * `.code { white-space: pre }`) is not detectable here — the parser sees
 * only the DOM, not the author's CSS. Such an element is treated as
 * collapsing; the editor's textarea then shows collapsed text.
 */
const WHITESPACE_PRESERVING_TAGS = new Set(['pre', 'listing', 'plaintext', 'xmp', 'textarea']);
const PRE_WHITE_SPACE_STYLE = /white-space\s*:\s*(pre|pre-wrap|pre-line|break-spaces)\b/i;

/** Whether an element's text must be preserved verbatim (see above). */
function isWhitespacePreserving(element: Element): boolean {
  if (WHITESPACE_PRESERVING_TAGS.has(element.tagName.toLowerCase())) return true;
  const style = element.getAttribute('style');
  return style !== null && PRE_WHITE_SPACE_STYLE.test(style);
}

/**
 * Tags that are block-level by default: their leading/trailing whitespace
 * never renders, so the editor's text for them is trimmed (inline editable
 * elements keep their edge spaces — those are significant there).
 */
const BLOCK_DEFAULT_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
  'blockquote', 'section', 'article', 'aside', 'header', 'footer', 'main',
  'nav', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'td', 'th', 'caption',
  'address', 'details', 'summary', 'fieldset', 'legend', 'dialog',
]);

/**
 * Serialises an element's visible text the way a browser RENDERS it
 * (audit 2026-12-14, T5): every run of whitespace (space, tab, LF, CR, FF)
 * becomes one space, whitespace next to a `<br>` is removed (it renders as
 * nothing at a line start/end), `<br>` shows as `\n`, and block-default
 * tags are edge-trimmed. The old raw walk — which showed the source's own
 * line breaks and indentation — is kept only for whitespace-preserving
 * elements (see isWhitespacePreserving); editing raw text used to turn
 * every source newline into a committed `<br>`.
 */
function elementToText(element: Element): string {
  if (isWhitespacePreserving(element)) {
    return rawElementText(element);
  }
  // Internal marker for a <br> so whitespace around breaks can be stripped
  // without touching text-node newlines.
  const BR = '\u0000';
  let text = '';
  const walk = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child instanceof Text) {
        // NBSP (\u00A0) is not whitespace — it renders as a space and is
        // significant; only the collapsing set is folded.
        text += child.data.replace(/[ \t\n\r\f]+/g, ' ');
      } else if (child instanceof HTMLBRElement) {
        text += BR;
      } else if (child instanceof Element) {
        walk(child);
      }
    }
  };
  walk(element);
  // Whitespace adjacent to a <br> renders as nothing.
  text = text.replaceAll(` ${BR}`, BR).replaceAll(`${BR} `, BR);
  text = text.replaceAll(BR, '\n');
  // Runs left over from joining adjacent inline nodes collapse to one space.
  text = text.replace(/ +/g, ' ');
  if (BLOCK_DEFAULT_TAGS.has(element.tagName.toLowerCase())) {
    text = text.replace(/^ +/, '').replace(/ +$/, '');
  }
  return text;
}

/**
 * Raw serialisation with line breaks preserved: `<br>` becomes `\n`, nested
 * inline markup flattens to its text. Used for whitespace-preserving
 * elements, whose text the browser shows verbatim.
 */
function rawElementText(element: Element): string {
  let text = '';
  for (const node of element.childNodes) {
    if (node instanceof Text) {
      text += node.data;
    } else if (node instanceof HTMLBRElement) {
      text += '\n';
    } else if (node instanceof Element) {
      text += rawElementText(node);
    }
  }
  return text;
}

/**
 * Builds the editable document view of a parsed DOM.
 *
 * The provided `sourceHtml` is kept verbatim as the document's source (it is
 * never re-serialized here), so the saved HTML preserves the author's
 * formatting. Element ids are the unique selector for each element, which is
 * stable across text/src edits (no focus loss while typing) and
 * collision-free.
 *
 * `knownUids` (apply only) carries the pre-edit node → uid map: an element
 * that is the same DOM node keeps its uid, everything else gets a fresh one.
 * parse() passes nothing, so a fresh parse assigns all-fresh uids.
 */
function toEditableDocument(
  document: Document,
  sourceHtml: string,
  mode: ScanMode,
  knownUids?: Map<Element, string>,
): EditableDocument {
  // Generic mode targets the beacon tags (h1/h2/p/img); editable mode
  // targets only elements explicitly marked data-editable/-block.
  const elementSelector = mode === 'generic' ? GENERIC_SELECTOR : EDITABLE_SELECTOR;
  const elements: EditableElement[] = Array.from(
    document.querySelectorAll(elementSelector),
  ).map((element) => {
    const isImage = element.tagName.toLowerCase() === 'img';
    const selector = buildUniqueSelector(element);
    return {
      // The id is the unique selector itself (prefixed). It is collision-free
      // (the selector already locates exactly one element) and stable across
      // text/src edits and same-tag-sibling inserts — only structural edits
      // that shift an element's position change its selector, which is correct.
      id: `el--${selector}`,
      // Identity, not position (D5): same DOM node as before the edit →
      // the same uid; a new node → a fresh one.
      uid: knownUids?.get(element) ?? freshUid(),
      tagName: element.tagName.toLowerCase(),
      textContent: isImage ? null : elementToText(element),
      src: isImage ? element.getAttribute('src') : null,
      alt: isImage ? element.getAttribute('alt') : null,
      containsMarkup: hasFlattenableChildren(element),
      selector,
    };
  });

  return {
    sourceHtml,
    title: document.querySelector('title')?.textContent?.trim() ?? null,
    elements,
    mode,
  };
}

/** Counts non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

/**
 * Full re-serialization fallback, lossless OUTSIDE the document element
 * (audit 2026-12-14, T6): the source's doctype and everything before the
 * real `<html` and after the real `</html>` — leading/trailing comments
 * included — are kept verbatim; only the document element's serialization
 * is spliced in between. The document element's real boundaries are found
 * by a scan that skips comments and raw-text content (review 2026-12-15,
 * finding 2): a comment containing `<html>` or `</html>` must never pass
 * for the edge, or the splice swallows the comment's opener and the whole
 * page ends up inside an unterminated comment. Sources without a real
 * `<html>…</html>` pair (fragments) keep the old doctype + outerHTML form.
 */
function fallbackSerialize(document: Document, sourceHtml: string): string {
  const span = documentElementSpan(sourceHtml);
  if (span) {
    return `${sourceHtml.slice(0, span.start)}${
      document.documentElement.outerHTML
    }${sourceHtml.slice(span.end)}`;
  }
  const doctype = document.doctype ? `<!doctype ${document.doctype.name}>` : '';
  return `${doctype}${document.documentElement.outerHTML}`;
}

/**
 * Elements whose content is raw text or escapable raw text: no markup is
 * parsed inside them, so tag scanners must jump from the start tag to the
 * matching end tag instead of walking the content (finding 1: a `<p>`
 * inside a script string used to count as a nested tag and swallow the
 * rest of the page into the patched span).
 */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

/** Index just past a raw-text element's end tag (`</script>` etc.),
 * matched case-insensitively; end of source when it never closes. */
function skipRawText(source: string, tagName: string, from: number): number {
  const close = source.toLowerCase().indexOf(`</${tagName}`, from);
  if (close < 0) return source.length;
  return skipTag(source, close);
}

/**
 * Whether the `<` at `lt` opens an end tag for `name`, case-insensitively
 * and only when followed by `>` or whitespace (`</p>` yes, `</pre>` no).
 */
function isEndTagOf(source: string, lt: number, name: string): boolean {
  if (source[lt + 1] !== '/') return false;
  if (source.slice(lt + 2, lt + 2 + name.length).toLowerCase() !== name) return false;
  const next = source[lt + 2 + name.length];
  return next === undefined || next === '>' || /\s/.test(next);
}

/**
 * The document element's REAL source boundaries: the index of its `<html`
 * start tag and the index just past its LAST real `</html>` end tag, found
 * by a scan that skips comments, declarations and raw-text content — the
 * only boundaries a whole-document splice may use (finding 2). Null when
 * the source has no real `<html>…</html>` pair (fragment fallback).
 */
function documentElementSpan(sourceHtml: string): { start: number; end: number } | null {
  let openStart = -1;
  let closeEnd = -1;
  let i = 0;
  while (i < sourceHtml.length) {
    const lt = sourceHtml.indexOf('<', i);
    if (lt < 0) break;
    if (sourceHtml.startsWith('<!--', lt)) {
      const end = sourceHtml.indexOf('-->', lt + 4);
      i = end < 0 ? sourceHtml.length : end + 3;
      continue;
    }
    if (sourceHtml[lt + 1] === '!') {
      i = skipTag(sourceHtml, lt);
      continue;
    }
    if (sourceHtml[lt + 1] === '/') {
      if (isEndTagOf(sourceHtml, lt, 'html')) closeEnd = skipTag(sourceHtml, lt);
      i = skipTag(sourceHtml, lt);
      continue;
    }
    const parsed = parseStartTag(sourceHtml, lt);
    if (!parsed) {
      i = lt + 1;
      continue;
    }
    if (RAW_TEXT_TAGS.has(parsed.name) && !parsed.selfClose) {
      i = skipRawText(sourceHtml, parsed.name, parsed.end);
      continue;
    }
    if (openStart < 0 && parsed.name === 'html') openStart = lt;
    i = parsed.end;
  }
  return openStart >= 0 && closeEnd > openStart ? { start: openStart, end: closeEnd } : null;
}

/**
 * The proof every committed splice must pass (final fix 2026-12-15). A
 * candidate source string is committed only when
 * (a) it re-parses to exactly the edited document — the doctype, every
 *     Document-level comment, and the whole documentElement serialization.
 *     Whitespace-only text nodes are stripped on both sides first:
 *     alone-on-line splices intentionally move line breaks and indentation
 *     between siblings, which the DOM holds as differently ARRANGED
 *     whitespace-only text nodes — formatting, not content. Any other
 *     difference (a swallowed or duplicated neighbor, a hit on the wrong
 *     twin, altered attributes or text) fails here.
 * and (b) when the source has a real `<html>…</html>` pair, not one byte
 *     outside the document element changed — the candidate must keep the
 *     source's own prefix and suffix verbatim (so a patch that eats a
 *     trailing comment, for instance, is refused even though the comment
 *     is invisible to the documentElement serialization).
 * The caller falls through to the next resort on `false`.
 */
function provesPatch(candidate: string, edited: Document, sourceHtml: string): boolean {
  const span = documentElementSpan(sourceHtml);
  if (
    span &&
    (!candidate.startsWith(sourceHtml.slice(0, span.start)) ||
      !candidate.endsWith(sourceHtml.slice(span.end)))
  ) {
    return false;
  }
  const reparsed = new DOMParser().parseFromString(candidate, 'text/html');
  if (documentLevelIdentity(reparsed) !== documentLevelIdentity(edited)) return false;
  return (
    serializeWithoutWhitespaceOnlyText(reparsed.documentElement) ===
    serializeWithoutWhitespaceOnlyText(edited.documentElement)
  );
}

/** The document-level identity of a parsed document: the doctype and every
 * Document-level comment, in order — the part of the document the
 * documentElement serialization cannot see. (Node type numbers, not the
 * `Node` constants: the single-file bundle has no global `Node`.) */
function documentLevelIdentity(doc: Document): string {
  const parts: string[] = [];
  for (const node of Array.from(doc.childNodes)) {
    if (node.nodeType === 8 /* COMMENT_NODE */) {
      parts.push(`#${node.nodeValue ?? ''}`);
    } else if (node.nodeType === 10 /* DOCUMENT_TYPE_NODE */) {
      const doctype = node as DocumentType;
      parts.push(`!${doctype.name}|${doctype.publicId}|${doctype.systemId}`);
    }
  }
  return parts.join('\n');
}

/** Serialization with whitespace-only text nodes removed (see provesPatch). */
function serializeWithoutWhitespaceOnlyText(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  stripWhitespaceOnlyText(clone);
  return clone.outerHTML;
}

function stripWhitespaceOnlyText(node: Node): void {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3 /* TEXT_NODE */) {
      if (!/\S/.test(child.nodeValue ?? '')) node.removeChild(child);
    } else {
      stripWhitespaceOnlyText(child);
    }
  }
}

/**
 * Tolerant element location (audit 2026-12-14, T6). When an element's
 * serialized form is not in the source verbatim — the author wrote single
 * quotes, ` />`, entities, or a different attribute order — the element is
 * located by tag name + decoded attribute SET instead, patching only that
 * element's source span. The result is verified by re-parsing (every other
 * element must serialize exactly as before); any doubt falls back to the
 * whole-document fallback.
 */

/** HTML void elements: the source span is the start tag alone. */
const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** Stable per-element key: sorted lower-cased attribute names with their
 * (DOM-decoded) values. Two start tags match tolerantly when their tag
 * name and key are equal, whatever the source's quoting, entity encoding,
 * attribute order or ` />` style. */
function elementAttributeKey(element: Element): string {
  return element
    .getAttributeNames()
    .map((name) => name.toLowerCase())
    .sort()
    .map((name) => `${name}=${element.getAttribute(name)}`)
    .join('|');
}

/** Sorts parsed attribute pairs into the element-key form. Duplicate
 * source attributes keep both entries, so such a tag matches nothing —
 * the DOM keeps only the first, and the mismatch is routed to the
 * whole-document fallback. */
function tolerantKeyFor(attrs: Array<[string, string]>): string {
  return attrs
    .slice()
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('|');
}

/** Decodes HTML entities in a raw source attribute value so it compares
 * equal to the DOM's decoded attribute value. */
function decodeAttributeValue(value: string): string {
  if (!value.includes('&')) return value;
  const decoder = document.createElement('textarea');
  decoder.innerHTML = value;
  return decoder.value;
}

/** Skips one tag (from its `<`) and returns the index just past its `>`;
 * quoted attribute values are respected. */
function skipTag(source: string, start: number): number {
  let i = start + 1;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
    i += 1;
  }
  return source.length;
}

/** A start tag parsed from raw source: lower-cased name, attribute pairs
 * with decoded values, the index just past its `>`, and whether it
 * self-closes (` />`). */
interface ParsedStartTag {
  name: string;
  attrs: Array<[string, string]>;
  selfClose: boolean;
  end: number;
}

/** Parses the start tag beginning at `start`, or null when the `<` does
 * not open one (comment, doctype, end tag, malformed). */
function parseStartTag(source: string, start: number): ParsedStartTag | null {
  const match = source.slice(start, start + 64).match(/^<[a-zA-Z][^\s/>]*/);
  if (!match) return null;
  const name = match[0].slice(1).toLowerCase();
  let i = start + match[0].length;
  const attrs: Array<[string, string]> = [];
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) i += 1;
    if (source[i] === '>') return { name, attrs, selfClose: false, end: i + 1 };
    if (source[i] === '/' && source[i + 1] === '>') {
      return { name, attrs, selfClose: true, end: i + 2 };
    }
    if (source[i] === undefined || source[i] === '<') return null;
    const nameStart = i;
    while (i < source.length && /[^\s=/>]/.test(source[i])) i += 1;
    const attrName = source.slice(nameStart, i).toLowerCase();
    if (!attrName) return null;
    while (i < source.length && /\s/.test(source[i])) i += 1;
    let attrValue = '';
    if (source[i] === '=') {
      i += 1;
      while (i < source.length && /\s/.test(source[i])) i += 1;
      const quote = source[i] === '"' || source[i] === "'" ? source[i] : null;
      if (quote) {
        i += 1;
        const valueStart = i;
        while (i < source.length && source[i] !== quote) i += 1;
        attrValue = source.slice(valueStart, i);
        i += 1; // closing quote
      } else {
        const valueStart = i;
        while (i < source.length && !/\s/.test(source[i]) && source[i] !== '>') i += 1;
        attrValue = source.slice(valueStart, i);
      }
    }
    attrs.push([attrName, decodeAttributeValue(attrValue)]);
  }
  return null;
}

/** Depth-matches the end tag of a non-void element from just after its
 * start tag; returns the index past `</tagName>`, or -1 when it never
 * closes. End tags match case-insensitively, and raw-text content
 * (`<script>`…`</script>`, `<style>`, `<textarea>`, `<title>`) is skipped
 * whole: tags inside it are text, never markup (finding 1). */
function findMatchingEndTag(source: string, from: number, tagName: string): number {
  let depth = 1;
  let i = from;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) return -1;
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (isEndTagOf(source, lt, tagName)) {
      depth -= 1;
      if (depth === 0) return skipTag(source, lt);
      i = skipTag(source, lt);
      continue;
    }
    const parsed = parseStartTag(source, lt);
    if (!parsed) {
      i = lt + 1;
      continue;
    }
    if (RAW_TEXT_TAGS.has(parsed.name) && !parsed.selfClose) {
      i = skipRawText(source, parsed.name, parsed.end);
      continue;
    }
    if (parsed.name === tagName && !parsed.selfClose && !VOID_HTML_TAGS.has(tagName)) depth += 1;
    i = parsed.end;
  }
  return -1;
}

/** Scans the source for start tags that tolerantly match `tagName` + `key`
 * and returns every matching ELEMENT's source span, in document order
 * (start tag through its matching end tag; void or self-closed elements end
 * at the start tag). Comments and raw-text content are skipped: a matching
 * tag inside them is text, never markup (finding 1). The scan stops at the
 * first match that never closes. */
function tolerantSpans(
  source: string,
  tagName: string,
  key: string,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) return spans;
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[lt + 1] === '!' || source[lt + 1] === '/') {
      i = skipTag(source, lt);
      continue;
    }
    const parsed = parseStartTag(source, lt);
    if (!parsed) {
      i = lt + 1;
      continue;
    }
    if (RAW_TEXT_TAGS.has(parsed.name) && !parsed.selfClose) {
      i = skipRawText(source, parsed.name, parsed.end);
      continue;
    }
    if (parsed.name === tagName && tolerantKeyFor(parsed.attrs) === key) {
      const end =
        VOID_HTML_TAGS.has(tagName) || parsed.selfClose
          ? parsed.end
          : findMatchingEndTag(source, parsed.end, tagName);
      if (end < 0) return spans;
      spans.push({ start: lt, end });
    }
    i = parsed.end;
  }
  return spans;
}

/** The DOM side of tolerant alignment: the target's ordinal among the
 * document's scanned same-key elements (same tag + decoded attribute set,
 * in document order) and that census's total. Elements the edit removed
 * (the flatten case: scanned children inside the edited element) no longer
 * resolve and simply do not count. Shared by tolerantPatch and the
 * twin-hiding alignment (final fix 2026-12-15). */
function tolerantOrdinalAndTotal(
  dom: Document,
  elements: EditableElement[],
  targetSelector: string,
  targetTag: string,
  targetKey: string,
): { ordinal: number; total: number } {
  let ordinal = 0;
  let total = 0;
  for (const element of elements) {
    const node = dom.querySelector(element.selector);
    if (!node || node.tagName.toLowerCase() !== targetTag || elementAttributeKey(node) !== targetKey)
      continue;
    total += 1;
    if (element.selector === targetSelector) ordinal = total - 1;
  }
  return { ordinal, total };
}

/**
 * Tolerant second resort for surgical edits: locate the element by tag +
 * decoded attribute set (the k-th tolerant match in document order) and
 * patch only that span. A patch is returned ONLY when it is PROVEN by the
 * same two-part proof every committed splice passes (provesPatch, final
 * fix 2026-12-15): the patched source must re-parse to exactly the edited
 * document — doctype, Document-level comments, whole documentElement
 * serialization, not just the scanned elements (review 2026-12-15,
 * finding 1: the old element-only check could not see text nodes or
 * unscanned neighbors a mis-measured span swallowed, so content was
 * silently lost or duplicated; the source span can cover bytes the DOM
 * does not attribute to the edited element — an auto-closed `<p>`, a
 * self-closed non-void tag, a `<p>` inside a script string) — and must
 * keep every byte outside the real `<html>…</html>` verbatim (a patch
 * that ate a trailing comment used to pass: the comment is invisible to
 * the documentElement serialization). Any doubt returns null and the
 * caller runs the whole-document fallback, which never loses content.
 */
function tolerantPatch(
  sourceHtml: string,
  dom: Document,
  elements: EditableElement[],
  targetSelector: string,
  targetKey: string,
  replacement: string,
): string | null {
  const targetIndex = elements.findIndex((entry) => entry.selector === targetSelector);
  if (targetIndex < 0) return null;
  const targetNode = dom.querySelector(targetSelector);
  if (!targetNode) return null;
  const targetTag = targetNode.tagName.toLowerCase();
  // The k-th tolerant match: the target is preceded, in document order, by
  // every scanned element with the same pre-edit tag + attribute key.
  const { ordinal } = tolerantOrdinalAndTotal(dom, elements, targetSelector, targetTag, targetKey);
  // The k-th tolerant match's source span (inlined from findTolerantSpan,
  // audit 2026-12-17 item 14 — single call site). Null when there is no
  // k-th match or it never closes.
  const span = tolerantSpans(sourceHtml, targetTag, targetKey)[ordinal] ?? null;
  if (!span) return null;
  const patched = `${sourceHtml.slice(0, span.start)}${replacement}${sourceHtml.slice(span.end)}`;
  return provesPatch(patched, dom, sourceHtml) ? patched : null;
}
