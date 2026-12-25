/**
 * The saved files of finished downloads, as Chrome knows them: "Show in folder" of the Queue, the
 * Completed tab and the notification (1.6.2).
 */

import { i18nReady, t } from '@/shared/i18n/i18n';

/** What "Show in folder" did: the file selected, a file that is gone, or a download Chrome no longer knows. */
export type Revealed = 'shown' | 'missing' | 'forgotten';

export interface SavedFile {
  downloadId: number;
  /** The name it was saved under. */
  name: string;
  /** Where Chrome saved it, to tell it from a later download under the same ID. */
  path?: string | undefined;
}

/** Time given to Chrome's look at the disk, which ends after its first answer (ms). */
const DISK_CHECK_MS = 300;

/** Chrome starts its IDs anew after its list was cleared: the ID of a saved file may now be another download. */
export function isSameFile(item: { filename: string }, path: string | undefined): boolean {
  return !path || !item.filename || item.filename === path;
}

/** Where to look for a file that cannot be selected: its full path, as it may not be in Downloads itself (1.6.2). */
export function listClearedText(name: string, path: string | undefined): string {
  return path ? t('listClearedPath', path) : t('listClearedBody', name);
}

/** A notification about a saved file. Its ID is not a task's: a click on it does nothing. */
export async function notifyAboutFile(downloadId: number, content: () => { title: string; message: string; contextMessage?: string }): Promise<void> {
  await i18nReady();
  await chrome.notifications.create(`streamgrab-file:${downloadId}`, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
    priority: 0,
    ...content(),
  });
}

/**
 * Looks the download up, then shows its file. chrome.downloads.show does nothing for one that
 * Chrome no longer knows, so then the Downloads folder is opened, and a notification says why: the
 * folder's window takes the focus, which closes the popup.
 */
export async function revealSavedFile({ downloadId, name, path }: SavedFile): Promise<Revealed> {
  let report = (_gone: boolean): void => undefined;
  const reported = new Promise<boolean>((resolve) => {
    report = resolve;
  });
  const onChanged = (delta: chrome.downloads.DownloadDelta): void => {
    if (delta.id === downloadId && delta.exists?.current === false) report(true);
  };
  // Before the search, which makes Chrome look at the disk.
  chrome.downloads.onChanged.addListener(onChanged);
  try {
    const [item] = await chrome.downloads.search({ id: downloadId });
    if (!item || !isSameFile(item, path)) {
      // Said first: the popup, which makes the notification, may be gone once the folder is open.
      await notifyAboutFile(downloadId, () => ({ title: t('listClearedTitle'), message: listClearedText(name, path) })).catch(() => undefined);
      chrome.downloads.showDefaultFolder();
      return 'forgotten';
    }
    if (!item.exists) return 'missing';
    const timer = setTimeout(() => {
      report(false);
    }, DISK_CHECK_MS);
    const gone = await reported;
    clearTimeout(timer);
    if (gone) return 'missing';
    chrome.downloads.show(downloadId);
    return 'shown';
  } finally {
    chrome.downloads.onChanged.removeListener(onChanged);
  }
}
