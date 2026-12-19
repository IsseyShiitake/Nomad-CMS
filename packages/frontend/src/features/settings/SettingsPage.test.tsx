/**
 * Component tests for the review queue's failure handling.
 *
 * Audit 2026-11-15: a queue load failure used to collapse into the
 * "nothing to approve" empty state — pending client changes silently looked
 * nonexistent. It now shows a dedicated retry note instead of the empty
 * message.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createClient,
  deleteClient,
  listClients,
  listRepositories,
  listReviewPullRequests,
  mergeReviewPullRequest,
  resetClientPassword,
  revokeClient,
} from '@/api';
import { I18nProvider, STORAGE_KEY, useI18n } from '@/i18n';
import { ApiClientError } from '@/api/client';
import { SettingsPage } from './SettingsPage';
import type { ClientAccess, Repository, ReviewPullRequest } from '@cms/shared';

vi.mock('@/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api')>();
  return {
    ...actual,
    createClient: vi.fn(),
    deleteClient: vi.fn(),
    listClients: vi.fn(),
    listRepositories: vi.fn(),
    listReviewPullRequests: vi.fn(),
    mergeReviewPullRequest: vi.fn(),
    resetClientPassword: vi.fn(),
    revokeClient: vi.fn(),
  };
});

vi.mock('@/services/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/auth')>();
  return {
    ...actual,
    useAuth: () => ({
      isLoading: false,
      session: null,
      user: null,
      isAuthenticated: true,
      kind: 'admin',
      isAdmin: true,
      isClient: false,
      repoLock: null,
      login: vi.fn(),
      logout: vi.fn(),
      refresh: vi.fn(),
    }),
  };
});

const ACCESS: ClientAccess = {
  clientId: 'acme-corp',
  label: 'ACME Corp',
  repo: { owner: 'octocat', repo: 'site' },
  createdBy: 'octocat',
  createdAt: '2026-11-15T00:00:00Z',
  lastUsedAt: null,
  revoked: false,
};

const REPO: Repository = {
  id: 1,
  name: 'site',
  owner: 'octocat',
  fullName: 'octocat/site',
  defaultBranch: 'main',
  description: null,
  isPrivate: false,
  homepage: null,
  htmlUrl: 'https://github.com/octocat/site',
  updatedAt: '2026-11-15T00:00:00Z',
};

const PR: ReviewPullRequest = {
  owner: 'octocat',
  repo: 'site',
  number: 7,
  title: 'CMS changes from ACME Corp',
  url: 'https://github.com/octocat/site/pull/7',
  branch: 'cms/acme-corp',
  baseBranch: 'main',
  updatedAt: '2026-11-15T00:00:00Z',
  clientId: 'acme-corp',
  label: 'ACME Corp',
  headSha: 'a'.repeat(40),
};

function renderPage() {
  return render(
    <I18nProvider>
      <SettingsPage />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  // The locale test below writes `cms.locale` through the provider. Where
  // the test environment has a working localStorage (CI on Node 22), that
  // value leaked into every later test and rendered the page in French;
  // clear it so each test starts from the default locale.
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* no storage in this environment */
  }
  vi.mocked(createClient).mockReset();
  vi.mocked(deleteClient).mockReset();
  vi.mocked(listClients).mockReset();
  vi.mocked(listRepositories).mockReset();
  vi.mocked(listReviewPullRequests).mockReset();
  vi.mocked(mergeReviewPullRequest).mockReset();
  vi.mocked(resetClientPassword).mockReset();
  vi.mocked(revokeClient).mockReset();
});

function happyMocks() {
  vi.mocked(listClients).mockResolvedValue([ACCESS]);
  vi.mocked(listRepositories).mockResolvedValue([REPO]);
}

describe('SettingsPage review queue failure (audit 2026-11-15)', () => {
  it('shows a retry note instead of the empty state when the queue fails to load', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockRejectedValue(new Error('queue down'));

    renderPage();

    await waitFor(() => {
      expect(screen.getByText(/Could not load the review queue/)).not.toBeNull();
    });
    // The failure must NOT read as "nothing to approve".
    expect(screen.queryByText('No changes waiting for review.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull();
  });

  it('recovers on retry: the pending change appears', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests)
      .mockRejectedValueOnce(new Error('queue down'))
      .mockResolvedValue([PR]);

    renderPage();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).not.toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'View on GitHub' })).not.toBeNull();
    });
    expect(screen.queryByText(/Could not load the review queue/)).toBeNull();
    expect(vi.mocked(listReviewPullRequests)).toHaveBeenCalledTimes(2);
  });

  it('keeps the plain empty state when the queue loads but is empty', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('No changes waiting for review.')).not.toBeNull();
    });
    expect(screen.queryByText(/Could not load the review queue/)).toBeNull();
  });
});

describe('SettingsPage approve/reset in-flight guards (audit 2026-12-14)', () => {
  it('keeps the publish-failure warning visible after the approve reload', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([PR]);
    vi.mocked(mergeReviewPullRequest).mockResolvedValue({
      success: true,
      published: false,
      failures: [{ platform: 'deploy', error: 'platform unreachable' }],
      error: null,
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & publish' }));

    // The reload after the merge must not erase the warning (load() starts
    // by clearing the banner).
    await waitFor(() => {
      expect(
        screen.getByText(/Approved, but publishing to a hosting platform failed/),
      ).not.toBeNull();
    });
  });

  it('sends only one merge while an approve is already in flight', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([PR]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(mergeReviewPullRequest).mockImplementation(async () => {
      await gate;
      return { success: true, published: true, failures: [], error: null };
    });

    renderPage();
    const approve = await screen.findByRole('button', { name: 'Approve & publish' });
    fireEvent.click(approve);
    // A second click while the first request is still in flight.
    fireEvent.click(approve);

    expect(vi.mocked(mergeReviewPullRequest)).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Approve & publish' })).not.toBeNull();
    });
    expect(vi.mocked(mergeReviewPullRequest)).toHaveBeenCalledTimes(1);
  });

  it('sends the head the admin saw and explains when the client saved a newer version (review 2026-12-19, finding 7)', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([PR]);
    vi.mocked(mergeReviewPullRequest).mockRejectedValue(
      new ApiClientError(409, 'review_stale', 'The change was updated after it was loaded.'),
    );

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Approve & publish' }));

    await waitFor(() => {
      expect(screen.getByText(/saved a newer version after this page loaded/)).not.toBeNull();
    });
    expect(vi.mocked(mergeReviewPullRequest)).toHaveBeenCalledWith('octocat', 'site', 7, PR.headSha);
    // The queue is reloaded so the next approve pins the newer version.
    expect(vi.mocked(listReviewPullRequests)).toHaveBeenCalledTimes(2);
  });

  it('sends only one password reset while it is in flight', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(resetClientPassword).mockImplementation(async () => {
      await gate;
      return { password: 'new-secret-123' };
    });

    renderPage();
    const reset = await screen.findByRole('button', { name: 'Reset password' });
    fireEvent.click(reset);
    // A second click while the first request is still in flight.
    fireEvent.click(reset);

    expect(vi.mocked(resetClientPassword)).toHaveBeenCalledTimes(1);
    release();
    // The one-time credentials dialog for the single reset.
    await waitFor(() => {
      expect(screen.getByText('new-secret-123')).not.toBeNull();
    });
    expect(vi.mocked(resetClientPassword)).toHaveBeenCalledTimes(1);
  });
});

/** Switches the provider's locale on mount (localStorage is unavailable in tests). */
function LocaleSetter({ locale, children }: { locale: 'en' | 'fr'; children: ReactNode }) {
  const { setLocale } = useI18n();
  useEffect(() => {
    setLocale(locale);
  }, [setLocale, locale]);
  return <>{children}</>;
}

describe('SettingsPage access dates (audit 2026-12-14)', () => {
  it('formats the access creation date per app locale, not the browser default', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    render(
      <I18nProvider>
        <LocaleSetter locale="fr">
          <SettingsPage />
        </LocaleSetter>
      </I18nProvider>,
    );

    // ICU formats FR dates with narrow no-break spaces; testing-library's
    // normalizer collapses those, so compare on the collapsed form.
    const expected = new Date('2026-11-15T00:00:00Z')
      .toLocaleDateString('fr-FR', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      })
      .replace(/[\u202F\u00A0]/g, ' ');
    await waitFor(() => {
      expect(screen.getByText(expected)).not.toBeNull();
    });
  });
});

describe('SettingsPage revoked access rows (audit 2026-12-17, item 9)', () => {
  it('hides the reset button and disables the language and approval controls on a revoked row', async () => {
    happyMocks();
    vi.mocked(listClients).mockResolvedValue([{ ...ACCESS, revoked: true }]);
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);

    renderPage();

    await waitFor(() => {
      expect(screen.getByText('Revoked')).not.toBeNull();
    });
    expect(screen.queryByRole('button', { name: 'Reset password' })).toBeNull();
    const language = screen.getByRole('combobox', {
      name: 'Language for ACME Corp',
    }) as HTMLSelectElement;
    expect(language.disabled).toBe(true);
    const approval = screen.getByRole('checkbox', {
      name: 'Require approval for ACME Corp',
    }) as HTMLInputElement;
    expect(approval.disabled).toBe(true);
  });

  it('shows the revoked copy when a mutation answers 409 revoked', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    // The list was loaded before the revocation landed — the row still looks
    // active, and the server now refuses the mutation with 409 revoked.
    vi.mocked(resetClientPassword).mockRejectedValue(
      new ApiClientError(409, 'revoked', 'This access has been revoked'),
    );

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Reset password' }));

    await waitFor(() => {
      expect(
        screen.getByText('This access has been revoked, so the action was not applied.'),
      ).not.toBeNull();
    });
  });
});

describe('SettingsPage delete/revoke in-flight guard (audit 2026-12-17, follow-up B)', () => {
  it('a double-click on Delete calls deleteClient once and shows no error banner', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    // Gate the first delete so the second click lands while it is in flight.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(deleteClient).mockImplementation(async () => {
      await gate;
      return undefined;
    });

    renderPage();
    // Open the delete confirmation dialog via the row's Delete button.
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete access' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete' });

    // Double-click: the second click lands while the first DELETE is in flight.
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(vi.mocked(deleteClient)).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    // No error banner — the second DELETE would have 404'd and shown one.
    expect(screen.queryByText(/action failed|Action failed/i)).toBeNull();
    expect(vi.mocked(deleteClient)).toHaveBeenCalledTimes(1);
  });

  it('a double-click on Revoke calls revokeClient once', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(revokeClient).mockImplementation(async () => {
      await gate;
      return ACCESS;
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Revoke' });

    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(vi.mocked(revokeClient)).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(vi.mocked(revokeClient)).toHaveBeenCalledTimes(1);
  });

  it('a same-turn double-click on Delete calls deleteClient once (audit 2026-12-18, checkpoint 2c)', async () => {
    happyMocks();
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(deleteClient).mockImplementation(async () => {
      await gate;
      return undefined;
    });

    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete access' });
    const confirm = within(dialog).getByRole('button', {
      name: 'Delete',
    }) as HTMLButtonElement;

    // Two native clicks inside ONE act: React has not re-rendered between
    // them, so the state-only guard reads isConfirming === false for both.
    // (Two fireEvent.click calls flush state each time and pass today.)
    act(() => {
      confirm.click();
      confirm.click();
    });

    expect(vi.mocked(deleteClient)).toHaveBeenCalledTimes(1);

    release();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(vi.mocked(deleteClient)).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsPage create-access repository filter (audit 2026-12-17, follow-up C)', () => {
  it('excludes vercel/* repositories from the create-access dropdown and default selection', async () => {
    const vercelRepo: Repository = {
      ...REPO,
      id: 2,
      name: 'my-project',
      owner: 'vercel',
      fullName: 'vercel/my-project',
    };
    vi.mocked(listClients).mockResolvedValue([]);
    vi.mocked(listRepositories).mockResolvedValue([vercelRepo, REPO]);
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);

    renderPage();

    // Wait for the form to render — the repo select is the combobox.
    const select = (await screen.findByRole('combobox')) as HTMLSelectElement;

    // The dropdown must not contain the vercel repo.
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).not.toContain('vercel/my-project');
    expect(options).toContain('octocat/site');

    // The default selection must be the first SELECTABLE repo (octocat/site),
    // not repos[0] (which is vercel/my-project).
    expect(select.value).toBe('octocat/site');
  });

  it('creating access never posts repoOwner: vercel', async () => {
    const vercelRepo: Repository = {
      ...REPO,
      id: 2,
      name: 'my-project',
      owner: 'vercel',
      fullName: 'vercel/my-project',
    };
    vi.mocked(listClients).mockResolvedValue([]);
    vi.mocked(listRepositories).mockResolvedValue([vercelRepo, REPO]);
    vi.mocked(listReviewPullRequests).mockResolvedValue([]);
    vi.mocked(createClient).mockResolvedValue({
      access: { ...ACCESS, clientId: 'new-client' },
      password: 'secret',
    });

    renderPage();

    // Fill in the label and submit.
    const labelInput = await screen.findByLabelText('Client name');
    fireEvent.change(labelInput, { target: { value: 'Test Client' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create access' }));

    await waitFor(() => {
      expect(vi.mocked(createClient)).toHaveBeenCalledTimes(1);
    });
    const call = vi.mocked(createClient).mock.calls[0]![0];
    expect(call.repoOwner).not.toBe('vercel');
    expect(call.repoOwner).toBe('octocat');
  });
});
