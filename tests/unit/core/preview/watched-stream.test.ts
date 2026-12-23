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

const find = (listed: DetectedStream[], frames: Record<number, VideoElementInfo[] | null>) =>
  findWatchedStream(7, {
    videos: () => Promise.resolve({ listed: listed.filter((stream) => stream.hidden === undefined), hidden: listed.filter((stream) => stream.hidden !== undefined) }),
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
