import type { Notifier } from '@/core/download/download-coordinator';
import type { DownloadTask } from '@/core/models/download-task';
import { notifyAboutFile, revealSavedFile } from '@/shared/downloads/saved-file';
import { formatSize, i18nReady, t, textOf } from '@/shared/i18n/i18n';

const PREFIX = 'streamgrab-task:';

export const notificationIdOf = (taskId: string): string => `${PREFIX}${taskId}`;

export function taskIdOfNotification(notificationId: string): string | undefined {
  return notificationId.startsWith(PREFIX) ? notificationId.slice(PREFIX.length) : undefined;
}

/** "C:\Users\me\Downloads\Movie_1080p (1).mp4" → "Movie_1080p (1).mp4". */
export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export interface NotificationContent {
  title: string;
  message: string;
  contextMessage?: string;
}

/** What a notification says when a task ends. */
export function notificationContent(kind: 'completed' | 'failed', task: DownloadTask): NotificationContent {
  if (kind === 'completed') {
    const saved = task.output.saved;
    return {
      title: t('notifySavedTitle'),
      message: saved ? `${fileNameOf(saved.path)} · ${formatSize(saved.bytes)}` : task.source.title,
      contextMessage: t('notifySavedHint'),
    };
  }
  const reason = task.statusMessage === undefined ? t('notifyFailedReason') : textOf(task.statusMessage);
  return {
    title: t('notifyFailedTitle'),
    message: task.source.title,
    contextMessage: reason.length > 140 ? `${reason.slice(0, 139)}…` : reason,
  };
}

/** Waits for the language (1.5.0): a worker woken by the end of a task may still be loading it. */
function show(kind: 'completed' | 'failed', task: DownloadTask): void {
  i18nReady()
    .then(() =>
      chrome.notifications.create(notificationIdOf(task.id), {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        priority: 0,
        ...notificationContent(kind, task),
      }),
    )
    .catch(() => undefined);
}

/** A click on "Video saved": the file in its folder, or why it cannot be shown (1.6.2). */
export async function openSavedFile(task: DownloadTask): Promise<void> {
  const { downloadId, saved, baseName } = task.output;
  if (downloadId === undefined) return;
  const name = saved ? fileNameOf(saved.path) : baseName;
  if ((await revealSavedFile({ downloadId, name, path: saved?.path })) !== 'missing') return;
  await notifyAboutFile(downloadId, () => ({ title: t('completedFileMissing'), message: name, contextMessage: t('completedFileMissingTip') }));
}

/**
 * Counts successful downloads for the rating tab (1.5.0), next to what `notifier` does. Recordings
 * do not count.
 */
export function countingNotifier(notifier: Notifier, countDownload: () => Promise<void>): Notifier {
  return {
    completed: (task) => {
      notifier.completed(task);
      if (task.recording === undefined) void countDownload().catch(() => undefined);
    },
    failed: (task) => {
      notifier.failed(task);
    },
  };
}

/** chrome.notifications at the end of a task (the popup is usually closed by then). */
export const chromeNotifier: Notifier = {
  completed: (task) => {
    show('completed', task);
  },
  failed: (task) => {
    show('failed', task);
  },
};
