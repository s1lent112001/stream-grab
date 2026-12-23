// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayedFrameReport, PlayerFrameResult } from '@/shared/types/page-metadata';

const drawVideoFrame = vi.fn<(doc: Document, video: HTMLVideoElement, rejectBlank?: boolean) => PlayerFrameResult>();
vi.mock('@/content/player-frame', () => ({ drawVideoFrame }));

const { CAPTURE_AFTER_MS, CAPTURE_RETRY_MS, CAPTURE_SEEK_WAIT_MS, CAPTURE_SEEK_WAITS, CAPTURE_TRIES, CAPTURES_PER_FEED, CAPTURES_PER_PAGE, watchPlayback } = await import('@/content/play-capture');

const WEBP = 'data:image/webp;base64,UklGRhYAAABXRUJQVlA4IAoAAAAQAAAAAAAAAAAAAA==';

/** A `<video>` whose playback state the test sets. */
function video(src = 'blob:https://site.example/1'): HTMLVideoElement & { state: { paused: boolean; ended: boolean; src: string; seeking: boolean; readyState: number } } {
  const element = document.createElement('video') as HTMLVideoElement & { state: { paused: boolean; ended: boolean; src: string; seeking: boolean; readyState: number } };
  element.state = { paused: true, ended: false, src, seeking: false, readyState: 4 };
  Object.defineProperties(element, {
    paused: { get: () => element.state.paused },
    ended: { get: () => element.state.ended },
    currentSrc: { get: () => element.state.src },
    readyState: { get: () => element.state.readyState },
    seeking: { get: () => element.state.seeking },
    videoWidth: { value: 640 },
    videoHeight: { value: 360 },
  });
  document.body.append(element);
  return element;
}

function play(element: ReturnType<typeof video>): void {
  element.state.paused = false;
  element.dispatchEvent(new Event('playing'));
}

let visibility: DocumentVisibilityState = 'visible';

describe('watchPlayback', () => {
  let reports: PlayedFrameReport[];
  let watcher: ReturnType<typeof watchPlayback> | undefined;
  const start = () => {
    watcher = watchPlayback(document, window, (frame) => reports.push(frame), () => 4000);
    return watcher;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    reports = [];
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    drawVideoFrame.mockReset();
    drawVideoFrame.mockReturnValue({ dataUrl: WEBP });
  });

  afterEach(() => {
    watcher?.stop();
    watcher = undefined;
    vi.useRealTimers();
  });

  it('sends one frame of a playing video after a moment, with the frame\'s videos to match it', () => {
    const ad = video('https://ads.example/ad.mp4');
    const player = video();
    start();
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS - 1);
    expect(reports).toEqual([]);
    vi.advanceTimersByTime(1);
    vi.runOnlyPendingTimers();
    expect(drawVideoFrame).toHaveBeenCalledWith(document, player, true);
    expect(reports).toEqual([
      { index: 1, videos: [expect.objectContaining({ src: 'https://ads.example/ad.mp4' }), expect.any(Object)], dataUrl: WEBP, pageStart: 4000 },
    ]);
    expect(ad.paused).toBe(true);
  });

  it('takes nothing from a video paused before the moment passed, and tries again when it plays again', () => {
    const player = video();
    start();
    play(player);
    vi.advanceTimersByTime(500);
    player.state.paused = true;
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toEqual([]);
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(1);
  });

  it('sends one frame per element and src: playing again sends nothing, another clip sends its own', () => {
    const player = video();
    start();
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 2);
    expect(reports).toHaveLength(1);
    player.state.src = 'blob:https://site.example/2';
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(2);
  });

  it(`sends at most ${CAPTURES_PER_PAGE} frames a page, and as many again on the next page of a single-page site`, () => {
    const videos = Array.from({ length: CAPTURES_PER_PAGE + 3 }, (_, at) => video(`https://cdn.example/${at}.mp4`));
    const playback = start();
    for (const element of videos) play(element);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(CAPTURES_PER_PAGE);
    playback.newPage(9000);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(CAPTURES_PER_PAGE * 2);
    expect(reports.at(-1)?.pageStart).toBe(9000);
  });

  it('goes on with the video being watched in a feed, and only with that one (1.6.0)', () => {
    /** On the screen with this size: happy-dom lays nothing out. */
    const show = (element: HTMLVideoElement, width: number, height: number) => {
      element.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height }) as DOMRect;
      element.checkVisibility = () => true;
    };
    const videos = Array.from({ length: CAPTURES_PER_PAGE }, (_, at) => video(`blob:https://site.example/${at}`));
    start();
    for (const element of videos) play(element);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(CAPTURES_PER_PAGE);

    const watched = video('blob:https://site.example/watched');
    const beside = video('blob:https://site.example/beside');
    show(watched, 400, 700);
    show(beside, 160, 90);
    play(watched);
    play(beside);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS + CAPTURE_RETRY_MS * (CAPTURE_TRIES + 1));
    vi.runOnlyPendingTimers();
    expect(reports.slice(CAPTURES_PER_PAGE).map((report) => report.index)).toEqual([CAPTURES_PER_PAGE]);
    // The next one in the same element.
    watched.state.src = 'blob:https://site.example/next';
    play(watched);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(CAPTURES_PER_PAGE + 2);
    expect(CAPTURES_PER_FEED).toBeGreaterThan(CAPTURES_PER_PAGE);
  });

  it('knows the next video of a player without a URL (srcObject) by its length (1.6.0)', () => {
    const element = video('');
    let duration = 12;
    Object.defineProperty(element, 'duration', { get: () => duration });
    start();
    for (const length of [12, 12, 31]) {
      duration = length;
      play(element);
      vi.advanceTimersByTime(CAPTURE_AFTER_MS);
      vi.runOnlyPendingTimers();
    }
    expect(reports).toHaveLength(2);
  });

  it('sends nothing due for the page left once a single-page site moved on', () => {
    const player = video();
    const playback = start();
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS - 100);
    player.remove();
    playback.newPage(9000);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 2);
    vi.runOnlyPendingTimers();
    expect(drawVideoFrame).not.toHaveBeenCalled();
  });

  it('waits while the tab is hidden and takes the frame once it is shown', () => {
    const player = video();
    start();
    visibility = 'hidden';
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 3);
    expect(drawVideoFrame).not.toHaveBeenCalled();
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(1);
  });

  it('skips a locked canvas, and gives up on a blank picture after a few tries', () => {
    const locked = video('https://other.example/a.mp4');
    const dark = video('https://cdn.example/b.mp4');
    drawVideoFrame.mockImplementation((_doc, element) => (element === locked ? { failure: 'locked' } : { failure: 'no-picture' }));
    start();
    play(locked);
    play(dark);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    for (let attempt = 1; attempt < CAPTURE_TRIES; attempt += 1) {
      vi.advanceTimersByTime(CAPTURE_RETRY_MS);
      vi.runOnlyPendingTimers();
    }
    expect(drawVideoFrame.mock.calls.filter(([, element]) => element === locked)).toHaveLength(1);
    expect(drawVideoFrame.mock.calls.filter(([, element]) => element === dark)).toHaveLength(CAPTURE_TRIES);
    vi.advanceTimersByTime(CAPTURE_RETRY_MS * 3);
    play(dark);
    play(locked);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 3);
    expect(drawVideoFrame).toHaveBeenCalledTimes(CAPTURE_TRIES + 1);
    expect(reports).toEqual([]);
  });

  it('takes a frame of a blank picture once it shows one', () => {
    const player = video();
    drawVideoFrame.mockReturnValueOnce({ failure: 'no-picture' });
    start();
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toEqual([]);
    vi.advanceTimersByTime(CAPTURE_RETRY_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(1);
  });

  it('does not count a look at a seeking video as a try, and looks again soon, not on a fixed period', () => {
    const clip = video();
    start();
    play(clip);
    clip.state.seeking = true;
    clip.state.readyState = 1;
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    // Far more looks than CAPTURE_TRIES: none drew, none was a try.
    for (let look = 0; look < CAPTURE_TRIES + 3; look += 1) vi.advanceTimersByTime(CAPTURE_SEEK_WAIT_MS);
    expect(drawVideoFrame).not.toHaveBeenCalled();
    clip.state.seeking = false;
    clip.state.readyState = 4;
    vi.advanceTimersByTime(CAPTURE_SEEK_WAIT_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(1);
  });

  it('gives up on a video that seeks for good', () => {
    const clip = video();
    start();
    play(clip);
    clip.state.readyState = 0;
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    for (let look = 0; look < CAPTURE_SEEK_WAITS + 2; look += 1) vi.advanceTimersByTime(CAPTURE_SEEK_WAIT_MS);
    clip.state.readyState = 4;
    vi.advanceTimersByTime(CAPTURE_SEEK_WAIT_MS * 3);
    expect(drawVideoFrame).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
  });

  it('sees a video already playing when it starts', () => {
    const player = video();
    player.state.paused = false;
    start();
    vi.advanceTimersByTime(CAPTURE_AFTER_MS);
    vi.runOnlyPendingTimers();
    expect(reports).toHaveLength(1);
  });

  it('sends nothing once stopped', () => {
    const player = video();
    const playback = start();
    play(player);
    playback.stop();
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 2);
    play(player);
    vi.advanceTimersByTime(CAPTURE_AFTER_MS * 2);
    expect(drawVideoFrame).not.toHaveBeenCalled();
  });
});
