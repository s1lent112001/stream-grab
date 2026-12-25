import { describe, expect, it, vi } from 'vitest';
import { summarizeManifest } from '@/core/detection/manifest-inspector';
import { mediaOfFiles } from '@/core/detection/video-files';
import { parseDownloadRequests, TaskService } from '@/core/download/task-service';
import { TaskStore } from '@/core/download/task-store';
import type { DetectedStream, TrackFile } from '@/core/models/detected-stream';
import type { DownloadRequest } from '@/core/models/download-task';
import { ManifestFetcher, type FetchFunction } from '@/core/network/manifest-fetcher';
import { DashAdapter } from '@/core/protocols/dash/dash-adapter';
import { HlsAdapter } from '@/core/protocols/hls/hls-adapter';
import { ProtocolRegistry } from '@/core/protocols/protocol-adapter';
import { englishOf } from '@/shared/i18n/i18n';
import type { Text } from '@/shared/i18n/text';
import { DEFAULT_SETTINGS, type Settings } from '@/shared/settings/settings';
import { FakeStorageArea } from '@tests/fakes/fake-storage';
import { makeTask } from '@tests/fakes/tasks';
import dashStatic from '@tests/fixtures/manifests/dash/static-separate-av.mpd?raw';
import hlsMaster from '@tests/fixtures/manifests/hls/master.m3u8?raw';
import hlsSampleAes from '@tests/fixtures/manifests/hls/media-sample-aes.m3u8?raw';
import hlsTs from '@tests/fixtures/manifests/hls/media-ts.m3u8?raw';

/** The refusals of a start with their messages rendered as English. */
const failures = (result: { failed: { streamId: string; message: Text }[] }) =>
  result.failed.map((failure) => ({ ...failure, message: englishOf(failure.message) }));

const MASTER = 'https://cdn.example.com/vod/movie/master.m3u8';
const MPD = 'https://dash.example.com/sintel/manifest.mpd';
const SITE: Record<string, string | { body: string; status: number }> = {
  [MASTER]: hlsMaster,
  'https://cdn.example.com/vod/movie/video/1080p/prog_index.m3u8': hlsTs,
  [MPD]: dashStatic,
  'https://expired.example.com/master.m3u8': { body: 'Forbidden', status: 403 },
};

const fetch: FetchFunction = (url) => {
  const entry = SITE[url];
  if (entry === undefined) return Promise.resolve(new Response('missing', { status: 404 }));
  return Promise.resolve(typeof entry === 'string' ? new Response(entry) : new Response(entry.body, { status: entry.status }));
};

function baseStream(id: string, url: string, overrides: Partial<DetectedStream> = {}): DetectedStream {
  return {
    id,
    tabId: 3,
    frameId: 0,
    protocol: url.endsWith('.mpd') ? 'dash' : 'hls',
    url,
    dedupeKey: url,
    evidence: ['extension'],
    status: 'ready',
    requestContext: { referer: 'https://site.example/watch' },
    firstSeen: 1,
    lastSeen: 1,
    title: 'Big Buck Bunny',
    pageUrl: 'https://site.example/watch',
    ...overrides,
  };
}

async function setup(options: { soundChecked?: (tabId: number, streamId: string) => Promise<string | undefined>; settings?: Partial<Settings>; existing?: ReturnType<typeof makeTask>[] } = {}) {
  const fetcher = new ManifestFetcher({ fetch });
  const protocols = new ProtocolRegistry().register(new HlsAdapter({ fetcher })).register(new DashAdapter({ fetcher }));
  const hlsManifest = await protocols.forProtocol('hls')?.parseManifest(MASTER);
  const dashManifest = await protocols.forProtocol('dash')?.parseManifest(MPD);
  if (!hlsManifest || !dashManifest) throw new Error('fixtures did not parse');

  const streams = new Map<string, DetectedStream>([
    ['hls', baseStream('hls', MASTER, { manifest: { role: 'master', live: false, drmSystems: [], encryption: 'none' }, media: summarizeManifest(hlsManifest) })],
    ['dash', baseStream('dash', MPD, { title: 'Sintel', media: summarizeManifest(dashManifest) })],
    ['pending', baseStream('pending', MASTER, { status: 'pending' })],
    ['drm', baseStream('drm', MASTER, { status: 'drm', statusMessage: 'Protected by Widevine DRM. DRM-protected streams are not supported.' })],
    ['live', baseStream('live', MASTER, { manifest: { role: 'media', live: true, drmSystems: [], encryption: 'none' } })],
    ['expired', baseStream('expired', 'https://expired.example.com/master.m3u8')],
  ]);
  const local = new FakeStorageArea('local');
  const session = new FakeStorageArea('session');
  const store = new TaskStore(local, session);
  if (options.existing) await store.add(options.existing.map((task) => ({ task, context: {} })));
  let counter = 0;
  const service = new TaskService({
    store,
    getStream: (tabId, streamId) => Promise.resolve(tabId === 3 ? streams.get(streamId) : undefined),
    ...(options.soundChecked ? { soundChecked: options.soundChecked } : {}),
    protocols,
    getSettings: () => Promise.resolve({ ...DEFAULT_SETTINGS, ...options.settings }),
    now: () => 1000,
    newId: () => `task-${++counter}`,
  });
  return { service, store, streams, session };
}

const request = (streamId: string, overrides: Partial<DownloadRequest> = {}): DownloadRequest => ({
  tabId: 3,
  streamId,
  variantId: 'video-0',
  audioTrackIds: [],
  fileName: '',
  ...overrides,
});

describe('TaskService.start', () => {
  it('queues a task for a valid HLS choice, with a generated name and the request context kept in session', async () => {
    const { service, store } = await setup({ settings: { outputFormat: 'mkv' } });
    const result = await service.start([request('hls', { variantId: 'video-1', audioTrackIds: ['audio-1'] })]);
    expect(result).toEqual({ created: [{ taskId: 'task-1', streamId: 'hls', baseName: 'Big_Buck_Bunny_720p' }], failed: [] });
    expect(await store.list()).toEqual([
      {
        id: 'task-1',
        createdAt: 1000,
        updatedAt: 1000,
        status: 'queued',
        source: { protocol: 'hls', manifestUrl: MASTER, title: 'Big Buck Bunny', pageUrl: 'https://site.example/watch', tabId: 3, streamId: 'hls' },
        selection: {
          variantId: 'video-1',
          variantLabel: '720p',
          width: 1280,
          height: 720,
          bandwidth: 3200000,
          audioTrackIds: ['audio-1'],
          audioTrackNames: ['Français, stéréo'],
          durationSec: 34.5,
        },
        output: { baseName: 'Big_Buck_Bunny_720p', format: 'mkv' },
      },
    ]);
    expect(await store.getContext('task-1')).toEqual({ referer: 'https://site.example/watch' });
  });

  it('queues DASH choices the same way', async () => {
    const { service } = await setup();
    const result = await service.start([request('dash', { variantId: 'video-0', audioTrackIds: ['audio-0'] })]);
    expect(result.created).toEqual([{ taskId: 'task-1', streamId: 'dash', baseName: 'Sintel_1080p' }]);
  });

  it('sanitises custom names and keeps names unique among active tasks and within a batch', async () => {
    const { service } = await setup({
      existing: [makeTask('old', { output: { baseName: 'My_Movie', format: 'auto' } }), makeTask('done', { status: 'completed', output: { baseName: 'Done', format: 'auto' } })],
    });
    // Different qualities/audio of the same video, so none is a duplicate download.
    const result = await service.start([
      request('hls', { variantId: 'video-0', fileName: 'My:Movie?' }),
      request('hls', { variantId: 'video-1', fileName: 'my movie' }),
      request('hls', { variantId: 'video-2', fileName: 'Done' }),
      request('hls', { variantId: 'video-0', audioTrackIds: ['audio-0'], fileName: 'My_Movie' }),
    ]);
    expect(result.failed).toEqual([]);
    expect(result.created.map((entry) => entry.baseName)).toEqual(['My Movie', 'my movie_2', 'Done', 'My_Movie_2']);
  });

  it('takes the ending of a video off a typed name, which the file gets from its container (1.6.2)', async () => {
    const { service } = await setup();
    const result = await service.start([
      request('hls', { variantId: 'video-0', fileName: 'clip.mp4' }),
      request('hls', { variantId: 'video-1', fileName: 'Part.2.mkv' }),
      // Only an ending: as if nothing was typed.
      request('hls', { variantId: 'video-2', fileName: '.webm' }),
    ]);
    const unnamed = await (await setup()).service.start([request('hls', { variantId: 'video-2' })]);
    expect(result.created.map((entry) => entry.baseName)).toEqual(['clip', 'Part.2', unnamed.created[0]?.baseName]);
  });

  it('prevents duplicate downloads of the same video, quality and audio', async () => {
    const { service } = await setup();
    const first = await service.start([request('hls', { audioTrackIds: ['audio-0'] })]);
    expect(first.created).toHaveLength(1);
    // Same choice again, with the audio tracks in another order and a fresh token on the manifest URL.
    const again = await service.start([
      request('hls', { audioTrackIds: ['audio-0'] }),
      request('hls', { audioTrackIds: [] }),
      request('hls', { audioTrackIds: [] }),
    ]);
    expect(again.created).toHaveLength(1);
    expect(failures(again)).toEqual([
      { streamId: 'hls', message: 'This video is already in the queue with the same quality and audio.' },
      { streamId: 'hls', message: 'This video is already in the queue with the same quality and audio.' },
    ]);
  });

  it('allows downloading again once the earlier download finished or failed', async () => {
    const { service } = await setup({
      existing: [
        makeTask('earlier', {
          status: 'failed',
          source: { protocol: 'hls', manifestUrl: `${MASTER}?token=old`, title: 'Big Buck Bunny', tabId: 3, streamId: 'hls' },
        }),
      ],
    });
    expect((await service.start([request('hls')])).created).toHaveLength(1);
  });

  it('refuses SAMPLE-AES encrypted streams up front', async () => {
    const { service, streams } = await setup();
    const sampleAes = 'https://cdn.example.com/sample/index.m3u8';
    SITE[sampleAes] = hlsSampleAes;
    streams.set('sample', baseStream('sample', sampleAes, { media: { variants: [{ id: 'video-0', audioOnly: false, audioTrackIds: [] }], audioTracks: [] } }));
    const result = await service.start([request('sample')]);
    expect(failures(result)).toEqual([{ streamId: 'sample', message: 'SAMPLE-AES encrypted streams are not supported yet.' }]);
  });

  it('refuses streams of, for or from a blocked site (0.8.0)', async () => {
    const { service, streams, store } = await setup();
    const base = streams.get('hls');
    if (!base) throw new Error('fixture missing');
    streams.set('yt-page', { ...base, id: 'yt-page', pageUrl: 'https://www.youtube.com/watch?v=abc' });
    streams.set('yt-referer', { ...base, id: 'yt-referer', requestContext: { referer: 'https://m.youtube.com/' } });
    streams.set('yt-media', { ...base, id: 'yt-media', url: 'https://rr1---sn-abc.googlevideo.com/master.m3u8' });
    const result = await service.start([request('yt-page'), request('yt-referer'), request('yt-media')]);
    expect(result.created).toEqual([]);
    expect(failures(result).map((failure) => failure.message)).toEqual(Array(3).fill('StreamGrab does not support this site.'));
    expect(await store.list()).toEqual([]);
  });

  it('takes a file’s own length from its header over its <video> element’s (1.1.0)', async () => {
    const { service, streams, store } = await setup();
    streams.set('mp4', {
      ...baseStream('mp4', 'https://cdn.example.com/v/clip.mp4', { title: 'Trailer', durationHint: 95 }),
      protocol: 'progressive',
      progressive: { container: 'mp4', durationSec: 42 },
      media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [] }], audioTracks: [] },
    });
    await service.start([request('mp4', { variantId: 'file' })]);
    const [task] = await store.list();
    expect(task?.selection.durationSec).toBe(42);
  });

  it('queues a quality of a video made of several files: merged with its sound, or the one file as it is (1.6.0)', async () => {
    const { service, store, streams } = await setup();
    const file = (name: string, tracks: { video?: string; audio?: string }, height?: number) => ({
      key: `https://cdn.example.com/${name}`,
      frameId: 0,
      url: `https://cdn.example.com/${name}?sig=1`,
      info: { container: 'mp4' as const, bytes: 4_000_000, durationSec: 40, tracks, ...(height !== undefined ? { width: 720, height } : {}) },
      requestContext: { referer: `https://site.example/${name}` },
      requestedAt: 1,
      firstSeen: 1,
      lastSeen: 1,
    });
    const files = [file('high', { video: 'avc1' }, 1280), file('whole', { video: 'avc1', audio: 'mp4a' }, 640), file('sound', { audio: 'mp4a' })];
    const listed = (id: string, list: typeof files) =>
      baseStream(id, list[0]?.url ?? '', { protocol: 'progressive', progressive: { container: 'mp4' }, files: list, media: mediaOfFiles(list), title: 'Clip' });
    streams.set('several', listed('several', files));
    streams.set('silent', listed('silent', [file('mute', { video: 'avc1' }, 720)]));
    const variants = streams.get('several')?.media?.variants ?? [];
    expect(variants.map((variant) => variant.height)).toEqual([1280, 640]);
    const ask = (streamId: string, variantId = ''): DownloadRequest => ({ tabId: 3, streamId, variantId, audioTrackIds: [], fileName: '' });
    const result = await service.start([
      ask('several', variants[0]?.id),
      ask('several', variants[1]?.id),
      { ...ask('silent', streams.get('silent')?.media?.variants[0]?.id), withoutSound: true },
      ask('several', 'gone'),
    ]);
    expect(failures(result)).toMatchObject([{ streamId: 'several' }]);
    const tasks = await store.list();
    expect(tasks.find((task) => task.source.protocol === 'files')).toMatchObject({
      source: { manifestUrl: 'https://cdn.example.com/high?sig=1' },
      selection: { variantLabel: '720p', height: 1280, durationSec: 40 },
      files: { video: { url: 'https://cdn.example.com/high?sig=1' }, audio: { url: 'https://cdn.example.com/sound?sig=1' }, durationSec: 40 },
    });
    for (const name of ['whole', 'mute']) {
      const task = tasks.find((candidate) => candidate.source.manifestUrl.includes(`/${name}`));
      expect(task).toMatchObject({ source: { protocol: 'progressive' }, progressive: { container: 'mp4', fetch: 'browser', bytes: 4_000_000 } });
      expect(task).not.toHaveProperty('files');
    }
  });

  describe('while the sound of a picture file is being checked (1.6.2)', () => {
    const file = (name: string, tracks: { video?: string; audio?: string }, height?: number) => ({
      key: `https://cdn.example.com/${name}`,
      frameId: 0,
      url: `https://cdn.example.com/${name}`,
      info: { container: 'mp4' as const, bytes: 4_000_000, durationSec: 40, tracks, ...(height !== undefined ? { width: (height * 16) / 9, height } : {}) },
      requestContext: {},
      requestedAt: 1,
      firstSeen: 1,
      lastSeen: 1,
    });
    const [picture, whole, sound] = [file('picture', { video: 'avc1' }, 1080), file('whole', { video: 'avc1', audio: 'mp4a' }, 360), file('sound', { audio: 'mp4a' })];
    const row = (files: ReturnType<typeof file>[], pending: boolean, id = 'video'): DetectedStream =>
      baseStream(id, picture.url, { protocol: 'progressive', progressive: { container: 'mp4' }, files, media: mediaOfFiles(files, pending), title: 'Clip', ...(pending ? { soundPending: true as const } : {}) });
    const high = row([picture, whole], true).media?.variants.find(({ height }) => height === 1080)?.id ?? '';
    const page = async () => {
      const waiting: ((id?: string) => void)[] = [];
      const soundChecked = vi.fn((_tabId: number, _streamId: string) => new Promise<string | undefined>((done) => waiting.push(done)));
      const all = await setup({ soundChecked });
      all.streams.set('video', row([picture, whole], true));
      /** The check ends: the row is this one now. */
      const end = async (stream: DetectedStream | undefined) => {
        await vi.waitFor(() => { expect(waiting.length).toBeGreaterThan(0); });
        all.streams.delete('video');
        if (stream) all.streams.set(stream.id, stream);
        for (const done of waiting.splice(0)) done(stream?.id);
      };
      const tasks = async () => (await all.store.list()).map(({ source, files }) => [source.manifestUrl, files?.audio.url]);
      return { ...all, soundChecked, end, tasks };
    };
    const ask = (more: Partial<DownloadRequest> = {}) => request('video', { variantId: high, ...more });

    it('waits, and saves both files once the sound is found', async () => {
      const { service, end, tasks } = await page();
      const started = service.start([ask()]);
      await end(row([picture, whole, sound], false));
      expect(await started).toMatchObject({ created: [{ streamId: 'video' }], failed: [] });
      expect(await tasks()).toEqual([[picture.url, sound.url]]);
    });

    it('refuses when there is none, and saves the picture alone once the row has said so', async () => {
      const { service, end, tasks } = await page();
      const started = service.start([ask()]);
      await end(row([picture, whole], false));
      expect(failures(await started)).toEqual([{ streamId: 'video', message: expect.stringContaining('No sound was found') as string }]);
      expect(await tasks()).toEqual([]);
      // The popup had not heard of the end of the check yet, or the worker was started anew: no wait, and no silent file either.
      expect(failures(await service.start([ask()]))).toHaveLength(1);
      expect(await service.start([ask({ withoutSound: true })])).toMatchObject({ created: [{ streamId: 'video' }], failed: [] });
      expect(await tasks()).toEqual([[picture.url, undefined]]);
    });

    it('says that the video is still being inspected when no answer comes in time, or no longer listed when it left', async () => {
      const { service, end, tasks } = await page();
      const late = service.start([ask()]);
      await end(row([picture, whole], true));
      expect(failures(await late)).toEqual([{ streamId: 'video', message: 'This stream is still being inspected. Try again in a moment.' }]);
      const gone = service.start([ask()]);
      await end(undefined);
      expect(failures(await gone)).toEqual([{ streamId: 'video', message: expect.stringContaining('no longer') as string }]);
      expect(await tasks()).toEqual([]);
    });

    it('holds back no video that needs no wait', async () => {
      const { service, streams, end, tasks } = await page();
      streams.set('ready', row([whole], false, 'ready'));
      const queued = vi.fn();
      const started = service.start([ask(), request('ready', { variantId: 'file' })], queued);
      await vi.waitFor(() => { expect(queued).toHaveBeenCalledTimes(1); });
      expect(await tasks()).toEqual([[whole.url, undefined]]);
      await end(row([picture, whole, sound], false));
      expect((await started).created.map(({ streamId }) => streamId)).toEqual(['ready', 'video']);
      expect(queued).toHaveBeenCalledTimes(2);
    });

    it('follows a row that became part of another one, and answers for the one it was asked for', async () => {
      const { service, end, tasks } = await page();
      const started = service.start([ask()]);
      await end(row([picture, whole, sound], false, 'older'));
      expect(await started).toMatchObject({ created: [{ streamId: 'video' }], failed: [] });
      expect(await tasks()).toEqual([[picture.url, sound.url]]);
    });

    it('waits for no quality that has sound, and queues a video once when Download is pressed again meanwhile', async () => {
      const { service, soundChecked, end, tasks } = await page();
      expect(await service.start([request('video', { variantId: 'file' })])).toMatchObject({ failed: [] });
      expect(soundChecked).not.toHaveBeenCalled();
      const started = [service.start([ask()]), service.start([ask()])];
      await vi.waitFor(() => { expect(soundChecked).toHaveBeenCalledTimes(2); });
      await end(row([picture, whole, sound], false));
      const [first, second] = await Promise.all(started);
      expect([first?.created.length, second?.created.length, second?.failed.length]).toEqual([1, 0, 1]);
      expect(await tasks()).toEqual([[whole.url, undefined], [picture.url, sound.url]]);
    });
  });

  it('queues progressive files (0.3.0): the original file in its own container, fetched by Chrome first', async () => {
    const { service, streams, store, session } = await setup({ settings: { outputFormat: 'mkv' } });
    const file = (id: string, url: string, container: 'mp4' | 'webm', bytes?: number): DetectedStream => ({
      ...baseStream(id, url, { title: 'Trailer', durationHint: 95 }),
      protocol: 'progressive',
      progressive: { container, mimeType: `video/${container}`, ...(bytes !== undefined ? { bytes } : {}) },
      media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [] }], audioTracks: [] },
    });
    streams.set('mp4', file('mp4', 'https://cdn.example.com/v/clip.mp4?sig=1', 'mp4', 52_428_800));
    streams.set('webm', file('webm', 'https://cdn.example.com/v/loop.webm', 'webm'));

    const result = await service.start([request('mp4', { variantId: 'file' }), request('webm', { variantId: 'file', fileName: 'My loop' })]);
    expect(result.failed).toEqual([]);
    const [mp4, webm] = await store.list();
    expect(mp4).toMatchObject({
      status: 'queued',
      source: { protocol: 'progressive', manifestUrl: 'https://cdn.example.com/v/clip.mp4?sig=1', title: 'Trailer', tabId: 3, streamId: 'mp4' },
      selection: { variantId: 'file', variantLabel: 'Single quality', audioTrackIds: [], audioTrackNames: [], durationSec: 95 },
      // No quality in a file's name; the output format setting does not apply to a file saved as it is.
      output: { baseName: 'Trailer', format: 'mkv' },
      progressive: { container: 'mp4', fetch: 'browser', bytes: 52_428_800 },
    });
    expect(webm).toMatchObject({ output: { baseName: 'My loop' }, progressive: { container: 'webm', fetch: 'browser' } });
    expect(webm?.progressive?.bytes).toBeUndefined();
    // The page's Referer stays in session storage, as for streams.
    expect(session.data.get('taskContexts')).toMatchObject({ [mp4?.id ?? '']: { referer: 'https://site.example/watch' } });

    const again = await service.start([request('mp4', { variantId: 'file' })]);
    expect(failures(again)).toEqual([{ streamId: 'mp4', message: 'This video is already in the queue with the same quality and audio.' }]);
    const wrong = await service.start([request('webm', { variantId: 'video-0' })]);
    expect(failures(wrong)[0]?.message).toMatch(/no longer offered/);
  });

  it('refuses a file that is already in the queue under another of its links (1.6.2)', async () => {
    const { service, streams, store } = await setup();
    const file = (url: string, print?: string): DetectedStream => ({
      ...baseStream('v', url),
      protocol: 'progressive',
      progressive: { container: 'mp4', ...(print !== undefined ? { print } : {}) },
      media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [] }], audioTracks: [] },
    });
    streams.set('v', file('https://edge.example.com/t1/7.mp4', '9-a'));
    await service.start([request('v', { variantId: 'file' })]);
    expect((await store.list())[0]?.progressive).toMatchObject({ print: '9-a' });
    streams.set('v', file('https://site.example/play/7.mp4', '9-a'));
    expect(failures(await service.start([request('v', { variantId: 'file' })]))[0]?.message).toMatch(/already in the queue/);
    // Or as one of several qualities by now.
    const listed: TrackFile = { key: 'https://site.example/v/7.mp4', url: 'https://site.example/v/7.mp4', frameId: 0, requestContext: {}, requestedAt: 1, firstSeen: 1, lastSeen: 1, info: { container: 'mp4', bytes: 9, durationSec: 30, width: 1280, height: 720, tracks: { video: 'avc1', audio: 'mp4a' }, print: '9-a' } };
    const small: TrackFile = { ...listed, key: 'https://site.example/v/6.mp4', url: 'https://site.example/v/6.mp4', info: { ...listed.info, width: 640, height: 360, print: '6-a' } };
    const media = mediaOfFiles([small, listed]);
    streams.set('v', { ...file(listed.url, '9-a'), files: [small, listed], media });
    const better = media.variants.find(({ height }) => height === 720)!;
    expect(failures(await service.start([request('v', { variantId: better.id })]))[0]?.message).toMatch(/already in the queue/);
    for (const other of [file('https://site.example/play/8.mp4', '9-b'), file('https://site.example/play/9.mp4')]) {
      streams.set('v', other);
      expect((await service.start([request('v', { variantId: 'file' })])).created).toHaveLength(1);
    }
  });

  it('has the engine fetch a file whose server refuses Chrome, when the page context is known (1.6.0)', async () => {
    const { service, streams, store } = await setup();
    const file = (id: string, more: Partial<DetectedStream> = {}): DetectedStream => ({
      ...baseStream(id, `https://cdn.example.com/${id}.mp4`),
      protocol: 'progressive',
      progressive: { container: 'mp4', needsContext: true },
      media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [] }], audioTracks: [] },
      ...more,
    });
    streams.set('known', file('known'));
    streams.set('lost', file('lost', { requestContext: {} }));
    await service.start([request('known', { variantId: 'file' }), request('lost', { variantId: 'file' })]);
    expect((await store.list()).map((task) => task.progressive?.fetch)).toEqual(['extension', 'browser']);
  });

  it('refuses each invalid request with a reason, without failing the others', async () => {
    const { service, store } = await setup();
    const result = await service.start([
      request('hls'),
      request('gone'),
      request('pending'),
      request('drm'),
      request('live'),
      request('hls', { variantId: 'video-9' }),
      request('hls', { audioTrackIds: ['audio-9'] }),
      request('expired'),
    ]);
    expect(result.created.map((entry) => entry.streamId)).toEqual(['hls']);
    expect(failures(result)).toEqual([
      { streamId: 'gone', message: 'This video is no longer listed. Reload the page and play it again.' },
      { streamId: 'pending', message: 'This stream is still being inspected. Try again in a moment.' },
      { streamId: 'drm', message: 'Protected by Widevine DRM. DRM-protected streams are not supported.' },
      { streamId: 'live', message: 'Live streams cannot be downloaded yet.' },
      { streamId: 'hls', message: 'The selected quality is no longer offered. Reopen the list and choose again.' },
      { streamId: 'hls', message: 'The selected audio track is no longer offered for this quality.' },
      { streamId: 'expired', message: failures(result).at(-1)?.message ?? '' },
    ]);
    expect(failures(result).at(-1)?.message).toMatch(/^Access denied \(HTTP 403\)/);
    expect(await store.list()).toHaveLength(1);
  });

  it('finds the chosen quality by resolution when variant positions changed since the list was shown', async () => {
    const { service, streams } = await setup();
    const stream = streams.get('hls');
    if (!stream?.media) throw new Error('fixture');
    // The popup listed 720p as "video-0" (an older version of the manifest).
    stream.media.variants = [{ id: 'video-0', height: 720, bandwidth: 3200000, audioOnly: false, audioTrackIds: [] }];
    const result = await service.start([request('hls', { variantId: 'video-0' })]);
    expect(result.created[0]?.baseName).toBe('Big_Buck_Bunny_720p');
  });
});

describe('TaskService.remove', () => {
  it('removes queued and finished tasks but not running ones', async () => {
    const { service, store } = await setup({
      existing: [makeTask('q'), makeTask('running', { status: 'downloading' }), makeTask('done', { status: 'completed' })],
    });
    await expect(service.remove(['q', 'running', 'done', 'missing'])).resolves.toEqual(['q', 'done']);
    expect((await store.list()).map((task) => task.id)).toEqual(['running']);
  });
});

describe('parseDownloadRequests', () => {
  it('keeps well-formed requests only', () => {
    expect(
      parseDownloadRequests({
        requests: [
          request('hls', { audioTrackIds: ['audio-0'], fileName: 'x' }),
          { ...request('hls'), tabId: -1 },
          { ...request('hls'), variantId: '' },
          { ...request('hls'), audioTrackIds: [1] },
          { ...request('hls'), fileName: 'x'.repeat(600) },
          'nope',
        ],
      }),
    ).toEqual([request('hls', { audioTrackIds: ['audio-0'], fileName: 'x' })]);
    expect(parseDownloadRequests(null)).toEqual([]);
  });
});

describe('a typed name of a recording (1.6.2)', () => {
  it('loses the ending of a video', async () => {
    const { service } = await setup();
    const recording = { tabId: 3, frameId: 0, videoIndex: 0, title: 'Talk', pageUrl: 'https://site.example/talk' };
    expect((await service.record({ ...recording, fileName: 'talk.mp4' })).baseName).toBe('talk');
    expect((await service.record({ ...recording, tabId: 4, title: 'Other talk', fileName: '.mp4' })).baseName).toBe('Other_talk');
  });
});

describe('TaskService.record (1.3.0)', () => {
  const recording = { tabId: 3, frameId: 2, videoIndex: 1, pageUrl: 'https://site.example/watch', title: 'Big Buck Bunny' };

  it('queues a recording of the chosen video with its choices', async () => {
    const { service, store } = await setup({ existing: [makeTask('old', { output: { baseName: 'Big_Buck_Bunny', format: 'auto' } })] });
    const created = await service.record({ ...recording, startSec: 30, endSec: 10, rate: 4 });
    expect(created).toEqual({ taskId: 'task-1', baseName: 'Big_Buck_Bunny_2' });
    const task = (await store.list()).find((item) => item.id === 'task-1');
    expect(task).toMatchObject({
      status: 'queued',
      // Its own stream id (1.3.1): its picture is never another recording's.
      source: { protocol: 'player', manifestUrl: recording.pageUrl, pageUrl: recording.pageUrl, tabId: 3, title: 'Big Buck Bunny', streamId: 'player:task-1' },
      selection: { variantId: 'recording', variantLabel: 'Recording' },
      recording: { frameId: 2, videoIndex: 1, startSec: 30, rate: 4 },
    });
    const live = await service.record({ ...recording, tabId: 4, live: true, rate: 2 });
    expect((await store.list()).find((item) => item.id === live.taskId)).toMatchObject({ selection: { variantLabel: 'Live recording' }, recording: { live: true } });
    expect((await store.list()).find((item) => item.id === live.taskId)?.recording?.rate).toBeUndefined();
    expect((await store.list()).find((item) => item.id === live.taskId)?.source.streamId).toBe(`player:${live.taskId}`);
  });

  it('refuses a second recording of the same tab, pages that are not on the web, and blocked sites', async () => {
    const { service } = await setup();
    await service.record(recording);
    await expect(service.record(recording)).rejects.toThrow(/already being recorded/);
    await expect(service.record({ ...recording, tabId: 5, pageUrl: 'chrome://newtab' })).rejects.toThrow(/web pages/);
    await expect(service.record({ ...recording, tabId: 6, pageUrl: 'https://www.youtube.com/watch?v=1' })).rejects.toThrow();
  });

  it('records one video of a tab when two requests come at once (1.4.0)', async () => {
    const { service, store } = await setup();
    const results = await Promise.allSettled([service.record(recording), service.record(recording)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({ message: 'A video of this tab is already being recorded.' });
    expect((await store.list()).filter((task) => task.recording)).toHaveLength(1);
  });
});