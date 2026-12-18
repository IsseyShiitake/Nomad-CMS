/**
 * Recovers a tab whose chunks were replaced by a deploy.
 *
 * Workers Static Assets answers a missing hashed chunk with index.html and
 * status 200, so the browser rejects the script on its MIME type and Vite
 * fires `vite:preloadError`. Reloading fetches the new build's assets. The
 * sessionStorage flag is set before the reload and never cleared during the
 * tab session, so a chunk that is still missing after reloading cannot cause
 * an endless reload loop.
 */
const RELOAD_FLAG = 'cms.preload-error-reloaded';

/** Registers the stale-chunk recovery listener on the current window. */
export function reloadOnPreloadError(): void {
  window.addEventListener('vite:preloadError', () => {
    try {
      if (sessionStorage.getItem(RELOAD_FLAG) === '1') return;
      sessionStorage.setItem(RELOAD_FLAG, '1');
    } catch {
      // Without storage the once-per-session guard cannot be persisted; do
      // not risk reloading forever on a permanently missing chunk.
      return;
    }
    window.location.reload();
  });
}
