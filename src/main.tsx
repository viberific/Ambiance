/**
 * @file Entry point. Chooses App vs DreamView.
 */
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';

import { ErrorBoundary } from './components/ErrorBoundary';
import { isDreamMode } from './lib/native';
import { migrateLegacyStorage } from './lib/storage';
import './index.css';

// Carry forward settings written by earlier versions before anything reads them.
migrateLegacyStorage();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root was not found in index.html');
}

/*
 * AND-06: the screensaver renders a read-only view with no networking.
 *
 * E28: both used to be imported up front, so the screensaver parsed the whole
 * app (sensor code, settings, dialogs) just to show a picture. Each is now its
 * own chunk, loaded only when it is the one being shown.
 */
const dream = isDreamMode();
const Root = dream
  ? lazy(() => import('./DreamView').then((module) => ({ default: module.DreamView })))
  : lazy(() => import('./App'));

createRoot(container).render(
  <StrictMode>
    {/* M10: the screensaver never shows the error screen or reloads itself. */}
    <ErrorBoundary silent={dream}>
      <Suspense fallback={null}>
        <Root />
      </Suspense>
    </ErrorBoundary>
  </StrictMode>,
);
