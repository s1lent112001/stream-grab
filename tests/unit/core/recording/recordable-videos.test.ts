import { describe, expect, it } from 'vitest';
import { listRecordableVideos, VideoFrames, type FrameNoteStore } from '@/core/recording/recordable-videos';
import type { FrameMetadata } from '@/shared/types/page-metadata';

const frame = (overrides: Partial<FrameMetadata>): FrameMetadata => ({ url: 'https://example.com/', isTopFrame: true, videos: [], ...overrides });

describe('listRecordableVideos', () => {
  it('asks the top frame and the noted frames, puts the video being watched first, skips thumbnails', async () => {
    const frames: Record<number, FrameMetadata | null> = {
      0: frame({
        documentTitle: 'Page',
        socialTitle: 'Show',
        videos: [{ width: 100, height: 56 }, { title: 'Intro', duration: 30, width: 640, height: 360 }],
      }),
      7: frame({ isTopFrame: false, url: 'https://player.example.net/e', videos: [{ played: true, width: 1280, height: 720 }] }),
      9: null,
    };
    const videos = await listRecordableVideos(3, {
      frames: () => Promise.resolve([7, 9, 7]),
      metadata: (_tab, id) => Promise.resolve(frames[id] ?? null),
    });
    expect(videos.map((video) => [video.frameId, video.videoIndex, video.title, video.live, video.active])).toEqual([
      [7, 0, '', true, true],
      [0, 1, 'Intro', false, false],
    ]);
    expect(videos[1]?.durationSec).toBe(30);
  });

  it('skips a spare <video> with nothing to play, keeping the positions of the others', async () => {
    // vimeo.com: the player keeps a second, empty <video> (no src, no duration) beside the real one.
    const videos = await listRecordableVideos(1, {
      frames: () => Promise.resolve([]),
      metadata: () => Promise.resolve(frame({ videos: [{ noSource: true }, { duration: 907, width: 1920, height: 1080, hasPicture: true }, { noSource: true }] })),
    });
    expect(videos.map((video) => [video.videoIndex, video.live])).toEqual([[1, false]]);
  });

  it('names a video without a title after its page', async () => {
    const [video] = await listRecordableVideos(1, {
      frames: () => Promise.resolve([]),
      metadata: () => Promise.resolve(frame({ documentTitle: 'Page', socialTitle: 'Show', videos: [{}] })),
    });
    expect(video?.title).toBe('Show');
  });
});

describe('VideoFrames', () => {
  it('keeps the frames of a tab once each, never the top frame, and forgets the tab', async () => {
    const data = new Map<number, readonly number[]>();
    const store: FrameNoteStore = {
      load: (tab) => Promise.resolve(data.get(tab) ?? []),
      save: (tab, frames) => Promise.resolve(void data.set(tab, frames)),
      remove: (tab) => Promise.resolve(void data.delete(tab)),
    };
    const frames = new VideoFrames(store);
    await frames.note(1, 0);
    await frames.note(1, 5);
    await frames.note(1, 5);
    await frames.note(1, 6);
    expect(await frames.list(1)).toEqual([5, 6]);
    await frames.drop(1);
    expect(await frames.list(1)).toEqual([]);
  });
});
