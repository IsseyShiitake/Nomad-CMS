import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { useI18n } from '@/i18n';
import type { Messages } from '@/i18n';

interface Props {
  children: ReactNode;
  /** Localized copy (errorBoundary section). When absent the boundary
   * renders English — it sits OUTSIDE I18nProvider and only covers
   * provider-level crashes. */
  messages?: Messages;
}

interface State {
  error: Error | null;
}

/**
 * Application error boundary.
 *
 * Catches render-time errors anywhere in the tree so a failed component
 * surfaces a readable message instead of a blank page. This is a safety
 * net — most failures are handled locally via ErrorBanner — but it makes
 * unexpected crashes (e.g. a malformed API payload) visible.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled UI error:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      const copy = this.props.messages?.errorBoundary;
      return (
        <div className="error-boundary" role="alert">
          <h2>{copy?.title ?? 'Something went wrong'}</h2>
          <p>{this.state.error.message}</p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => this.setState({ error: null })}
          >
            {copy?.retry ?? 'Try again'}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Translated boundary for use INSIDE I18nProvider (audit 2026-12-14): a
 * route-level crash renders localized copy. The untranslated boundary
 * above it in main.tsx still covers crashes of the providers themselves.
 */
export function LocalizedErrorBoundary({ children }: { children: ReactNode }) {
  const { m } = useI18n();
  return <ErrorBoundary messages={m}>{children}</ErrorBoundary>;
}
