/**
 * Layout test for focus after a route change.
 *
 * Review 2026-12-19, finding 13: after a page change the focus stayed on
 * the sidebar link and nothing was announced. The main content takes the
 * focus instead, so a screen reader lands on the new page.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSession } from '@/api';
import { AuthProvider } from '@/services/auth';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/services/theme';
import { AppLayout } from './AppLayout';

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>();
  return { ...actual, getSession: vi.fn() };
});

function renderLayout() {
  const router = createMemoryRouter(
    [
      {
        element: (
          <I18nProvider>
            <ThemeProvider>
              <AuthProvider>
                <AppLayout />
              </AuthProvider>
            </ThemeProvider>
          </I18nProvider>
        ),
        children: [
          { path: '/first', element: <Link to="/second">go to the second page</Link> },
          { path: '/second', element: <p>second page</p> },
        ],
      },
    ],
    { initialEntries: ['/first'] },
  );
  return render(<RouterProvider router={router} />);
}

afterEach(() => {
  cleanup();
  vi.mocked(getSession).mockReset();
});

describe('AppLayout focus', () => {
  it('moves the focus to the main content after a route change', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    renderLayout();

    fireEvent.click(await screen.findByRole('link', { name: 'go to the second page' }));

    expect(screen.getByText('second page')).not.toBeNull();
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe('MAIN');
    });
  });
});
