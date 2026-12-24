import { PAGE_FILES_LIMITS, type PageFilesReport, type PageGroup, type PageVideo } from '@/shared/types/page-files';
import { describeShown } from '../page-metadata';

/**
 * When the page is asked what it keeps beside its videos (1.6.1): once for each video that plays, and
 * for the videos on the screen when the popup opens.
 */

/** Playback before the page is asked (ms): the player has asked for its files by then; a video scrolled past is not worth it. */
export const READ_AFTER_MS = 1000;
/** Videos asked about as they play, per document. */
export const READS_PER_PAGE = 200;
const IDLE_TIMEOUT_MS = 1000;

type Ask = (video: HTMLVideoElement) => PageGroup[] | undefined;

function describe(video: HTMLVideoElement, ask: Ask): PageVideo | undefined {
  const { duration, videoWidth, videoHeight } = video;
  // A live stream, or nothing loaded: it could be matched to no file.
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  const groups = ask(video);
  if (!groups || groups.length === 0) return undefined;
  return { durationSec: duration, ...(videoWidth > 0 && videoHeight > 0 ? { width: videoWidth, height: videoHeight } : {}), groups };
}

/** What stands beside the videos on the screen, the largest first. */
export function readShownVideos(doc: Document, win: Window, ask: Ask, now: () => number = Date.now): PageFilesReport {
  const shown = [...doc.querySelectorAll('video')]
    .map((video) => ({ video, area: describeShown(video, win).shownArea ?? 0 }))
    .filter(({ area }) => area > 0)
    .sort((a, b) => b.area - a.area)
    .slice(0, PAGE_FILES_LIMITS.videos);
  const at = now();
  return { at, videos: shown.map(({ video }) => describe(video, ask)).filter((video) => video !== undefined) };
}

export interface PageFilesWatcher {
  /** The frame moved to another page of the site: what plays there is asked about again, for that page's list. */
  newPage(): void;
  stop(): void;
}

export function watchPageFiles(doc: Document, win: Window, ask: Ask, report: (found: PageFilesReport) => void, now: () => number = Date.now): PageFilesWatcher {
  /** What each element played when the page was asked: its source and length. */
  let asked = new WeakMap<HTMLVideoElement, string>();
  const due = new Map<HTMLVideoElement, number>();
  let reads = 0;
  let stopped = false;

  const read = (video: HTMLVideoElement): void => {
    // Paused again or gone: asked when it plays the next time, or when the popup opens.
    if (stopped || reads >= READS_PER_PAGE || video.paused || !video.isConnected || doc.visibilityState === 'hidden') return;
    const clip = `${video.currentSrc} ${video.duration}`;
    if (asked.get(video) === clip) return;
    asked.set(video, clip);
    reads += 1;
    const at = now();
    const found = describe(video, ask);
    if (found) report({ at, videos: [found] });
  };

  const readSoon = (video: HTMLVideoElement): void => {
    if (stopped || due.has(video)) return;
    due.set(
      video,
      win.setTimeout(() => {
        due.delete(video);
        if (typeof win.requestIdleCallback === 'function') win.requestIdleCallback(() => { read(video); }, { timeout: IDLE_TIMEOUT_MS });
        else read(video);
      }, READ_AFTER_MS),
    );
  };
  const onPlaying = (event: Event): void => {
    if (event.target instanceof HTMLVideoElement) readSoon(event.target);
  };
  doc.addEventListener('playing', onPlaying, true);

  return {
    newPage() {
      asked = new WeakMap();
      for (const video of doc.querySelectorAll('video')) if (!video.paused) readSoon(video);
    },
    stop() {
      stopped = true;
      doc.removeEventListener('playing', onPlaying, true);
      for (const timer of due.values()) win.clearTimeout(timer);
      due.clear();
    },
  };
}
