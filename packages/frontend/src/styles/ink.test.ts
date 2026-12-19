/**
 * Style guard: text never uses the faintest ink.
 *
 * Review 2026-12-19, finding 12: `--lm-ink-faint` measures 2.99:1 on the
 * light theme and 3.99:1 on the dark one — below the 4.5:1 that text needs.
 * It stays available for borders and backgrounds; a `color:` that uses it
 * fails here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Tests run from the package directory.
const SRC = join(process.cwd(), 'src');

/** Every stylesheet under the frontend source tree. */
function stylesheets(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory()
      ? stylesheets(full)
      : full.endsWith('.css')
        ? [full]
        : [];
  });
}

describe('ink contrast guard', () => {
  it('no text colour uses --lm-ink-faint', () => {
    const offenders = stylesheets(SRC).filter((file) =>
      /(?<![-\w])color:\s*var\(--lm-ink-faint\)/.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
