/**
 * Component tests for the 404 page action (audit 2026-12-14).
 *
 * The action goes to "/" (which redirects by role), so a "Repositories"
 * label lied to client sessions. It carries a neutral label instead.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { NotFoundPage } from './NotFoundPage';

function renderPage() {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <NotFoundPage />
      </I18nProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
});

describe('NotFoundPage action (audit 2026-12-14)', () => {
  it('labels the home-page link neutrally, not "Repositories"', () => {
    renderPage();
    const link = screen.getByRole('link');
    expect(link.textContent).toBe('Back to the home page');
    expect(link.textContent).not.toBe('Repositories');
  });
});
