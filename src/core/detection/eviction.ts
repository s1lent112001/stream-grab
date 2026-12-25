import type { DetectedStream } from '@/core/models/detected-stream';
import { printOf, type DownloadTask } from '@/core/models/download-task';
import { dedupeKey } from '@/shared/utils/url';
import { isFile } from './video-files';

/**
 * Which videos of a tab's list may leave it (1.6.1): when the list is full, and when session storage is.
 * Never the one being watched, nor one with an unfinished download, whose link may have to be renewed
 * from the list.
 */

/**
 * Videos that may leave, in the order they do: ads and previews the list hides first, then the least
 * recently asked for, so a page of previews does not push out the video it is about. A mark on a video
 * still being inspected does not count: it goes by its address alone and may be taken back. `newest`
 * of the list (by when found) stay.
 */
export function removable(streams: readonly DetectedStream[], kept: (stream: DetectedStream) => boolean, newest: ReadonlySet<DetectedStream>): DetectedStream[] {
  const shown = (stream: DetectedStream): number => (stream.hidden === undefined || stream.status === 'pending' ? 1 : 0);
  return streams.filter((stream) => !newest.has(stream) && !kept(stream)).sort((a, b) => shown(a) - shown(b) || a.lastSeen - b.lastSeen);
}

/** Whether a download of this video is not finished: waiting, running, failed or cancelled (Retry renews its link). */
export function hasUnfinishedDownload(stream: DetectedStream, tasks: readonly DownloadTask[]): boolean {
  return tasks.some((task) => {
    if (task.status === 'completed') return false;
    if (task.source.streamId === stream.id) return true;
    const video = dedupeKey(task.source.manifestUrl);
    return stream.files ? stream.files.some((own) => isFile(own, { key: video, print: printOf(task) })) : dedupeKey(stream.url) === video;
  });
}
