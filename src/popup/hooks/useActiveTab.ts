import { useEffect, useState } from 'react';
import { describeError, t } from '@/shared/i18n/i18n';
import { parseHttpUrl } from '@/shared/utils/url';

export type ActiveTabState =
  | { state: 'loading' }
  | { state: 'ready'; tabId: number; url: string | undefined; notWeb: boolean }
  | { state: 'unavailable'; error: string };

/**
 * Whether the tab surely shows no web page (chrome://, a blank page). Chrome gives no address for
 * those (1.6.2), but none either for a tab on its way to its first page, or when site access is not
 * all sites ("on click"): then nothing is claimed.
 */
async function isNotWebPage(tab: chrome.tabs.Tab): Promise<boolean> {
  const url = tab.url ?? tab.pendingUrl;
  if (url !== undefined) return parseHttpUrl(url) === null;
  if (tab.status === 'loading') return false;
  return chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }).catch(() => false);
}

/** The tab the popup was opened for. Needs no "tabs" permission: id is always available, url via host permissions. */
export function useActiveTab(): ActiveTabState {
  const [state, setState] = useState<ActiveTabState>({ state: 'loading' });

  useEffect(() => {
    let active = true;
    chrome.tabs.query({ active: true, currentWindow: true }).then(
      async ([tab]) => {
        const notWeb = tab?.id !== undefined && (await isNotWebPage(tab));
        if (!active) return;
        if (tab?.id === undefined) setState({ state: 'unavailable', error: t('detectedNoTab') });
        else setState({ state: 'ready', tabId: tab.id, url: tab.url, notWeb });
      },
      (error: unknown) => {
        if (active) setState({ state: 'unavailable', error: describeError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, []);

  return state;
}
