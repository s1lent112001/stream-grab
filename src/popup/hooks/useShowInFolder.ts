import { useCallback, useState } from 'react';
import type { DownloadTask } from '@/core/models/download-task';
import { listClearedText, revealSavedFile } from '@/shared/downloads/saved-file';
import { outputFileName } from '../format';

/**
 * "Show in folder" of a finished task (1.6.2). `cleared`: where to look for the file asked for, when
 * Chrome no longer knows its download. A file that is gone is told by useSavedFiles, which hears of it too.
 */
export function useShowInFolder(): { cleared: string | null; show: (task: DownloadTask) => void } {
  const [cleared, setCleared] = useState<string | null>(null);
  const show = useCallback((task: DownloadTask) => {
    const { downloadId, saved } = task.output;
    if (downloadId === undefined) return;
    const name = outputFileName(task);
    setCleared(null);
    revealSavedFile({ downloadId, name, path: saved?.path })
      .then((revealed) => {
        if (revealed === 'forgotten') setCleared(listClearedText(name, saved?.path));
      })
      .catch(() => undefined);
  }, []);
  return { cleared, show };
}
