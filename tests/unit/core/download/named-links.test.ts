import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { mediaOfFiles } from '@/core/detection/video-files';
import { inspectScriptFile } from '@/core/detection/file-inspector';
import { Aes128KeyCache } from '@/core/download/aes';
import { DownloadCoordinator, type CoordinatorDeps } from '@/core/download/download-coordinator';
import { DownloadManager, type DownloadManagerDeps } from '@/core/download/download-manager';
import { IndexedDbSegmentStorage, type SegmentStorage } from '@/core/download/download-storage';
import { parseEngineTaskSpec } from '@/core/download/engine-messages';
import { SyncPartialFiles } from '@/core/download/partial-files';
import { classifyFailure } from '@/core/download/retry-policy';
import { SegmentFetcher } from '@/core/download/segment-fetcher';
import { TaskService } from '@/core/download/task-service';
import { TaskStore } from '@/core/download/task-store';
import type { DetectedStream, FileTracks, TrackFile } from '@/core/models/detected-stream';
import type { EngineReport, EngineTaskSpec, EngineWork, SaveRequest, TaskSource } from '@/core/models/download-task';
import type { FetchFunction } from '@/core/network/manifest-fetcher';
import { isRedirect, linkRequest, parseNamedLink, type NamedLink } from '@/core/network/named-link';
import { ProtocolRegistry } from '@/core/protocols/protocol-adapter';
import { englishOf } from '@/shared/i18n/i18n';
import { DEFAULT_SETTINGS } from '@/shared/settings/settings';
import { FakeFiles } from '@tests/fakes/fake-files';
import { FakeStorageArea } from '@tests/fakes/fake-storage';
import { bodyFor, FakeMediaSite } from '@tests/fakes/media-site';
import { MemoryOutputFiles } from '@tests/fakes/output-files';
import { syntheticFiles } from '@tests/fixtures/media/synthetic-files';

/**
 * A link only the page's data names (1.6.1): no cookies to another site and no redirect followed, on a
 * check, a download, Resume and Retry, and never handed to Chrome's own download.
 */

const CDN = 'https://v1.cdn.example.net/';
const OTHER = 'https://bank.example.org/account';

/** A server that notes how it was asked; `moved`: links that send on to `OTHER`. A browser would follow a redirect unless told not to. */
function server() {
  const site = new FakeMediaSite();
  const moved = new Set<string>();
  const asked: { url: string; credentials: string | undefined; redirect: string | undefined }[] = [];
  const fetch: FetchFunction = (url, init) => {
    asked.push({ url, credentials: init.credentials, redirect: init.redirect });
    if (!moved.has(url)) return site.fetch(url, init);
    if (init.redirect !== 'manual') {
      asked.push({ url: OTHER, credentials: init.credentials, redirect: init.redirect });
      return Promise.resolve(new Response('{}'));
    }
    return Promise.resolve(Object.defineProperties(new Response(null), { type: { value: 'opaqueredirect' }, status: { value: 0 }, ok: { value: false } }));
  };
  const howAsked = () => [...new Set(asked.map(({ url, credentials, redirect }) => `${new URL(url).pathname} ${String(credentials)} ${String(redirect)}`))].sort();
  return { site, moved, asked, fetch, howAsked };
}

function engine(web: ReturnType<typeof server>, storage: SegmentStorage, overrides: Partial<DownloadManagerDeps> = {}) {
  const reports: EngineReport[] = [];
  const saves: SaveRequest[] = [];
  const state: { fresh: TaskSource | null } = { fresh: null };
  const manager = new DownloadManager({
    protocols: () => new ProtocolRegistry(),
    fetchFor: () => web.fetch,
    freshSource: () => Promise.resolve(state.fresh),
    releaseContexts: () => Promise.resolve(),
    report: (report) => reports.push(report),
    saveFile: (request) => Promise.resolve(saves.push(request) > 0),
    createUrl: () => 'blob:chrome-extension://test/1',
    revokeUrl: () => undefined,
    retryPolicy: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, maxRetryAfterMs: 2 },
    reportIntervalMs: 0,
    chunkSize: 1000,
    storage,
    ...overrides,
  });
  const outcome = () => {
    const found = reports.findLast((report) => report.outcome)?.outcome;
    return found && 'message' in found ? `${found.status}: ${englishOf(found.message)}` : found?.status;
  };
  return { manager, saves, state, outcome };
}
const memory = () => new IndexedDbSegmentStorage(new IDBFactory());

describe('how a link only the page names is asked for', () => {
  it('has one rule: cookies for the page’s own site only, no redirect followed', () => {
    expect(linkRequest(undefined)).toEqual({ credentials: 'include', redirect: 'follow' });
    expect(linkRequest('omit')).toEqual({ credentials: 'omit', redirect: 'manual' });
    expect(linkRequest('include')).toEqual({ credentials: 'include', redirect: 'manual' });
    // A damaged record is the stricter one, never an ordinary link.
    expect([undefined, 'include', 'omit', 'x', null, true].map(parseNamedLink)).toEqual([undefined, 'include', 'omit', 'omit', 'omit', 'omit']);
    expect([{ type: 'opaqueredirect' as const, status: 0 }, { type: 'basic' as const, status: 302 }, { type: 'basic' as const, status: 206 }].map(isRedirect)).toEqual([true, true, false]);
  });

  it('holds for the check, also of the further parts of a long header', async () => {
    const files = await syntheticFiles();
    const web = server();
    // The index comes last: it is read with requests of its own.
    const long = new Uint8Array(files.mp4.length + 200_000);
    long.set(files.mp4);
    web.site.serve(`${CDN}a`, files.mp4FastStart, 'video/mp4').serve(`${CDN}long`, files.mp4, 'video/mp4');
    for (const named of ['omit', 'include'] as const) {
      web.asked.length = 0;
      expect(await inspectScriptFile({ fetch: web.fetch }, `${CDN}a`, {}, undefined, named)).toMatchObject({ kind: 'progressive' });
      await inspectScriptFile({ fetch: web.fetch }, `${CDN}long`, {}, undefined, named);
      expect(web.howAsked()).toEqual([`/a ${named} manual`, `/long ${named} manual`]);
    }
    web.moved.add(`${CDN}a`);
    web.asked.length = 0;
    // Also when it is asked again with the page's context.
    const context = { referer: 'https://www.example.com/' };
    const deps = { fetch: web.fetch, acquireContext: () => Promise.resolve(() => Promise.resolve()) };
    expect(await inspectScriptFile(deps, `${CDN}a`, context, undefined, 'omit')).toMatchObject({ kind: 'failed' });
    expect(web.asked.map(({ url }) => url)).toEqual([`${CDN}a`]);
    // The player's own link is asked for as ever.
    web.asked.length = 0;
    await inspectScriptFile(deps, `${CDN}a`, {});
    expect(web.asked[0]).toMatchObject({ credentials: 'include', redirect: 'follow' });
  });

  it('holds for a part of a download, where a redirect is an expired link', async () => {
    const web = server();
    web.moved.add(`${CDN}a`);
    const fetcher = new SegmentFetcher({ fetch: web.fetch, keys: new Aes128KeyCache(() => Promise.reject(new Error('none'))) });
    const error = await fetcher.download({ url: `${CDN}a`, named: 'omit' }, () => Promise.resolve(), new AbortController().signal).catch((reason: unknown) => reason);
    expect(classifyFailure(error)).toBe('expired');
    expect(web.asked).toEqual([{ url: `${CDN}a`, credentials: 'omit', redirect: 'manual' }]);
  });
});

const source = (name: string, named?: NamedLink) => ({ key: `${CDN}${name}`, url: `${CDN}${name}`, container: 'mp4' as const, ...(named ? { named } : {}) });
const twoFiles = (video: string, audio: string, named: NamedLink = 'omit'): EngineTaskSpec => ({
  taskId: 't1', protocol: 'files', manifestUrl: `${CDN}${video}`, context: {}, variant: { id: 'f1' }, audioTrackIds: [], concurrency: 2,
  files: { video: source(video, named), audio: source(audio), durationSec: 8 },
});

describe('the engine', () => {
  it('asks for each file by its own rule, on a first run, when it goes on, and with newer links', async () => {
    const web = server();
    for (const name of ['v', 'v2', 'a']) web.site.serve(`${CDN}${name}`, bodyFor(`${CDN}v`, 3500));
    const storage = memory();
    const first = engine(web, storage);
    // The third part fails: what was stored stays for Retry.
    web.site.failNext(`${CDN}v`, { status: 206 }, { status: 400 });
    first.manager.sync([twoFiles('v', 'a')]);
    await first.manager.idle();
    expect(first.outcome()).toMatch(/^failed/);
    expect(web.howAsked()).toEqual(['/a include follow', '/v omit manual']);

    web.asked.length = 0;
    const second = engine(web, storage);
    second.manager.sync([twoFiles('v', 'a')]);
    await second.manager.idle();
    expect(second.outcome()).toBe('downloaded');
    expect(web.howAsked().filter((line) => line.startsWith('/v'))).toEqual(['/v omit manual']);

    // Expired, or sent on to another address: the page's newer link, by its own rule.
    web.moved.add(`${CDN}v`);
    web.asked.length = 0;
    const third = engine(web, memory());
    third.state.fresh = { manifestUrl: `${CDN}v2`, context: {}, files: { video: source('v2', 'include'), audio: source('a'), durationSec: 8 } };
    third.manager.sync([twoFiles('v', 'a')]);
    await third.manager.idle();
    expect(third.outcome()).toBe('downloaded');
    expect(web.howAsked()).toEqual(['/a include follow', '/v omit manual', '/v2 include manual']);
    const fourth = engine(web, memory());
    fourth.manager.sync([twoFiles('v', 'a')]);
    await fourth.manager.idle();
    expect(fourth.outcome()).toMatch(/^failed: .*expired/i);
    expect(web.asked.some(({ url }) => url === OTHER)).toBe(false);
  });

  it('does not make Cancel wait while a newer link is looked for', async () => {
    const web = server();
    web.moved.add(`${CDN}whole`);
    let asked = 0;
    const found = engine(web, memory(), {
      partialFiles: new SyncPartialFiles(new MemoryOutputFiles()),
      freshSource: () => {
        asked += 1;
        return new Promise<TaskSource | null>(() => undefined);
      },
    });
    found.manager.sync([{ taskId: 't1', protocol: 'progressive', manifestUrl: `${CDN}whole`, context: {}, variant: { id: 'file' }, audioTrackIds: [], concurrency: 1, file: { container: 'mp4', named: 'omit' } }]);
    await vi.waitFor(() => { expect(asked).toBe(1); });
    await found.manager.cancel(['t1']);
    await found.manager.idle();
    expect(found.outcome()).toBe('cancelled');
  }, 5000);

  it('asks the same way for a file saved as it is, also when a later run goes on with it', async () => {
    const web = server();
    const body = bodyFor(`${CDN}whole`, 300_000);
    web.site.serve(`${CDN}whole`, body, 'video/mp4', { etag: '"1"' }).cutNext(`${CDN}whole`, 100_000, 50_000);
    const disk = new MemoryOutputFiles();
    const one = (named?: NamedLink): EngineTaskSpec => ({ taskId: 't1', protocol: 'progressive', manifestUrl: `${CDN}whole`, context: {}, variant: { id: 'file' }, audioTrackIds: [], concurrency: 1, file: { container: 'mp4', ...(named ? { named } : {}) } });
    const options = { partialFiles: new SyncPartialFiles(disk), partSize: 10_000 };
    const first = engine(web, memory(), options);
    first.manager.sync([one('omit')]);
    await first.manager.idle();
    expect(first.outcome()).toMatch(/^failed/);
    const second = engine(web, memory(), options);
    second.manager.sync([one('omit')]);
    await vi.waitFor(() => { expect(second.saves).toMatchObject([{ size: 300_000 }]); });
    expect(web.site.requests.at(-1)?.range).toMatch(/^bytes=[1-9]/);
    expect(web.howAsked()).toEqual(['/whole omit manual']);
    await second.manager.cancel(['t1']);

    web.moved.add(`${CDN}whole`);
    web.site.serve(`${CDN}new`, body, 'video/mp4');
    web.asked.length = 0;
    const third = engine(web, memory());
    third.state.fresh = { manifestUrl: `${CDN}new`, context: {}, named: 'include' };
    third.manager.sync([one('omit')]);
    await vi.waitFor(() => { expect(third.saves).toHaveLength(1); });
    expect(web.howAsked()).toEqual(['/new include manual', '/whole omit manual']);
    await third.manager.cancel(['t1']);
  });
});

const PAGE = 'https://www.example.com/watch';
function trackFile(name: string, tracks: FileTracks, named?: NamedLink, sig = '1'): TrackFile {
  const url = `${CDN}${name}?sig=${sig}`;
  return { key: `${CDN}${name}`, url, frameId: 0, group: 'g', ...(named ? { named } : {}), info: { container: 'mp4', bytes: 4_000_000, durationSec: 40, tracks, print: `print ${name}`, ...(tracks.video ? { width: 1280, height: name.includes('hd') ? 720 : 360 } : {}) }, requestContext: { referer: PAGE }, requestedAt: 1, firstSeen: 1, lastSeen: 1 };
}
const listed = (id: string, files: TrackFile[]): DetectedStream => ({
  id, tabId: 3, frameId: 0, protocol: 'progressive', url: files[0]!.url, dedupeKey: files[0]!.key, evidence: ['script'], status: 'ready', progressive: files[0]!.info, files, media: mediaOfFiles(files),
  requestContext: { referer: PAGE }, firstSeen: 1, lastSeen: 1, title: id, pageUrl: PAGE,
});

/** The queue as the service worker has it, over stored tasks that may come from an earlier worker. */
function queue(streams: DetectedStream[], local = new FakeStorageArea('local'), session = new FakeStorageArea('session'), more: Partial<CoordinatorDeps> = {}) {
  const store = new TaskStore(local, session);
  const files = new FakeFiles();
  const synced: EngineTaskSpec[] = [];
  const getStream = (_tabId: number, streamId: string) => Promise.resolve(streams.find((stream) => stream.id === streamId));
  const getSettings = () => Promise.resolve(DEFAULT_SETTINGS);
  const coordinator = new DownloadCoordinator({
    store,
    storage: { deleteTask: () => Promise.resolve(), summary: () => Promise.resolve(undefined), taskIds: () => Promise.resolve([]) } as unknown as SegmentStorage,
    engine: {
      exists: () => Promise.resolve(true), ensure: () => Promise.resolve(), close: () => Promise.resolve(), cancel: () => Promise.resolve(), reacquireContexts: () => Promise.resolve(), stopRecording: () => Promise.resolve([]),
      sync: (work: EngineWork) => {
        // As the engine gets it: through a message, and its checks.
        synced.splice(0, Infinity, ...work.downloads.map((spec) => parseEngineTaskSpec(JSON.parse(JSON.stringify(spec)))!));
        return Promise.resolve(work.downloads.map(({ taskId }) => taskId));
      },
    },
    files,
    acquireContext: () => Promise.resolve(() => Promise.resolve()),
    getSettings,
    getStream,
    findStreams: () => Promise.resolve(streams),
    schedule: () => undefined,
    delay: () => Promise.resolve(),
    ...more,
  });
  const service = new TaskService({ store, getStream, protocols: new ProtocolRegistry(), getSettings });
  const start = async (streamId: string, height: number) => {
    const variantId = streams.find((stream) => stream.id === streamId)?.media?.variants.find((variant) => variant.height === height)?.id ?? '';
    const result = await service.start([{ tabId: 3, streamId, variantId, audioTrackIds: [], fileName: '' }]);
    expect(result.failed).toEqual([]);
    return result.created[0]!.taskId;
  };
  const saved = () => [...files.entries.values()].map(({ url }) => url);
  return { store, coordinator, synced, saved, start, local, session };
}
const BOTH: FileTracks = { video: 'avc1', audio: 'mp4a' };

describe('the saved task', () => {
  it('keeps the rule of each link through a restart, and never leaves such a file to Chrome’s own download', async () => {
    const streams = [
      listed('whole', [trackFile('sd', BOTH), trackFile('hd', BOTH, 'omit')]),
      listed('pair', [trackFile('sd-picture', { video: 'avc1' }), trackFile('sound', { audio: 'mp4a' }), trackFile('hd-picture', { video: 'avc1' }, 'include')]),
    ];
    const first = queue(streams);
    await first.start('whole', 720);
    await first.start('pair', 720);
    await first.coordinator.pump();
    const check = ({ synced, saved }: typeof first) => {
      expect(saved()).toEqual([]);
      expect(synced.find(({ protocol }) => protocol === 'progressive')).toMatchObject({ manifestUrl: `${CDN}hd?sig=1`, file: { container: 'mp4', named: 'omit' } });
      expect(synced.find(({ protocol }) => protocol === 'files')?.files).toMatchObject({ video: { url: `${CDN}hd-picture?sig=1`, named: 'include' }, audio: { url: `${CDN}sound?sig=1` } });
      expect(synced.find(({ protocol }) => protocol === 'files')?.files?.audio).not.toHaveProperty('named');
    };
    check(first);

    // The browser started again: no context, no list.
    const second = queue([], first.local, new FakeStorageArea('session'));
    await second.coordinator.onStartup();
    check(second);
    // Failed and tried again.
    const ids = (await second.store.list()).map(({ id }) => id);
    for (const id of ids) await second.store.update(id, (task) => ({ ...task, status: 'failed' }));
    second.synced.length = 0;
    await second.coordinator.retry(ids);
    check(second);

    // A damaged record: still no ordinary link.
    const tasks = structuredClone(first.local.data.get('tasks')) as { tasks?: unknown };
    const text = JSON.stringify(tasks).replaceAll('"extension"', '"browser"').replaceAll('"omit"', '7').replaceAll('"include"', '7');
    first.local.data.set('tasks', JSON.parse(text));
    const third = queue([], first.local, new FakeStorageArea('session'));
    await third.coordinator.onStartup();
    expect(third.saved()).toEqual([]);
    expect(third.synced.map(({ file, files }) => file?.named ?? files?.video.named)).toEqual(['omit', 'omit']);
  });

  it('takes the page’s newer link with its rule, reads the page again when the list has no newer one', async () => {
    const row = listed('pair', [trackFile('sd-picture', { video: 'avc1' }), trackFile('sound', { audio: 'mp4a' }), trackFile('hd-picture', { video: 'avc1' }, 'omit')]);
    const readPageAgain = vi.fn(() => {
      Object.assign(row.files![2]!, { url: `${CDN}hd-picture?sig=2` });
      return Promise.resolve();
    });
    const { coordinator, start, store } = queue([row], undefined, undefined, { readPageAgain });
    const id = await start('pair', 720);
    expect(await coordinator.freshSource(id)).toMatchObject({ manifestUrl: `${CDN}hd-picture?sig=2`, files: { video: { url: `${CDN}hd-picture?sig=2`, named: 'omit' } } });
    expect(readPageAgain).toHaveBeenCalledTimes(1);
    expect((await store.list())[0]?.files?.video).toMatchObject({ url: `${CDN}hd-picture?sig=2`, named: 'omit' });
    // The player loads it itself: an ordinary link from then on, and nothing to read.
    delete row.files![2]!.named;
    row.files![2]!.url = `${CDN}hd-picture?sig=3`;
    const fresh = await coordinator.freshSource(id);
    expect(fresh?.files?.video.url).toBe(`${CDN}hd-picture?sig=3`);
    expect(fresh?.files?.video).not.toHaveProperty('named');
    expect(readPageAgain).toHaveBeenCalledTimes(1);
  });

  it('hands a file over to the engine when only the page names it now', async () => {
    const row = listed('whole', [trackFile('sd', BOTH), trackFile('hd', BOTH)]);
    const { coordinator, start, saved, synced } = queue([row]);
    await start('whole', 720);
    // The page was loaded again before the download started: its player loads another quality.
    Object.assign(row.files![1]!, { named: 'omit', url: `${CDN}hd?sig=2` });
    await coordinator.pump();
    await vi.waitFor(() => { expect(synced).toMatchObject([{ manifestUrl: `${CDN}hd?sig=2`, file: { named: 'omit' } }]); });
    expect(saved()).toEqual([]);
    // One the player loaded is left to Chrome, as before.
    const other = queue([listed('whole', [trackFile('sd', BOTH), trackFile('hd', BOTH)])]);
    await other.start('whole', 720);
    await other.coordinator.pump();
    expect(other.saved()).toEqual([`${CDN}hd?sig=1`]);
  });
});
