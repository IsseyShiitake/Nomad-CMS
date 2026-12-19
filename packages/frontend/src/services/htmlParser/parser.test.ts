/**
 * Unit tests for the DOM-based HTML parser (Milestone 4).
 *
 * Verifies the in-memory editing engine: parse, text edits, image
 * replacement, deletion, insertions above/below, and error handling.
 */
import { describe, expect, it } from 'vitest';
import { DomHtmlParser, type EditableDocument } from './parser';

const parser = new DomHtmlParser();

/** Parses a small fixture and finds an element by tag+position. */
function findFirstId(document: EditableDocument, tagName: string): string {
  const element = document.elements.find((entry) => entry.tagName === tagName);
  if (!element) throw new Error(`No ${tagName} element in fixture`);
  return element.id;
}

const FIXTURE = `
  <!doctype html>
  <html>
    <head><title>Test page</title></head>
    <body>
      <h1>Heading</h1>
      <p>Original text</p>
      <img src="/old.png" alt="Old" />
    </body>
  </html>
`;

describe('DomHtmlParser parse', () => {
  it('collects h1, p and img elements with ids', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    expect(doc.title).toBe('Test page');
    expect(doc.elements.map((e) => e.tagName)).toEqual(['h1', 'p', 'img']);
    expect(doc.elements.every((e) => e.id.startsWith('el--'))).toBe(true);
  });

  it('serializes the current source html', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    expect(parser.serialize(doc)).toBe(doc.sourceHtml);
  });
});

describe('DomHtmlParser source fidelity', () => {
  it('round-trips the original source byte-for-byte with no edits', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    // A no-op save must reproduce the exact bytes the page was loaded with —
    // no doctype loss, no attribute normalization, no injected markers.
    expect(parser.serialize(doc)).toBe(FIXTURE);
  });

  it('changes only the edited element on a text edit', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'h1');
    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: 'New heading' });
    expect(outcome.error).toBeNull();
    // Only the h1 text changes; the rest of the source is byte-identical.
    expect(outcome.document?.sourceHtml).toBe(FIXTURE.replace('<h1>Heading</h1>', '<h1>New heading</h1>'));
  });
});

describe('DomHtmlParser edit-text', () => {
  it('replaces the text of a heading', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'h1');

    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: 'New heading' });
    expect(outcome.error).toBeNull();

    const element = outcome.document?.elements.find((e) => e.id === id);
    expect(element?.textContent).toBe('New heading');
    // The source is patched surgically, so assert against the new markup.
    expect(outcome.document?.sourceHtml).toContain('>New heading</h1>');
  });

  it('rejects text edits on images', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'img');

    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: 'oops' });
    expect(outcome.error).toContain('not available for images');
  });

  it('rejects missing text values', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: null });
    expect(outcome.error).toContain('required');
  });
});

describe('DomHtmlParser line breaks', () => {
  it('commits <br> for newlines typed in the editor', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, {
      elementId: id,
      type: 'edit-text',
      value: 'First\nSecond',
    });
    expect(outcome.error).toBeNull();

    // The committed markup carries a <br> between the two lines…
    expect(outcome.document?.sourceHtml).toContain('First<br>Second');
    // …and reading it back preserves the break for the textarea.
    const element = outcome.document?.elements.find((e) => e.id === id);
    expect(element?.textContent).toBe('First\nSecond');
  });

  it('reads existing <br> elements back as newlines', () => {
    const html = FIXTURE.replace('<p>Original text</p>', '<p>Alpha<br>Beta</p>');
    const doc = parser.parse(html, 'generic');

    const p = doc.elements.find((e) => e.tagName === 'p');
    expect(p?.textContent).toBe('Alpha\nBeta');
  });

  it('round-trips a line break through save-and-reload', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, {
      elementId: id,
      type: 'edit-text',
      value: 'First\nSecond',
    });
    const saved = outcome.document!.sourceHtml;

    // Simulate reload: parse the committed source again.
    const reloaded = parser.parse(saved, 'generic');
    const p = reloaded.elements.find((e) => e.tagName === 'p');
    expect(p?.textContent).toBe('First\nSecond');
  });

  it('leaves newline-free values byte-identical to the old behaviour', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'h1');

    const outcome = parser.apply(doc, {
      elementId: id,
      type: 'edit-text',
      value: 'New heading',
    });
    // No \n → no <br>; surgical patch matches the plain-text replacement.
    expect(outcome.document?.sourceHtml).toBe(
      FIXTURE.replace('<h1>Heading</h1>', '<h1>New heading</h1>'),
    );
  });
});

describe('DomHtmlParser replace-image', () => {
  it('replaces the image src', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'img');

    const outcome = parser.apply(doc, { elementId: id, type: 'replace-image', value: '/new.png' });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toContain('src="/new.png"');
  });

  it('rejects image replacement on text elements', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, { elementId: id, type: 'replace-image', value: '/x.png' });
    expect(outcome.error).toContain('only available for images');
  });
});

describe('DomHtmlParser delete', () => {
  it('removes the target element', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, { elementId: id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.elements.some((e) => e.id === id)).toBe(false);
    expect(outcome.document?.sourceHtml).not.toContain('Original text');
  });
});

describe('DomHtmlParser insert', () => {
  it('inserts above and below with a chosen tag', () => {
    let doc = parser.parse(FIXTURE, 'generic');
    const h1Id = findFirstId(doc, 'h1');

    const above = parser.apply(doc, {
      elementId: h1Id,
      type: 'insert-above',
      value: null,
      insertTag: 'h2',
    });
    expect(above.error).toBeNull();
    doc = above.document ?? doc;

    const below = parser.apply(doc, {
      elementId: h1Id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(below.error).toBeNull();
    doc = below.document ?? doc;

    const source = doc.sourceHtml;
    const h1Index = source.indexOf('>Heading</h1>');
    expect(source.indexOf('>New h2</h2>')).toBeLessThan(h1Index);
    expect(source.indexOf('<img src="/__cms-placeholder__.png"')).toBeGreaterThan(h1Index);
  });

  it('rejects insertions without a tag', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');

    const outcome = parser.apply(doc, { elementId: id, type: 'insert-above', value: null });
    expect(outcome.error).toContain('An element type is required');
  });
});

describe('DomHtmlParser errors', () => {
  it('reports an unknown element id', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const outcome = parser.apply(doc, { elementId: 'el--missing', type: 'delete', value: null });
    expect(outcome.error).toBe('Element not found.');
  });
});

describe('DomHtmlParser dollar patterns', () => {
  it('treats $ sequences in edited text as literal characters', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'h1');
    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: "Price $' drop" });
    expect(outcome.error).toBeNull();
    // The replacement must be literal: `$'` in a string replacement would be
    // interpreted as a pattern and corrupt the page.
    expect(outcome.document?.sourceHtml).toBe(
      FIXTURE.replace('<h1>Heading</h1>', () => "<h1>Price $' drop</h1>"),
    );
  });
});

describe('DomHtmlParser editable mode', () => {
  const MARKED_FIXTURE = `
    <!doctype html>
    <html>
      <head><title>Marked page</title></head>
      <body>
        <h1>Heading</h1>
        <div data-editable><p>Marked block</p></div>
      </body>
    </html>
  `;

  it('lists only data-editable elements in editable mode', () => {
    const doc = parser.parse(MARKED_FIXTURE, 'editable');
    expect(doc.mode).toBe('editable');
    expect(doc.elements.map((e) => e.tagName)).toEqual(['div']);
  });

  it('lists only beacon tags in generic mode', () => {
    const doc = parser.parse(MARKED_FIXTURE, 'generic');
    expect(doc.mode).toBe('generic');
    expect(doc.elements.map((e) => e.tagName)).toEqual(['h1', 'p']);
  });

  it('marks inserted elements data-editable in editable mode', () => {
    let doc = parser.parse(MARKED_FIXTURE, 'editable');
    const id = findFirstId(doc, 'div');

    const outcome = parser.apply(doc, {
      elementId: id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });

    expect(outcome.error).toBeNull();
    // The inserted paragraph must stay listed in editable mode.
    expect(outcome.document?.elements.map((e) => e.tagName)).toEqual(['div', 'p']);
    expect(outcome.document?.sourceHtml).toContain('<p data-editable="">New p</p>');
  });
});

describe('DomHtmlParser sibling adoption', () => {
  const GALLERY_FIXTURE = `<!doctype html>
<html>
  <body>
    <div class="gallery-row">
      <img src="images/a.png" class="tile" width="200" height="200" loading="lazy">
      <img src="images/b.png" class="tile" width="200" height="200" loading="lazy">
    </div>
    <section class="hero">
      <p class="lead">First</p>
      <p class="lead">Second</p>
    </section>
    <p id="solo-unique">Solo paragraph</p>
  </body>
</html>
`;

  it('an inserted image adopts class and the loading hint from the sibling it joins', () => {
    const doc = parser.parse(GALLERY_FIXTURE, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // Class and the loading/decoding hints come from the template sibling;
    // width/height described the OLD image and are not copied (audit
    // 2026-12-17); src stays the placeholder.
    expect(outcome.document?.sourceHtml).toContain(
      '<img src="/__cms-placeholder__.png" alt="" class="tile" loading="lazy">',
    );
  });

  it('an inserted paragraph adopts the class of its same-tag siblings', () => {
    const doc = parser.parse(GALLERY_FIXTURE, 'generic');
    const firstP = doc.elements.find((e) => e.tagName === 'p')!;

    const outcome = parser.apply(doc, {
      elementId: firstP.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toContain('<p class="lead">New p</p>');
  });

  it('inserts stay plain when no same-tag sibling exists', () => {
    const doc = parser.parse(GALLERY_FIXTURE, 'generic');
    const solo = doc.elements.find((e) => e.textContent === 'Solo paragraph')!;

    const outcome = parser.apply(doc, {
      elementId: solo.id,
      type: 'insert-above',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toContain('<p>New p</p>');
  });

  it('does not adopt a class when the created tag has no sibling of its own tag', () => {
    const doc = parser.parse(GALLERY_FIXTURE, 'generic');
    const firstP = doc.elements.find((e) => e.textContent === 'First')!;

    // Inserting an image below a classed paragraph must NOT give the image
    // the paragraph's class — the template matches the CREATED tag only.
    const outcome = parser.apply(doc, {
      elementId: firstP.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toContain(
      '<img src="/__cms-placeholder__.png" alt="">',
    );
  });

  it('adopts from the anchor itself when it is the only element of that tag', () => {
    const single = `<!doctype html>
<html><body>
  <figure class="spotlight">
    <img src="images/one.png" class="big" width="800" height="600">
  </figure>
</body></html>`;
    const doc = parser.parse(single, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    // The audit's motivating case: one picture, add another next to it —
    // the anchor is the template.
    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // width/height stay behind with the old image (audit 2026-12-17).
    expect(outcome.document?.sourceHtml).toContain(
      '<img src="/__cms-placeholder__.png" alt="" class="big">',
    );
  });

  it('never copies identity attributes from the sibling', () => {
    const doc = parser.parse(GALLERY_FIXTURE, 'generic');
    const solo = doc.elements.find((e) => e.textContent === 'Solo paragraph')!;
    const outcome = parser.apply(doc, {
      elementId: solo.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    // The created element has no id even though the anchor carries one.
    expect(outcome.document?.sourceHtml.match(/<p[^>]*id=/g)?.length ?? 0).toBe(1);
  });
});

describe('DomHtmlParser shorthand-attribute tolerance', () => {
  const SHORTHAND_FIXTURE = `<!doctype html>
<html lang="en">
  <body>
    <section class="hero">
      <h1 data-editable>Handmade ceramics</h1>
      <p data-editable>Every piece is thrown by hand.</p>
    </section>
  </body>
</html>
`;

  it('edits an element surgically even when the source writes attributes bare', () => {
    const doc = parser.parse(SHORTHAND_FIXTURE, 'editable');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;

    const outcome = parser.apply(doc, {
      elementId: h1.id,
      type: 'edit-text',
      value: 'Handmade ceramics, fired weekly',
    });
    expect(outcome.error).toBeNull();
    // The rest of the document is untouched — no whole-file re-serialization:
    // the shorthand paragraph keeps its bare attribute and formatting.
    expect(outcome.document?.sourceHtml).toBe(
      SHORTHAND_FIXTURE.replace(
        '<h1 data-editable>Handmade ceramics</h1>',
        '<h1 data-editable="">Handmade ceramics, fired weekly</h1>',
      ),
    );
  });

  it('inserts beside a shorthand-attr element without reformatting the file', () => {
    const doc = parser.parse(SHORTHAND_FIXTURE, 'editable');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;

    const outcome = parser.apply(doc, {
      elementId: h1.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    // The anchor keeps the author's bare-attribute form byte-for-byte.
    expect(outcome.document?.sourceHtml).toContain('<h1 data-editable>Handmade ceramics</h1>');
    expect(outcome.document?.sourceHtml).toContain('<p data-editable="">New p</p>');
  });

  it('deleting a shorthand-attr element leaves no stray line', () => {
    const doc = parser.parse(SHORTHAND_FIXTURE, 'editable');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;

    const outcome = parser.apply(doc, { elementId: h1.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      SHORTHAND_FIXTURE.replace('      <h1 data-editable>Handmade ceramics</h1>\n', ''),
    );
  });
});

describe('DomHtmlParser delete hygiene', () => {
  it('removes the whole line of an element that sat alone on it', () => {
    const source = `<body>\n  <p>Keep</p>\n  <p>Drop me</p>\n  <p>Also keep</p>\n</body>`;
    const doc = parser.parse(source, 'generic');
    const drop = doc.elements.find((e) => e.textContent === 'Drop me')!;

    const outcome = parser.apply(doc, { elementId: drop.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(`<body>\n  <p>Keep</p>\n  <p>Also keep</p>\n</body>`);
  });

  it('removes only the element when it sits inline with other content', () => {
    const source = `<body><p>Before</p> <p>Drop me</p> <p>After</p></body>`;
    const doc = parser.parse(source, 'generic');
    const drop = doc.elements.find((e) => e.textContent === 'Drop me')!;

    const outcome = parser.apply(doc, { elementId: drop.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body><p>Before</p>  <p>After</p></body>`,
    );
  });
});

describe('DomHtmlParser fallback serialization', () => {
  it('preserves the trailing newline when falling back to re-serialization', () => {
    // Duplicate markup forces the fallback path (ambiguous needle).
    const source = `<body><p>Same</p><p>Same</p></body>\n`;
    const doc = parser.parse(source, 'generic');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, {
      elementId: first.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml.endsWith('\n')).toBe(true);
  });
});

describe('DomHtmlParser fallback serialization finds the real <html> boundaries (review 2026-12-15, finding 2)', () => {
  /** edit-text on the first editable element; the duplicate `class` attribute
   * makes the element unlocatable (the DOM drops the duplicate), forcing the
   * whole-document fallback. */
  const editViaFallback = (source: string, value: string): string => {
    const doc = parser.parse(source, 'editable');
    const target = doc.elements[0]!;
    const outcome = parser.apply(doc, {
      elementId: target.id,
      type: 'edit-text',
      value,
    });
    expect(outcome.error).toBeNull();
    return outcome.document!.sourceHtml;
  };

  it('keeps a leading comment that itself contains <html>', () => {
    const committed = editViaFallback(
      '<!-- about <html> template -->\n<html><body><p data-editable class="a" class="b">text</p></body></html>',
      'New',
    );
    // The comment survives byte-for-byte, the file holds exactly one
    // <html>…</html> pair, and nothing leaks in after </html>.
    expect(committed).toBe(
      '<!-- about <html> template -->\n<html><head></head><body><p data-editable="" class="a">New</p></body></html>',
    );
  });

  it('keeps a trailing comment that itself contains </html>', () => {
    const committed = editViaFallback(
      '<html><body><p data-editable class="a" class="b">text</p></body></html>\n<!-- footer </html> marker -->',
      'New',
    );
    // The trailing \n inside the body is the DOM's own serialization: the
    // parser moves whitespace after </html> into the body, so the spliced
    // document element carries it. The comment itself survives verbatim
    // after </html>, and nothing else leaks in.
    expect(committed).toBe(
      '<html><head></head><body><p data-editable="" class="a">New</p>\n</body></html>\n<!-- footer </html> marker -->',
    );
  });
});

describe('DomHtmlParser inline-markup flag', () => {
  it('marks elements containing links or emphasis, and clears the flag after an edit', () => {
    const source = `<body><p>Call <a href="tel:1">123</a> now</p><p>Plain</p></body>`;
    const doc = parser.parse(source, 'generic');
    expect(doc.elements.map((e) => e.containsMarkup)).toEqual([true, false]);

    const linked = doc.elements[0]!;
    const outcome = parser.apply(doc, {
      elementId: linked.id,
      type: 'edit-text',
      value: 'Call 123 now',
    });
    // After the flattening edit the markup is gone, so the re-parse reports false.
    expect(outcome.document?.elements.find((e) => e.id === linked.id)?.containsMarkup).toBe(false);
  });

  it('flags the inline tags the old fixed selector missed (audit 2026-11-15)', () => {
    const source = `<body><p>Year <abbr title="circa">c.</abbr> 1900 <time>12:00</time> <mark>hi</mark> H<sub>2</sub>O <q>quote</q> <cite>X</cite></p></body>`;
    const doc = parser.parse(source, 'generic');
    expect(doc.elements[0]!.containsMarkup).toBe(true);
  });

  it('flags a data-editable-block container with structural children (audit 2026-11-15)', () => {
    // One textarea edit used to silently replace the block's h1/p/img with
    // plain text, with no badge and no confirm — containsMarkup reported
    // false because it only looked for inline tags.
    const source = `<body><section data-editable-block><h1>Title</h1><p>Copy</p><img src="a.png"></section></body>`;
    const doc = parser.parse(source, 'editable');
    const block = doc.elements.find((e) => e.tagName === 'section')!;
    expect(block.containsMarkup).toBe(true);
    expect(block.textContent).toContain('Title');
  });

  it('does not flag br-only children (line breaks survive text edits)', () => {
    const source = `<body><p>Alpha<br>Beta</p></body>`;
    const doc = parser.parse(source, 'generic');
    expect(doc.elements[0]!.containsMarkup).toBe(false);
  });
});

describe('DomHtmlParser occurrence disambiguation (audit 2026-11-15)', () => {
  const DUPLICATES = `<body>\n  <p>Same</p>\n  <p>Same</p>\n  <p>Same</p>\n  <p>Keep me</p>\n</body>`;

  it('edits the TARGET duplicate surgically instead of re-serializing the file', () => {
    const doc = parser.parse(DUPLICATES, 'generic');
    const second = doc.elements[1]!;

    const outcome = parser.apply(doc, {
      elementId: second.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    // Only the second occurrence changed — the other duplicates and the
    // author's formatting are untouched (no whole-file re-serialization).
    expect(outcome.document?.sourceHtml).toBe(
      `<body>\n  <p>Same</p>\n  <p>Changed</p>\n  <p>Same</p>\n  <p>Keep me</p>\n</body>`,
    );
  });

  it('deletes the TARGET duplicate, not the first occurrence', () => {
    const doc = parser.parse(DUPLICATES, 'generic');
    const third = doc.elements[2]!;

    const outcome = parser.apply(doc, { elementId: third.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body>\n  <p>Same</p>\n  <p>Same</p>\n  <p>Keep me</p>\n</body>`,
    );
  });

  it('patches the FIRST twin tolerantly when identical elements are formatted differently', () => {
    // Two identical-in-DOM paragraphs, one written bare in the source: the
    // single spelled occurrence of the serialized needle belongs to the
    // twin, so the verbatim candidate fails the whole-document proof and
    // the tolerant resort patches the FIRST element's own span. The twin
    // keeps its written attribute form and the trailing newline survives.
    const mixed = `<body><p data-editable>Same</p><p data-editable="">Same</p></body>\n`;
    const doc = parser.parse(mixed, 'editable');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, {
      elementId: first.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      '<body><p data-editable="">Changed</p><p data-editable="">Same</p></body>\n',
    );
    // The FIRST element is the one that changed.
    const reloaded = parser.parse(outcome.document!.sourceHtml, 'editable');
    expect(reloaded.elements[0]!.textContent).toBe('Changed');
    expect(reloaded.elements[1]!.textContent).toBe('Same');
  });

  it('a <template> twin makes the ordinal mismatch reach the fallback — content stays correct', () => {
    // The template's paragraph matches tolerantly in the SOURCE scan but is
    // absent from the DOM census (template content is not scanned), so the
    // ordinal can never align: the whole-document fallback runs. A
    // fallback, never wrong content — the second REAL paragraph is the one
    // that changes.
    const source = `<body><template><p data-editable>Same</p></template><p data-editable>Same</p><p data-editable>Same</p></body>`;
    const doc = parser.parse(source, 'editable');
    const secondReal = doc.elements[1]!;

    const outcome = parser.apply(doc, {
      elementId: secondReal.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    const reloaded = parser.parse(outcome.document!.sourceHtml, 'editable');
    expect(reloaded.elements.map((e) => e.textContent)).toEqual(['Same', 'Changed']);
  });
});

describe('DomHtmlParser content-identical twins in different attribute forms (final fix 2026-12-15)', () => {
  // One element written bare, its content-identical twin written with an
  // empty-valued attribute: the target's serialized needle is spelled in
  // the source exactly once — at the TWIN. Every operation must land on
  // the FIRST element, never on the twin.
  const TWINS = `<body><p data-editable>Same</p><p data-editable="">Same</p></body>`;

  it('edits the FIRST twin when the twin is written in a different attribute form', () => {
    const doc = parser.parse(TWINS, 'editable');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, {
      elementId: first.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      '<body><p data-editable="">Changed</p><p data-editable="">Same</p></body>',
    );
  });

  it('deletes the FIRST twin when the twin is written in a different attribute form', () => {
    const doc = parser.parse(TWINS, 'editable');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, { elementId: first.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    // The bytes that survive are the TWIN's (`=""`) — the bare first
    // element is the one removed.
    expect(outcome.document?.sourceHtml).toBe('<body><p data-editable="">Same</p></body>');
  });

  it('inserts below the FIRST twin when the twin is written in a different attribute form', () => {
    const doc = parser.parse(TWINS, 'editable');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, {
      elementId: first.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    // The new paragraph lands directly AFTER the first element: order
    // [Same, New p, Same], never [Same, Same, New p].
    const reloaded = parser.parse(outcome.document!.sourceHtml, 'editable');
    expect(reloaded.elements.map((e) => e.textContent)).toEqual(['Same', 'New p', 'Same']);
  });

  it('inserts above the FIRST twin when the twin is written in a different attribute form', () => {
    const doc = parser.parse(TWINS, 'editable');
    const first = doc.elements[0]!;

    const outcome = parser.apply(doc, {
      elementId: first.id,
      type: 'insert-above',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    // The new paragraph lands directly BEFORE the first element: order
    // [New p, Same, Same], never [Same, New p, Same].
    const reloaded = parser.parse(outcome.document!.sourceHtml, 'editable');
    expect(reloaded.elements.map((e) => e.textContent)).toEqual(['New p', 'Same', 'Same']);
  });
});

describe('DomHtmlParser line-ending hygiene (audit 2026-11-15)', () => {
  it('a CRLF delete swallows the whole line instead of leaving an empty one', () => {
    const source = `<body>\r\n  <p>Keep</p>\r\n  <p>Drop me</p>\r\n  <p>Also keep</p>\r\n</body>`;
    const doc = parser.parse(source, 'generic');
    const drop = doc.elements.find((e) => e.textContent === 'Drop me')!;

    const outcome = parser.apply(doc, { elementId: drop.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body>\r\n  <p>Keep</p>\r\n  <p>Also keep</p>\r\n</body>`,
    );
  });

  it('an insert gets its own line with the anchor indentation (LF files)', () => {
    const source = `<body>\n  <h1>Head</h1>\n  <p>Tail</p>\n</body>`;
    const doc = parser.parse(source, 'generic');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;

    const outcome = parser.apply(doc, {
      elementId: h1.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body>\n  <h1>Head</h1>\n  <p data-editable="">New p</p>\n  <p>Tail</p>\n</body>`
        .replace(' data-editable=""', ''),
    );
  });

  it('an insert in a CRLF file uses CRLF endings and the anchor indentation', () => {
    const source = `<body>\r\n  <h1>Head</h1>\r\n</body>`;
    const doc = parser.parse(source, 'generic');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;

    const outcome = parser.apply(doc, {
      elementId: h1.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body>\r\n  <h1>Head</h1>\r\n  <p>New p</p>\r\n</body>`,
    );
  });
});

describe('DomHtmlParser wrapper-based grid inserts (audit 2026-11-15)', () => {
  const FIGURE_GRID = `<!doctype html>
<html><body>
  <div class="grid">
    <figure class="card"><img src="images/a.png" class="thumb" width="400" height="300" loading="lazy"></figure>
    <figure class="card"><img src="images/b.png" class="thumb" width="400" height="300" loading="lazy"></figure>
  </div>
</body></html>`;

  it('clones the figure cell instead of landing inside the existing one', () => {
    const doc = parser.parse(FIGURE_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;

    // Three figure cells now, each with exactly one image; the new image is
    // a placeholder inside its own cloned figure, carrying the adopted attrs.
    const figures = html.match(/<figure class="card">/g) ?? [];
    expect(figures).toHaveLength(3);
    expect(html.match(/<img src="images\/a\.png"/g)).toHaveLength(1);
    expect(html).toContain(
      '<img src="/__cms-placeholder__.png" alt="" class="thumb" loading="lazy">',
    );
    // The clone follows the anchor cell.
    const anchorEnd = html.indexOf('images/a.png');
    const cloneIndex = html.indexOf('/__cms-placeholder__.png');
    expect(cloneIndex).toBeGreaterThan(anchorEnd);
  });

  it('clones an li cell in list-based grids', () => {
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li><img src="images/one.png"></li>
    <li><img src="images/two.png"></li>
  </ul>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-above',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect((html.match(/<li>/g) ?? []).length).toBe(3);
    // The clone precedes the anchor cell (insert-above).
    expect(html.indexOf('/__cms-placeholder__.png')).toBeLessThan(html.indexOf('images/one.png'));
  });

  it('keeps direct-sibling image rows growing as siblings (no wrapper)', () => {
    // A container holding SEVERAL images is a row, not a unit: adding one
    // more image must stay a sibling insert.
    const source = `<!doctype html>
<html><body>
  <div class="row">
    <img src="images/a.png" class="tile">
    <img src="images/b.png" class="tile">
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // Still one .row div; three sibling images inside it.
    expect((html.match(/<div class="row">/g) ?? []).length).toBe(1);
    expect(html).toContain('images/a.png');
    expect(html.indexOf('/__cms-placeholder__.png')).toBeGreaterThan(html.indexOf('images/a.png'));
    expect(html.indexOf('/__cms-placeholder__.png')).toBeLessThan(html.indexOf('images/b.png'));
  });

  it('leaves a single (non-repeating) figure alone — the old in-cell insert', () => {
    const source = `<!doctype html>
<html><body>
  <figure class="spotlight"><img src="images/one.png" class="big"></figure>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // No same-tag siblings → no unit → the image joins inside the figure.
    expect((outcome.document!.sourceHtml.match(/<figure class="spotlight">/g) ?? []).length).toBe(1);
    expect(outcome.document!.sourceHtml).toContain(
      '<img src="/__cms-placeholder__.png" alt="" class="big">',
    );
  });

  it('removes CMS-marked captions from the cloned cell (no duplicated copy)', () => {
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li><img src="images/one.png"><p data-editable>Caption one</p></li>
    <li><img src="images/two.png"><p data-editable>Caption two</p></li>
  </ul>
</body></html>`;
    // Beacons mode lists the images (the captions are not the target here).
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).not.toContain('Caption one</p>\n'); // not duplicated verbatim…
    expect(html).toContain('Caption two'); // …while the anchor cell keeps its copy
    expect((html.match(/<li>/g) ?? []).length).toBe(3);
  });

  it('keeps the fresh image when the anchor cell is CMS-marked (N1 regression)', () => {
    // N1: stripping [data-editable] from the clone BEFORE replacing the
    // cloned image deleted the clone's only image — an empty cell got
    // committed. The strip must run after the replacement and never touch
    // the fresh image (which carries data-editable in editable mode).
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li data-editable-block><img data-editable src="images/one.png"></li>
    <li data-editable-block><img data-editable src="images/two.png"></li>
  </ul>
</body></html>`;
    const doc = parser.parse(source, 'editable');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;

    // Three marked cells (anchor keeps the bare source form, the clone
    // serializes data-editable-block=""), three images (two originals +
    // the placeholder)…
    expect((html.match(/<li data-editable-block/g) ?? []).length).toBe(3);
    expect((html.match(/<img /g) ?? []).length).toBe(3);
    // …no empty cell was committed…
    expect(html.match(/<li[^>]*><\/li>/g)).toBeNull();
    // …and the placeholder sits inside its own cloned cell, CMS-marked.
    expect(html).toContain('<img src="/__cms-placeholder__.png"');
    const placeholderIdx = html.indexOf('/__cms-placeholder__.png');
    expect(html.slice(0, placeholderIdx).lastIndexOf('<li')).toBeGreaterThan(-1);
  });
});

describe('DomHtmlParser cell detection climbs wrappers (audit 2026-12-17, image-only cells)', () => {
  const LINKED_FIGURE_GRID = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><a href="images/a.png"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></a></figure>
    <figure><a href="images/b.png"><img src="images/b.png" class="thumb" loading="lazy" decoding="async"></a></figure>
  </div>
</body></html>`;

  it('a grid of linked figure cells gets a NEW figure cell (the new img is not inside the old link)', () => {
    const doc = parser.parse(LINKED_FIGURE_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // Three figure cells now — the clone joined as a sibling cell.
    expect((html.match(/<figure>/g) ?? []).length).toBe(3);

    const committed = new DOMParser().parseFromString(html, 'text/html');
    const placeholder = committed.querySelector('img[src="/__cms-placeholder__.png"]');
    expect(placeholder).not.toBeNull();
    // The fresh image sits in its OWN cell — one that does not hold the old
    // photo — never inside the anchor's link, which keeps only the old image.
    const anchorLink = committed.querySelector('a[href="images/a.png"]')!;
    expect(anchorLink.querySelector('img[src="images/a.png"]')).not.toBeNull();
    expect(anchorLink.contains(placeholder)).toBe(false);
    const cell = placeholder!.closest('figure')!;
    expect(cell.querySelector('img[src="images/a.png"]')).toBeNull();
    // The clone follows the anchor cell.
    expect(cell.previousElementSibling).toBe(anchorLink.closest('figure'));
  });

  const PICTURE_FIGURE_GRID = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><picture><source srcset="images/a.avif" type="image/avif"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></picture></figure>
    <figure><picture><source srcset="images/b.avif" type="image/avif"><img src="images/b.png" class="thumb" loading="lazy" decoding="async"></picture></figure>
  </div>
</body></html>`;

  it('a grid of figure>picture>source cells gets a new figure cell', () => {
    const doc = parser.parse(PICTURE_FIGURE_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect((html.match(/<figure>/g) ?? []).length).toBe(3);

    const committed = new DOMParser().parseFromString(html, 'text/html');
    const placeholder = committed.querySelector('img[src="/__cms-placeholder__.png"]')!;
    // The fresh image lives in its own figure cell, outside the OLD picture.
    const cell = placeholder.closest('figure')!;
    expect(cell.querySelector('img[src="images/a.png"]')).toBeNull();
    const oldPicture = committed.querySelector('picture source[srcset="images/a.avif"]')!
      .closest('picture')!;
    expect(oldPicture.contains(placeholder)).toBe(false);
  });

  it('a card holding only <div class="media"><img></div> climbs one level to the card cell', () => {
    const source = `<!doctype html>
<html><body>
  <div class="cards">
    <div class="card"><div class="media"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></div></div>
    <div class="card"><div class="media"><img src="images/b.png" class="thumb" loading="lazy" decoding="async"></div></div>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // Three CARD cells now — the clone is a card, not a bare img in .media.
    expect((html.match(/<div class="card">/g) ?? []).length).toBe(3);
    const committed = new DOMParser().parseFromString(html, 'text/html');
    const placeholder = committed.querySelector('img[src="/__cms-placeholder__.png"]')!;
    const cell = placeholder.closest('.card')!;
    expect(cell.querySelector('img[src="images/a.png"]')).toBeNull();
    // The anchor's own media wrapper keeps the old image only.
    const anchorMedia = committed.querySelector('.card .media img[src="images/a.png"]')!
      .closest('.media')!;
    expect(anchorMedia.contains(placeholder)).toBe(false);
  });

  it('a card holding a title, a paragraph and a link keeps today\'s behaviour (bare sibling insert in the wrapper)', () => {
    const source = `<!doctype html>
<html><body>
  <div class="cards">
    <div class="card"><h2>Title one</h2><p>Copy one</p><a href="images/a.png"><img src="images/a.png" class="thumb"></a></div>
    <div class="card"><h2>Title two</h2><p>Copy two</p><a href="images/b.png"><img src="images/b.png" class="thumb"></a></div>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // A text card is never cloned wholesale: still two cards, the new image
    // lands beside the old one inside the wrapper.
    expect(outcome.document!.sourceHtml).toBe(
      source.replace(
        '<a href="images/a.png"><img src="images/a.png" class="thumb"></a>',
        '<a href="images/a.png"><img src="images/a.png" class="thumb"><img src="/__cms-placeholder__.png" alt="" class="thumb"></a>',
      ),
    );
    expect((outcome.document!.sourceHtml.match(/<div class="card">/g) ?? []).length).toBe(2);
  });

  it('a wrapper holding two images still gets a bare sibling insert', () => {
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li><img src="images/a.png" class="tile"><img src="images/a2.png" class="tile"></li>
    <li><img src="images/b.png" class="tile"><img src="images/b2.png" class="tile"></li>
  </ul>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // The cell holds a DIFFERENT number of images (two): a row container,
    // not a unit — the new image joins as a bare sibling, as today.
    expect(outcome.document!.sourceHtml).toBe(
      source.replace(
        '<img src="images/a.png" class="tile"><img src="images/a2.png" class="tile">',
        '<img src="images/a.png" class="tile"><img src="/__cms-placeholder__.png" alt="" class="tile"><img src="images/a2.png" class="tile">',
      ),
    );
    expect((outcome.document!.sourceHtml.match(/<li>/g) ?? []).length).toBe(2);
  });
});

describe('DomHtmlParser cloned cell hygiene (audit 2026-12-17)', () => {
  const LIGHTBOX_GRID = `<!doctype html>
<html><body>
  <div class="grid">
    <figure id="cell-a"><a href="images/a.png" data-lightbox="gallery" data-full="images/a.png"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></a></figure>
    <figure id="cell-b"><a href="images/b.png" data-lightbox="gallery" data-full="images/b.png"><img src="images/b.png" class="thumb" loading="lazy" decoding="async"></a></figure>
  </div>
</body></html>`;

  it('the clone carries no duplicate id', () => {
    const doc = parser.parse(LIGHTBOX_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect((html.match(/id="cell-a"/g) ?? []).length).toBe(1);
    expect((html.match(/id="cell-b"/g) ?? []).length).toBe(1);
  });

  it("the clone's link loses href and image-path data-* but keeps data-lightbox", () => {
    const doc = parser.parse(LIGHTBOX_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // The anchor's own link keeps its href; only one link href remains per path.
    expect((html.match(/href="images\/a\.png"/g) ?? []).length).toBe(1);
    // Only the anchor cell and the untouched second cell keep data-full.
    expect((html.match(/data-full=/g) ?? []).length).toBe(2);

    const committed = new DOMParser().parseFromString(html, 'text/html');
    const cloneLink = committed.querySelector('img[src="/__cms-placeholder__.png"]')!
      .closest('a')!;
    expect(cloneLink.hasAttribute('href')).toBe(false);
    expect(cloneLink.getAttribute('data-lightbox')).toBe('gallery');
  });

  it('the anchor cell is untouched', () => {
    const doc = parser.parse(LIGHTBOX_GRID, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toContain(
      '<figure id="cell-a"><a href="images/a.png" data-lightbox="gallery" data-full="images/a.png"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></a></figure>',
    );
  });

  it('no figcaption in the clone (the anchor cell keeps its copy)', () => {
    const source = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><img src="images/a.png" class="thumb" loading="lazy" decoding="async"><figcaption>Cap one</figcaption></figure>
    <figure><img src="images/b.png" class="thumb" loading="lazy" decoding="async"><figcaption>Cap two</figcaption></figure>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // Anchor cell and untouched second cell keep their captions; the
    // clone's stale copy is gone.
    expect((html.match(/<figcaption>/g) ?? []).length).toBe(2);
    expect(html).toContain('Cap one');
    // The fresh cell holds exactly one image and no caption text.
    const committed = new DOMParser().parseFromString(html, 'text/html');
    const cloneCell = committed.querySelector('img[src="/__cms-placeholder__.png"]')!
      .closest('figure')!;
    expect(cloneCell.querySelector('figcaption')).toBeNull();
  });

  it('a row of two <picture> cells (no figure wrapper) commits a new picture cell with no <source>', () => {
    const source = `<!doctype html>
<html><body>
  <div class="row">
    <picture><source srcset="images/a.avif" type="image/avif"><img src="images/a.png" class="thumb" loading="lazy" decoding="async"></picture>
    <picture><source srcset="images/b.avif" type="image/avif"><img src="images/b.png" class="thumb" loading="lazy" decoding="async"></picture>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // The two originals keep their sources; the clone's stale <source>
    // (which would keep showing the OLD photo) is gone.
    expect((html.match(/<source /g) ?? []).length).toBe(2);
    expect(html).toContain('<picture><img src="/__cms-placeholder__.png"');
  });
});

describe('DomHtmlParser bare attributes inside the anchor cell (audit 2026-12-17)', () => {
  const BARE_CELL_SOURCE = `<!doctype html>
<html><body>
  <META CHARSET=utf-8>
  <p>&copy; Acme</p>
  <ul class="tiles">
    <li><img data-editable src="images/one.png"></li>
    <li><img data-editable src="images/two.png"></li>
  </ul>
</body></html>`;

  const QUOTED_CELL_SOURCE = BARE_CELL_SOURCE.replaceAll('data-editable', 'data-editable=""');

  it('a cell whose image carries a bare data-editable commits surgically', () => {
    const doc = parser.parse(BARE_CELL_SOURCE, 'editable');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // The author's bytes survive verbatim: the uppercase bare <META> and
    // the &copy; entity prove no whole-document re-serialization happened.
    expect(html).toContain('<META CHARSET=utf-8>');
    expect(html).toContain('&copy;');
    // Only the new cell was added.
    expect(html).toBe(
      BARE_CELL_SOURCE.replace(
        '    <li><img data-editable src="images/one.png"></li>',
        '    <li><img data-editable src="images/one.png"></li>\n    <li><img src="/__cms-placeholder__.png" alt="" data-editable=""></li>',
      ),
    );
  });

  it('the quoted control still commits surgically', () => {
    const doc = parser.parse(QUOTED_CELL_SOURCE, 'editable');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).toContain('<META CHARSET=utf-8>');
    expect(html).toContain('&copy;');
    expect(html).toBe(
      QUOTED_CELL_SOURCE.replace(
        '    <li><img data-editable="" src="images/one.png"></li>',
        '    <li><img data-editable="" src="images/one.png"></li>\n    <li><img src="/__cms-placeholder__.png" alt="" data-editable=""></li>',
      ),
    );
  });

  it('a cell with four bare attribute names still falls back (cap kept)', () => {
    const source = BARE_CELL_SOURCE.replace(
      '<li><img data-editable src="images/one.png"></li>',
      '<li data-cell><img data-editable data-zoom data-thumb src="images/one.png"></li>',
    );
    const doc = parser.parse(source, 'editable');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // Four distinct empty-valued names exceed MAX_BARE_ATTRIBUTES: no
    // variants, so the whole-document (lossless) fallback re-serializes.
    expect(outcome.document!.sourceHtml).toContain('<meta charset="utf-8">');
    expect(outcome.document!.sourceHtml).not.toContain('<META CHARSET=utf-8>');
  });
});

describe('DomHtmlParser delete removes the image-only cell (audit 2026-12-17)', () => {
  it('an image-only cell is removed whole', () => {
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li><img src="images/one.png"></li>
    <li><img src="images/two.png"></li>
  </ul>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    // The empty husk cell must not survive: the whole li goes.
    expect(outcome.document!.sourceHtml).toBe(
      source.replace('    <li><img src="images/one.png"></li>\n', ''),
    );
  });

  it('an image-only cell with a figcaption is removed whole', () => {
    const source = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><img src="images/a.png" class="thumb"><figcaption>Cap one</figcaption></figure>
    <figure><img src="images/b.png" class="thumb"><figcaption>Cap two</figcaption></figure>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).not.toContain('Cap one');
    expect(html).toContain('Cap two');
    expect((html.match(/<figure>/g) ?? []).length).toBe(1);
  });

  it('a linked figure cell is removed whole', () => {
    const source = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><a href="images/a.png"><img src="images/a.png" class="thumb"></a></figure>
    <figure><a href="images/b.png"><img src="images/b.png" class="thumb"></a></figure>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).not.toContain('href="images/a.png"');
    expect((html.match(/<figure>/g) ?? []).length).toBe(1);
  });

  it('a figure>picture>source cell is removed whole', () => {
    const source = `<!doctype html>
<html><body>
  <div class="grid">
    <figure><picture><source srcset="images/a.avif" type="image/avif"><img src="images/a.png" class="thumb"></picture></figure>
    <figure><picture><source srcset="images/b.avif" type="image/avif"><img src="images/b.png" class="thumb"></picture></figure>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).not.toContain('images/a.avif');
    expect((html.match(/<figure>/g) ?? []).length).toBe(1);
  });

  it('a card with a title, a paragraph and a link loses only its image', () => {
    const source = `<!doctype html>
<html><body>
  <div class="cards">
    <div class="card"><h2>Title one</h2><p>Copy one</p><a href="images/a.png"><img src="images/a.png" class="thumb"></a></div>
    <div class="card"><h2>Title two</h2><p>Copy two</p><a href="images/b.png"><img src="images/b.png" class="thumb"></a></div>
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    // A text card is never deleted as a cell: only the image goes.
    expect(outcome.document!.sourceHtml).toBe(
      source.replace('<img src="images/a.png" class="thumb">', ''),
    );
    expect(outcome.document!.sourceHtml).toContain('Title one');
    expect(outcome.document!.sourceHtml).toContain('Copy one');
  });

  it('a row container holding two images loses only the img', () => {
    const source = `<!doctype html>
<html><body>
  <ul class="tiles">
    <li><img src="images/a.png"><img src="images/a2.png"></li>
    <li><img src="images/b.png"><img src="images/b2.png"></li>
  </ul>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(
      source.replace('<img src="images/a.png">', ''),
    );
    expect((outcome.document!.sourceHtml.match(/<li>/g) ?? []).length).toBe(2);
  });

  it('a bare row of images loses only the img', () => {
    const source = `<!doctype html>
<html><body>
  <div class="row">
    <img src="images/a.png" class="tile">
    <img src="images/b.png" class="tile">
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, { elementId: firstImg.id, type: 'delete', value: null });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(
      source.replace('    <img src="images/a.png" class="tile">\n', ''),
    );
    expect(outcome.document!.sourceHtml).toContain('images/b.png');
  });
});

describe('DomHtmlParser replace-image drops stale <source> (audit 2026-12-17)', () => {
  const PICTURE_SOURCE = `<!doctype html>
<html><body>
  <picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" srcset="old.jpg 1x" sizes="100vw" alt="hero"></picture>
</body></html>`;

  it('removes the picture sources when a different src is set', () => {
    const doc = parser.parse(PICTURE_SOURCE, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('src="images/cat.jpg"');
    // The <source> describes the OLD image's variants and outranks src in
    // every browser — it must go with the replace, like the img's own
    // srcset/sizes.
    expect(committed).not.toContain('<source');
    expect(committed).not.toContain('srcset');
    expect(committed).not.toContain('sizes=');
    expect(committed).toContain('alt="hero"');
  });

  it('leaves the sources when the replace carries the current src', () => {
    const doc = parser.parse(PICTURE_SOURCE, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: img.src!,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(PICTURE_SOURCE);
  });

  it('leaves the sources when the src is cleared', () => {
    const doc = parser.parse(PICTURE_SOURCE, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: '',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('src=""');
    expect(committed).toContain('<source srcset="images/a.avif" type="image/avif">');
  });

  it('an img outside a picture is unchanged apart from its own src', () => {
    const source = `<!doctype html>
<html><body>
  <div><img src="/old.png" alt="x"></div>
  <p>keep</p>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(
      source.replace('<img src="/old.png" alt="x">', '<img src="images/cat.jpg" alt="x">'),
    );
  });
});

describe('DomHtmlParser replace-image inside <picture> commits surgically (2026-12-18, ruling 1 follow-up)', () => {
  const AUTHORED_PICTURE_SOURCE = `<!doctype html>
<html><body>
  <META CHARSET=utf-8>
  <p>&copy; Acme</p>
  <picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" alt="hero"></picture>
</body></html>`;

  it("keeps the author's bytes outside the picture when the sources are dropped", () => {
    const doc = parser.parse(AUTHORED_PICTURE_SOURCE, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    // The stale <source> is gone (audit 2026-12-17, item 5) ...
    expect(html).not.toContain('<source');
    // ... and the author's own bytes elsewhere prove no whole-document
    // re-serialization happened: the fallback would write the bare <META>
    // as <meta charset="utf-8"> and the &copy; entity as the character.
    expect(html).toContain('<META CHARSET=utf-8>');
    expect(html).toContain('&copy;');
    expect(html).toBe(
      AUTHORED_PICTURE_SOURCE.replace(
        '<picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" alt="hero"></picture>',
        '<picture><img src="images/cat.jpg" alt="hero"></picture>',
      ),
    );
  });

  it('patches the right picture when two identical pictures are on the page', () => {
    const source = `<!doctype html>
<html><body>
  <META CHARSET=utf-8>
  <picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" alt="hero"></picture>
  <picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" alt="hero"></picture>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const imgs = doc.elements.filter((e) => e.tagName === 'img');

    const outcome = parser.apply(doc, {
      elementId: imgs[1]!.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();
    const html = outcome.document!.sourceHtml;
    expect(html).toContain('<META CHARSET=utf-8>');
    expect(html).toBe(
      source.replace(
        '  <picture><source srcset="images/a.avif" type="image/avif"><img src="/old.png" alt="hero"></picture>\n</body>',
        '  <picture><img src="images/cat.jpg" alt="hero"></picture>\n</body>',
      ),
    );
  });
});

describe('DomHtmlParser image adoption drops width/height (audit 2026-12-17)', () => {
  it('the new img adopts class, loading and decoding but not width/height', () => {
    const source = `<!doctype html>
<html><body>
  <div class="row">
    <img src="images/a.png" class="tile" width="200" height="200" loading="lazy" decoding="async">
    <img src="images/b.png" class="tile" width="200" height="200" loading="lazy" decoding="async">
  </div>
</body></html>`;
    const doc = parser.parse(source, 'generic');
    const firstImg = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: firstImg.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    expect(outcome.error).toBeNull();
    // The copied dimensions described the OLD photo; a different image has
    // its own aspect ratio — the new img carries none.
    expect(outcome.document!.sourceHtml).toContain(
      '<img src="/__cms-placeholder__.png" alt="" class="tile" loading="lazy" decoding="async">',
    );
    const fresh = new DOMParser()
      .parseFromString(outcome.document!.sourceHtml, 'text/html')
      .querySelector('img[src="/__cms-placeholder__.png"]')!;
    expect(fresh.hasAttribute('width')).toBe(false);
    expect(fresh.hasAttribute('height')).toBe(false);
    expect(fresh.getAttribute('class')).toBe('tile');
    expect(fresh.getAttribute('loading')).toBe('lazy');
    expect(fresh.getAttribute('decoding')).toBe('async');
  });
});

describe('DomHtmlParser image src clearing (audit 2026-11-15 papercut)', () => {
  it('accepts an empty src (the field can be cleared; the save guard blocks committing it)', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'img');

    const outcome = parser.apply(doc, { elementId: id, type: 'replace-image', value: '' });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toContain('src=""');
  });
});
describe('DomHtmlParser element uid identity (audit 2026-12-14, D5)', () => {
  const GALLERY = `
  <!doctype html>
  <html>
    <head><title>Gallery</title></head>
    <body>
      <h1>Gallery</h1>
      <p>Intro</p>
      <img src="/old.png" alt="Old" />
    </body>
  </html>
`;

  it('assigns a unique non-empty uid to every element', () => {
    const doc = parser.parse(GALLERY, 'generic');
    const uids = doc.elements.map((element) => element.uid);
    expect(uids.every((uid) => typeof uid === 'string' && uid.length > 0)).toBe(true);
    expect(new Set(uids).size).toBe(uids.length);
  });

  it('keeps an element uid across a text edit', () => {
    const doc = parser.parse(GALLERY, 'generic');
    const before = doc.elements.find((e) => e.tagName === 'p')!;
    const outcome = parser.apply(doc, {
      elementId: before.id,
      type: 'edit-text',
      value: 'Changed',
    });
    const after = outcome.document!.elements.find((e) => e.textContent === 'Changed')!;
    expect(after.uid).toBe(before.uid);
  });

  it('keeps an element uid across a src edit', () => {
    const doc = parser.parse(GALLERY, 'generic');
    const before = doc.elements.find((e) => e.tagName === 'img')!;
    const outcome = parser.apply(doc, {
      elementId: before.id,
      type: 'replace-image',
      value: '/new.png',
    });
    const after = outcome.document!.elements.find((e) => e.src === '/new.png')!;
    expect(after.uid).toBe(before.uid);
  });

  it('keeps every existing uid across a sibling insert, and gives the insert a fresh one', () => {
    const doc = parser.parse(GALLERY, 'generic');
    const h1 = doc.elements.find((e) => e.tagName === 'h1')!;
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    const beforeUids = new Set(doc.elements.map((e) => e.uid));

    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'insert-below',
      value: null,
      insertTag: 'p',
    });
    const elements = outcome.document!.elements;
    const inserted = elements.find((e) => e.textContent === 'New p')!;
    // The inserted element's uid is brand new…
    expect(beforeUids.has(inserted.uid)).toBe(false);
    // …and every surviving element keeps its own uid.
    expect(elements.find((e) => e.uid === h1.uid)?.tagName).toBe('h1');
    expect(elements.find((e) => e.uid === p.uid)?.textContent).toBe('Intro');
    expect(elements.find((e) => e.uid === img.uid)?.tagName).toBe('img');
  });

  it('keeps a sibling uid across the delete of another element', () => {
    const doc = parser.parse(GALLERY, 'generic');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    const outcome = parser.apply(doc, { elementId: p.id, type: 'delete', value: null });
    const after = outcome.document!.elements.find((e) => e.uid === img.uid);
    expect(after?.tagName).toBe('img');
  });

  it('gives the fresh image inside a cloned wrapper unit a fresh uid while others keep theirs', () => {
    const gallery = `
  <!doctype html>
  <html>
    <body>
      <figure><img src="/a.png" alt="A"></figure>
      <figure><img src="/b.png" alt="B"></figure>
    </body>
  </html>`;
    const doc = parser.parse(gallery, 'generic');
    const a = doc.elements.find((e) => e.src === '/a.png')!;
    const b = doc.elements.find((e) => e.src === '/b.png')!;
    const beforeUids = new Set(doc.elements.map((e) => e.uid));

    const outcome = parser.apply(doc, {
      elementId: b.id,
      type: 'insert-below',
      value: null,
      insertTag: 'img',
    });
    const elements = outcome.document!.elements;
    // Document order: A, B, fresh placeholder.
    expect(elements.map((e) => e.src)).toEqual(['/a.png', '/b.png', '/__cms-placeholder__.png']);
    const fresh = elements.find((e) => e.src === '/__cms-placeholder__.png')!;
    expect(beforeUids.has(fresh.uid)).toBe(false);
    expect(elements.find((e) => e.uid === a.uid)?.src).toBe('/a.png');
    expect(elements.find((e) => e.uid === b.uid)?.src).toBe('/b.png');
  });
});

describe('DomHtmlParser whitespace handling (audit 2026-12-14, T5)', () => {
  const WRAPPED = `
  <!doctype html>
  <html>
    <body>
      <p>
    Welcome to our studio. We make things
    with care and ship them worldwide.
  </p>
    </body>
  </html>`;

  it('shows a source-wrapped paragraph as the browser renders it (no line breaks)', () => {
    const doc = parser.parse(WRAPPED, 'generic');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    expect(p.textContent).toBe('Welcome to our studio. We make things with care and ship them worldwide.');
  });

  it('commits a one-word edit without injecting <br>', () => {
    const doc = parser.parse(WRAPPED, 'generic');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'edit-text',
      value: 'Welcome to our studio. We craft things with care and ship them worldwide.',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('We craft things');
    expect(committed).not.toContain('<br>');
    // Only the paragraph changed; the rest of the file is byte-identical.
    expect(committed).toBe(
      WRAPPED.replace(
        `<p>
    Welcome to our studio. We make things
    with care and ship them worldwide.
  </p>`,
        '<p>Welcome to our studio. We craft things with care and ship them worldwide.</p>',
      ),
    );
  });

  it('keeps typed newlines as <br> on whitespace-collapsing elements', () => {
    const doc = parser.parse(FIXTURE, 'generic');
    const id = findFirstId(doc, 'p');
    const outcome = parser.apply(doc, { elementId: id, type: 'edit-text', value: 'Line one\nLine two' });
    expect(outcome.document!.sourceHtml).toContain('<p>Line one<br>Line two</p>');
  });

  it('survives an existing break exactly once across an edit', () => {
    const html = FIXTURE.replace('<p>Original text</p>', '<p>Line one<br>Line two</p>');
    const doc = parser.parse(html, 'generic');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    expect(p.textContent).toBe('Line one\nLine two');

    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'edit-text',
      value: 'Line one\nLine three',
    });
    expect(outcome.document!.sourceHtml).toContain('<p>Line one<br>Line three</p>');
  });

  it('treats an edit-text with the current text as a no-op (byte-identical source)', () => {
    const doc = parser.parse(WRAPPED, 'generic');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'edit-text',
      value: p.textContent!,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(WRAPPED);
  });

  it('collapses whitespace next to a <br> and trims block edges', () => {
    const html = `
  <!doctype html>
  <html><body>
    <p>Alpha <br> Beta</p>
    <p>
      Hello world
    </p>
  </body></html>`;
    const doc = parser.parse(html, 'generic');
    const [brP, wrappedP] = doc.elements.filter((e) => e.tagName === 'p');
    expect(brP!.textContent).toBe('Alpha\nBeta');
    expect(wrappedP!.textContent).toBe('Hello world');
  });

  it('keeps inline edge spaces', () => {
    const html = `<p>Read <a data-editable href="x"> this </a> now</p>`;
    const doc = parser.parse(html, 'editable');
    const a = doc.elements.find((e) => e.tagName === 'a')!;
    expect(a.textContent).toBe(' this ');
  });

  it('keeps <pre> whitespace verbatim and commits typed newlines as real newlines', () => {
    const html = `<!doctype html><html><body><pre data-editable>  line one
    line two
  end</pre></body></html>`;
    const doc = parser.parse(html, 'editable');
    const pre = doc.elements.find((e) => e.tagName === 'pre')!;
    expect(pre.textContent).toBe('  line one\n    line two\n  end');

    const outcome = parser.apply(doc, {
      elementId: pre.id,
      type: 'edit-text',
      value: '  line one\n    edited\n  end',
    });
    expect(outcome.error).toBeNull();
    // jsdom serializes the bare attribute as data-editable=""; the surgical
    // patch splices the DOM serialization in, keeping the real newlines.
    expect(outcome.document!.sourceHtml).toContain('<pre data-editable="">  line one\n    edited\n  end</pre>');
    expect(outcome.document!.sourceHtml).not.toContain('<br>');
  });

  it('treats an inline white-space:pre style as whitespace-preserving', () => {
    const html = `<p style="white-space: pre-wrap" data-editable>  keep
  me</p>`;
    const doc = parser.parse(html, 'editable');
    const p = doc.elements.find((e) => e.tagName === 'p')!;
    expect(p.textContent).toBe('  keep\n  me');

    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'edit-text',
      value: '  kept\n  too',
    });
    expect(outcome.document!.sourceHtml).toContain('white-space: pre-wrap');
    expect(outcome.document!.sourceHtml).not.toContain('<br>');
  });
});

describe('DomHtmlParser replace-image drops stale srcset (audit 2026-12-14, T7)', () => {
  const RESPONSIVE = `
  <!doctype html>
  <html><body>
    <img src="/old.png" srcset="photo.jpg 1x, photo@2x.jpg 2x" sizes="(max-width: 600px) 480px, 800px" alt="hero" />
  </body></html>`;

  function parseResponsive() {
    return parser.parse(RESPONSIVE, 'generic');
  }

  it('removes srcset and sizes when a different src is set', () => {
    const doc = parseResponsive();
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('src="images/cat.jpg"');
    expect(committed).not.toContain('srcset');
    expect(committed).not.toContain('sizes=');
    // The alt text survives the replace.
    expect(committed).toContain('alt="hero"');
  });

  it('changes nothing when the replace carries the current src', () => {
    const doc = parseResponsive();
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: img.src!,
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document!.sourceHtml).toBe(RESPONSIVE);
  });

  it('leaves srcset and sizes when the src is cleared', () => {
    const doc = parseResponsive();
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: '',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('src=""');
    expect(committed).toContain('srcset="photo.jpg 1x, photo@2x.jpg 2x"');
    expect(committed).toContain('sizes=');
  });
});

describe('DomHtmlParser tolerant element location (audit 2026-12-14, T6)', () => {
  const T6_SOURCE = `<!doctype html>
<!-- Built by hand — do not reformat -->
<html lang="en">
<head><meta charset='utf-8'><title>T</title></head>
<body>
  <p>&copy; Acme Studio</p>
  <img data-editable src='/old.png' />
</body>
</html>
<!-- trailing comment -->
`;

  it('patches only the img tag when the source is written with single quotes, " />" and entities', () => {
    const doc = parser.parse(T6_SOURCE, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'replace-image',
      value: 'images/cat.jpg',
    });
    expect(outcome.error).toBeNull();

    // jsdom's serialization of the edited img (bare data-editable becomes
    // data-editable="", double quotes) replaces exactly the old tag's span.
    const expected = T6_SOURCE.replace(
      `<img data-editable src='/old.png' />`,
      '<img data-editable="" src="images/cat.jpg">',
    );
    expect(outcome.document?.sourceHtml).toBe(expected);
  });

  it('patches each of two same-attribute elements written with different quoting in its own place', () => {
    const source = `<body>
  <p class='intro' data-editable>Alpha</p>
  <p class='intro' data-editable>Beta</p>
</body>`;
    const doc = parser.parse(source, 'editable');
    const first = doc.elements[0]!;

    const firstEdit = parser.apply(doc, {
      elementId: first.id,
      type: 'edit-text',
      value: 'Gamma',
    });
    expect(firstEdit.error).toBeNull();
    // Only the FIRST paragraph's span changed; the second keeps its single quotes.
    expect(firstEdit.document?.sourceHtml).toBe(`<body>
  <p class="intro" data-editable="">Gamma</p>
  <p class='intro' data-editable>Beta</p>
</body>`);

    const second = firstEdit.document!.elements[1]!;
    const secondEdit = parser.apply(firstEdit.document!, {
      elementId: second.id,
      type: 'edit-text',
      value: 'Delta',
    });
    expect(secondEdit.error).toBeNull();
    // The k-th tolerant match (k=1) is the second paragraph — the first stays untouched.
    expect(secondEdit.document?.sourceHtml).toBe(`<body>
  <p class="intro" data-editable="">Gamma</p>
  <p class="intro" data-editable="">Delta</p>
</body>`);
  });

  it('a page the tolerant matcher cannot decide on still falls back losslessly outside <html>', () => {
    // The second paragraph's duplicate class attribute makes its source tag
    // unmatchable (the DOM drops the duplicate), so the matcher cannot
    // locate it — the whole-document fallback runs and must keep everything
    // outside the document element verbatim.
    const source = `<!doctype html>
<!-- Header comment -->
<html><body>
  <p data-editable class="a">One</p>
  <p data-editable class="a" class="ghost">Two</p>
</body></html>
<!-- Footer comment -->
`;
    const doc = parser.parse(source, 'editable');
    const second = doc.elements.find((e) => e.textContent === 'Two')!;

    const outcome = parser.apply(doc, {
      elementId: second.id,
      type: 'edit-text',
      value: 'Changed',
    });
    expect(outcome.error).toBeNull();
    const committed = outcome.document!.sourceHtml;
    expect(committed).toContain('Changed');
    // Lossless outside <html>: doctype and both comments survive verbatim.
    expect(committed).toContain('<!doctype html>');
    expect(committed).toContain('<!-- Header comment -->');
    expect(committed).toContain('<!-- Footer comment -->');
  });
});

describe('DomHtmlParser tolerant patch must prove whole-document equivalence (review 2026-12-15, finding 1)', () => {
  /** Non-overlapping occurrence count, for exactly-once assertions. */
  const countIn = (haystack: string, needle: string): number =>
    haystack.split(needle).length - 1;

  /** edit-text on the first editable element of `source`; returns the committed HTML. */
  const editFirst = (source: string, value: string): string => {
    const doc = parser.parse(source, 'editable');
    const target = doc.elements[0]!;
    const outcome = parser.apply(doc, {
      elementId: target.id,
      type: 'edit-text',
      value,
    });
    expect(outcome.error).toBeNull();
    return outcome.document!.sourceHtml;
  };

  it('keeps content the parser moved out of the edited element (a <div> closes the <p>)', () => {
    const committed = editFirst(
      '<html><body><p data-editable class="a">text <div>block</div> tail</p></body></html>',
      'NEW TEXT',
    );
    // The div and the tail text are NOT part of the edited p in the DOM,
    // but the tolerant span covered them; only a whole-document proof can
    // refuse such a patch. Both must survive exactly once.
    expect(countIn(committed, '<div>block</div>')).toBe(1);
    expect(countIn(committed, ' tail')).toBe(1);
    expect(countIn(committed, 'NEW TEXT')).toBe(1);
  });

  it('keeps a list and trailing text that closed the edited paragraph', () => {
    const committed = editFirst(
      '<html><body><p data-editable>intro <ul><li>one</li></ul> outro</p></body></html>',
      'NEW',
    );
    expect(countIn(committed, '<ul><li>one</li></ul>')).toBe(1);
    expect(countIn(committed, ' outro')).toBe(1);
    expect(countIn(committed, 'NEW')).toBe(1);
  });

  it('never duplicates text when a self-closed non-void tag was written in the source', () => {
    const committed = editFirst('<body>\n  <p data-editable />Hello</p>\n</body>', 'World');
    expect(countIn(committed, 'World')).toBe(1);
    expect(committed).not.toContain('Hello');
    // Exactly one </p> — the real close of the edited paragraph, no stray
    // duplicate end tag left behind.
    expect(countIn(committed, '</p>')).toBe(1);
  });

  it('keeps neighbors when a raw-text <p> inside a script string poisons depth matching', () => {
    const committed = editFirst(
      `<body>\n<p class='a' data-editable>Hello<script>var x = "<p>";</script></p>\n<div class="keep">IMPORTANT</div>\n<p>tail</p>\n</p>\n</body>`,
      'New',
    );
    // The <p> inside the script string must never be counted as a nested
    // tag: the span may not swallow the div and the tail paragraph.
    expect(countIn(committed, '<div class="keep">IMPORTANT</div>')).toBe(1);
    expect(countIn(committed, '<p>tail</p>')).toBe(1);
    expect(countIn(committed, 'New')).toBe(1);
  });

  it('still patches the same input verbatim when the attributes are double-quoted (no regression)', () => {
    // With double quotes the element's attribute-form variant needle is
    // found in the source verbatim and the tolerant path never runs —
    // the edit must keep landing surgically.
    const committed = editFirst(
      `<body>\n<p class="a" data-editable>Hello<script>var x = "<p>";</script></p>\n<div class="keep">IMPORTANT</div>\n<p>tail</p>\n</p>\n</body>`,
      'New',
    );
    expect(countIn(committed, '<div class="keep">IMPORTANT</div>')).toBe(1);
    expect(countIn(committed, '<p>tail</p>')).toBe(1);
    expect(committed).toContain('<p class="a" data-editable="">New</p>');
  });
});

describe('DomHtmlParser tolerant patch keeps bytes outside the document element (final fix 2026-12-15)', () => {
  /** edit-text on the first editable element of `source`; returns the committed HTML. */
  const editFirst = (source: string, value: string): string => {
    const doc = parser.parse(source, 'editable');
    const target = doc.elements[0]!;
    const outcome = parser.apply(doc, {
      elementId: target.id,
      type: 'edit-text',
      value,
    });
    expect(outcome.error).toBeNull();
    return outcome.document!.sourceHtml;
  };

  it('the tolerant patch may not silently drop bytes outside the document element', () => {
    // The div's tolerant span reaches past the auto-closed `</body></html>`,
    // and a trailing comment sits after the real `</html>`. A proof that
    // compares only documentElement.outerHTML cannot see that comment and
    // accepted a patch that deleted it; the two-part proof must refuse the
    // patch and take the lossless fallback instead.
    const committed = editFirst(
      '<html><body><div data-editable><p>x</p></body></html><!-- c --></div>',
      'NEW',
    );
    expect(committed).toBe(
      '<html><head></head><body><div data-editable="">NEW</div></body></html><!-- c --></div>',
    );
  });

  it('the well-formed control still commits surgically with the comment intact', () => {
    const committed = editFirst(
      '<html><body><div data-editable><p>x</p></div></body></html><!-- c -->',
      'NEW',
    );
    expect(committed).toBe(
      '<html><body><div data-editable="">NEW</div></body></html><!-- c -->',
    );
  });
});

describe('DomHtmlParser alt text (audit 2026-12-14, accessibility)', () => {
  it('sets alt on an img and reports it on the element', () => {
    const source = `<body><img src="a.png"></body>`;
    const doc = parser.parse(source, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;
    expect(img.alt).toBeNull();

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'edit-alt',
      value: 'A red door',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(
      `<body><img src="a.png" alt="A red door"></body>`,
    );
    expect(outcome.document?.elements.find((e) => e.tagName === 'img')?.alt).toBe('A red door');
  });

  it('keeps an empty value as the alt attribute (never removes it)', () => {
    const source = `<body><img src="a.png" alt="Old"></body>`;
    const doc = parser.parse(source, 'generic');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'edit-alt',
      value: '',
    });
    expect(outcome.error).toBeNull();
    expect(outcome.document?.sourceHtml).toBe(`<body><img src="a.png" alt=""></body>`);
    expect(outcome.document?.elements.find((e) => e.tagName === 'img')?.alt).toBe('');
  });

  it('errors on a non-image element', () => {
    const doc = parser.parse(`<body><p>Text</p></body>`, 'generic');
    const p = doc.elements[0]!;
    const outcome = parser.apply(doc, {
      elementId: p.id,
      type: 'edit-alt',
      value: 'Not allowed',
    });
    expect(outcome.error).toBe('Alt text is only available for images.');
  });

  it('patches only the img tag in a single-quoted source (tolerant location)', () => {
    const source = `<!doctype html>\n<!-- note -->\n<html><body>\n  <p>&copy; Acme</p>\n  <img data-editable src='/old.png' />\n</body></html>\n`;
    const doc = parser.parse(source, 'editable');
    const img = doc.elements.find((e) => e.tagName === 'img')!;

    const outcome = parser.apply(doc, {
      elementId: img.id,
      type: 'edit-alt',
      value: 'Studio portrait',
    });
    expect(outcome.error).toBeNull();
    // The entity, the comment and the single quotes elsewhere survive; only
    // the img tag gained its alt.
    expect(outcome.document?.sourceHtml).toBe(
      `<!doctype html>\n<!-- note -->\n<html><body>\n  <p>&copy; Acme</p>\n  <img data-editable="" src="/old.png" alt="Studio portrait">\n</body></html>\n`,
    );
  });
});
