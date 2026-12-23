import { describe, expect, it } from 'vitest';
import { MIN_WATCHED_AREA, pickWatched } from '@/core/detection/watched-video';

const LARGE = 400 * 700;

describe('pickWatched (1.6.0)', () => {
  it('names the video that plays among those that started', () => {
    const playing = { shownArea: LARGE * 0.7, playing: true, played: true };
    expect(pickWatched([{ shownArea: LARGE, played: true }, playing, { shownArea: LARGE }])).toBe(playing);
  });

  it('names a paused one: many players pause when the popup opens', () => {
    const paused = { shownArea: LARGE, played: true };
    expect(pickWatched([paused, { shownArea: LARGE * 0.3, played: true }])).toBe(paused);
    // A small preview playing beside it.
    expect(pickWatched([paused, { shownArea: 200 * 120, playing: true, played: true }])).toBe(paused);
  });

  it('prefers sound between two that play, and names none when nothing tells them apart', () => {
    const muted = { shownArea: LARGE, playing: true };
    const loud = { shownArea: LARGE, playing: true, audible: true };
    expect(pickWatched([muted, loud])).toBe(loud);
    expect(pickWatched([muted, { ...muted }])).toBeUndefined();
    expect(pickWatched([loud, { ...loud }])).toBeUndefined();
  });

  it('names the one in front that has not started, not the edge of the one before it', () => {
    const next = { shownArea: LARGE };
    expect(pickWatched([{ shownArea: LARGE * 0.14, played: true }, next])).toBe(next);
    expect(pickWatched([{ shownArea: LARGE }, next])).toBeUndefined();
  });

  it('names none that is off the screen or a thumbnail', () => {
    expect(pickWatched([{ played: true, playing: true }])).toBeUndefined();
    expect(pickWatched([{ shownArea: MIN_WATCHED_AREA - 1, playing: true }])).toBeUndefined();
    expect(pickWatched([])).toBeUndefined();
  });

  it('names the one that is heard before a larger one that nobody started, and none when it is silent', () => {
    const small = { shownArea: 640 * 360, playing: true, played: true };
    const idle = { shownArea: 960 * 540, audible: true };
    const heard = { ...small, audible: true };
    expect(pickWatched([idle, heard])).toBe(heard);
    expect(pickWatched([idle, small])).toBeUndefined();
  });
});
