import { beforeAll, describe, expect, it } from 'vitest';
import { DetectionManager } from '@/core/detection/detection-manager';
import { SessionDetectionStore } from '@/core/detection/detection-store';
import { inspectProgressiveFile, inspectScriptFile } from '@/core/detection/file-inspector';
import { classifyResponse } from '@/core/detection/manifest-detector';
import { inspectStream } from '@/core/detection/stream-inspector';
import type { RequestContext } from '@/core/models/detected-stream';
import { ManifestFetcher, type FetchFunction } from '@/core/network/manifest-fetcher';
import { DashAdapter } from '@/core/protocols/dash/dash-adapter';
import { HlsAdapter } from '@/core/protocols/hls/hls-adapter';
import { ProtocolRegistry } from '@/core/protocols/protocol-adapter';
import { FakeStorageArea } from '@tests/fakes/fake-storage';
import { syntheticFiles, type SyntheticFiles } from '@tests/fixtures/media/synthetic-files';
import {
  createScriptFilesRouter,
  SCRIPT_CAPTIONS_PATH,
  SCRIPT_COOKIE,
  SCRIPT_DASH_FILE_PATH,
  SCRIPT_DASH_PATH,
  SCRIPT_EFFECT_PATH,
  SCRIPT_HLS_FILE_PATH,
  SCRIPT_HLS_PATH,
  SCRIPT_PAGE_PATH,
  SCRIPT_PICTURE_PATH,
  SCRIPT_PROTECTED_PATH,
  SCRIPT_QUALITY_PATHS,
  SCRIPT_QUALITY_SOUND_PATH,
  SCRIPT_SIGNED_PATHS,
  SCRIPT_SOUND_PATH,
  SCRIPT_WORKER_PATH,
  scriptIdQuery,
  scriptSegmentPath,
} from '@tests/fixtures/script-files-routes';

/**
 * Files loaded by script end to end without Chrome (1.6.0): the fixture site's /files/script pages
 * through the real classifier, inspectors, protocol adapters and detection manager. The same pages
 * run in real Chrome in tests/e2e/extension.e2e.ts.
 */
const ORIGIN = 'http://localhost:5180';
const PAGE = `${ORIGIN}${SCRIPT_PAGE_PATH}`;

let files: SyntheticFiles;
beforeAll(async () => {
  files = await syntheticFiles();
}, 60_000);

function createPipeline() {
  const route = createScriptFilesRouter(files);
  const requests: string[] = [];
  let referer: string | undefined;
  const network = {
    // The browser adds the site's cookies; the Referer only while the header rule is installed.
    fetch: ((input, init) => {
      const url = new URL(input);
      requests.push(url.pathname);
      const range = new Headers(init.headers).get('range') ?? undefined;
      const answer = route(url.pathname, { referer, cookie: SCRIPT_COOKIE, range, search: url.search }) ?? { status: 404, contentType: 'text/plain', body: '' };
      const response = new Response(answer.body, { status: answer.status, headers: { 'content-type': answer.contentType, ...answer.headers } });
      Object.defineProperty(response, 'url', { value: input });
      return Promise.resolve(response);
    }) as FetchFunction,
    acquireContext: (_url: string, context: RequestContext) => {
      referer = context.referer;
      return Promise.resolve(() => {
        referer = undefined;
        return Promise.resolve();
      });
    },
  };
  const fetcher = new ManifestFetcher(network);
  const protocols = new ProtocolRegistry().register(new HlsAdapter({ fetcher })).register(new DashAdapter({ fetcher }));
  const store = new SessionDetectionStore(new FakeStorageArea('session'));
  const manager = new DetectionManager({
    store,
    inspect: (url, context, kind) =>
      kind === 'manifest' ? inspectStream({ fetcher, protocols }, url, context) : (kind === 'script' ? inspectScriptFile : inspectProgressiveFile)(network, url, context),
    resolvePageInfo: () => Promise.resolve({}),
    flushDelayMs: 0,
    inspectionConcurrency: 1,
  });
  let clock = 0;
  /** The page's own request, as NetworkMonitor passes it on. */
  const load = async (path: string): Promise<void> => {
    const url = new URL(path, ORIGIN);
    const answer = route(url.pathname, { referer: PAGE, cookie: SCRIPT_COOKIE, search: url.search });
    if (!answer) throw new Error(`no route for ${path}`);
    const verdict = classifyResponse({ url: url.href, method: 'GET', resourceType: 'xmlhttprequest', statusCode: answer.status, contentType: answer.contentType });
    if (verdict.kind !== 'progressive' && verdict.kind !== 'manifest') return;
    await manager.handleCandidate({
      tabId: 1,
      frameId: 0,
      url: verdict.kind === 'progressive' ? (verdict.url ?? url.href) : url.href,
      match: { protocol: verdict.kind === 'progressive' ? 'progressive' : verdict.protocol, evidence: verdict.evidence },
      ...(verdict.kind === 'progressive' ? { progressive: { container: verdict.container } } : {}),
      requestContext: { referer: PAGE },
      timestamp: ++clock,
      requestedAt: clock,
    });
  };
  const wait = (): number => (clock += 1_000);
  const listed = async () => {
    await manager.idle();
    return (await manager.getStreams(1)).map((stream) => new URL(stream.url).pathname);
  };
  return { manager, store, load, listed, requests, wait };
}

describe('files loaded by script on the fixture site (1.6.0)', () => {
  it('lists the videos, in one file or in several, once each, and nothing else', async () => {
    const { load, listed, manager, store, requests, wait } = createPipeline();
    await load(SCRIPT_PROTECTED_PATH);
    await load(`${SCRIPT_WORKER_PATH}?_nc_gid=x&bytestart=0&byteend=1278&oh=s`);
    await load(`${SCRIPT_WORKER_PATH}?_nc_gid=x&bytestart=1279&byteend=4095&oh=s`);
    for (const path of SCRIPT_SIGNED_PATHS) await load(path);
    wait();
    await load(SCRIPT_PICTURE_PATH);
    await load(SCRIPT_SOUND_PATH);
    wait();
    await load(`${SCRIPT_QUALITY_PATHS[1]}?${scriptIdQuery('low')}&bytestart=0&byteend=1278`);
    await load(`${SCRIPT_QUALITY_SOUND_PATH}?${scriptIdQuery('audio')}&bytestart=0&byteend=1278`);
    wait();
    await load(`${SCRIPT_QUALITY_PATHS[0]}?${scriptIdQuery('high')}&bytestart=0&byteend=1278`);
    wait();
    await load(SCRIPT_EFFECT_PATH);
    await load(SCRIPT_CAPTIONS_PATH);
    for (let n = 0; n < 4; n++) await load(scriptSegmentPath(n));

    expect(await listed()).toEqual([SCRIPT_PROTECTED_PATH, SCRIPT_WORKER_PATH, SCRIPT_SIGNED_PATHS[1], SCRIPT_PICTURE_PATH, SCRIPT_QUALITY_PATHS[0]]);
    const [guarded, worker, , pair, qualities] = await manager.getStreams(1);
    expect(pair?.media).toMatchObject({ durationSec: 2.021, variants: [{ height: 90, videoCodec: 'avc1', audioCodec: 'mp4a' }] });
    expect(qualities?.media?.variants).toHaveLength(2);
    expect(qualities?.files?.map((file) => new URL(file.url).pathname).sort()).toEqual([...SCRIPT_QUALITY_PATHS, SCRIPT_QUALITY_SOUND_PATH].sort());
    expect([...(pair?.media?.variants ?? []), ...(qualities?.media?.variants ?? [])].some((variant) => variant.silent)).toBe(false);
    expect(guarded?.progressive).toMatchObject({ durationSec: 2, width: 160, height: 90, tracks: { video: 'avc1', audio: 'mp4a' } });
    expect(worker?.url).toBe(`${ORIGIN}${SCRIPT_WORKER_PATH}?_nc_gid=x&oh=s`);
    expect((await store.load(1))?.trackFiles?.map((file) => [new URL(file.url).pathname, file.info.tracks])).toEqual([
      [SCRIPT_EFFECT_PATH, { video: 'avc1' }],
    ]);
    // One check per file (the guarded one refused first), one for all the segments.
    expect(requests.filter((path) => path === SCRIPT_WORKER_PATH)).toHaveLength(1);
    expect(requests.filter((path) => path === SCRIPT_PROTECTED_PATH)).toHaveLength(2);
    expect(requests.filter((path) => path.startsWith('/files/script/chunks/'))).toHaveLength(1);
  });

  it('lists only the streams whose player reads one file by byte range', async () => {
    const { load, listed, requests } = createPipeline();
    await load(SCRIPT_DASH_PATH);
    await load(SCRIPT_DASH_FILE_PATH);
    await load(SCRIPT_HLS_PATH);
    await load(SCRIPT_HLS_PATH.replace('master', 'low/index'));
    await load(SCRIPT_HLS_FILE_PATH);
    expect(await listed()).toEqual([SCRIPT_DASH_PATH, SCRIPT_HLS_PATH]);
    expect(requests.some((path) => path.endsWith('.mp4'))).toBe(false);
  });
});
