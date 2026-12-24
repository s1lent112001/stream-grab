// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerPageReads, askPage, namePageReads } from '@/content/page-files/channel';
import { READ_AFTER_MS, readShownVideos, watchPageFiles, type PageFilesWatcher } from '@/content/page-files/page-files';
import type { PageFilesReport, PageGroup } from '@/shared/types/page-files';

/** Asking the page what stands beside a `<video>` (1.6.1). Here both worlds share one window. */

const win = window;
const list = [{ height: 720, url: 'https://v1.example.com/a' }, { height: 360, url: 'https://v1.example.com/b' }];
const group: PageGroup = { own: [], files: list.map(({ height, url }) => ({ urls: [url], height })) };

function addVideo(props: Partial<Record<'duration' | 'paused' | 'currentSrc' | 'videoWidth' | 'videoHeight', unknown>> = {}, box = { width: 640, height: 360 }): HTMLVideoElement {
  const holder = document.createElement('div');
  const video = document.createElement('video');
  holder.append(video);
  document.body.append(holder);
  for (const [key, value] of Object.entries({ duration: 12.5, paused: false, currentSrc: 'blob:x', videoWidth: 1280, videoHeight: 720, ...props })) Object.defineProperty(video, key, { value, configurable: true });
  video.getBoundingClientRect = () => new DOMRect(0, 0, box.width, box.height);
  video.checkVisibility = () => true;
  return video;
}
const hang = (video: HTMLVideoElement, data: unknown) => Object.defineProperty(video.parentElement!, '__props$1', { value: data, configurable: true });

beforeEach(() => {
  document.body.replaceChildren();
});

describe('the channel between the two worlds', () => {
  for (const [order, start] of Object.entries({
    'the page side first': () => (answerPageReads(win), namePageReads(win)),
    'the extension side first': () => (namePageReads(win), answerPageReads(win)),
  })) {
    it(`agrees on a name, ${order}, and answers before the question returns`, () => {
      start();
      const video = addVideo();
      hang(video, { list });
      expect(askPage(win, video)).toEqual([group]);
      expect(askPage(win, addVideo())).toEqual([]);
    });
  }

  it('gives the page nothing to listen to, and no error', () => {
    const heard: string[] = [];
    const dispatch = vi.spyOn(EventTarget.prototype, 'dispatchEvent');
    answerPageReads(win);
    namePageReads(win);
    // From here on the page's scripts run: its listeners know no name, and what it replaces is not used.
    const errors = vi.fn();
    win.addEventListener('error', errors);
    for (const name of ['__streamgrabReaderName', '__streamgrabReaderReady']) win.addEventListener(name, () => heard.push(name));
    win.dispatchEvent(new CustomEvent('__streamgrabReaderReady'));
    win.dispatchEvent(new CustomEvent('__streamgrabReaderName', { detail: 'mine' }));
    heard.length = 0;
    const video = addVideo();
    hang(video, { list, bad: new Proxy({}, { getPrototypeOf: () => { throw new Error('page'); } }) });
    const stringify = JSON.stringify;
    JSON.stringify = () => { throw new Error('replaced by the page'); };
    let answer: PageGroup[] | undefined;
    try {
      answer = askPage(win, video);
    } finally {
      JSON.stringify = stringify;
    }
    expect(answer).toEqual([group]);
    expect(heard).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
    // A name the page made up is answered by nobody.
    const names = dispatch.mock.calls.map(([event]) => event.type);
    video.dispatchEvent(new CustomEvent('mine'));
    expect(names).not.toContain('mine!');
  });

  it('takes no answer when nobody is there, or when it is no answer', () => {
    Reflect.deleteProperty(win, Symbol.for('streamgrab.reader'));
    expect(askPage(win, addVideo())).toBeUndefined();
    (win as unknown as Record<symbol, unknown>)[Symbol.for('streamgrab.reader')] = 'other';
    const video = addVideo();
    expect(askPage(win, video)).toBeUndefined();
    video.addEventListener('other', () => video.dispatchEvent(new CustomEvent('other!', { detail: '{broken' })));
    expect(askPage(win, video)).toBeUndefined();
  });
});

describe('when the page is asked', () => {
  let watcher: PageFilesWatcher | undefined;
  const ask = vi.fn<(video: HTMLVideoElement) => PageGroup[] | undefined>();
  const reports: PageFilesReport[] = [];
  const watch = () => {
    watcher = watchPageFiles(document, window, ask, (report) => reports.push(report), () => 5000);
  };
  const plays = (video: HTMLVideoElement, wait = READ_AFTER_MS) => {
    video.dispatchEvent(new Event('playing'));
    vi.advanceTimersByTime(wait);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    ask.mockReset().mockReturnValue([group]);
    reports.length = 0;
  });
  afterEach(() => {
    watcher?.stop();
    vi.useRealTimers();
  });

  it('is once for each video that plays, a second into it', () => {
    watch();
    const video = addVideo();
    plays(video, READ_AFTER_MS - 1);
    expect(ask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reports).toEqual([{ at: 5000, videos: [{ durationSec: 12.5, width: 1280, height: 720, groups: [group] }] }]);
    // `playing` again after a stall or a loop.
    plays(video);
    expect(ask).toHaveBeenCalledTimes(1);
    // The player goes on to the next video.
    Object.defineProperty(video, 'duration', { value: 30 });
    plays(video);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('is not for a video scrolled past, a live one, nor once stopped', () => {
    watch();
    const passed = addVideo();
    passed.dispatchEvent(new Event('playing'));
    Object.defineProperty(passed, 'paused', { value: true });
    vi.advanceTimersByTime(READ_AFTER_MS);
    plays(addVideo({ duration: Infinity }));
    watcher?.stop();
    plays(addVideo());
    expect(ask).not.toHaveBeenCalled();
    expect(reports).toEqual([]);
  });

  it('is again for what plays when the site opens another page without a new document', () => {
    watch();
    const [playing, paused] = [addVideo(), addVideo()];
    plays(playing);
    Object.defineProperty(paused, 'paused', { value: true });
    watcher?.newPage();
    vi.advanceTimersByTime(READ_AFTER_MS);
    expect(ask.mock.calls.map(([video]) => video)).toEqual([playing, playing]);
  });

  it('sends nothing when nothing stands beside the video', () => {
    watch();
    ask.mockReturnValueOnce([]).mockReturnValueOnce(undefined);
    plays(addVideo());
    plays(addVideo());
    expect(ask).toHaveBeenCalledTimes(2);
    expect(reports).toEqual([]);
  });

  it('is for the videos on the screen when the popup opens, paused ones too, the largest first', () => {
    const small = addVideo({ duration: 1 }, { width: 100, height: 100 });
    addVideo({ duration: 2 }, { width: 0, height: 0 });
    const large = addVideo({ duration: 3, paused: true });
    const report = readShownVideos(document, window, ask, () => 7000);
    expect(report.at).toBe(7000);
    expect(report.videos.map(({ durationSec }) => durationSec)).toEqual([3, 1]);
    expect(ask.mock.calls.map(([video]) => video)).toEqual([large, small]);
  });
});
