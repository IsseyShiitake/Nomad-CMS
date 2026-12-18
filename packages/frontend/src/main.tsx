import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary, LocalizedErrorBoundary } from './ui/components/ErrorBoundary';
import { I18nProvider } from './i18n';
import { reloadOnPreloadError } from './services/reloadOnPreloadError';
import { ThemeProvider } from './services/theme';
import './styles/global.css';

/**
 * Frontend entry point.
 *
 * Mounts the application to the DOM. The app uses a data router
 * (createBrowserRouter in <App />) so route-level hooks like useBlocker
 * are available to feature pages. The outer untranslated boundary covers
 * provider-level crashes; everything under I18nProvider crashes into the
 * translated one.
 */
reloadOnPreloadError();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <LocalizedErrorBoundary>
          <ThemeProvider>
            <App />
          </ThemeProvider>
        </LocalizedErrorBoundary>
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
