/**
 * Component tests for the error boundaries (audit 2026-12-14).
 *
 * The outer boundary keeps its hard-coded English copy for provider-level
 * crashes; a translated boundary inside I18nProvider renders localized copy
 * for everything under it.
 */
import { Component, useEffect } from 'react';
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, useI18n } from '@/i18n';
import { ErrorBoundary, LocalizedErrorBoundary } from './ErrorBoundary';

/** Throws on render — the boundary's subject. */
class Thrower extends Component {
  render(): ReactNode {
    throw new Error('boom');
  }
}

/** Switches the provider's locale on mount (localStorage is unavailable in tests). */
function LocaleSetter({ locale, children }: { locale: 'en' | 'fr'; children: ReactNode }) {
  const { setLocale } = useI18n();
  useEffect(() => {
    setLocale(locale);
  }, [setLocale, locale]);
  return <>{children}</>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ErrorBoundary (audit 2026-12-14)', () => {
  // React logs the caught error to console.error; keep test output readable.
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('renders localized copy inside I18nProvider', () => {
    render(
      <I18nProvider>
        <LocaleSetter locale="fr">
          <LocalizedErrorBoundary>
            <Thrower />
          </LocalizedErrorBoundary>
        </LocaleSetter>
      </I18nProvider>,
    );
    expect(screen.getByText('Une erreur est survenue')).not.toBeNull();
    expect(screen.getByText('Réessayer')).not.toBeNull();
  });

  it('keeps the outer boundary in English for provider-level crashes', () => {
    render(
      <ErrorBoundary>
        <Thrower />
      </ErrorBoundary>,
    );
    expect(screen.getByText('Something went wrong')).not.toBeNull();
    expect(screen.getByText('Try again')).not.toBeNull();
  });
});
