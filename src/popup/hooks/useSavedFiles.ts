import { useEffect, useState } from 'react';

/** Margin before the oldest task's creation (ms): its file was saved after it, on the same clock. */
const STARTED_SLACK_MS = 60_000;

/**
 * Whether saved files are still where Chrome put them, by download ID
 * (chrome.downloads.search; Chrome re-checks the disk at most every 10 s, so
 * a file deleted moments ago may still count as present). IDs Chrome no
 * longer knows (download history cleared) are absent from the map.
 *
 * One search for all of them (1.4.0; it was one per file, up to 500): the downloads started since
 * `since` (epoch ms, the oldest task's creation), else the whole history.
 */
export function useSavedFiles(downloadIds: readonly number[], since?: number): ReadonlyMap<number, boolean> {
  const [exists, setExists] = useState<ReadonlyMap<number, boolean>>(new Map());
  const key = downloadIds.join(',');

  useEffect(() => {
    let active = true;
    const ids = new Set(key === '' ? [] : key.split(',').map(Number));
    // Nothing to look up: what the map still holds is about files no longer listed.
    if (ids.size === 0) return;
    const query: chrome.downloads.DownloadQuery = { limit: 0 };
    if (since !== undefined) query.startedAfter = new Date(since - STARTED_SLACK_MS).toISOString();
    chrome.downloads
      .search(query)
      .then((items) => {
        if (!active) return;
        setExists(new Map(items.filter((item) => ids.has(item.id)).map((item) => [item.id, item.exists])));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [key, since]);

  return exists;
}
