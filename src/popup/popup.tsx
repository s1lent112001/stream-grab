import { StrictMode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { currentLocaleTag, startI18n } from '@/shared/i18n/i18n';
import { getSettingsStore } from '@/shared/settings/settings-store';
import { App } from './App';
import { useLocale } from './hooks/useLocale';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Popup root element is missing');

/**
 * Re-renders the whole popup when the language changes (1.5.0): `<App />` is a new element on each
 * render, so every component below runs again with the new messages, keeping its state.
 */
function Root() {
  const locale = useLocale();
  useLayoutEffect(() => {
    document.documentElement.lang = currentLocaleTag();
  }, [locale]);
  return <App />;
}

// The chosen language is loaded before the first render, so the popup never shows English first.
await startI18n(getSettingsStore());

createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
