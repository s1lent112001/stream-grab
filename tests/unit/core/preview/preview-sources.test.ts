import { describe, expect, it } from 'vitest';
import { playedStreams, playingVideo, previewSources, type PreviewStream } from '@/core/preview/preview-sources';
import type { FrameMetadata } from '@/shared/types/page-metadata';

const hls = (overrides: Partial<PreviewStream> = {}): PreviewStream => ({
  url: 'https://cdn.example/v/master.m3u8?token=abc',
  dedupeKey: 'https://cdn.example/v/master.m3u8',
  protocol: 'hls',
  status: 'ready',
  frameId: 0,
  evidence: ['content-type'],
  manifest: { role: 'master', live: false, drmSystems: [], encryption: 'none' },
  ...overrides,
});

const file = (overrides: Partial<PreviewStream> = {}): PreviewStream => ({
  url: 'https://cdn.example/clip.mp4',
  dedupeKey: 'https://cdn.example/clip.mp4',
  protocol: 'progressive',
  status: 'ready',
  frameId: 0,
  evidence: ['dom'],
  progressive: { container: 'mp4', acceptsRanges: true },
  ...overrides,
});

const frame = (overrides: Partial<FrameMetadata> = {}): FrameMetadata => ({
  url: 'https://site.example/watch',
  isTopFrame: true,
  videos: [],
  ...overrides,
});

/** A tab's list of `n` videos, none of which says how long it is. */
const list = (n: number): PreviewStream[] => Array.from({ length: n }, (_, at) => hls({ url: `https://cdn.example/listed-${at}.m3u8`, dedupeKey: `https://cdn.example/listed-${at}.m3u8` }));

/** A video a player loaded by script. */
const clip = (name: string, durationSec: number, size: [number, number] = [720, 1280]): PreviewStream => ({
  url: `https://cdn.example/${name}`,
  dedupeKey: `https://cdn.example/${name}`,
  protocol: 'progressive',
  status: 'ready',
  frameId: 0,
  evidence: ['script'],
  progressive: { container: 'mp4', acceptsRanges: true, durationSec, width: size[0], height: size[1] },
  media: { durationSec, audioTracks: [], variants: [{ id: name, width: size[0], height: size[1], audioOnly: false, audioTrackIds: [] }] },
});
const player = (duration: number, overrides: Partial<FrameMetadata['videos'][number]> = {}): FrameMetadata['videos'][number] => ({ duration, width: 720, height: 1280, hasPicture: true, played: true, ...overrides });

describe('playingVideo', () => {
  it('matches a <video> pointing at the stream, by URL or dedupe key', () => {
    const meta = frame({ videos: [{ src: 'https://cdn.example/other.mp4' }, { sources: ['https://cdn.example/v/master.m3u8?token=new'] }] });
    expect(playingVideo(hls(), meta)?.index).toBe(1);
  });

  it('matches a <video> pointing at another link of the file (1.6.2), not at a playlist of a master', () => {
    const meta = frame({ videos: [{ src: 'https://site.example/ad.mp4' }, { src: 'https://site.example/play/7.mp4?sig=2' }] });
    const childKeys = ['https://site.example/play/7.mp4'];
    expect(playingVideo(file({ childKeys }), meta)?.index).toBe(1);
    expect(playingVideo(file(), meta)).toBeUndefined();
    expect(playingVideo(hls({ childKeys }), meta)).toBeUndefined();
  });

  it('prefers a <video> at the stream’s own link: a key it shares may be another video’s (1.6.2)', () => {
    const key = 'https://cdn.example/stream';
    const one = file({ url: 'https://site.example/play/1', dedupeKey: 'https://site.example/play/1', childKeys: [key] });
    const two = file({ url: `${key}?token=b`, dedupeKey: key });
    const meta = frame({ videos: [{ src: `${key}?token=b` }, { src: one.url }] });
    const listed = [one, two];
    expect(playingVideo(one, meta, { listed })?.index).toBe(1);
    expect(playingVideo(two, meta, { listed })?.index).toBe(0);
    expect(playedStreams(0, meta, 0, { listed })).toEqual([two]);
  });

  it('takes the frame’s only <video> when it plays no other URL (an MSE player)', () => {
    expect(playingVideo(hls(), frame({ videos: [{ hasPicture: true }] }))?.index).toBe(0);
    expect(playingVideo(hls(), frame({ videos: [{ src: 'https://ads.example/ad.mp4' }] }))).toBeUndefined();
    expect(playingVideo(hls(), frame({ videos: [{}, {}] }))).toBeUndefined();
    expect(playingVideo(hls(), null)).toBeUndefined();
  });

  it('takes an MSE player next to an empty ad-slot <video> when the page lists one video and only the player shows a picture', () => {
    // Bradmax: an empty `bs-v-supporting-ad-play` <video> before the MSE player.
    const adSlot = frame({ videos: [{}, { hasPicture: true }] });
    expect(playingVideo(hls(), adSlot, { listed: list(1) })?.index).toBe(1);
    expect(previewSources({ stream: hls(), frame: adSlot, top: adSlot, listed: list(1) })[0]).toEqual({ kind: 'player', frameId: 0, index: 1 });
    // Not when the page lists several videos, or before the player shows anything.
    expect(playingVideo(hls(), adSlot, { listed: list(2) })).toBeUndefined();
    expect(playingVideo(hls(), frame({ videos: [{}, {}] }), { listed: list(1) })).toBeUndefined();
    // Two players without an http source show a picture: which one plays the stream is unknown.
    expect(playingVideo(hls(), frame({ videos: [{ hasPicture: true }, { hasPicture: true }] }), { listed: list(1) })).toBeUndefined();
    // An ad playing its file is never taken, even while the player shows nothing.
    expect(playingVideo(hls(), frame({ videos: [{ src: 'https://ads.example/ad.mp4', hasPicture: true }, {}] }), { listed: list(1) })).toBeUndefined();
    expect(playingVideo(hls(), frame({ videos: [{ src: 'https://ads.example/ad.mp4', hasPicture: true }, { hasPicture: true }] }), { listed: list(1) })?.index).toBe(1);
  });
});

describe('playingVideo by length and picture size (1.6.0)', () => {
  const [one, two, three] = [clip('one', 12.4), clip('two', 31), clip('three', 48.2)];
  const listed = [one, two, three];
  const at = (stream: PreviewStream, videos: FrameMetadata['videos'], all: readonly PreviewStream[] = listed) => playingVideo(stream, frame({ videos }), { listed: all })?.index;

  it('tells the players of a feed apart', () => {
    const videos = [player(31.1), player(48.25), player(12.4)];
    expect(listed.map((stream) => at(stream, videos))).toEqual([2, 0, 1]);
  });

  it('gives the one player of a feed to the video it plays only, not to every row', () => {
    expect(listed.map((stream) => at(stream, [player(31.1)]))).toEqual([undefined, 0, undefined]);
    // Its next video is not listed yet; it does not know its length yet.
    expect(listed.map((stream) => at(stream, [player(77)]))).toEqual([undefined, undefined, undefined]);
    expect(listed.map((stream) => at(stream, [{ poster: 'https://site.example/p.jpg' }]))).toEqual([undefined, undefined, undefined]);
    // Also when the only video listed is the one before it.
    expect(at(one, [player(31)], [one])).toBeUndefined();
  });

  it('takes a player of nearly the size, unless another video or player has the very same (1.6.1)', () => {
    const [near, same] = [clip('near', 15, [718, 1276]), clip('same', 15.1, [720, 1280])];
    expect(at(near, [player(15), player(48)], [near, three])).toBe(0);
    const both = [player(15, { width: 718, height: 1276 }), player(15.1)];
    expect([near, same].map((stream) => at(stream, both, [near, same]))).toEqual([0, 1]);
    // Only the player of one of them is there.
    expect([near, same].map((stream) => at(stream, [player(15.1), player(48)], [near, same]))).toEqual([undefined, 0]);
    // Two that are nearly alike.
    const other = clip('other', 15.05, [722, 1282]);
    expect([near, other].map((stream) => at(stream, [player(15), player(48)], [near, other]))).toEqual([undefined, undefined]);
  });

  it('is not sure when two videos, or two players, have the length', () => {
    const twin = clip('twin', 31.2);
    expect(at(two, [player(31.1), player(48.2)], [...listed, twin])).toBeUndefined();
    expect(at(two, [player(31.1)], [two, twin])).toBeUndefined();
    expect(at(two, [player(31), player(31.1)])).toBeUndefined();
    // Of another picture size: no rival. One an element of its own points at: none either.
    expect(at(two, [player(31.1), player(48.2)], [...listed, clip('wide', 31.2, [1280, 720])])).toBe(0);
    const pointed = file({ media: { durationSec: 31.2, variants: [], audioTracks: [] }, evidence: ['dom', 'script'] });
    expect(at(two, [player(31.1), { src: pointed.url }], [two, pointed])).toBe(0);
  });

  it('finds the player of an HLS stream between others, for its poster', () => {
    const replay = hls({ media: { durationSec: 4816, variants: [], audioTracks: [] } });
    const videos = [player(20), { duration: 4816.1, width: 1280, height: 720, poster: 'https://site.example/replay.jpg' }];
    expect(at(replay, videos, [one, replay])).toBe(1);
    expect(previewSources({ stream: replay, frame: frame({ videos }), top: null, listed: [one, replay] })[0]).toEqual({ kind: 'poster', url: 'https://site.example/replay.jpg' });
    // Its size is not known, and a stream still being read could be what plays there.
    expect(at(replay, videos, [replay, hls({ dedupeKey: 'pending', status: 'pending' })])).toBeUndefined();
    // Another frame's stream is no rival.
    expect(at(replay, videos, [replay, hls({ dedupeKey: 'pending', status: 'pending', frameId: 3 })])).toBe(1);
  });

  it('keeps the only player for a stream whose length differs a little from what it buffered', () => {
    const movie = hls({ media: { durationSec: 600, variants: [], audioTracks: [] } });
    const other = hls({ dedupeKey: 'other', media: { durationSec: 90, variants: [], audioTracks: [] } });
    expect(at(movie, [player(601.5)], [movie, other])).toBe(0);
    expect(at(other, [player(601.5)], [movie, other])).toBeUndefined();
    // The same video as HLS and as DASH: both play there.
    const dash = hls({ protocol: 'dash', dedupeKey: 'dash', media: { durationSec: 600, variants: [], audioTracks: [] } });
    expect(at(movie, [player(600)], [movie, dash])).toBe(0);
    expect(at(dash, [player(600)], [movie, dash])).toBe(0);
    // Another CDN or codec of it; lengths and sizes that differ a little.
    const sized = (dedupeKey: string, durationSec: number, heights: number[], protocol: 'hls' | 'dash' = 'hls') =>
      hls({ dedupeKey, protocol, media: { durationSec, audioTracks: [], variants: heights.map((height) => ({ id: `${height}`, width: (height * 16) / 9, height, audioOnly: false, audioTrackIds: [] })) } });
    const shows: FrameMetadata['videos'] = [player(600, { width: 1280, height: 720 })];
    for (const [a, b] of [
      [sized('a', 600, [720]), sized('b', 600, [720])],
      [sized('a', 600.6, [720]), sized('b', 600, [720], 'dash')],
      [sized('a', 600, [1080, 540]), sized('b', 600, [1080, 720], 'dash')],
    ] as const) {
      expect([at(a, shows, [a, b]), at(b, shows, [a, b])]).toEqual([0, 0]);
    }
    // The page's one video: as before 1.6.0.
    expect(at(movie, [player(15)], [movie])).toBe(0);
  });

  it('keeps two short clips of a feed apart, and a stream with the file its player also loaded together', () => {
    const vod = (dedupeKey: string, durationSec: number) => hls({ dedupeKey, media: { durationSec, variants: [], audioTracks: [] } });
    const clips = [vod('a', 15), vod('b', 16.5), vod('c', 28)];
    expect(clips.map((stream) => at(stream, [player(15)], clips))).toEqual([0, undefined, undefined]);
    const movie = vod('movie', 600);
    const same = clip('same', 600);
    expect([at(movie, [player(600)], [movie, same]), at(same, [player(600)], [movie, same])]).toEqual([0, 0]);
    // Its player's length is the file's, the playlist's a little longer.
    const longer = vod('longer', 600.6);
    expect(at(longer, [player(600.1)], [longer, same])).toBe(0);
    const [short, hidden] = [vod('short', 12), clip('hidden', 12)];
    expect(playingVideo(short, frame({ videos: [player(12)] }), { listed: [short], hidden: [hidden] })?.index).toBe(0);
  });

  it('leaves the player to an ad that is still being read, and to a file still being checked', () => {
    const film = hls({ media: { durationSec: 3600, variants: [], audioTracks: [] } });
    const ad = hls({ dedupeKey: 'ad', status: 'pending' });
    const shows = (duration: number) => frame({ videos: [player(duration)] });
    expect(playingVideo(film, shows(30), { listed: [film], hidden: [ad] })).toBeUndefined();
    expect(playingVideo(film, shows(3600), { listed: [film], hidden: [ad] })?.index).toBe(0);
    expect(playingVideo(one, shows(12.4), { listed, checking: true })).toBeUndefined();
    expect(playingVideo(film, shows(3600), { listed: [film], checking: true })?.index).toBe(0);
  });

  it('says how long the player was, so that its frame is not taken once it shows another video', () => {
    const videos = [player(31.1), player(48.25)];
    expect(previewSources({ stream: two, frame: frame({ videos }), top: null, listed })[0]).toEqual({ kind: 'player', frameId: 0, index: 0, durationSec: 31.1 });
  });

  it('does not give every video of a feed the picture of the one VideoObject', () => {
    const meta = frame({ videoObjects: [{ thumbnailUrl: 'https://site.example/first.jpg' }] });
    const kinds = (stream: PreviewStream, all: PreviewStream[]) => previewSources({ stream, frame: meta, top: meta, listed: all }).map((source) => source.kind);
    expect(kinds(one, listed)).toEqual(['file-frame']);
    expect(kinds(one, [one])).toEqual(['file-frame', 'page-picture']);
  });
});

describe('previewSources', () => {
  it('orders poster, player frame, made frame, then the page’s picture', () => {
    const meta = frame({
      videos: [{ poster: 'https://site.example/poster.jpg', hasPicture: true }],
      videoObjects: [{ name: 'Clip', thumbnailUrl: 'https://site.example/thumb.jpg' }],
    });
    expect(previewSources({ stream: hls(), frame: meta, top: meta, listed: list(1) })).toEqual([
      { kind: 'poster', url: 'https://site.example/poster.jpg' },
      { kind: 'player', frameId: 0, index: 0 },
      { kind: 'segment-frame' },
      { kind: 'page-picture', url: 'https://site.example/thumb.jpg' },
    ]);
  });

  it('puts the frame of a played video before its poster', () => {
    const meta = frame({ videos: [{ poster: 'https://site.example/poster.jpg', hasPicture: true, played: true }] });
    expect(previewSources({ stream: hls(), frame: meta, top: meta, listed: list(1) })).toEqual([
      { kind: 'player', frameId: 0, index: 0 },
      { kind: 'poster', url: 'https://site.example/poster.jpg' },
      { kind: 'segment-frame' },
    ]);
    // Played but showing nothing now (ended, reloading): the poster alone.
    const blank = frame({ videos: [{ poster: 'https://site.example/poster.jpg', played: true }] });
    expect(previewSources({ stream: hls({ status: 'pending' }), frame: blank, top: blank, listed: list(1) })).toEqual([
      { kind: 'poster', url: 'https://site.example/poster.jpg' },
    ]);
  });

  it('passes the player’s src so the content script can find the element again', () => {
    const meta = frame({ videos: [{ src: 'https://cdn.example/clip.mp4', hasPicture: true }] });
    expect(previewSources({ stream: file({ frameId: 3 }), frame: meta, top: null, listed: list(1) })).toEqual([
      { kind: 'player', frameId: 3, index: 0, src: 'https://cdn.example/clip.mp4' },
      { kind: 'file-frame', url: 'https://cdn.example/clip.mp4' },
    ]);
  });

  it('makes a file frame only when the server takes ranges', () => {
    const sources = (stream: PreviewStream) => previewSources({ stream, frame: null, top: null, listed: list(1) });
    expect(sources(file())).toEqual([{ kind: 'file-frame', url: 'https://cdn.example/clip.mp4' }]);
    expect(sources(file({ progressive: { container: 'mp4' } }))).toEqual([]);
    expect(sources(file({ progressive: { container: 'webm', acceptsRanges: false } }))).toEqual([]);
    expect(sources(file({ status: 'pending' }))).toEqual([]);
  });

  it('makes no segment frame for live, DRM, CENC or SAMPLE-AES streams; AES-128 is fine', () => {
    const sources = (manifest: NonNullable<PreviewStream['manifest']>) =>
      previewSources({ stream: hls({ manifest }), frame: null, top: null, listed: list(1) });
    const base: NonNullable<PreviewStream['manifest']> = { role: 'master', live: false, drmSystems: [], encryption: 'none' };
    expect(sources({ ...base, encryption: 'aes-128' })).toEqual([{ kind: 'segment-frame' }]);
    expect(sources({ ...base, live: true })).toEqual([]);
    expect(sources({ ...base, encryption: 'sample-aes' })).toEqual([]);
    expect(sources({ ...base, encryption: 'cenc' })).toEqual([]);
    expect(sources({ ...base, drmSystems: ['widevine'] })).toEqual([]);
  });

  it('keeps the poster but skips the player frame of a DRM stream (its canvas is black)', () => {
    const meta = frame({ videos: [{ poster: 'https://site.example/p.jpg', hasPicture: true }] });
    const stream = hls({ status: 'drm', manifest: { role: 'presentation', live: false, drmSystems: ['widevine'], encryption: 'cenc' } });
    expect(previewSources({ stream, frame: meta, top: meta, listed: list(1) })).toEqual([
      { kind: 'poster', url: 'https://site.example/p.jpg' },
    ]);
  });

  it('uses a VideoObject picture when the page has one, or the one named like the <video> itself', () => {
    const objects = [
      { name: 'Trailer', thumbnailUrl: 'https://site.example/trailer.jpg' },
      { name: 'The  Movie', thumbnailUrl: 'https://site.example/movie.jpg' },
    ];
    const pictures = (videoTitle: string | undefined) => {
      const meta = frame({ videos: [videoTitle === undefined ? {} : { title: videoTitle }], videoObjects: objects });
      return previewSources({ stream: hls({ status: 'pending' }), frame: meta, top: meta, listed: list(2) });
    };
    expect(pictures('the movie')).toEqual([{ kind: 'page-picture', url: 'https://site.example/movie.jpg' }]);
    expect(pictures('Something else')).toEqual([]);
    expect(pictures(undefined)).toEqual([]);
    const one = frame({ videoObjects: [{ thumbnailUrl: 'https://site.example/one.jpg' }] });
    expect(previewSources({ stream: hls({ status: 'pending' }), frame: one, top: one, listed: list(3) })).toEqual([
      { kind: 'page-picture', url: 'https://site.example/one.jpg' },
    ]);
  });

  it('gives several videos of a page with several VideoObjects no shared picture', () => {
    // Untitled <video>s: each stream's title is the first VideoObject's name, which must not pick its picture.
    const meta = frame({
      videos: [{ src: 'https://cdn.example/1.mp4' }, { src: 'https://cdn.example/2.mp4' }],
      videoObjects: [
        { name: 'One', thumbnailUrl: 'https://site.example/1.jpg' },
        { name: 'Two', thumbnailUrl: 'https://site.example/2.jpg' },
      ],
    });
    for (const url of ['https://cdn.example/1.mp4', 'https://cdn.example/2.mp4']) {
      const stream = file({ url, dedupeKey: url, status: 'pending' });
      expect(previewSources({ stream, frame: meta, top: meta, listed: list(2) })).toEqual([]);
    }
  });

  it('uses og:image only on a video page with one video', () => {
    const video = frame({ ogType: 'video.movie', ogImage: 'https://site.example/og.jpg' });
    const article = frame({ ogType: 'article', ogImage: 'https://site.example/cover.jpg' });
    const pictures = (meta: FrameMetadata, videos: number) =>
      previewSources({ stream: hls({ status: 'pending' }), frame: meta, top: meta, listed: list(videos) });
    expect(pictures(video, 1)).toEqual([{ kind: 'page-picture', url: 'https://site.example/og.jpg' }]);
    expect(pictures(video, 2)).toEqual([]);
    expect(pictures(article, 1)).toEqual([]);
  });

  it('prefers the embedded player’s document, then the top page', () => {
    const embed = frame({ isTopFrame: false, videos: [{}], ogType: 'video.other', ogImage: 'https://player.example/still.jpg' });
    const top = frame({ videoObjects: [{ thumbnailUrl: 'https://site.example/thumb.jpg' }] });
    const stream = hls({ status: 'pending', frameId: 4 });
    expect(previewSources({ stream, frame: embed, top, listed: list(1) })).toEqual([
      { kind: 'page-picture', url: 'https://player.example/still.jpg' },
    ]);
    expect(previewSources({ stream, frame: frame({ isTopFrame: false }), top, listed: list(1) })).toEqual([
      { kind: 'page-picture', url: 'https://site.example/thumb.jpg' },
    ]);
  });

  it('does not fetch the poster twice when the page declares it as its picture', () => {
    const meta = frame({
      videos: [{ poster: 'https://site.example/p.jpg' }],
      videoObjects: [{ thumbnailUrl: 'https://site.example/p.jpg' }],
    });
    expect(previewSources({ stream: hls({ status: 'pending' }), frame: meta, top: meta, listed: list(1) })).toEqual([
      { kind: 'poster', url: 'https://site.example/p.jpg' },
    ]);
  });

  it('gives nothing (the icon) when nothing is known', () => {
    expect(previewSources({ stream: hls({ status: 'error' }), frame: null, top: null, listed: list(1) })).toEqual([]);
  });
});
