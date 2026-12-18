/**
 * Component tests for the header sign-in button (audit 2026-12-14).
 *
 * `login` is async; passing it raw to onClick meant a rejected startOAuthLogin
 * (backend unreachable) did nothing visible and left an unhandled rejection.
 * The handler must catch it and surface the reachable-server message.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startOAuthLogin, getSession } from '@/api';
import { AuthProvider } from '@/services/auth';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/services/theme';
import { Header } from './Header';

vi.mock('@/api', () => ({
  startOAuthLogin: vi.fn(),
  getSession: vi.fn(),
  logout: vi.fn(),
  setUnauthorizedHandler: vi.fn(),
}));

function renderHeader() {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <ThemeProvider>
          <AuthProvider>
            <Header sidebarOpen={false} onToggleSidebar={() => {}} />
          </AuthProvider>
        </ThemeProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.mocked(startOAuthLogin).mockReset();
  vi.mocked(getSession).mockReset();
});

describe('Header sign-in button (audit 2026-12-14)', () => {
  it('surfaces the unreachable-server message when the login call rejects', async () => {
    vi.mocked(getSession).mockResolvedValue(null);
    vi.mocked(startOAuthLogin).mockRejectedValue(new TypeError('fetch failed'));

    renderHeader();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with GitHub' }));

    await waitFor(() => {
      expect(
        screen.getByText(
          'Cannot reach the server — check that the backend is running, then try again.',
        ),
      ).not.toBeNull();
    });
  });
});
