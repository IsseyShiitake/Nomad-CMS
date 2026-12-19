/**
 * Component test for the intro overlay under `prefers-reduced-motion`.
 *
 * Review 2026-12-19, finding 13: the CSS froze the picture for users who
 * ask for less motion, but the timers still held the app back for 7.65 s.
 * The intro must finish at once instead.
 */
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { IntroOverlay } from './IntroOverlay';

/** jsdom has no matchMedia; answer the motion query for it. */
function stubMotion(reduced: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: reduced, addEventListener() {}, removeEventListener() {} })),
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('IntroOverlay reduced motion', () => {
  it('finishes at once when the user asks for less motion', async () => {
    stubMotion(true);
    const onDone = vi.fn();

    render(
      <I18nProvider>
        <IntroOverlay onDone={onDone} />
      </I18nProvider>,
    );

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it('plays the sequence otherwise', () => {
    stubMotion(false);
    const onDone = vi.fn();

    render(
      <I18nProvider>
        <IntroOverlay onDone={onDone} />
      </I18nProvider>,
    );

    // Nothing ends the intro before its timers fire.
    expect(onDone).not.toHaveBeenCalled();
  });
});
