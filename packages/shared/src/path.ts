/**
 * Shared path utilities.
 *
 * Helpers for encoding repository paths consistently across the
 * frontend and backend. Both sides need to encode multi-segment
 * paths (e.g. "src/pages/index.html") for use in GitHub API URLs,
 * so the logic lives here to prevent drift.
 */

/**
 * Encodes a repository-relative path for use in a URL path segment.
 *
 * Each segment is independently percent-encoded, then joined with
 * "/". This matches the GitHub API's expectation that slashes
 * between path segments are literal while the segment contents are
 * encoded.
 *
 * @example
 *   encodePath("src/pages/index.html") // "src/pages/index.html"
 *   encodePath("my folder/file.html")   // "my%20folder/file.html"
 */
export function encodePath(path: string): string {
  return path
    .split('/')
    .map(encodeURIComponent)
    .join('/');
}

/**
 * Image file extensions the CMS permits uploading.
 *
 * SVG is intentionally excluded: an SVG can carry <script>, so allowing
 * uploads would open a stored-XSS path on the deployed static site. SVGs
 * already committed to a repo are still listed and served read-only.
 */
const IMAGE_EXTENSIONS: Record<string, true> = {
  png: true, jpg: true, jpeg: true, gif: true, webp: true, avif: true,
};

/**
 * Maximum image upload size in bytes: 1 MiB. The Workers Free plan allows
 * ~10 ms of CPU per request; base64-encoding anything much larger than
 * this risks dying with Cloudflare error 1102 even with the native
 * `Uint8Array.prototype.toBase64`. A Paid-plan operator can raise this
 * constant and rebuild. Caps base64/JSON body growth.
 */
export const MAX_IMAGE_BYTES = 1024 * 1024;

/**
 * Maximum HTML page size in bytes: 10 MiB (today's historical limit,
 * kept for page saves and reads). Text pages do not pay the image
 * routes' encoding cost on the same critical path.
 */
export const MAX_PAGE_BYTES = 10 * 1024 * 1024;

/** Returns the lowercased extension (without dot) of a filename, or ''. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * Extracts the bare filename, stripping any path separators.
 *
 * User-supplied filenames (from multipart uploads) are untrusted: they may
 * contain path components ("../foo.png") or Windows separators. Only the
 * final segment is used so the upload always lands under its target dir.
 */
export function basename(name: string): string {
  const parts = name.replace(/[\\/]+/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/**
 * Sanitizes a user-supplied image filename.
 *
 * Returns a safe basename whose extension is in the allowlist, or null if
 * the name is empty, a dotfile, or has a disallowed extension.
 */
export function sanitizeImageFileName(name: string): string | null {
  const base = basename(name);
  if (!base || base.startsWith('.')) return null;
  if (!IMAGE_EXTENSIONS[extensionOf(base)]) return null;
  return base;
}

/**
 * Validates a repository-relative page path for read/write.
 *
 * Returns the normalized path if it is safe, or null if it is empty,
 * absolute, contains traversal (".." / "."), hidden segments
 * (".github"), backslashes, or does not end in ".html"/".htm".
 *
 * This is the server-side guard against a leaked session token being used
 * to overwrite arbitrary files (e.g. ".github/workflows/ci.yml") in any
 * repo the token can write.
 */
export function safePagePath(path: string): string | null {
  if (!path) return null;
  if (path.startsWith('/') || path.startsWith('\\')) return null;
  const segments = path.replace(/\\/g, '/').split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.startsWith('.')) return null;
  }
  const ext = extensionOf(segments[segments.length - 1]);
  if (ext !== 'html' && ext !== 'htm') return null;
  return segments.join('/');
}

/**
 * Validates a repository-relative asset path for preview reads.
 *
 * Returns the normalized path if it is safe, or null if it is empty,
 * absolute, contains traversal (".." / "."), hidden segments
 * (".github"), or backslashes. Unlike `safePagePath` there is no
 * extension restriction: any non-hidden file (css, js, images,
 * fonts) is a legal preview asset.
 */
export function safeAssetPath(path: string): string | null {
  if (!path) return null;
  if (path.startsWith('/') || path.startsWith('\\')) return null;
  const segments = path.replace(/\\/g, '/').split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.startsWith('.')) return null;
  }
  return segments.join('/');
}
/**
 * Converts a repository-relative asset path into the src value a page at
 * `pagePath` should carry.
 *
 * Uploads and the existing-image picker answer with repository paths
 * (e.g. "images/cat.jpg"), but the browser resolves a relative src against
 * the PAGE's folder: written verbatim on blog/post.html it points at
 * /blog/images/cat.jpg, a file that does not exist (audit 2026-12-14, T8).
 * The src must therefore be relative to the page's folder — one "../" per
 * folder level of the page, minus any shared prefix.
 *
 * Absolute paths ("/…") and URLs (http:, https:, data:) are returned
 * unchanged: they never resolve against the page's folder. A page at the
 * repository root keeps the repository path as-is (no leading "./").
 *
 * @example
 *   toPageRelativePath('images/cat.jpg', 'index.html')       // 'images/cat.jpg'
 *   toPageRelativePath('images/cat.jpg', 'blog/post.html')    // '../images/cat.jpg'
 *   toPageRelativePath('blog/img/a.png', 'blog/post.html')    // 'img/a.png'
 */
export function toPageRelativePath(repoPath: string, pagePath: string): string {
  if (repoPath.startsWith('/')) return repoPath;
  if (
    repoPath.startsWith('http:') ||
    repoPath.startsWith('https:') ||
    repoPath.startsWith('data:')
  ) {
    return repoPath;
  }
  const pageSegments = pagePath.split('/').filter(Boolean);
  // The page's folder: every segment but the filename itself. A page at the
  // repository root has none.
  const folderSegments = pageSegments.slice(0, -1);
  if (folderSegments.length === 0) return repoPath;
  const targetSegments = repoPath.split('/').filter(Boolean);
  // The shared prefix between the page's folder and the target cancels out.
  let shared = 0;
  while (
    shared < folderSegments.length &&
    shared < targetSegments.length &&
    folderSegments[shared] === targetSegments[shared]
  ) {
    shared += 1;
  }
  const ups = '../'.repeat(folderSegments.length - shared);
  return ups + targetSegments.slice(shared).join('/');
}

/**
 * Numbers an image filename for a collision-avoiding suffix:
 * `photo.jpg` with n=2 → `photo-2.jpg`; `a.b.png` with n=2 → `a.b-2.png`.
 *
 * The number goes before the LAST extension so `a.b.png` stays a .png
 * (audit 2026-12-14, D4: an upload must never overwrite a different image,
 * so a same-named upload lands under the next free number).
 */
export function suffixedImageName(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${name}-${n}`;
  return `${name.slice(0, dot)}-${n}${name.slice(dot)}`;
}

/**
 * Validates a repository path used for LISTING directory contents
 * (audit 2026-12-14, B1: the contents route used to forward decoded
 * traversal segments straight into the GitHub API URL).
 *
 * Rejects: empty segments (`a//b`, a trailing slash), `.` and `..`
 * (traversal), backslashes, absolute paths, and control characters.
 * Hidden segments (a leading dot, e.g. `.github`) stay LISTABLE — admins
 * browse them today.
 *
 * The empty path (the repository root) is the CALLER's case: this helper
 * returns null for it on purpose.
 */
export function safeListingPath(path: string): string | null {
  if (path === '') return null;
  if (path.startsWith('/') || path.startsWith('\\')) return null;
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    if (segment.includes('\\')) return null;
    if (/[\u0000-\u001f\u007f]/.test(segment)) return null;
  }
  return segments.join('/');
}
