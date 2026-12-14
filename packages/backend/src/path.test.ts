/**
 * Tests for the shared path validators.
 *
 * These are the server-side guards against path traversal and arbitrary file
 * overwrites. They MUST reject `..`, hidden segments, absolute paths, and
 * disallowed extensions while accepting legitimate nested HTML and image
 * paths.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_BYTES,
  MAX_PAGE_BYTES,
  basename,
  encodePath,
  safeAssetPath,
  sanitizeImageFileName,
  safeListingPath,
  safePagePath,
  suffixedImageName,
  toPageRelativePath,
} from '@cms/shared';

describe('safePagePath', () => {
  it('accepts top-level and nested html files', () => {
    expect(safePagePath('index.html')).toBe('index.html');
    expect(safePagePath('src/pages/index.html')).toBe('src/pages/index.html');
    expect(safePagePath('a/b/c.htm')).toBe('a/b/c.htm');
  });

  it('rejects traversal, hidden, absolute, and non-html paths', () => {
    expect(safePagePath('../.github/workflows/ci.yml')).toBeNull();
    expect(safePagePath('.env')).toBeNull();
    expect(safePagePath('foo/.hidden/x.html')).toBeNull();
    expect(safePagePath('../secret.html')).toBeNull();
    expect(safePagePath('page.txt')).toBeNull();
    expect(safePagePath('/abs.html')).toBeNull();
    expect(safePagePath('')).toBeNull();
  });
});

describe('sanitizeImageFileName', () => {
  it('strips path components and keeps the basename', () => {
    expect(sanitizeImageFileName('../evil.png')).toBe('evil.png');
    expect(sanitizeImageFileName('a/b/c.jpg')).toBe('c.jpg');
    expect(sanitizeImageFileName('normal.webp')).toBe('normal.webp');
    expect(sanitizeImageFileName('photo.JPEG')).toBe('photo.JPEG');
  });

  it('rejects dotfiles, svg (XSS), and unknown extensions', () => {
    expect(sanitizeImageFileName('.hidden.png')).toBeNull();
    expect(sanitizeImageFileName('evil.svg')).toBeNull();
    expect(sanitizeImageFileName('evil.html')).toBeNull();
    expect(sanitizeImageFileName('noext')).toBeNull();
    expect(sanitizeImageFileName('')).toBeNull();
  });
});

describe('basename', () => {
  it('strips windows and posix separators', () => {
    expect(basename('a/b/c.png')).toBe('c.png');
    expect(basename('a\\b\\c.png')).toBe('c.png');
    expect(basename('c.png')).toBe('c.png');
  });
});

describe('size limits (audit 2026-12-14, D7)', () => {
  it('caps image uploads at 1 MiB for the Workers Free CPU budget', () => {
    expect(MAX_IMAGE_BYTES).toBe(1024 * 1024);
  });

  it('keeps the 10 MiB page limit', () => {
    expect(MAX_PAGE_BYTES).toBe(10 * 1024 * 1024);
  });
});

describe('safeAssetPath', () => {
  it('accepts nested asset paths with static-file extensions', () => {
    expect(safeAssetPath('style.css')).toBe('style.css');
    expect(safeAssetPath('assets/img/hero.png')).toBe('assets/img/hero.png');
    expect(safeAssetPath('fonts/inter.woff2')).toBe('fonts/inter.woff2');
  });

  it('rejects traversal, hidden, and absolute paths', () => {
    expect(safeAssetPath('../secret.png')).toBeNull();
    expect(safeAssetPath('.env')).toBeNull();
    expect(safeAssetPath('a/.hidden/x.css')).toBeNull();
    expect(safeAssetPath('/abs.png')).toBeNull();
    // No extension restriction by design (any non-hidden file is a legal
    // preview asset) — html included.
    expect(safeAssetPath('index.html')).toBe('index.html');
    expect(safeAssetPath('')).toBeNull();
  });
});

describe('encodePath', () => {
  it('encodes each segment without touching separators', () => {
    expect(encodePath('a b/c&d.png')).toBe('a%20b/c%26d.png');
    expect(encodePath('plain.css')).toBe('plain.css');
  });
});

describe('toPageRelativePath (audit 2026-12-14, T8)', () => {
  it('returns the asset unchanged for a root page', () => {
    expect(toPageRelativePath('images/cat.jpg', 'index.html')).toBe('images/cat.jpg');
  });

  it('adds one ../ per folder level of the page', () => {
    expect(toPageRelativePath('images/cat.jpg', 'blog/post.html')).toBe('../images/cat.jpg');
    expect(toPageRelativePath('images/cat.jpg', 'blog/2026/post.html')).toBe(
      '../../images/cat.jpg',
    );
  });

  it('drops the shared folder prefix instead of writing blog/blog/', () => {
    expect(toPageRelativePath('blog/img/a.png', 'blog/post.html')).toBe('img/a.png');
  });

  it('returns absolute and URL sources unchanged', () => {
    expect(toPageRelativePath('/images/cat.jpg', 'blog/post.html')).toBe('/images/cat.jpg');
    expect(toPageRelativePath('http://cdn.example/cat.jpg', 'blog/post.html')).toBe(
      'http://cdn.example/cat.jpg',
    );
    expect(toPageRelativePath('https://cdn.example/cat.jpg', 'blog/post.html')).toBe(
      'https://cdn.example/cat.jpg',
    );
    expect(toPageRelativePath('data:image/png;base64,AAAA', 'blog/post.html')).toBe(
      'data:image/png;base64,AAAA',
    );
  });

  it('treats a bare filename page as the repository root', () => {
    expect(toPageRelativePath('images/cat.jpg', 'post.html')).toBe('images/cat.jpg');
  });
});

describe('suffixedImageName (audit 2026-12-14, D4)', () => {
  it('numbers the basename before the extension', () => {
    expect(suffixedImageName('photo.jpg', 2)).toBe('photo-2.jpg');
    expect(suffixedImageName('photo.jpg', 3)).toBe('photo-3.jpg');
  });

  it('handles names with several dots', () => {
    expect(suffixedImageName('a.b.png', 2)).toBe('a.b-2.png');
  });

  it('handles extensionless names', () => {
    expect(suffixedImageName('photo', 2)).toBe('photo-2');
  });
});

describe('safeListingPath (audit 2026-12-14, B1)', () => {
  it('accepts normal and hidden listing paths', () => {
    expect(safeListingPath('docs')).toBe('docs');
    expect(safeListingPath('docs/sub/deep.html')).toBe('docs/sub/deep.html');
    expect(safeListingPath('.github')).toBe('.github');
    expect(safeListingPath('.github/workflows')).toBe('.github/workflows');
  });

  it('rejects traversal, empty segments, backslashes, absolute and control paths', () => {
    expect(safeListingPath('..')).toBeNull();
    expect(safeListingPath('.')).toBeNull();
    expect(safeListingPath('a/../../b')).toBeNull();
    expect(safeListingPath('a//b')).toBeNull();
    expect(safeListingPath('/a')).toBeNull();
    expect(safeListingPath('a\\b')).toBeNull();
    expect(safeListingPath('a\u0000b')).toBeNull();
    // The root is the caller's case, not the helper's.
    expect(safeListingPath('')).toBeNull();
  });

  it('lets a literal %2E%2E segment pass as a filename', () => {
    expect(safeListingPath('%2E%2E')).toBe('%2E%2E');
  });
});
