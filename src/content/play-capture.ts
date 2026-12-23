import { pickWatched } from '@/core/detection/watched-video';
import { METADATA_LIMITS, type PlayedFrameReport } from '@/shared/types/page-metadata';
import { describeShown, describeVideoElement } from './page-metadata';
import { drawVideoFrame } from './player-frame';

/**
 * The frame of a video as it plays (1.2.4): when a `<video>` of this frame has
 * played for a moment, its picture is drawn once (as the popup's player frame
 * is) and sent to the service worker, which keeps it as the preview of the
 * stream that element plays. The popup then has a picture even after the
 * player was removed, reset to its poster or moved to the next clip.
 *
 * Kept cheap: one capture listener for `playing` on the document (the event
 * does not bubble), one frame per element and src, taken when the page is
 * idle, at most CAPTURES_PER_PAGE per page (in a feed, then only of the video
 * being watched, up to CAPTURES_PER_FEED), never while the tab is hidden
 * (`playing` fires there too: the frame waits until the tab is shown). A
 * nearly black frame (a fade-in) is tried again a little later, a few times.
 * A locked canvas (a file from another site without CORS, DRM) is skipped.
 * Videos in a shadow root are not seen (`playing` is not composed).
 */

/** Playback before the frame is taken (ms): past a fade-in, and short clips are not taken at all. */
export const CAPTURE_AFTER_MS = 1500;
/** Wait before a blank frame or a video without a picture yet is tried again (ms). */
export const CAPTURE_RETRY_MS = 2000;
/** Tries per element and src. */
export const CAPTURE_TRIES = 3;
/** Wait before a video that seeks or has no current frame is looked at again (ms): short, and not a try. */
export const CAPTURE_SEEK_WAIT_MS = 300;
/** Waits for a seeking video per element and src before it is given up (about 15 s, many loops of a short clip). */
export const CAPTURE_SEEK_WAITS = 50;
/** Frames sent per page (a page of autoplaying previews must not send dozens). */
export const CAPTURES_PER_PAGE = 5;
/** ...except of the video being watched (1.6.0): a feed shows one after the other on one page. */
export const CAPTURES_PER_FEED = 60;
/** Longest wait for an idle moment before the frame is drawn anyway (ms). */
const IDLE_TIMEOUT_MS = 1000;

/** Names what the element plays: its URL, or its length for a player that hands over a `srcObject` (it has no URL). */
const clipOf = (video: HTMLVideoElement): string => video.currentSrc || `#${Math.round(video.duration)}`;

/** Whether `video` is the one of the page being watched, by the rule the popup's list uses. */
function isWatched(doc: Document, win: Window, video: HTMLVideoElement): boolean {
  const shown = [...doc.querySelectorAll('video')].map((element) => ({ element, ...describeShown(element, win), played: element.played.length > 0 }));
  return pickWatched(shown)?.element === video;
}

export interface PlaybackWatcher {
  /** The top frame moved to another page of a single-page site at `at` (epoch ms): it has its own frames to send. */
  newPage(at: number): void;
  stop(): void;
}

export function watchPlayback(
  doc: Document,
  win: Window,
  report: (frame: PlayedFrameReport) => void,
  now: () => number = Date.now,
): PlaybackWatcher {
  /** Element → srcs taken or given up. */
  let done = new WeakMap<HTMLVideoElement, Set<string>>();
  /** Element → failed tries for its src. */
  const tries = new WeakMap<HTMLVideoElement, { src: string; count: number; waits: number }>();
  /** Elements whose frame is due (a timer or an idle callback pending). */
  const due = new Map<HTMLVideoElement, () => void>();
  /** Elements that played while the tab was hidden. */
  const waiting = new Set<HTMLVideoElement>();
  let sent = 0;
  let stopped = false;
  /** When this page started: a frame of it is dropped once the tab's list is of a later page. */
  let pageStart = now();

  const isDone = (video: HTMLVideoElement, src: string) => done.get(video)?.has(src) === true;
  const markDone = (video: HTMLVideoElement, src: string) => {
    const srcs = done.get(video) ?? new Set<string>();
    srcs.add(src);
    done.set(video, srcs);
  };
  const plays = (video: HTMLVideoElement) => !video.paused && !video.ended && video.isConnected;

  function later(video: HTMLVideoElement, ms: number, action: () => void): void {
    const timer = win.setTimeout(() => {
      due.delete(video);
      action();
    }, ms);
    due.set(video, () => {
      win.clearTimeout(timer);
    });
  }

  function whenIdle(video: HTMLVideoElement, action: () => void): void {
    if (typeof win.requestIdleCallback !== 'function') {
      later(video, 0, action);
      return;
    }
    const handle = win.requestIdleCallback(
      () => {
        due.delete(video);
        action();
      },
      { timeout: IDLE_TIMEOUT_MS },
    );
    due.set(video, () => {
      win.cancelIdleCallback(handle);
    });
  }

  /** `video` plays: take its frame after a moment, unless taken, due, or the page sent enough. */
  function consider(video: HTMLVideoElement, ms = CAPTURE_AFTER_MS): void {
    if (stopped || sent >= CAPTURES_PER_FEED || due.has(video) || isDone(video, clipOf(video))) return;
    if (doc.visibilityState === 'hidden') {
      waiting.add(video);
      return;
    }
    const src = clipOf(video);
    later(video, ms, () => {
      ready(video, src);
    });
  }

  /** The moment has passed: still the same clip, still playing, the tab shown? */
  function ready(video: HTMLVideoElement, src: string): void {
    if (stopped || sent >= CAPTURES_PER_FEED) return;
    if (clipOf(video) !== src) {
      // Another clip since: its own moment.
      consider(video);
      return;
    }
    // Paused or removed: the next `playing` brings it back.
    if (!plays(video)) return;
    if (doc.visibilityState === 'hidden') {
      waiting.add(video);
      return;
    }
    whenIdle(video, () => {
      take(video, src);
    });
  }

  function take(video: HTMLVideoElement, src: string): void {
    // The page may have changed while it waited for an idle moment.
    if (stopped || sent >= CAPTURES_PER_FEED || clipOf(video) !== src || !plays(video)) return;
    if (doc.visibilityState === 'hidden') {
      waiting.add(video);
      return;
    }
    // Seeking (a short clip that loops) or no current frame: not a try, and not on a period that can match the loop.
    if (video.seeking || video.readyState < 2) {
      const waited = tries.get(video);
      const waits = (waited?.src === src ? waited.waits : 0) + 1;
      tries.set(video, { src, count: waited?.src === src ? waited.count : 0, waits });
      if (waits >= CAPTURE_SEEK_WAITS) markDone(video, src);
      else consider(video, CAPTURE_SEEK_WAIT_MS);
      return;
    }
    // The page sent its share: only the video being watched now, looked at a few times (a feed may still scroll to it).
    if (sent >= CAPTURES_PER_PAGE && !isWatched(doc, win, video)) {
      tryAgain(video, src);
      return;
    }
    const result = drawVideoFrame(doc, video, true);
    if ('dataUrl' in result) {
      markDone(video, src);
      const videos = [...doc.querySelectorAll('video')].slice(0, METADATA_LIMITS.maxVideos);
      const index = videos.indexOf(video);
      // Past the elements the service worker reads: it could not match it.
      if (index < 0) return;
      sent += 1;
      report({ index, videos: videos.map((element) => describeVideoElement(doc, element)), dataUrl: result.dataUrl, pageStart });
      return;
    }
    if (result.failure !== 'no-picture') {
      markDone(video, src);
      return;
    }
    // No picture yet, or a black one.
    tryAgain(video, src);
  }

  /** A little later, a few times. */
  function tryAgain(video: HTMLVideoElement, src: string): void {
    const tried = tries.get(video);
    const count = (tried?.src === src ? tried.count : 0) + 1;
    tries.set(video, { src, count, waits: tried?.src === src ? tried.waits : 0 });
    if (count >= CAPTURE_TRIES) markDone(video, src);
    else consider(video, CAPTURE_RETRY_MS);
  }

  function cancelDue(): void {
    for (const cancel of due.values()) cancel();
    due.clear();
    waiting.clear();
  }

  const onPlaying = (event: Event) => {
    if (event.target instanceof HTMLVideoElement) consider(event.target);
  };
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') return;
    const shown = [...waiting];
    waiting.clear();
    for (const video of shown) if (plays(video)) consider(video);
  };
  doc.addEventListener('playing', onPlaying, true);
  doc.addEventListener('visibilitychange', onVisibility);
  // The script runs at document_idle: a video that started before it fired no event it could see.
  for (const video of doc.querySelectorAll('video')) {
    if (plays(video) && video.readyState >= 2) consider(video);
  }

  return {
    newPage(at) {
      // Frames due for the page left would be sent as this page's.
      cancelDue();
      sent = 0;
      done = new WeakMap();
      pageStart = at;
      // Still playing on the new page (a player kept across pages): looked at again.
      for (const video of doc.querySelectorAll('video')) if (plays(video) && video.readyState >= 2) consider(video);
    },
    stop() {
      stopped = true;
      doc.removeEventListener('playing', onPlaying, true);
      doc.removeEventListener('visibilitychange', onVisibility);
      cancelDue();
    },
  };
}
