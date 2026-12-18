/**
 * Tests for the stale-chunk recovery listener.
 *
 * Vite dispatches `vite:preloadError` when a dynamic import or its assets
 * fail to load (for example a tab still pointing at a chunk removed by a
 * deploy). The page reloads once to pick up the new build; a missing chunk
 * that survives the reload must not cause an endless reload loop.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reloadOnPreloadError } from './reloadOnPreloadError';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('reloadOnPreloadError', () => {
  it('reloads once for a stale chunk, then ignores further events in the session', () => {
    const locationStub = { reload: vi.fn() };
    vi.stubGlobal('location', locationStub);

    reloadOnPreloadError();

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(locationStub.reload).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('vite:preloadError'));
    expect(locationStub.reload).toHaveBeenCalledTimes(1);
  });
});
