import type { PageChange, PlayerStart } from '@/shared/types/page-change';

/**
 * Tells which videos start to play on a page of a single-page site (1.6.0). A feed that opens a page
 * per video loads the next videos before their page is opened, and may not ask for them again: the
 * page's list would miss the very video it plays. The service worker finds it, by length and picture
 * size, among the videos of the pages before (`DetectionManager.playerStarted`).
 *
 * Only a video that *starts* with the page change or after it counts: one that has been playing since
 * the page before (its player not removed yet) belongs to that page. Nothing is reported before the
 * document's first page change, nor of a `<video>` that names its file (only `blob:` players hide it): until then every video it loaded is in the list.
 */

/** A feed may start the next video this long before it changes the URL (ms). */
export const START_BEFORE_CHANGE_MS = 3_000;
/** Playback before a start is reported (ms): a video scrolled past, or about to be replaced, is not. */
export const START_SETTLE_MS = 1_000;
/** Looks at a video that does not know its length yet, START_SETTLE_MS apart. */
export const START_TRIES = 10;
/** Reports per page. */
export const STARTS_PER_PAGE = 30;

export interface PlayerStartWatcher {
  /** The top frame moved to another page of the site. */
  newPage(change: PageChange): void;
  stop(): void;
}

export function watchPlayerStarts(doc: Document, win: Window, report: (start: PlayerStart) => void, documentStart: number, now: () => number = Date.now): PlayerStartWatcher {
  /** When each element last went from paused to playing. */
  const started = new WeakMap<HTMLVideoElement, number>();
  const due = new Map<HTMLVideoElement, number>();
  /** Lengths reported on this page, by element. */
  let done = new WeakMap<HTMLVideoElement, number>();
  let pageStart: number | undefined;
  let sent = 0;

  function look(video: HTMLVideoElement, tries = START_TRIES): void {
    if (pageStart === undefined || tries === 0) return;
    win.clearTimeout(due.get(video));
    due.set(
      video,
      win.setTimeout(() => {
        due.delete(video);
        if (pageStart === undefined || sent >= STARTS_PER_PAGE || video.paused || !video.isConnected) return;
        const { currentSrc, duration, videoWidth, videoHeight } = video;
        // A file or stream the element loads itself: seen on the network and in the DOM on every page.
        if (/^https?:/i.test(currentSrc)) return;
        if (Number.isNaN(duration)) {
          look(video, tries - 1);
          return;
        }
        // Infinity: a live stream.
        if (!Number.isFinite(duration) || duration <= 0 || done.get(video) === duration) return;
        done.set(video, duration);
        sent += 1;
        report({ durationSec: duration, ...(videoWidth > 0 && videoHeight > 0 ? { width: videoWidth, height: videoHeight } : {}), pageStart, documentStart });
      }, START_SETTLE_MS),
    );
  }

  function cancelDue(): void {
    for (const timer of due.values()) win.clearTimeout(timer);
    due.clear();
  }

  // `play` fires once per start; `playing` also after every stall, seek and loop.
  const onPlay = (event: Event): void => {
    if (!(event.target instanceof HTMLVideoElement)) return;
    started.set(event.target, now());
    look(event.target);
  };
  doc.addEventListener('play', onPlay, true);

  return {
    newPage(change) {
      cancelDue();
      done = new WeakMap();
      sent = 0;
      pageStart = change.at;
      const since = now() - START_BEFORE_CHANGE_MS;
      for (const video of doc.querySelectorAll('video')) if (!video.paused && (started.get(video) ?? Number.NEGATIVE_INFINITY) >= since) look(video);
    },
    stop() {
      doc.removeEventListener('play', onPlay, true);
      pageStart = undefined;
      cancelDue();
    },
  };
}
