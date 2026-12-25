import { useEffect, useState } from 'react';
import type { DownloadTask } from '@/core/models/download-task';
import { isSameFile } from '@/shared/downloads/saved-file';

/** Margin before the oldest task's creation (ms): its file was saved after it, on the same clock. */
const STARTED_SLACK_MS = 60_000;

/**
 * Whether the saved files of these tasks are still where Chrome put them, by
 * task ID. Tasks whose download Chrome no longer knows (download list cleared)
 * are absent from the map. Not by download ID: Chrome starts its IDs anew after
 * that, so two tasks may share one, or another download may have it now.
 *
 * chrome.downloads.search answers before Chrome has looked at the disk (and it
 * looks at most every 10 s); what it then finds comes by downloads.onChanged,
 * which is followed (1.6.2), so "File missing" appears the first time.
 *
 * One search for all of them (1.4.0; it was one per file, up to 500): the downloads started since
 * the oldest task was created.
 */
export function useSavedFiles(tasks: readonly DownloadTask[]): ReadonlyMap<string, boolean> {
  const [exists, setExists] = useState<ReadonlyMap<string, boolean>>(new Map());
  const saved = tasks.filter((task) => task.output.downloadId !== undefined);
  const key = JSON.stringify(saved.map((task) => [task.id, task.output.downloadId, task.output.saved?.path ?? '']));
  const since = saved.length === 0 ? undefined : Math.min(...saved.map((task) => task.createdAt));

  useEffect(() => {
    let active = true;
    const files = JSON.parse(key) as [taskId: string, downloadId: number, path: string][];
    // Nothing to look up: what the map still holds is about files no longer listed.
    if (files.length === 0) return;
    const ids = new Set(files.map(([, downloadId]) => downloadId));
    /** Chrome's answer to the search, once it is there. */
    let found: Map<number, chrome.downloads.DownloadItem> | undefined;
    /** What Chrome reported since the search began: newer than its answer. */
    const reported = new Map<number, boolean>();
    const publish = (): void => {
      if (!active || !found) return;
      const result = new Map<string, boolean>();
      for (const [taskId, downloadId, path] of files) {
        const item = found.get(downloadId);
        if (item && isSameFile(item, path)) result.set(taskId, reported.get(downloadId) ?? item.exists);
      }
      setExists(result);
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta): void => {
      const current = delta.exists?.current;
      if (current === undefined || !ids.has(delta.id)) return;
      reported.set(delta.id, current);
      publish();
    };
    // Before the search, which makes Chrome look at the disk.
    chrome.downloads.onChanged.addListener(onChanged);
    const query: chrome.downloads.DownloadQuery = { limit: 0 };
    if (since !== undefined) query.startedAfter = new Date(since - STARTED_SLACK_MS).toISOString();
    chrome.downloads
      .search(query)
      .then((items) => {
        found = new Map(items.map((item) => [item.id, item]));
        publish();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      chrome.downloads.onChanged.removeListener(onChanged);
    };
  }, [key, since]);

  return exists;
}
