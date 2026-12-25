import { describe, expect, it } from 'vitest';
import type { DetectedStream } from '@/core/models/detected-stream';
import { findWatchedStream } from '@/core/preview/watched-stream';
import type { FrameMetadata, VideoElementInfo } from '@/shared/types/page-metadata';

const clip = (id: string, durationSec: number, overrides: Partial<DetectedStream> = {}): DetectedStream => ({
  id,
  tabId: 7,
  frameId: 0,
  protocol: 'progressive',
  url: `https://cdn.example/${id}`,
  dedupeKey: `https://cdn.example/${id}`,
  evidence: ['script'],
  status: 'ready',
  requestContext: {},
  firstSeen: 0,
  lastSeen: 0,
  media: { durationSec, variants: [], audioTracks: [] },
  ...overrides,
});
const playing = (duration: number, overrides: Partial<VideoElementInfo> = {}): VideoElementInfo => ({ duration, shownArea: 300_000, playing: true, played: true, ...overrides });
const waiting = (duration: number): VideoElementInfo => ({ duration, shownArea: 40_000 });

const find = (listed: DetectedStream[], frames: Record<number, VideoElementInfo[] | null>, names: Record<string, string> = {}, checking = false) =>
  findWatchedStream(7, {
    named: (_tabId, given) => {
      for (const { streamId, title } of given) names[streamId] = title;
      return Promise.resolve();
    },
    videos: () => Promise.resolve({ listed: listed.filter((stream) => stream.hidden === undefined), hidden: listed.filter((stream) => stream.hidden !== undefined), checking }),
    frames: () => Promise.resolve(Object.keys(frames).map(Number)),
    metadata: (_tabId, frameId): Promise<FrameMetadata | null> => {
      const videos = frames[frameId];
      return Promise.resolve(videos ? { url: 'https://site.example/', isTopFrame: frameId === 0, videos } : null);
    },
  });

describe('findWatchedStream (1.6.0)', () => {
  const feed = [clip('one', 12), clip('two', 31), clip('three', 48)];

  it('names the listed video the watched player plays', async () => {
    expect(await find(feed, { 0: [waiting(48), playing(31.1), waiting(12)] })).toBe('two');
    // One that points at its file.
    expect(await find([...feed, clip('file', 5, { evidence: ['dom'] })], { 0: [playing(5, { src: 'https://cdn.example/file' }), waiting(31)] })).toBe('file');
  });

  it('knows and names a video whose player rounds the picture size in its own way (1.6.1, reported)', async () => {
    const file = (id: string, durationSec: number, width: number, height: number) => clip(id, durationSec, { progressive: { container: 'mp4', durationSec: durationSec - 0.2, width, height } });
    const names: Record<string, string> = {};
    const listed = [file('short', 95.1, 1280, 720), file('long', 10771.387, 850, 478), file('next', 11435.42, 1280, 720)];
    const players = [playing(10771.1667, { width: 852, height: 479, post: { author: 'ann' } }), { ...waiting(11435.2333), width: 1280, height: 720, post: { author: 'bob' } }];
    expect(await find(listed, { 0: players }, names)).toBe('long');
    expect(names).toEqual({ long: 'ann', next: 'bob' });
  });

  it('takes the first of several of one length only among those of the very same picture size (1.6.1)', async () => {
    const file = (id: string, durationSec: number, width: number, height: number) => clip(id, durationSec, { progressive: { container: 'mp4', durationSec, width, height } });
    const watched = playing(15, { width: 720, height: 1280, post: { author: 'ann' } });
    const other = { ...waiting(48), width: 720, height: 1280 };
    const near = [file('near', 15, 718, 1276), file('near-too', 15.005, 722, 1282)];
    const same = [file('same', 15, 720, 1280), file('same-too', 15, 720, 1280)];
    const names: Record<string, string> = {};
    expect(await find(near, { 0: [watched, other] }, names)).toBeUndefined();
    expect(names).toEqual({});
    expect(await find([near[0]!, ...same], { 0: [watched, other] }, names)).toBe('same');
    expect(await find(same, { 0: [watched, { ...waiting(15), width: 718, height: 1276 }] })).toBe('same');
    expect(names).toEqual({ same: 'ann' });
  });

  it('gives the listed videos the names of their posts', async () => {
    const names: Record<string, string> = {};
    const post = (author: string) => ({ post: { author, caption: 'A caption' } });
    await find(feed, { 0: [{ ...waiting(48), ...post('lea') }, playing(31.1, post('noah')), waiting(12)] }, names);
    expect(names).toEqual({ three: 'lea - A caption', two: 'noah - A caption' });
  });

  it('marks a guessed name, and gives none that has no words (1.6.1)', async () => {
    const given: unknown[] = [];
    await findWatchedStream(7, {
      named: (_tabId, names) => Promise.resolve(void given.push(...names)),
      videos: () => Promise.resolve({ listed: feed, hidden: [], checking: false }),
      frames: () => Promise.resolve([0]),
      metadata: () => Promise.resolve({ url: 'https://site.example/', isTopFrame: true, videos: [playing(31.1, { post: { caption: 'A cat', guess: true } }), { ...waiting(48), post: { caption: 'https://t.example/a', guess: true } }] }),
    });
    expect(given).toEqual([{ streamId: 'two', title: 'A cat', guess: true }]);
  });

  it('names the row it puts first of a video in two encodings', async () => {
    const names: Record<string, string> = {};
    await find([...feed, clip('two-again', 31)], { 0: [playing(31.13, { post: { author: 'noah' } }), waiting(12)] }, names);
    expect(names).toEqual({ two: 'noah' });
  });

  it('gives no name while files are being checked: one of them may be what plays', async () => {
    const names: Record<string, string> = {};
    const frames = { 0: [playing(31.13, { post: { author: 'noah' } }), waiting(12)] };
    expect(await find(feed, frames, names, true)).toBe('two');
    expect(await find([...feed, clip('two-again', 31)], frames, names, true)).toBe('two');
    expect(names).toEqual({});
  });

  it('names an HLS video only among several posts: a page about one has its own title', async () => {
    const vod = (id: string, durationSec: number) => clip(id, durationSec, { protocol: 'hls', evidence: ['extension'] });
    const names: Record<string, string> = {};
    await find([vod('film', 600)], { 0: [playing(600, { post: { author: 'ann' } })] }, names);
    await find([vod('film', 600), vod('again', 600)], { 0: [playing(600, { post: { author: 'ann' } })] }, names);
    expect(names).toEqual({});
    await find([vod('film', 600), vod('other', 90)], { 0: [playing(600, { post: { author: 'ann' } }), { duration: 90, post: { author: 'bob' } }] }, names);
    expect(names).toEqual({ film: 'ann', other: 'bob' });
  });

  it('names the first of two rows of one length: one video in two encodings', async () => {
    const twins = [...feed, clip('two-again', 31)];
    expect(await find(twins, { 0: [playing(31.13), waiting(12)] })).toBe('two');
    // Not with a third a little longer, nor with a second player of that length.
    expect(await find([...twins, clip('other', 31.2)], { 0: [playing(31.13), waiting(12)] })).toBeUndefined();
    expect(await find(twins, { 0: [playing(31.13), waiting(31)] })).toBeUndefined();
  });

  it('names none when the player fits two videos, or one that is not listed', async () => {
    expect(await find([...feed, clip('twin', 31.1)], { 0: [playing(31), waiting(12)] })).toBeUndefined();
    expect(await find(feed, { 0: [playing(90), waiting(12)] })).toBeUndefined();
  });

  it('names the one of the player\'s length when a video is listed twice', async () => {
    const vod = (id: string, durationSec: number, protocol: 'hls' | 'dash') => clip(id, durationSec, { protocol, evidence: ['extension'] });
    expect(await find([vod('hls', 600.6, 'hls'), vod('dash', 600, 'dash')], { 0: [playing(600)] })).toBe('dash');
    expect(await find([vod('hls', 600, 'hls'), vod('dash', 600, 'dash')], { 0: [playing(600)] })).toBe('hls');
  });

  it('looks in every frame that showed a video, and does without one that does not answer', async () => {
    const framed = clip('framed', 31, { frameId: 4 });
    expect(await find([clip('one', 12), framed], { 0: [waiting(12)], 4: [playing(31)], 9: null })).toBe('framed');
    // The same length in another frame is another player's.
    expect(await find([clip('one', 12), framed], { 0: [playing(31)], 4: [waiting(31)] })).toBeUndefined();
  });

  it('names none for a hidden video, nor for a large silent embed beside what plays on the page', async () => {
    expect(await find([...feed, clip('ad', 20, { hidden: 'ad-host' })], { 0: [playing(20), waiting(12)] })).toBeUndefined();
    const embed = clip('embed', 31, { frameId: 4 });
    expect(await find([clip('one', 12), embed], { 0: [playing(12, { shownArea: 100_000 })], 4: [playing(31)] })).toBeUndefined();
    expect(await find([clip('one', 12), embed], { 0: [{ duration: 12, shownArea: 100_000, played: true }], 4: [playing(31)] })).toBeUndefined();
    expect(await find([clip('one', 12), embed], { 0: [playing(12, { shownArea: 100_000, audible: true })], 4: [playing(31)] })).toBe('one');
  });
});
