// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { START_BEFORE_CHANGE_MS, START_SETTLE_MS, STARTS_PER_PAGE, watchPlayerStarts } from '@/content/player-starts';
import { parsePlayerStart, type PageChange, type PlayerStart } from '@/shared/types/page-change';

interface Player {
  element: HTMLVideoElement;
  state: { paused: boolean; duration: number };
  play(): void;
}

function player(duration: number): Player {
  const element = document.createElement('video');
  const state = { paused: true, duration };
  Object.defineProperties(element, {
    paused: { get: () => state.paused },
    duration: { get: () => state.duration },
    videoWidth: { value: 576 },
    videoHeight: { value: 1024 },
  });
  document.body.append(element);
  const play = () => {
    state.paused = false;
    element.dispatchEvent(new Event('play'));
  };
  return { element, state, play };
}

const START = 1_000;
const push = (at = Date.now()): PageChange => ({ kind: 'push', url: 'https://site.example/v/2', at });

describe('watchPlayerStarts (1.6.0)', () => {
  let reports: PlayerStart[];
  let watcher: ReturnType<typeof watchPlayerStarts>;
  const settle = () => vi.advanceTimersByTime(START_SETTLE_MS);

  beforeEach(() => {
    vi.useFakeTimers({ now: 100_000 });
    document.body.innerHTML = '';
    reports = [];
    watcher = watchPlayerStarts(document, window, (start) => reports.push(start), START);
  });
  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
  });

  it('reports a video that starts just before the page change or after it, once', () => {
    const [before, after] = [player(9.1), player(12)];
    before.play();
    settle();
    expect(reports).toEqual([]); // the document's first page lists everything it loaded
    const change = push();
    watcher.newPage(change);
    settle();
    expect(reports).toEqual([{ durationSec: 9.1, width: 576, height: 1024, pageStart: change.at, documentStart: START }]);
    after.play();
    settle();
    after.play(); // paused and played again
    settle();
    expect(reports.map((report) => report.durationSec)).toEqual([9.1, 12]);
  });

  it('leaves out a video that plays on from the page before, one stopped at once, a removed one and a live one', () => {
    const [old, brief, removed, live] = [player(100), player(20), player(30), player(Number.POSITIVE_INFINITY)];
    old.play();
    vi.advanceTimersByTime(START_BEFORE_CHANGE_MS + 1);
    watcher.newPage(push());
    for (const video of [brief, removed, live]) video.play();
    brief.state.paused = true;
    removed.element.remove();
    settle();
    expect(reports).toEqual([]);
  });

  it('leaves out an element that names its file', () => {
    const video = player(15);
    Object.defineProperty(video.element, 'currentSrc', { value: 'https://cdn.example/v.mp4' });
    watcher.newPage(push());
    video.play();
    settle();
    expect(reports).toEqual([]);
  });

  it('waits for the length, and drops what was due when the page changes again', () => {
    const video = player(Number.NaN);
    watcher.newPage(push());
    video.play();
    settle();
    settle();
    expect(reports).toEqual([]);
    video.state.duration = 15;
    settle();
    expect(reports).toHaveLength(1);

    const next = player(40);
    vi.advanceTimersByTime(START_BEFORE_CHANGE_MS);
    next.play();
    vi.advanceTimersByTime(START_SETTLE_MS / 2);
    const change = push();
    watcher.newPage(change);
    settle();
    expect(reports.slice(1)).toMatchObject([{ durationSec: 40, pageStart: change.at }]);
  });

  it('sends a bounded number per page', () => {
    watcher.newPage(push());
    for (let n = 0; n < STARTS_PER_PAGE + 5; n++) player(10 + n).play();
    settle();
    expect(reports).toHaveLength(STARTS_PER_PAGE);
  });
});

describe('parsePlayerStart (1.6.0)', () => {
  it('keeps valid numbers only', () => {
    const start = { durationSec: 9.1, width: 576, height: 1024, pageStart: 5, documentStart: 1 };
    expect(parsePlayerStart({ ...start, extra: 'x' })).toEqual(start);
    expect(parsePlayerStart({ ...start, height: -1 })).toEqual({ durationSec: 9.1, pageStart: 5, documentStart: 1 });
    for (const bad of [null, 'x', { ...start, durationSec: Number.POSITIVE_INFINITY }, { ...start, durationSec: '9' }, { ...start, pageStart: Number.NaN }, { ...start, documentStart: undefined }]) {
      expect(parsePlayerStart(bad)).toBeNull();
    }
  });
});
