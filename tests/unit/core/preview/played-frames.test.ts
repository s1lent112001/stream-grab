import { describe, expect, it } from 'vitest';
import type { DetectedStream } from '@/core/models/detected-stream';
import { keysToDrop, type PreviewCache, type PreviewRecord } from '@/core/preview/preview-cache';
import { PLAYED_HOLD_MS, PLAYED_HOLD_PER_TAB, PlayedFrames } from '@/core/preview/played-frames';
import type { PlayedFrameReport, VideoElementInfo } from '@/shared/types/page-metadata';

const WEBP_BYTES = Uint8Array.from([...'RIFF\0\0\0\0WEBPVP8 '].map((char) => char.charCodeAt(0)));
const WEBP = `data:image/webp;base64,${btoa(String.fromCharCode(...WEBP_BYTES))}`;

class MemoryCache implements PreviewCache {
  readonly records = new Map<string, PreviewRecord>();
  get(key: string) {
    return Promise.resolve(this.records.get(key));
  }
  put(record: PreviewRecord) {
    this.records.set(record.key, record);
    return Promise.resolve();
  }
  delete(key: string) {
    this.records.delete(key);
    return Promise.resolve();
  }
  prune(keep: ReadonlySet<string>) {
    return Promise.resolve(keysToDrop([...this.records.values()], keep).length);
  }
}

const hls = (id: string, overrides: Partial<DetectedStream> = {}): DetectedStream => ({
  id,
  tabId: 7,
  frameId: 0,
  protocol: 'hls',
  url: `https://cdn.example/${id}.m3u8`,
  dedupeKey: `https://cdn.example/${id}.m3u8`,
  evidence: ['content-type'],
  status: 'ready',
  requestContext: {},
  firstSeen: 0,
  lastSeen: 0,
  ...overrides,
});

/** A frame of the only `<video>` of a frame: an MSE player (no http src). */
const mse = (videos: VideoElementInfo[] = [{ hasPicture: true, played: true }], index = 0, pageStart = 5000): PlayedFrameReport => ({
  index,
  videos,
  dataUrl: WEBP,
  pageStart,
});

function setup(initial: DetectedStream[] = []) {
  let listed = initial;
  let hidden: DetectedStream[] = [];
  let checking = false;
  let checks: Promise<void> = Promise.resolve();
  let listStartedAt: number | undefined = 1000;
  let clock = 10_000;
  const cache = new MemoryCache();
  const names: string[] = [];
  const named = (_tabId: number, given: readonly { streamId: string; title: string }[]) => {
    names.push(...given.map(({ streamId, title }) => `${streamId}: ${title}`));
    return Promise.resolve();
  };
  const played = new PlayedFrames({ named, cache, videos: () => Promise.resolve({ listed, hidden, listStartedAt, checking }), filesChecked: () => checks, now: () => clock });
  return {
    played,
    cache,
    names,
    list: (streams: DetectedStream[], startedAt = listStartedAt) => {
      listed = streams;
      listStartedAt = startedAt;
    },
    /** Files are being checked until the returned function is called. */
    check: () => {
      let done: () => void = () => undefined;
      checking = true;
      checks = new Promise((resolve) => {
        done = () => {
          checking = false;
          resolve();
        };
      });
      return () => {
        done();
      };
    },
    hide: (streams: DetectedStream[]) => {
      hidden = streams;
    },
    tick: (ms: number) => {
      clock += ms;
    },
    now: () => clock,
  };
}

describe('PlayedFrames', () => {
  it('caches the frame as the preview of the listed stream its <video> plays', async () => {
    const { played, cache } = setup([hls('s1')]);
    played.offer(7, 0, mse());
    await played.idle();
    expect(cache.records.get('s1')).toMatchObject({ status: 'ready', type: 'image/webp', source: 'player' });
  });

  it('matches a file by its src, and never takes another file\'s frame', async () => {
    const clip = hls('clip', { protocol: 'progressive', url: 'https://cdn.example/clip.mp4', dedupeKey: 'https://cdn.example/clip.mp4' });
    const { played, cache } = setup([clip]);
    // An ad playing its own file in the frame's only <video>.
    played.offer(7, 0, mse([{ src: 'https://ads.example/ad.mp4', hasPicture: true }]));
    await played.idle();
    expect(cache.records.size).toBe(0);
    played.offer(7, 0, mse([{ src: 'https://ads.example/ad.mp4' }, { src: 'https://cdn.example/clip.mp4', hasPicture: true }], 1));
    await played.idle();
    expect(cache.records.get('clip')?.status).toBe('ready');
  });

  it('names the video after its post, also one that has its picture already (1.6.0)', async () => {
    const clip = hls('clip', { protocol: 'progressive', evidence: ['script'], media: { durationSec: 12, variants: [], audioTracks: [] } });
    const { played, names } = setup([clip]);
    const videos = [{ duration: 12.1, hasPicture: true, played: true, post: { author: 'Ann', caption: 'A cat' } }];
    played.offer(7, 0, mse(videos));
    played.offer(7, 0, mse(videos));
    await played.idle();
    expect(names).toEqual(['clip: Ann - A cat', 'clip: Ann - A cat']);
  });

  it('holds a frame until its stream is listed and inspected', async () => {
    const { played, cache, list } = setup([]);
    played.offer(7, 0, mse());
    await played.idle();
    expect(played.heldCount(7)).toBe(1);
    const pending = hls('s1', { status: 'pending' });
    list([pending]);
    list([pending], 1000);
    played.listChanged(7);
    await played.idle();
    expect(cache.records.size).toBe(0);
    expect(played.heldCount(7)).toBe(1);
    list([hls('s1')], 1000);
    played.listChanged(7);
    await played.idle();
    expect(cache.records.get('s1')?.status).toBe('ready');
    expect(played.heldCount(7)).toBe(0);
  });

  it('drops held frames of an earlier page, and frames held too long', async () => {
    const { played, cache, tick, list } = setup([]);
    played.offer(7, 0, mse());
    await played.idle();
    tick(1000);
    // The tab moved to another page (a single-page site): its new list started after the frame's page.
    list([hls('next')], 6000);
    played.listChanged(7);
    await played.idle();
    expect(cache.records.size).toBe(0);
    expect(played.heldCount(7)).toBe(0);
    played.offer(7, 0, mse());
    await played.idle();
    tick(PLAYED_HOLD_MS);
    list([hls('late')], 1000);
    played.listChanged(7);
    await played.idle();
    expect(cache.records.size).toBe(0);
    expect(played.heldCount(7)).toBe(0);
  });

  it(`holds at most ${PLAYED_HOLD_PER_TAB} frames a tab, and none once the tab closed`, async () => {
    const { played } = setup([]);
    for (let at = 0; at < PLAYED_HOLD_PER_TAB + 2; at += 1) played.offer(7, at + 1, mse());
    await played.idle();
    expect(played.heldCount(7)).toBe(PLAYED_HOLD_PER_TAB);
    played.dropTab(7);
    expect(played.heldCount(7)).toBe(0);
  });

  it('drops a frame that fits several listed streams, or a protected one, or one of another frame', async () => {
    const { played, cache, list } = setup([hls('a'), hls('b')]);
    played.offer(7, 0, mse());
    played.offer(7, 3, mse());
    await played.idle();
    expect(cache.records.size).toBe(0);
    // Only the frame of frame 3 waits (for a stream of that frame).
    expect(played.heldCount(7)).toBe(1);
    const drm = hls('drm', { manifest: { drmSystems: ['widevine'] } } as unknown as Partial<DetectedStream>);
    list([drm]);
    played.offer(7, 0, mse());
    await played.idle();
    expect(cache.records.size).toBe(0);
    expect(played.heldCount(7)).toBe(1);
  });

  it('keeps a picture the stream already has', async () => {
    const { played, cache } = setup([hls('s1')]);
    await cache.put({ key: 's1', status: 'ready', type: 'image/jpeg', bytes: new ArrayBuffer(4), source: 'poster', savedAt: 1 });
    played.offer(7, 0, mse());
    await played.idle();
    expect(cache.records.get('s1')).toMatchObject({ source: 'poster', savedAt: 1 });
  });

  it('replaces a cached failure, and ignores a frame that is not a preview picture', async () => {
    const { played, cache } = setup([hls('s1')]);
    played.offer(7, 0, { ...mse(), dataUrl: 'data:image/png;base64,AAAA' });
    await played.idle();
    expect(played.heldCount(7)).toBe(0);
    await cache.put({ key: 's1', status: 'failed', tried: ['segment-frame'], savedAt: 1 });
    played.offer(7, 0, mse());
    await played.idle();
    expect(cache.records.get('s1')?.status).toBe('ready');
  });

  it('drops a frame sent by the page being left, though it comes after the new list started', async () => {
    const { played, cache, list } = setup([]);
    // A navigation started at 6000; the old page (started at 5000) still plays and sends its frame.
    list([], 6000);
    played.offer(7, 0, mse([{ hasPicture: true }], 0, 5000));
    await played.idle();
    expect(played.heldCount(7)).toBe(0);
    list([hls('next')], 6000);
    played.listChanged(7);
    await played.idle();
    expect(cache.records.size).toBe(0);
    // The new page's own frame.
    list([hls('next')], 6000);
    played.offer(7, 0, mse([{ hasPicture: true }], 0, 6000));
    await played.idle();
    expect(cache.records.get('next')?.status).toBe('ready');
  });

  it('matches a second element playing the same file, and holds nothing for a closed tab', async () => {
    const clip = hls('clip', { protocol: 'progressive', url: 'https://cdn.example/clip.mp4', dedupeKey: 'https://cdn.example/clip.mp4' });
    const { played, cache } = setup([clip]);
    played.offer(7, 0, mse([{ src: 'https://cdn.example/clip.mp4' }, { src: 'https://cdn.example/clip.mp4', hasPicture: true }], 1));
    await played.idle();
    expect(cache.records.get('clip')?.status).toBe('ready');
    played.offer(9, 0, mse());
    played.dropTab(9);
    await played.idle();
    played.offer(9, 0, mse());
    await played.idle();
    expect(played.heldCount(9)).toBe(0);
  });

  it('gives each video of a feed its own frame, also from one player that shows them all (1.6.0)', async () => {
    const clip = (id: string, durationSec: number) => hls(id, { protocol: 'progressive', evidence: ['script'], media: { durationSec, variants: [], audioTracks: [] } });
    const { played, cache, list } = setup([clip('one', 12)]);
    const shows = (duration: number) => mse([{ duration, hasPicture: true, played: true }]);
    // The player moved on; its video is not listed yet: held, not given to the one before.
    played.offer(7, 0, shows(31.1));
    await played.idle();
    expect(cache.records.size).toBe(0);
    expect(played.heldCount(7)).toBe(1);
    const both = [clip('one', 12), clip('two', 31)];
    list(both);
    list(both, 1000);
    played.listChanged(7);
    await played.idle();
    expect([...cache.records.keys()]).toEqual(['two']);
    played.offer(7, 0, shows(12.05));
    await played.idle();
    expect([...cache.records.keys()]).toEqual(['two', 'one']);
  });

  it('keeps the frame of an ad the junk filter hides from the film it plays before (1.6.0)', async () => {
    const film = hls('film', { media: { durationSec: 3600, variants: [], audioTracks: [] } });
    const { played, cache, hide } = setup([film]);
    hide([hls('ad', { media: { durationSec: 30, variants: [], audioTracks: [] }, hidden: 'ad-host' })]);
    played.offer(7, 0, mse([{ duration: 30, hasPicture: true, played: true }]));
    await played.idle();
    expect(cache.records.size).toBe(0);
    played.offer(7, 0, mse([{ duration: 3600.1, hasPicture: true, played: true }]));
    await played.idle();
    expect([...cache.records.keys()]).toEqual(['film']);
  });

  it('holds a frame while files are being checked, and gives it to the video it shows once they are known (1.6.0)', async () => {
    const clip = (id: string, durationSec: number) => hls(id, { protocol: 'progressive', evidence: ['script'], media: { durationSec, variants: [], audioTracks: [] } });
    const [one, two] = [clip('one', 15), clip('two', 15.1)];
    const { played, cache, list, check } = setup([one]);
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await played.idle();
    };
    const done = check();
    played.offer(7, 0, mse([{ duration: 15.1, hasPicture: true, played: true }]));
    await played.idle();
    expect(played.heldCount(7)).toBe(1);
    // The check found a second video of that length: neither gets the frame.
    list([one, two]);
    done();
    await settle();
    expect(cache.records.size).toBe(0);
    // It found nothing, and so changed no list: the frame is looked at again all the same.
    list([one]);
    const nothing = check();
    played.listChanged(7);
    await played.idle();
    nothing();
    await settle();
    expect([...cache.records.keys()]).toEqual(['one']);
    expect(played.heldCount(7)).toBe(0);
  });
});
