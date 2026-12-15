import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromeNotifier, countingNotifier, fileNameOf, notificationContent, notificationIdOf, taskIdOfNotification } from '@/background/notifier';
import type { DownloadTask } from '@/core/models/download-task';
import { startI18n } from '@/shared/i18n/i18n';
import { installLocales, resetLocales, switchLocale } from '@tests/fakes/i18n';
import { makeTask } from '@tests/fakes/tasks';

afterEach(resetLocales);

describe('counting downloads for the rating tab (1.5.0)', () => {
  it('counts saved downloads, not recordings or failures, and still notifies of each', () => {
    const notifier = { completed: vi.fn(), failed: vi.fn() };
    const count = vi.fn(() => Promise.reject(new Error('storage full')));
    const counting = countingNotifier(notifier, count);
    counting.completed(makeTask('a', { status: 'completed' }));
    expect(count).toHaveBeenCalledTimes(1);
    counting.completed(makeTask('b', { status: 'completed', recording: {} as NonNullable<DownloadTask['recording']> }));
    counting.failed(makeTask('c', { status: 'failed' }));
    expect(count).toHaveBeenCalledTimes(1);
    expect(notifier.completed).toHaveBeenCalledTimes(2);
    expect(notifier.failed).toHaveBeenCalledTimes(1);
  });
});

describe('notifications', () => {
  it('names the saved file and its size when a video is saved', () => {
    const task = makeTask('a', {
      status: 'completed',
      output: { baseName: 'Movie', format: 'auto', downloadId: 3, saved: { path: 'C:\\Users\\me\\Downloads\\Movie (1).mp4', bytes: 3_500_000, savedAt: 1 } },
    });
    expect(notificationContent('completed', task)).toEqual({
      title: 'Video saved',
      message: 'Movie (1).mp4 · 3.3 MB',
      contextMessage: 'Click to show it in its folder',
    });
  });

  it('gives the title and a shortened reason when a task fails', () => {
    const task = makeTask('b', { status: 'failed', statusMessage: 'x'.repeat(300) });
    const content = notificationContent('failed', task);
    expect(content).toMatchObject({ title: 'Download failed', message: 'Movie' });
    expect(content.contextMessage).toHaveLength(140);
  });

  it('speaks the Language setting (1.5.0)', async () => {
    installLocales({ vi: { notifyFailedTitle: { message: 'Tải xuống thất bại' }, notifyFailedReason: { message: 'Tải xuống thất bại.' } } });
    await switchLocale('vi');
    expect(notificationContent('failed', makeTask('c', { status: 'failed' }))).toEqual({
      title: 'Tải xuống thất bại',
      message: 'Movie',
      contextMessage: 'Tải xuống thất bại.',
    });
  });

  it('waits for the language of a worker that is still loading it before it shows a notification (1.5.0)', async () => {
    installLocales({ vi: { notifySavedTitle: { message: 'Đã lưu video' } } });
    const create = vi.fn(() => Promise.resolve('id'));
    vi.stubGlobal('chrome', { notifications: { create }, runtime: { getURL: (path: string) => path } });
    let answer: (settings: { language: 'vi' }) => void = () => undefined;
    void startI18n({ load: () => new Promise((resolve) => (answer = resolve)), subscribe: () => () => undefined });
    chromeNotifier.completed(makeTask('d', { status: 'completed' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create).not.toHaveBeenCalled();
    answer({ language: 'vi' });
    await vi.waitFor(() => {
      expect(create).toHaveBeenCalledWith('streamgrab-task:d', expect.objectContaining({ title: 'Đã lưu video' }));
    });
  });

  it('ties notifications to tasks', () => {
    expect(taskIdOfNotification(notificationIdOf('t-1'))).toBe('t-1');
    expect(taskIdOfNotification('other')).toBeUndefined();
    expect(fileNameOf('/home/me/Downloads/a.mkv')).toBe('a.mkv');
  });
});
