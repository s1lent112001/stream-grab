import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Browser as BrowserKind, getInstalledBrowsers } from '@puppeteer/browsers';
import puppeteer, { TargetType, type Browser, type Page, type Target } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PARTIAL_DIRECTORY } from '@/core/download/partial-files';
import { mergeStoredTasks } from '@/core/download/task-store';
import { defaultAudioTracks } from '@/core/download/variant-choice';
import { MERGE_DIRECTORY } from '@/core/media/output-files';
import { probeJob, parseProbeOutput } from '@/core/media/probe';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { DownloadTask } from '@/core/models/download-task';
import { englishOf } from '@/shared/i18n/i18n';
import { AVAILABLE_LOCALES } from '@/shared/i18n/locales';
import { STORAGE_KEYS } from '@/shared/constants';
import { PREVIEW_PORT } from '@/shared/messaging/protocol';
import { formatBytes } from '@/shared/utils/bytes';
import { NodeFfmpegRunner } from '@tests/fakes/ffmpeg-node';
import { DEMO_MEDIA, JSON_PLAYLIST_PATH, SIDECAR_CUE_SHIFT_SEC, SIDECAR_SUBTITLE_PATH } from '@tests/fixtures/download-routes';
import { LIVE_PAGE_PATH, LIVE_PATH, LIVE_RELOADS, LIVE_VOD_PATH } from '@tests/fixtures/fixture-routes';
import { syntheticFiles, withLength } from '@tests/fixtures/media/synthetic-files';
import {
  BACKGROUND_COOKIE,
  backgroundPagePath,
  backgroundPosterPath,
  type BackgroundVideo,
  PREVIEW_CASES,
  previewPicturePath,
  type PreviewCaseName,
} from '@tests/fixtures/preview-routes';
import { PLAYED_GRID_SIZE, PLAYED_SPA_NEXT, playedGridPath, playedPagePath, playedStreamPath, type PlayedStream } from '@tests/fixtures/played-routes';
import {
  HISTORY_PLAIN_PATH,
  HISTORY_WATCH_PATH,
  historyVideoPath,
  JUNK_AD_HOST,
  SIGNED_AD_HOST,
  SIGNED_AD_PATH,
  SIGNED_OTHER_PATH,
  SIGNED_PAGE_PATH,
  SIGNED_TITLE,
  SIGNED_VIDEO_PATH,
  SW_SITE_PATH,
  JUNK_AD_PATH,
  JUNK_PAGE_PATH,
  JUNK_PREVIEW_PATH,
  JUNK_VIDEO_PATH,
  MSE_SEGMENT_PATH,
  PROGRESSIVE_FILES,
  PROGRESSIVE_PAGE_PATH,
  REDIRECT_TARGET_PATH,
  SLOW_FILE_PATH,
  SLOW_FILE_TITLE,
  SLOW_PAGE_PATH,
  SLOW_PROTECTED_ETAG,
  SLOW_PROTECTED_FILE_PATH,
  SLOW_PROTECTED_PAGE_PATH,
  SLOW_PROTECTED_TITLE,
  slowFileBytes,
  slowProtectedBytes,
} from '@tests/fixtures/progressive-routes';
import { RECORD_FRAMED_PATH, RECORD_PAGE_PATH, RECORD_RESUME_SEC, RECORD_VIDEO_INDEX } from '@tests/fixtures/record-routes';
import { RECORD_MARK_KEY } from '@/content/recording/record-mark';
import {
  paddedMp4,
  SCRIPT_CAPTIONS_PATH,
  SCRIPT_COOKIE,
  SCRIPT_CUT_PAGE_PATH,
  SCRIPT_CUT_PATHS,
  SCRIPT_DASH_FILE_PATH,
  SCRIPT_DASH_PATH,
  SCRIPT_EFFECT_PATH,
  SCRIPT_FEED_PATH,
  SCRIPT_FEED_VIDEOS,
  SCRIPT_HLS_FILE_PATH,
  SCRIPT_HLS_PATH,
  SCRIPT_PAGE_PATH,
  SCRIPT_PICTURE_PATH,
  SCRIPT_PROTECTED_PATH,
  SCRIPT_QUALITY_PATHS,
  SCRIPT_QUALITY_SOUND_PATH,
  SCRIPT_SIGNED_PATHS,
  SCRIPT_SOUND_PATH,
  SCRIPT_STILL_FEED_PATH,
  SCRIPT_STREAMS_PAGE_PATH,
  SCRIPT_WORKER_PATH,
  scriptSegmentPath,
} from '@tests/fixtures/script-files-routes';
import { startFixtureSite, type FixtureSite } from './fixture-site';

/**
 * The extension as users run it: dist/ loaded unpacked into Chrome for
 * Testing (branded Chrome ignores --load-extension), headless, with its own
 * profile and Downloads folder. Real service worker, webRequest detection,
 * declarativeNetRequest Referer rules, offscreen document, FFmpeg worker,
 * chrome.downloads and the extension's IndexedDB; the popup's requests are
 * sent from an extension page the way the popup sends them.
 *
 * Prerequisites: `npm run build` and `npm run e2e:install` (downloads Chrome
 * for Testing into .cache/chrome). Run with `npm run test:e2e`.
 */

const root = resolve(import.meta.dirname, '../..');
// STREAMGRAB_EXTENSION_DIR: thư mục extension khác dist/ (vd. một file ZIP release đã giải nén) — kiểm tra đúng gói phát hành.
const dist = resolve(process.env['STREAMGRAB_EXTENSION_DIR'] ?? resolve(root, 'dist'));
const DEMO_SECONDS = DEMO_MEDIA.segments * DEMO_MEDIA.segmentSeconds;

let browser: Browser;
let site: FixtureSite;
let profile: string;
let extensionId: string;
/** The service worker's warnings and errors since Chrome started. */
const serviceWorkerLog: string[] = [];
const ffmpeg = new NodeFfmpegRunner();

// STREAMGRAB_CHROME_BUILD: chạy bằng một bản Chrome for Testing khác trong .cache/chrome, chọn theo tiền tố buildId (vd. "116" = minimum_chrome_version).
const chromeBuild = process.env['STREAMGRAB_CHROME_BUILD'];
let chromeMajor = 0;
/**
 * The real popup opens with chrome.action.openPopup() run in the service worker: Chrome 127+ (and
 * Puppeteer cannot evaluate in an older Chrome's service worker). The popup page itself is tested as a
 * tab in every Chrome.
 */
const POPUP_WINDOW_CHROME = 127;

/** The newest Chrome for Testing in .cache/chrome, or the one STREAMGRAB_CHROME_BUILD names. */
async function chromePath(): Promise<string> {
  const chrome = (await getInstalledBrowsers({ cacheDir: resolve(root, '.cache/chrome') }))
    .filter((candidate) => candidate.browser === BrowserKind.CHROME)
    .filter((candidate) => !chromeBuild || candidate.buildId === chromeBuild || candidate.buildId.startsWith(`${chromeBuild}.`))
    .sort((x, y) => y.buildId.localeCompare(x.buildId, 'en', { numeric: true }))[0];
  if (!chrome) {
    throw new Error(
      chromeBuild
        ? `Chrome for Testing ${chromeBuild} is missing: run npx @puppeteer/browsers install chrome@${chromeBuild} --path .cache/chrome`
        : 'Chrome for Testing is missing: run `npm run e2e:install` first.',
    );
  }
  chromeMajor = Number.parseInt(chrome.buildId, 10);
  return chrome.executablePath;
}

async function serviceWorker(): Promise<Target> {
  return browser.waitForTarget((target) => target.type() === TargetType.SERVICE_WORKER && target.url().endsWith('/background/service-worker.js'), {
    timeout: 30_000,
  });
}

/** An extension page (the popup, opened as a tab): it may use every chrome.* API the popup has. */
async function extensionPage(): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup/index.html`);
  // The popup renders once its language is loaded (1.5.0), which can be after the load event.
  await page.waitForSelector('[role="tab"]');
  return page;
}

/** What the popup sends: an envelope addressed to the service worker. */
async function send<T>(page: Page, type: string, payload: unknown): Promise<T> {
  const result: unknown = await page.evaluate(
    (type, payload): Promise<unknown> => chrome.runtime.sendMessage({ channel: 'streamgrab/v1', target: 'background', type, payload }),
    type,
    payload,
  );
  const answer = result as { ok: boolean; data?: T; error?: { message: string } };
  if (!answer.ok) throw new Error(`${type}: ${answer.error?.message ?? 'failed'}`);
  return answer.data as T;
}

async function tasks(page: Page): Promise<DownloadTask[]> {
  const items = await page.evaluate((keys) => chrome.storage.local.get(keys), [STORAGE_KEYS.tasks, STORAGE_KEYS.taskProgress]);
  return mergeStoredTasks(items[STORAGE_KEYS.tasks], items[STORAGE_KEYS.taskProgress]);
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 250));
  }
}

/** The detection page lists streams: waits until these manifests are inspected, in the tab showing `pageUrl`. */
async function detected(page: Page, pageUrl: string, paths: string[], timeoutMs?: number): Promise<{ tabId: number; streams: DetectedStream[] }> {
  try {
    return await waitFor(
      'detected streams',
      async () => {
        const found = await page.evaluate(async (pageUrl) => {
          const [tab] = (await chrome.tabs.query({})).filter((candidate) => candidate.url === pageUrl);
          if (tab?.id === undefined) return undefined;
          const key = `detections:${tab.id}`;
          const stored = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined;
          return { tabId: tab.id, streams: stored?.streams ?? [] };
        }, pageUrl);
        if (!found) return undefined;
        const ready = paths.map((path) => found.streams.find((stream) => new URL(stream.url).pathname === path && stream.status === 'ready'));
        const streams = ready.filter((stream) => stream !== undefined);
        return streams.length === paths.length ? { tabId: found.tabId, streams } : undefined;
      },
      timeoutMs,
    );
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} (${paths.join(', ')} on ${pageUrl})\n${await detectionState(page, paths)}`, { cause: error });
  }
}

/** What detection saw, for a timeout's message: the tabs, each tab's stored list, the fixture site's requests and the service worker's log. */
async function detectionState(page: Page, paths: string[]): Promise<string> {
  const tabs = await page
    .evaluate(async () => {
      const all = await chrome.tabs.query({});
      const session = await chrome.storage.session.get(all.map((tab) => `detections:${tab.id}`));
      return all.map((tab) => {
        const stored = session[`detections:${tab.id}`] as (Record<string, unknown> & { streams?: DetectedStream[] }) | undefined;
        return {
          id: tab.id,
          url: tab.url,
          status: tab.status,
          stored:
            stored === undefined
              ? 'none'
              : {
                  generation: stored['generation'],
                  pageUrl: stored['pageUrl'],
                  listKey: stored['listKey'],
                  listStartedAt: stored['listStartedAt'],
                  updatedAt: stored['updatedAt'],
                  streams: stored.streams?.map((stream) => ({
                    url: stream.url,
                    status: stream.status,
                    message: stream.statusMessage,
                    firstSeen: stream.firstSeen,
                    lastSeen: stream.lastSeen,
                  })),
                },
        };
      });
    })
    .catch((error: unknown) => `could not read: ${String(error)}`);
  const requests = site.requests.filter((entry) => paths.includes(entry.path) || entry.path === '/download' || entry.path === '/download/streams.json');
  return JSON.stringify({ now: Date.now(), tabs, requests, serviceWorker: serviceWorkerLog.slice(-60) }, null, 2);
}

/** The popup's defaults: best quality, its default audio track, a generated name. */
function request(tabId: number, stream: DetectedStream) {
  const variant = stream.media?.variants[0];
  if (!variant) throw new Error(`no qualities for ${stream.url}`);
  return { tabId, streamId: stream.id, variantId: variant.id, audioTrackIds: defaultAudioTracks(stream.protocol, variant, stream.media?.audioTracks ?? []), fileName: '' };
}

/** Reads a saved file back with FFmpeg. */
async function probeFile(path: string) {
  const bytes = readFileSync(path);
  return parseProbeOutput((await ffmpeg.run(probeJob('saved.mp4', new Blob([new Uint8Array(bytes)])))).stdout);
}

/** Files in one of the extension's OPFS directories (pages, the service worker and the offscreen document share them). */
async function opfsFiles(page: Page, directory: string): Promise<string[]> {
  return page.evaluate(async (directory) => {
    const handle = await (await navigator.storage.getDirectory()).getDirectoryHandle(directory, { create: true });
    const names: string[] = [];
    for await (const name of handle.keys()) names.push(name);
    return names;
  }, directory);
}

/** Files in the extension's OPFS merge directory. */
const mergeFiles = (page: Page): Promise<string[]> => opfsFiles(page, MERGE_DIRECTORY);

/** The preview cache's record of a stream (status and source only), read by an extension page. */
async function cachedPreview(page: Page, streamId: string): Promise<{ status: unknown; source: unknown } | undefined> {
  return page.evaluate(async (streamId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('streamgrab-previews');
      open.onsuccess = () => {
        resolve(open.result);
      };
      open.onerror = () => {
        reject(new Error(open.error?.message ?? 'open failed'));
      };
    });
    try {
      if (!db.objectStoreNames.contains('previews')) return undefined;
      const record = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const get = db.transaction('previews', 'readonly').objectStore('previews').get(streamId);
        get.onsuccess = () => {
          resolve(get.result as Record<string, unknown> | undefined);
        };
        get.onerror = () => {
          reject(new Error(get.error?.message ?? 'get failed'));
        };
      });
      return record === undefined ? undefined : { status: record['status'], source: record['source'] };
    } finally {
      db.close();
    }
  }, streamId);
}

/** What the popup's tile does for a stream: asks the service worker over the preview port, then reads the cache. */
async function askPreview(page: Page, tabId: number, streamId: string) {
  return page.evaluate(
    async (portName, tabId, streamId) => {
      const outcome = await new Promise<string>((resolve) => {
        const port = chrome.runtime.connect({ name: portName });
        const timer = setTimeout(() => {
          resolve('no answer');
        }, 60_000);
        port.onMessage.addListener((message: { streamId?: string; outcome?: string }) => {
          if (message.streamId !== streamId) return;
          clearTimeout(timer);
          resolve(message.outcome ?? 'invalid');
          port.disconnect();
        });
        port.postMessage({ streamId, tabId });
      });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('streamgrab-previews');
        open.onsuccess = () => {
          resolve(open.result);
        };
        open.onerror = () => {
          reject(new Error(open.error?.message ?? 'open failed'));
        };
      });
      const record = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const get = db.transaction('previews', 'readonly').objectStore('previews').get(streamId);
        get.onsuccess = () => {
          resolve(get.result as Record<string, unknown> | undefined);
        };
        get.onerror = () => {
          reject(new Error(get.error?.message ?? 'get failed'));
        };
      });
      db.close();
      if (record?.['status'] !== 'ready') return { outcome, status: record?.['status'], tried: record?.['tried'] };
      const bytes = record['bytes'] as ArrayBuffer;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: String(record['type']) }));
      // Colours in the picture (4 bits a channel): the test pattern has many, a black or blank frame one or two.
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context?.drawImage(bitmap, 0, 0);
      const pixels = context?.getImageData(0, 0, bitmap.width, bitmap.height).data ?? new Uint8ClampedArray();
      const colours = new Set<number>();
      for (let at = 0; at < pixels.length; at += 4) colours.add(((pixels[at]! >> 4) << 8) | ((pixels[at + 1]! >> 4) << 4) | (pixels[at + 2]! >> 4));
      return {
        outcome,
        status: 'ready',
        source: record['source'],
        type: record['type'],
        size: bytes.byteLength,
        width: bitmap.width,
        height: bitmap.height,
        colours: colours.size,
      };
    },
    PREVIEW_PORT,
    tabId,
    streamId,
  );
}

/** Not on Chrome's HSTS preload list for plain http, so the fixture site can stand in for it. */
const BLOCKED_HOST = 'www.youtube-nocookie.com';

/** Starts Chrome on the test profile with dist/ loaded; the extension ID derives from the path, so it stays the same. */
async function launch(): Promise<void> {
  const executablePath = await chromePath();
  // Puppeteer loads extensions over CDP (Extensions.loadUnpacked, Chrome 126+); older Chrome takes the command-line flags.
  const legacy = chromeMajor < 126;
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    userDataDir: profile,
    enableExtensions: legacy ? true : [dist],
    // A blocked site (0.8.0) served by the fixture site.
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      // And a known ad host (1.1.0).
      `--host-resolver-rules=MAP ${BLOCKED_HOST} 127.0.0.1, MAP ${JUNK_AD_HOST} 127.0.0.1, MAP ${SIGNED_AD_HOST} 127.0.0.1`,
      ...(legacy ? [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`] : []),
    ],
  });
  const worker = await serviceWorker();
  extensionId = new URL(worker.url()).host;
  // Its warnings and errors, for a timeout's message.
  (await worker.worker())?.on('console', (message) => {
    if (message.type() === 'warn' || message.type() === 'error') serviceWorkerLog.push(`${Date.now()} ${message.type()} ${message.text()}`);
  });
  // The target is there before the worker's script has run (slower right after a build): a page opened
  // now could finish its requests before the network listeners exist.
  // Puppeteer cannot evaluate in an older Chrome's service worker (it never answers): wait a moment instead.
  if (chromeMajor < POPUP_WINDOW_CHROME) {
    await new Promise((done) => setTimeout(done, 2000));
    return;
  }
  await waitFor(
    'the service worker listening',
    async () => ((await (await worker.worker())?.evaluate(() => chrome.runtime.onMessage.hasListeners())) ? true : undefined),
    30_000,
  );
}

beforeAll(async () => {
  site = await startFixtureSite({ latencyMs: 40 });
  profile = mkdtempSync(join(tmpdir(), 'streamgrab-e2e-'));
  const downloads = join(profile, 'Downloads');
  mkdirSync(join(profile, 'Default'), { recursive: true });
  mkdirSync(downloads);
  writeFileSync(
    join(profile, 'Default', 'Preferences'),
    JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false, directory_upgrade: true } }),
  );
  await launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await site?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

describe('StreamGrab in Chrome (Chrome for Testing, unpacked dist/)', () => {
  it('detects the demo streams, downloads, merges and saves them, including one that needs the page as Referer', async () => {
    const demo = await browser.newPage();
    await demo.goto(`${site.origin}/download`);
    const ext = await extensionPage();
    const paths = ['/download/plain/plain.m3u8', '/download/dash/movie.mpd', '/download/protected/protected.m3u8'];
    const { tabId, streams } = await detected(ext, `${site.origin}/download`, paths);
    // Five streams on the page (scenario 4), each with two qualities (scenario 5).
    expect(streams.every((stream) => stream.media?.variants.length === 2)).toBe(true);

    // Merged files go to OPFS (0.4.0). One left by a merge cut short is deleted once the engine closes.
    await ext.evaluate(async (directory) => {
      const merges = await (await navigator.storage.getDirectory()).getDirectoryHandle(directory, { create: true });
      const writable = await (await merges.getFileHandle('orphan.k0.mp4', { create: true })).createWritable();
      await writable.write(new Uint8Array(4096));
      await writable.close();
    }, MERGE_DIRECTORY);
    // Every file the merge directory shows while the videos are merged and saved, at its largest
    // (the popup tab is in front: its timers run).
    const watching = ext.evaluate(async (directory) => {
      const seen: Record<string, number> = {};
      const until = Date.now() + 300_000;
      const flag = window as unknown as { stopWatching?: boolean };
      while (flag.stopWatching !== true && Date.now() < until) {
        const merges = await (await navigator.storage.getDirectory()).getDirectoryHandle(directory, { create: true });
        for await (const [name, entry] of merges.entries()) {
          if (entry.kind !== 'file') continue;
          // Readable while FFmpeg writes it (a snapshot); gone when deleted in between.
          const size = await entry.getFile().then((file) => file.size, () => 0);
          seen[name] = Math.max(seen[name] ?? 0, size);
        }
        await new Promise((done) => setTimeout(done, 10));
      }
      return seen;
    }, MERGE_DIRECTORY);

    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests: streams.map((stream) => request(tabId, stream)) });
    expect(started.failed).toEqual([]);
    const ids = started.created.map((created) => created.taskId);

    const finished = await waitFor('three saved videos', async () => {
      const list = (await tasks(ext)).filter((task) => ids.includes(task.id));
      const failed = list.find((task) => task.status === 'failed');
      if (failed) throw new Error(`${failed.source.title} failed: ${englishOf(failed.statusMessage ?? '')}`);
      return list.length === 3 && list.every((task) => task.status === 'completed') ? list : undefined;
    });

    await ext.evaluate(() => {
      (window as unknown as { stopWatching?: boolean }).stopWatching = true;
    });
    const seen = Object.entries(await watching);
    // Each video was merged into a file of its own in OPFS, named after its task: the very bytes Chrome saved…
    for (const task of finished) {
      const files = seen.filter(([name]) => new RegExp(`^${task.id}\\.[a-z0-9]+\\.mp4$`).test(name));
      expect(files.map(([, size]) => size)).toEqual([task.output.saved?.bytes]);
    }
    // …deleted once Chrome had saved its copy; the orphan went with the cleanup when the engine closed.
    await waitFor('the merged files deleted', async () => ((await mergeFiles(ext)).length === 0 ? true : undefined), 30_000);

    for (const task of finished) {
      const saved = task.output.saved;
      expect(saved?.path).toMatch(/\.mp4$/); // typed Blob: Chrome keeps the extension
      const probe = await probeFile(saved?.path ?? '');
      expect(probe?.streams.map((stream) => `${stream.kind}:${stream.codec}`)).toEqual(['video:h264', 'audio:aac']);
      expect(probe?.durationSec).toBeCloseTo(DEMO_SECONDS, -1);
      expect(probe?.streams[0]).toMatchObject({ width: 640, height: 360 });
    }
    // The protected stream's segments carried the page as Referer: the DNR rule did its job.
    const protectedSegments = site.requests.filter((entry) => entry.path.startsWith('/download/protected/v360/seg-'));
    expect(protectedSegments.length).toBeGreaterThan(0);
    expect(protectedSegments.every((entry) => entry.referer?.startsWith(`${site.origin}/download`))).toBe(true);
    // Checks ask without a header rule first (1.4.0: every rule change clears the back/forward cache in all tabs). The
    // page always sends its Referer, so a request without one is the extension's: the plain stream's playlist answered
    // it; the protected one refused it, and was checked again with the page as Referer (it is listed, ready).
    const withoutReferer = (path: string) => site.requests.some((entry) => entry.path === path && entry.referer === undefined);
    expect(withoutReferer('/download/plain/plain.m3u8')).toBe(true);
    expect(withoutReferer('/download/protected/protected.m3u8')).toBe(true);

    // Tab Completed của popup thật: dung lượng thật của file đã lưu, codec và thời lượng từ phân tích FFmpeg.
    await ext.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Completed'))?.click();
    });
    const rows = await waitFor('the Completed tab', async () => {
      const texts = await ext.evaluate(() => [...document.querySelectorAll('li')].map((row) => row.textContent ?? ''));
      return texts.length === 3 ? texts : undefined;
    });
    for (const task of finished) {
      const size = formatBytes(task.output.saved?.bytes ?? 0);
      expect(rows.some((row) => row.includes(`360p · 8:00 · ${size}`) && row.includes('H.264 · AAC Stereo · MP4') && row.includes('Show in folder'))).toBe(true);
    }
    expect(await ext.evaluate(() => document.body.innerText)).toMatch(/3 videos/);
    await demo.close();
    await ext.close();
  });

  it('resumes after Chrome is closed mid-download and started again', async () => {
    const demo = await browser.newPage();
    await demo.goto(`${site.origin}/download?again`);
    const ext = await extensionPage();
    const { tabId, streams } = await detected(ext, `${site.origin}/download?again`, ['/download/plain/plain.m3u8']);
    const stream = streams[0] as DetectedStream;
    const started = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [{ ...request(tabId, stream), fileName: 'Resumed' }] });
    const taskId = started.created[0]?.taskId ?? '';

    const before = await waitFor('a partial download', async () => {
      const task = (await tasks(ext)).find((candidate) => candidate.id === taskId);
      return task?.status === 'downloading' && (task.progress?.segmentsDone ?? 0) >= 40 ? task : undefined;
    });
    expect(before.progress?.segmentsDone).toBeLessThan(before.progress?.segmentsTotal ?? 0);

    // Chrome closes: the engine stops wherever it is. Tasks (chrome.storage.local) and segments (IndexedDB) stay on disk.
    const id = extensionId;
    await browser.close();
    await launch();
    expect(extensionId).toBe(id);
    const again = await extensionPage();

    const done = await waitFor('the resumed video', async () => {
      const task = (await tasks(again)).find((candidate) => candidate.id === taskId);
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'completed' ? task : undefined;
    });
    // Segments stored before the restart were reused, not downloaded again.
    expect(done.progress?.resumedSegments).toBeGreaterThanOrEqual(30);
    expect(done.output.saved?.path).toMatch(/Resumed\.mp4$/);
    const probe = await probeFile(done.output.saved?.path ?? '');
    expect(probe?.streams.map((stream) => stream.kind)).toEqual(['video', 'audio']);
    expect(probe?.durationSec).toBeCloseTo(DEMO_SECONDS, -1);
    await again.close();
  });

  it('detects progressive MP4 and WebM files played by media elements, once each, not MSE fetches (0.3.0)', async () => {
    const pageUrl = `${site.origin}${PROGRESSIVE_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    const files = await syntheticFiles();
    // "Ready" for the protected file means its inspection request carried the page as Referer (DNR rule).
    const { streams } = await detected(ext, pageUrl, PROGRESSIVE_FILES.map((fixture) => fixture.path));
    const byPath = new Map(streams.map((stream) => [new URL(stream.url).pathname, stream]));

    for (const fixture of PROGRESSIVE_FILES) {
      const stream = byPath.get(fixture.path);
      expect(stream).toMatchObject({
        protocol: 'progressive',
        title: fixture.title,
        progressive: { container: fixture.container, bytes: files[fixture.file].length, acceptsRanges: true },
        media: { variants: [{ id: 'file' }] },
      });
    }
    // Chrome reported the media elements' own requests (webRequest type "media"), with the page as Referer.
    expect(byPath.get('/files/sample.mp4')?.evidence).toEqual(expect.arrayContaining(['dom', 'content-type']));
    expect(byPath.get('/files/sample.mp4')?.requestContext.referer).toBe(pageUrl);
    expect(site.requests.some((entry) => entry.path === '/files/protected.mp4' && entry.range === 'bytes=0-65535' && entry.referer === pageUrl)).toBe(
      true,
    );

    // Nothing else is listed: not the redirect target (folded), not the .mp4 the page fetched by script.
    await new Promise((done) => setTimeout(done, 1000));
    const listed = await detected(ext, pageUrl, []);
    expect(listed.streams).toEqual([]);
    const all = await ext.evaluate(async (key) => {
      const stored = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined;
      return (stored?.streams ?? []).map((stream) => new URL(stream.url).pathname);
    }, `detections:${listed.tabId}`);
    expect(all.sort()).toEqual(PROGRESSIVE_FILES.map((fixture) => fixture.path).sort());
    expect(site.requests.some((entry) => entry.path === MSE_SEGMENT_PATH)).toBe(true);
    expect(site.requests.some((entry) => entry.path === REDIRECT_TARGET_PATH)).toBe(true);
    await page.close();
    await ext.close();
  });

  it('lists the videos a player loads by script, also of a picture file and a sound file, and downloads them with cookie and Referer (1.6.0)', async () => {
    const pageUrl = `${site.origin}${SCRIPT_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    await page.waitForSelector('body[data-done]', { timeout: 30_000 });
    const ext = await extensionPage();
    const videos = [SCRIPT_PROTECTED_PATH, SCRIPT_WORKER_PATH, SCRIPT_SIGNED_PATHS[1], SCRIPT_PICTURE_PATH, SCRIPT_QUALITY_PATHS[0]];
    const { tabId, streams } = await detected(ext, pageUrl, videos);
    const stored = (id: number) =>
      ext.evaluate(async (key) => {
        const data = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[]; trackFiles?: { url: string }[] } | undefined;
        const paths = (list: { url: string }[] | undefined) => (list ?? []).map((item) => new URL(item.url).pathname).sort();
        return { listed: paths(data?.streams), tracks: paths(data?.trackFiles) };
      }, `detections:${id}`);
    // Every check is over once the last segment was looked at: the first one's bytes ruled out the others.
    await waitFor('the segment checked', () => Promise.resolve(site.requests.some((entry) => entry.path === scriptSegmentPath(0) && entry.range === 'bytes=0-65535') ? true : undefined));
    await new Promise((done) => setTimeout(done, 1000));
    expect(await stored(tabId)).toEqual({ listed: [...videos].sort(), tracks: [SCRIPT_EFFECT_PATH] });
    const checks = (path: string) => site.requests.filter((entry) => entry.path === path && entry.range === 'bytes=0-65535');
    expect(checks(SCRIPT_WORKER_PATH)).toHaveLength(1);
    expect(checks(SCRIPT_CAPTIONS_PATH).length).toBeLessThanOrEqual(2);
    expect([1, 2, 3, 4].flatMap((n) => checks(scriptSegmentPath(n)))).toEqual([]);

    // Refused without the page's cookie and Referer: listed and saved only because both are sent.
    const at = (path: string) => streams.find((stream) => new URL(stream.url).pathname === path) as DetectedStream;
    const guarded = at(SCRIPT_PROTECTED_PATH);
    // Its picture too: the page has no player to take a frame of. Not without H.264 (Chrome for Testing 116).
    if (await ext.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"'))) {
      expect(await askPreview(ext, tabId, guarded.id)).toMatchObject({ outcome: 'ready', source: 'file-frame' });
    }
    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests: [request(tabId, guarded)] });
    expect(started.failed).toEqual([]);
    const saved = await waitFor('the saved file', async () => {
      const task = (await tasks(ext)).find((candidate) => candidate.id === started.created[0]?.taskId);
      if (task?.status === 'failed') throw new Error(englishOf(task.statusMessage ?? ''));
      return task?.status === 'completed' ? task.output.saved?.path : undefined;
    });
    expect(Buffer.compare(readFileSync(saved), paddedMp4((await syntheticFiles()).mp4FastStart, 100))).toBe(0);
    expect(site.requests.some((entry) => entry.path === SCRIPT_PROTECTED_PATH && entry.range === undefined && entry.referer === pageUrl && entry.cookie?.includes(SCRIPT_COOKIE) === true)).toBe(true);

    // A picture file and its sound file, both needing cookie and Referer, are saved as one video; the qualities of one id are one video.
    const [pair, several] = [at(SCRIPT_PICTURE_PATH), at(SCRIPT_QUALITY_PATHS[0])];
    const filesOf = (stream: DetectedStream) => (stream.files ?? []).map((file) => new URL(file.url).pathname).sort();
    expect(filesOf(pair)).toEqual([SCRIPT_PICTURE_PATH, SCRIPT_SOUND_PATH].sort());
    expect(filesOf(several)).toEqual([...SCRIPT_QUALITY_PATHS, SCRIPT_QUALITY_SOUND_PATH].sort());
    expect(several.media?.variants.map((variant) => variant.silent ?? false)).toEqual([false, false]);
    const merged = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests: [request(tabId, pair), request(tabId, several)] });
    expect(merged.failed).toEqual([]);
    for (const { taskId } of merged.created) {
      const path = await waitFor('the merged file', async () => {
        const task = (await tasks(ext)).find((candidate) => candidate.id === taskId);
        if (task?.status === 'failed') throw new Error(englishOf(task.statusMessage ?? ''));
        return task?.status === 'completed' ? task.output.saved?.path : undefined;
      });
      const probe = await probeFile(path);
      expect(probe?.streams.map((stream) => `${stream.kind}:${stream.codec}`)).toEqual(['video:h264', 'audio:aac']);
    }

    // Streams whose player reads one MP4 by byte range are listed as before, without that file.
    const streamsUrl = `${site.origin}${SCRIPT_STREAMS_PAGE_PATH}`;
    await page.goto(streamsUrl);
    await page.waitForSelector('body[data-done]', { timeout: 30_000 });
    const single = await detected(ext, streamsUrl, [SCRIPT_DASH_PATH, SCRIPT_HLS_PATH]);
    await new Promise((done) => setTimeout(done, 1000));
    expect(await stored(single.tabId)).toEqual({ listed: [SCRIPT_DASH_PATH, SCRIPT_HLS_PATH].sort(), tracks: [] });
    expect([SCRIPT_DASH_FILE_PATH, SCRIPT_HLS_FILE_PATH].flatMap(checks)).toEqual([]);
    await page.close();
    await ext.close();
  });

  it('finds the sound of a video whose sound request the page cut off before its answer (1.6.1)', async () => {
    const pageUrl = `${site.origin}${SCRIPT_CUT_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    await page.waitForSelector('body[data-done]', { timeout: 30_000 });
    const ext = await extensionPage();
    const { streams } = await detected(ext, pageUrl, [SCRIPT_CUT_PATHS[0]]);
    expect(streams[0]?.files?.map((file) => new URL(file.url).pathname)).toEqual([...SCRIPT_CUT_PATHS]);
    expect(streams[0]?.media?.variants.map((variant) => variant.silent ?? false)).toEqual([false]);
    expect(streams[0]?.soundPending).toBeUndefined();
    await page.close();
    await ext.close();
  });

  it('lists on each page of a feed the video it plays, also when a page before loaded it (1.6.0)', async (context) => {
    const page = await browser.newPage();
    // Its players need H.264, which Chrome for Testing 116 does not have.
    if (!(await page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"')))) {
      await page.close();
      context.skip();
    }
    const pageUrl = `${site.origin}${SCRIPT_FEED_PATH}/1`;
    await page.goto(pageUrl);
    await page.waitForSelector('body[data-done]', { timeout: 30_000 });
    const ext = await extensionPage();
    const videos = SCRIPT_FEED_VIDEOS.map(({ files }) => files[0]);
    const { tabId } = await detected(ext, pageUrl, videos);
    const streams = () => ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
    const listIs = (step: string, paths: string[]) =>
      waitFor(`the list after ${step}: ${paths.join(', ')}`, async () => {
        const listed = await streams();
        return listed.map((stream) => new URL(stream.url).pathname).sort().join() === [...paths].sort().join() ? listed : undefined;
      }, 15_000);

    const requests = () => site.requests.filter((entry) => entry.path.startsWith('/files/script/feed-media/')).length;
    const before = requests();
    const show = (n: number) =>
      page.evaluate((index) => {
        (window as unknown as { show: (n: number) => void }).show(index);
      }, n);
    await show(2);
    const [second] = await listIs('the second page', [SCRIPT_FEED_VIDEOS[1].files[0]]);
    expect(second?.files).toHaveLength(2);
    expect(second?.pageUrl).toBe(`${site.origin}${SCRIPT_FEED_PATH}/2`);
    await show(3);
    await listIs('the third page', [SCRIPT_FEED_VIDEOS[2].files[0]]);
    await page.goBack();
    await listIs('Back', [SCRIPT_FEED_VIDEOS[1].files[0]]);
    // Neither the page nor the extension asked for the files again.
    expect(requests()).toBe(before);
    await page.close();
    await ext.close();
  });

  it('puts the video being watched first and gives each video of a feed its own picture (1.6.0)', async (context) => {
    const page = await browser.newPage();
    // Its players need H.264, which Chrome for Testing 116 does not have.
    if (!(await page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"')))) {
      await page.close();
      context.skip();
    }
    const pageUrl = `${site.origin}${SCRIPT_STILL_FEED_PATH}`;
    await page.goto(pageUrl);
    await page.bringToFront();
    await page.waitForSelector('body[data-done]', { timeout: 30_000 });
    const ext = await extensionPage();
    // The made-up videos are short and small: the junk filter, which hides them, is off.
    const setHideJunk = (value: boolean) =>
      ext.evaluate(
        async (key, value) => {
          const current = ((await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined) ?? {};
          await chrome.storage.local.set({ [key]: { ...current, hideJunk: value } });
        },
        STORAGE_KEYS.settings,
        value,
      );
    await setHideJunk(false);
    try {
      // The feed stays the tab in front: its frames are taken only while it is shown.
      await page.bringToFront();
      const paths = SCRIPT_FEED_VIDEOS.map(({ files }) => files[0]);
      const { tabId, streams } = await detected(ext, pageUrl, paths);
      const ids = paths.map((path) => streams.find((stream) => new URL(stream.url).pathname === path)?.id ?? '');
      const watched = async () => (await send<{ streamId?: string }>(ext, 'detections/watched', { tabId })).streamId;
      const pictures = async () => Promise.all(ids.map(async (id) => (await cachedPreview(ext, id))?.source));
      const play = (n: number) =>
        page.evaluate((index) => {
          (window as unknown as { play: (n: number) => void }).play(index);
        }, n);
      const picturesAre = (expected: (string | undefined)[]) =>
        waitFor(`pictures ${expected.map(String).join(', ')}`, async () => ((await pictures()).join() === expected.join() ? true : undefined), 15_000);

      await picturesAre(['player', undefined, undefined]);
      expect(await watched()).toBe(ids[0]);
      await play(3);
      await picturesAre(['player', undefined, 'player']);
      expect(await watched()).toBe(ids[2]);
      // The feed took the player of the second away before it played: its picture is made from its picture file.
      await page.evaluate(() => {
        document.querySelectorAll('video')[1]?.remove();
      });
      expect(await askPreview(ext, tabId, ids[1] ?? '')).toMatchObject({ outcome: 'ready', source: 'file-frame' });
      // Each is named after its post, the second (never played) from what its item says beside its player.
      const titles = async () => {
        const { streams: now } = await detected(ext, pageUrl, paths);
        return ids.map((id) => now.find((stream) => stream.id === id)?.title);
      };
      expect(await titles()).toEqual(['mia.films - The first video of the feed', 'noah', 'lea - Nothing ever goes as planned']);

      if (chromeMajor >= POPUP_WINDOW_CHROME) {
        const known = new Set(browser.targets());
        const worker = await (await serviceWorker()).worker();
        await worker?.evaluate(() => chrome.action.openPopup());
        const popup = await (await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 })).asPage();
        await popup.waitForSelector('[data-stream-id]', { timeout: 15_000 });
        expect(await popup.$$eval('[data-stream-id]', (rows) => rows.map((row) => row.getAttribute('data-stream-id')))).toEqual([ids[2], ids[0], ids[1]]);
        await popup.close();
      }
    } finally {
      await setHideJunk(true);
    }
    await page.close();
    await ext.close();
  });

  it('downloads MP4 and WebM files byte for byte next to an HLS stream, the Referer-protected one through the engine (0.3.0)', async () => {
    const filesUrl = `${site.origin}${PROGRESSIVE_PAGE_PATH}?download`;
    const demoUrl = `${site.origin}/download?mixed`;
    const filesPage = await browser.newPage();
    await filesPage.goto(filesUrl);
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    const ext = await extensionPage();
    const files = await syntheticFiles();
    const progressive = await detected(ext, filesUrl, PROGRESSIVE_FILES.map((fixture) => fixture.path));
    const hls = await detected(ext, demoUrl, ['/download/plain/plain.m3u8']);
    const hlsStream = hls.streams[0] as DetectedStream;

    const requests = [...progressive.streams.map((stream) => request(progressive.tabId, stream)), request(hls.tabId, hlsStream)];
    const started = await send<{ created: { taskId: string; streamId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests });
    expect(started.failed).toEqual([]);
    const ids = started.created.map((created) => created.taskId);

    const finished = await waitFor('the saved files and video', async () => {
      const list = (await tasks(ext)).filter((task) => ids.includes(task.id));
      const failed = list.find((task) => task.status === 'failed');
      if (failed) throw new Error(`${failed.source.title} failed: ${englishOf(failed.statusMessage ?? '')}`);
      return list.length === ids.length && list.every((task) => task.status === 'completed') ? list : undefined;
    });

    for (const fixture of PROGRESSIVE_FILES) {
      const stream = progressive.streams.find((candidate) => new URL(candidate.url).pathname === fixture.path);
      const task = finished.find((candidate) => candidate.source.streamId === stream?.id);
      // One host serves all of them: once it refused the protected file, files checked later count as refused to Chrome too.
      if (fixture.path === '/files/protected.mp4') expect(stream?.progressive?.needsContext).toBe(true);
      expect(task?.progressive).toMatchObject({ container: fixture.container, fetch: stream?.progressive?.needsContext === true ? 'extension' : 'browser' });
      const saved = task?.output.saved;
      expect(saved?.path).toMatch(new RegExp(`\\.${fixture.container}$`));
      // The original file, untouched: no remux, no FFmpeg.
      const bytes = new Uint8Array(readFileSync(saved?.path ?? ''));
      expect(bytes.length).toBe(files[fixture.file].length);
      expect(Buffer.compare(bytes, files[fixture.file])).toBe(0);
      expect(saved?.bytes).toBe(files[fixture.file].length);
      expect(task?.media).toBeUndefined();
    }
    // The check showed that the protected file needs the Referer, which Chrome's own download cannot send: the engine
    // fetched it at once, and no web page was saved on the way (1.6.0).
    const protectedRequests = site.requests.filter((entry) => entry.path === '/files/protected.mp4' && entry.range === undefined);
    expect(protectedRequests.length).toBeGreaterThan(0);
    expect(protectedRequests.every((entry) => entry.referer === filesUrl)).toBe(true);
    expect(await ext.evaluate(async () => (await chrome.downloads.search({})).filter((item) => /html/.test(item.mime)).length)).toBe(0);
    // The HLS stream went its usual way, merged by FFmpeg, alongside.
    const video = finished.find((task) => task.source.protocol === 'hls');
    expect(video?.media?.container).toBe('mp4');
    expect((await probeFile(video?.output.saved?.path ?? ''))?.streams.map((stream) => stream.kind)).toEqual(['video', 'audio']);

    await filesPage.close();
    await demo.close();
    await ext.close();
  });

  it('cancels and retries a progressive download, and finishes it after Chrome crashes or is quit mid-download (0.3.0)', async () => {
    const pageUrl = `${site.origin}${SLOW_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    const { tabId, streams } = await detected(ext, pageUrl, [SLOW_FILE_PATH]);
    const stream = streams[0] as DetectedStream;
    expect(stream.title).toBe(SLOW_FILE_TITLE);
    const started = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [{ ...request(tabId, stream), fileName: 'Slow file' }] });
    const taskId = started.created[0]?.taskId ?? '';
    const taskIn = async (context: Page) => (await tasks(context)).find((task) => task.id === taskId);
    const downloaded = (context: Page, atLeast: number) => async () => {
      const task = await taskIn(context);
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'downloading' && (task.progress?.bytes ?? 0) >= atLeast ? task : undefined;
    };

    // Chrome downloads it; the service worker reads its progress in bytes.
    await waitFor('the file downloading', downloaded(ext, 512 * 1024), 30_000);
    expect(await send(ext, 'downloads/cancel', { taskIds: [taskId] })).toEqual({ cancelled: 1 });
    expect((await taskIn(ext))?.status).toBe('cancelled');
    expect(await send(ext, 'downloads/retry', { taskIds: [taskId] })).toEqual({ retried: 1 });
    const running = await waitFor('the retried download', downloaded(ext, 1024 * 1024), 30_000);
    expect(running.progress?.percent).toBeGreaterThan(0);
    expect(running.progress?.tracks?.[0]?.declaredBytes).toBe(6 * 1024 * 1024);

    // Chrome ends abruptly (a crash, a power cut) mid-download and starts again on the same profile: the task
    // is not lost, and the file is complete and intact. (Chrome 157 fetched it again from the start here; a
    // dropped connection, by contrast, is continued with a Range request.)
    browser.process()?.kill('SIGKILL');
    await new Promise((done) => setTimeout(done, 1500));
    await launch();
    let again = await extensionPage();
    const completed = (context: Page) => async () => {
      const task = await taskIn(context);
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'completed' ? task : undefined;
    };
    const done = await waitFor('the continued file', completed(again), 60_000);
    // Chrome 157 forgets the name an extension gave a download it resumes: the file takes the URL's name.
    // The task records where it really is.
    expect(done.output.saved?.path).toMatch(/(Slow file|movie)( \(\d+\))?\.mp4$/);
    const source = slowFileBytes(await syntheticFiles());
    expect(Buffer.compare(new Uint8Array(readFileSync(done.output.saved?.path ?? '')), source)).toBe(0);

    // Quitting Chrome normally cancels its running downloads (and deletes the partial file): the task says so,
    // and Retry downloads the file again.
    const newPage = await browser.newPage();
    await newPage.goto(pageUrl);
    const listed = await detected(again, pageUrl, [SLOW_FILE_PATH]);
    const restarted = await send<{ created: { taskId: string }[] }>(again, 'downloads/start', {
      requests: [{ ...request(listed.tabId, listed.streams[0] as DetectedStream), fileName: 'Slow file again' }],
    });
    const secondId = restarted.created[0]?.taskId ?? '';
    await waitFor('the second download', async () => {
      const task = (await tasks(again)).find((candidate) => candidate.id === secondId);
      return task?.status === 'downloading' && (task.progress?.bytes ?? 0) >= 512 * 1024 ? task : undefined;
    }, 30_000);
    await browser.close();
    await launch();
    again = await extensionPage();
    const failed = await waitFor('the cancelled download', async () => {
      const task = (await tasks(again)).find((candidate) => candidate.id === secondId);
      return task?.status === 'failed' ? task : undefined;
    }, 30_000);
    expect(englishOf(failed.statusMessage ?? '')).toMatch(/because Chrome was closed during the download/);
    await send(again, 'downloads/retry', { taskIds: [secondId] });
    const redone = await waitFor('the downloaded-again file', async () => {
      const task = (await tasks(again)).find((candidate) => candidate.id === secondId);
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'completed' ? task : undefined;
    }, 60_000);
    expect(Buffer.compare(new Uint8Array(readFileSync(redone.output.saved?.path ?? '')), source)).toBe(0);
    await again.close();
  });
  it('continues a file the engine fetches with a Range request after Chrome is killed mid-download (0.6.0)', async () => {
    const pageUrl = `${site.origin}${SLOW_PROTECTED_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    const { tabId, streams } = await detected(ext, pageUrl, [SLOW_PROTECTED_FILE_PATH]);
    const stream = streams[0] as DetectedStream;
    expect(stream.title).toBe(SLOW_PROTECTED_TITLE);
    const started = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [{ ...request(tabId, stream), fileName: 'Protected slow' }] });
    const taskId = started.created[0]?.taskId ?? '';
    const taskIn = async (context: Page) => (await tasks(context)).find((task) => task.id === taskId);

    // Chrome's own download is refused (no Referer): the engine fetches the file, writing it to disk as it comes in.
    const MiB = 1024 * 1024;
    const partway = await waitFor('the engine fetching the file', async () => {
      const task = await taskIn(ext);
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'downloading' && task.progressive?.fetch === 'extension' && (task.progress?.bytes ?? 0) >= 12 * MiB ? task : undefined;
    }, 60_000);
    expect(partway.progress?.bytes).toBeLessThan(24 * MiB);
    expect((await opfsFiles(ext, PARTIAL_DIRECTORY)).sort()).toEqual([`${taskId}.json`, `${taskId}.mp4`]);

    // Chrome ends abruptly mid-download and starts again on the same profile.
    browser.process()?.kill('SIGKILL');
    await new Promise((done) => setTimeout(done, 1500));
    await launch();
    const again = await extensionPage();
    // The page's Referer went with the browser session: play the video again (the run that started meanwhile may
    // have failed for want of it; Retry then continues the file).
    const reopened = await browser.newPage();
    await reopened.goto(pageUrl);
    await detected(again, pageUrl, [SLOW_PROTECTED_FILE_PATH]);
    const settled = await waitFor('the interrupted file', async () => {
      const task = await taskIn(again);
      return task?.status === 'failed' || task?.status === 'completed' ? task : undefined;
    }, 60_000);
    if (settled.status === 'failed') expect(await send(again, 'downloads/retry', { taskIds: [taskId] })).toEqual({ retried: 1 });
    const done = await waitFor('the continued file', async () => {
      const task = await taskIn(again);
      if (task?.status === 'failed' && settled.status !== 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'completed' ? task : undefined;
    }, 60_000);
    expect(Buffer.compare(new Uint8Array(readFileSync(done.output.saved?.path ?? '')), slowProtectedBytes(await syntheticFiles()))).toBe(0);

    // It went on from what was on disk (whole 8 MiB write parts), with the page as Referer and the ETag as If-Range.
    // (A run that started before the page was open again asked without the Referer and was refused: the file stayed.)
    const continued = site.requests.filter((entry) => entry.path === SLOW_PROTECTED_FILE_PATH && entry.ifRange !== undefined);
    expect(continued.some((entry) => entry.referer === pageUrl)).toBe(true);
    for (const entry of continued) {
      expect(entry.ifRange).toBe(SLOW_PROTECTED_ETAG);
      const from = Number(/^bytes=(\d+)-$/.exec(entry.range ?? '')?.[1]);
      expect(from).toBeGreaterThanOrEqual(8 * MiB);
      expect(from % (8 * MiB)).toBe(0);
    }
    // Saved: the file and its record are gone from the extension's storage.
    await waitFor('the file deleted', async () => ((await opfsFiles(again, PARTIAL_DIRECTORY)).some((name) => name.startsWith(taskId)) ? undefined : true), 30_000);
    await again.close();
  });

  it('checks a video on another page of a server while a download from it holds its Referer rule (1.2.3)', async () => {
    // The engine fetches the slow protected file with its page as Referer: its header rule holds the server for the whole download.
    const filesUrl = `${site.origin}${SLOW_PROTECTED_PAGE_PATH}`;
    const filesPage = await browser.newPage();
    await filesPage.goto(filesUrl);
    const ext = await extensionPage();
    const { tabId, streams } = await detected(ext, filesUrl, [SLOW_PROTECTED_FILE_PATH]);
    const started = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', {
      requests: [{ ...request(tabId, streams[0] as DetectedStream), fileName: 'Held rule' }],
    });
    const taskId = started.created[0]?.taskId ?? '';
    const taskIn = async () => (await tasks(ext)).find((task) => task.id === taskId);
    await waitFor('the engine fetching the file', async () => {
      const task = await taskIn();
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'downloading' && task.progressive?.fetch === 'extension' && (task.progress?.bytes ?? 0) > 0 ? task : undefined;
    }, 60_000);

    // Another page of the same server, with another Referer that its protected stream needs: checked at once, not after the download.
    const demoUrl = `${site.origin}/download`;
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    await detected(ext, demoUrl, ['/download/plain/plain.m3u8', '/download/protected/protected.m3u8']);
    const meanwhile = await taskIn();
    expect(meanwhile?.status).toBe('downloading');
    expect(meanwhile?.progress?.bytes ?? 0).toBeLessThan(24 * 1024 * 1024);

    // The download itself kept its own Referer and completes.
    const done = await waitFor('the held-rule file', async () => {
      const task = await taskIn();
      if (task?.status === 'failed') throw new Error(JSON.stringify(task.statusMessage));
      return task?.status === 'completed' ? task : undefined;
    }, 60_000);
    expect(Buffer.compare(new Uint8Array(readFileSync(done.output.saved?.path ?? '')), slowProtectedBytes(await syntheticFiles()))).toBe(0);
    await Promise.all([filesPage.close(), demo.close(), ext.close()]);
  });

  it('detects nothing on a blocked site and says so in the popup (0.8.0)', async ({ skip }) => {
    const pageUrl = `http://${BLOCKED_HOST}:${new URL(site.origin).port}/download`;
    const before = site.requests.length;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    expect(new URL(page.url()).hostname).toBe(BLOCKED_HOST);
    const ext = await extensionPage();
    // The demo player loads its manifests; give detection time it would need to list them.
    await waitFor('the page to load its manifests', () =>
      Promise.resolve(site.requests.slice(before).some((entry) => entry.path === '/download/plain/plain.m3u8') || undefined),
    );
    await new Promise((done) => setTimeout(done, 2_000));
    const found = await ext.evaluate(async (pageUrl) => {
      const [tab] = (await chrome.tabs.query({})).filter((candidate) => candidate.url === pageUrl);
      if (tab?.id === undefined) return undefined;
      const key = `detections:${tab.id}`;
      const stored = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined;
      return { streams: stored?.streams ?? [], badge: await chrome.action.getBadgeText({ tabId: tab.id }) };
    }, pageUrl);
    expect(found).toEqual({ streams: [], badge: '' });
    // The popup, opened for that tab, explains why.
    skip(chromeMajor < POPUP_WINDOW_CHROME, `the popup window needs Chrome ${POPUP_WINDOW_CHROME}+`);
    await page.bringToFront();
    const known = new Set(browser.targets());
    const worker = await (await serviceWorker()).worker();
    await worker?.evaluate(() => chrome.action.openPopup());
    const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
    const popup = await popupTarget.asPage();
    await popup.waitForFunction(() => document.body.innerText.includes('This site is not supported'), { timeout: 10_000 });
    await popup.close();
    await page.close();
    await ext.close();
  });

  it('lists the VOD of a page that also plays a live channel, never the live, however often it reloads (0.4.0)', async () => {
    const pageUrl = `${site.origin}${LIVE_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    await page.waitForSelector('body[data-done="true"]', { timeout: 60_000 });
    const { tabId } = await detected(ext, pageUrl, [LIVE_VOD_PATH]);
    // Inspections still under way (if any) end within moments.
    await new Promise((done) => setTimeout(done, 1_500));
    const listed = await ext.evaluate(async (key) => {
      const stored = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined;
      return (stored?.streams ?? []).map((stream) => new URL(stream.url).pathname);
    }, `detections:${tabId}`);
    expect(listed).toEqual([LIVE_VOD_PATH]);
    expect(await ext.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('1');
    // The page's reloads, plus the extension's inspection of the first one (a few more at most, if reloads came in while it ran).
    const liveRequests = site.requests.filter((entry) => entry.path === LIVE_PATH).length;
    expect(liveRequests).toBeGreaterThanOrEqual(LIVE_RELOADS + 1);
    expect(liveRequests).toBeLessThanOrEqual(LIVE_RELOADS + 3);
    await page.close();
    await ext.close();
  });

  it('hides an ad and a hover preview from the badge and the popup until asked, and lists them when the setting is off (1.1.0)', async () => {
    const pageUrl = `${site.origin}${JUNK_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    const { tabId } = await detected(ext, pageUrl, [JUNK_VIDEO_PATH, JUNK_PREVIEW_PATH, JUNK_AD_PATH]);
    const marks = await waitFor('the junk marks', async () => {
      const stored = await ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
      const byPath = Object.fromEntries(stored.map((stream) => [new URL(stream.url).pathname, stream.hidden ?? 'listed']));
      return Object.keys(byPath).length === 3 && byPath[JUNK_PREVIEW_PATH] === 'short-clip' ? byPath : undefined;
    });
    expect(marks).toEqual({ [JUNK_VIDEO_PATH]: 'listed', [JUNK_PREVIEW_PATH]: 'short-clip', [JUNK_AD_PATH]: 'ad-host' });
    const badge = () => ext.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    expect(await badge()).toBe('1');

    if (chromeMajor >= POPUP_WINDOW_CHROME) {
      await page.bringToFront();
      const known = new Set(browser.targets());
      const worker = await (await serviceWorker()).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
      const popup = await popupTarget.asPage();
      await popup.waitForFunction(() => document.body.innerText.includes('2 hidden as likely ads or previews'), { timeout: 10_000 });
      expect(await popup.$$eval('li[data-stream-id]', (rows) => rows.length)).toBe(1);
      await popup.click('#hidden-streams-toggle');
      // The hidden ones open in their own section after the list (1.2.2).
      await popup.waitForFunction(() => document.querySelectorAll('#hidden-streams li[data-stream-id]').length === 2, { timeout: 10_000 });
      expect(await popup.$eval('#hidden-streams', (section) => (section as HTMLElement).innerText)).toContain('Likely an ad');
      await popup.close();
    }

    // Settings → Hide ads and previews off: every video counts again; back on afterwards.
    const setHideJunk = (value: boolean) =>
      ext.evaluate(
        async (key, value) => {
          const current = ((await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined) ?? {};
          await chrome.storage.local.set({ [key]: { ...current, hideJunk: value } });
        },
        STORAGE_KEYS.settings,
        value,
      );
    try {
      await setHideJunk(false);
      await waitFor('the badge to count every video', async () => ((await badge()) === '3' ? true : undefined), 10_000);
    } finally {
      await setHideJunk(true);
    }
    await waitFor('the badge to leave the hidden out again', async () => ((await badge()) === '1' ? true : undefined), 10_000);
    await page.close();
    await ext.close();
  });

  it('lists a file once whose link is signed anew on every request, hides such an ad, and keeps both away once removed (1.6.2)', async () => {
    const pageUrl = `${site.origin}${SIGNED_PAGE_PATH}`;
    const page = await browser.newPage();
    await page.goto(pageUrl);
    const ext = await extensionPage();
    const paths = [SIGNED_VIDEO_PATH, SIGNED_AD_PATH, SIGNED_OTHER_PATH];
    const { tabId } = await detected(ext, pageUrl, paths);
    const rows = async () => {
      const stored = await ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
      return Object.fromEntries(stored.map((stream) => [new URL(stream.url).pathname, stream]));
    };
    const shown = (list: Record<string, DetectedStream>) => Object.fromEntries(Object.entries(list).map(([path, { title, hidden, status }]) => [path, [hidden ?? 'listed', status, ...(hidden === undefined ? [title] : [])]]));
    const once = {
      [SIGNED_VIDEO_PATH]: ['listed', 'ready', SIGNED_TITLE],
      [SIGNED_AD_PATH]: ['ad-host', 'ready'],
      [SIGNED_OTHER_PATH]: ['listed', 'ready', 'A film'],
    };
    const targets = () => new Set(site.requests.filter(({ path }) => /^\/files\/signed\/t\d/.test(path)).map(({ path }) => path));
    /** The player's own address and the one the check of its link led to. */
    const settled = (count: number) => waitFor('both links of the talk to be checked', async () => (targets().size >= count && Object.values(await rows()).every(({ status }) => status === 'ready') ? true : undefined), 15_000);
    await settled(2);
    expect(shown(await rows())).toEqual(once);
    expect(await ext.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('2');

    // Loaded again, under a new address: still the same rows.
    const before = await rows();
    const known = targets().size;
    await page.bringToFront();
    await page.evaluate('again()');
    await settled(known + 1);
    await new Promise((done) => setTimeout(done, 1000));
    const after = await rows();
    expect(shown(after)).toEqual(once);
    expect(Object.values(after).map(({ id }) => id).sort()).toEqual(Object.values(before).map(({ id }) => id).sort());

    const talk = after[SIGNED_VIDEO_PATH]!;
    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests: [request(tabId, talk)] });
    expect(started.failed).toEqual([]);
    const task = await waitFor('the saved talk', async () => (await tasks(ext)).find((entry) => entry.id === started.created[0]?.taskId && entry.status === 'completed'), 30_000);
    expect(Buffer.compare(readFileSync(task.output.saved?.path ?? ''), withLength((await syntheticFiles()).mp4Fragmented, 26_000))).toBe(0);

    // Removed: neither the known addresses nor a new one brings them back.
    for (const path of [SIGNED_VIDEO_PATH, SIGNED_AD_PATH]) await send(ext, 'detections/remove', { tabId, streamId: after[path]!.id });
    expect(Object.keys(await rows())).toEqual([SIGNED_OTHER_PATH]);
    const last = targets().size;
    await page.bringToFront();
    await page.evaluate('again()');
    await waitFor('the page to load them again', () => Promise.resolve(targets().size > last ? true : undefined), 10_000);
    await new Promise((done) => setTimeout(done, 1500));
    expect(Object.keys(await rows())).toEqual([SIGNED_OTHER_PATH]);
    await page.close();
    await ext.close();
  });

  it('saves into the Downloads subfolder set in Settings, and Remove all empties the Completed tab, keeping the files (0.4.0)', async () => {
    const ext = await extensionPage();
    const clickTab = (name: string) =>
      ext.evaluate((name) => {
        [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith(name))?.click();
      }, name);
    const clickButton = (selector: string, text: string) =>
      ext.evaluate(
        (selector, text) => {
          const root = document.querySelector(selector);
          [...(root?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.trim() === text)?.click();
        },
        selector,
        text,
      );
    const storedFolder = () =>
      ext.evaluate(async (key) => ((await chrome.storage.local.get(key))[key] as { downloadFolder?: string } | undefined)?.downloadFolder, STORAGE_KEYS.settings);

    // The real Settings tab: a backslash path with Vietnamese letters, saved in the form Chrome accepts.
    await clickTab('Settings');
    await ext.waitForSelector('#download-folder');
    await ext.type('#download-folder', 'StreamGrab\\Phim Việt');
    await ext.keyboard.press('Enter');
    await waitFor('the saved folder', async () => ((await storedFolder()) === 'StreamGrab/Phim Việt' ? true : undefined), 10_000);
    const folder = join(profile, 'Downloads', 'StreamGrab', 'Phim Việt');

    const filesUrl = `${site.origin}${PROGRESSIVE_PAGE_PATH}?folder`;
    const demoUrl = `${site.origin}/download?folder`;
    const filesPage = await browser.newPage();
    await filesPage.goto(filesUrl);
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    const file = await detected(ext, filesUrl, ['/files/sample.webm']);
    const hls = await detected(ext, demoUrl, ['/download/plain/plain.m3u8']);
    const requests = [request(file.tabId, file.streams[0] as DetectedStream), request(hls.tabId, hls.streams[0] as DetectedStream)];
    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests });
    expect(started.failed).toEqual([]);
    const ids = started.created.map((created) => created.taskId);
    const finished = await waitFor('two videos saved in the subfolder', async () => {
      const list = (await tasks(ext)).filter((task) => ids.includes(task.id));
      const failed = list.find((task) => task.status === 'failed');
      if (failed) throw new Error(`${failed.source.title} failed: ${englishOf(failed.statusMessage ?? '')}`);
      return list.length === 2 && list.every((task) => task.status === 'completed') ? list : undefined;
    });
    // Chrome's own download (WebM) and a merged video (Blob from the offscreen document) alike.
    for (const task of finished) {
      expect(task.output.saved?.path.startsWith(join(folder, task.output.baseName))).toBe(true);
      expect(existsSync(task.output.saved?.path ?? '')).toBe(true);
    }

    const saved = (await tasks(ext)).filter((task) => task.status === 'completed').map((task) => task.output.saved?.path ?? '');
    expect(saved.length).toBeGreaterThanOrEqual(2);
    await clickTab('Completed');
    await waitFor('the Completed tab', async () => ((await ext.evaluate(() => document.querySelectorAll('li').length)) === saved.length ? true : undefined));
    await clickButton('main', 'Remove all');
    await ext.waitForSelector('[role="alertdialog"]');
    expect(await ext.evaluate(() => document.activeElement?.textContent)).toBe('Cancel');
    await clickButton('[role="alertdialog"]', 'Remove all');
    await waitFor('an empty Completed tab', async () =>
      (await ext.evaluate(() => document.body.innerText.includes('No completed downloads'))) ? true : undefined,
    );
    expect((await tasks(ext)).filter((task) => task.status === 'completed')).toEqual([]);
    expect(saved.every((path) => existsSync(path))).toBe(true);

    // Back to the default for whatever runs next. (The popup tab is behind the video pages: no mouse clicks,
    // whose visibility check never ends in a background tab.)
    await ext.bringToFront();
    await clickTab('Settings');
    await ext.waitForSelector('#download-folder');
    await ext.evaluate(() => {
      document.querySelector<HTMLInputElement>('#download-folder')?.select();
    });
    await ext.keyboard.press('Backspace');
    await ext.keyboard.press('Enter');
    await waitFor('the default folder', async () => ((await storedFolder()) === '' ? true : undefined), 10_000);
    await filesPage.close();
    await demo.close();
    await ext.close();
  });

  it('says "File missing" for a deleted file, and opens Downloads for a download Chrome forgot (1.6.2)', async () => {
    const ext = await extensionPage();
    const pageUrl = `${site.origin}${PROGRESSIVE_PAGE_PATH}?forgotten`;
    const filesPage = await browser.newPage();
    await filesPage.goto(pageUrl);
    const found = await detected(ext, pageUrl, ['/files/sample.mp4', '/files/sample.webm']);
    // Typed with the ending of a video, which the file gets from its container.
    const names = ['Clip to delete.mp4', 'Clip to keep.WEBM'];
    const requests = found.streams.map((stream, index) => ({ ...request(found.tabId, stream), fileName: names[index] ?? '' }));
    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests });
    expect(started.failed).toEqual([]);
    const ids = started.created.map((created) => created.taskId);
    const [gone, kept] = await waitFor('two videos saved', async () => {
      const list = (await tasks(ext)).filter((task) => ids.includes(task.id));
      return list.length === 2 && list.every((task) => task.status === 'completed') ? ids.map((id) => list.find((task) => task.id === id)) : undefined;
    });
    expect([gone?.output.saved?.path, kept?.output.saved?.path]).toEqual([
      join(profile, 'Downloads', 'Clip to delete.mp4'),
      join(profile, 'Downloads', 'Clip to keep.webm'),
    ]);

    // Chrome looks at the disk at most every 10 s per download, and saving them just made it look.
    await new Promise((done) => setTimeout(done, 11_000));
    rmSync(join(profile, 'Downloads', 'Clip to delete.mp4'));
    // Recorded instead of done: no window or notification of the computer that runs the test.
    await ext.evaluate(() => {
      const calls: unknown[][] = [];
      Object.assign(window, { calls });
      chrome.downloads.show = (id: number) => {
        calls.push(['show', id]);
      };
      chrome.downloads.showDefaultFolder = () => {
        calls.push(['folder']);
      };
      chrome.notifications.create = ((id: string, options: { title: string; message: string }) => {
        calls.push(['notification', options.title, options.message]);
        return Promise.resolve(id);
      }) as unknown as typeof chrome.notifications.create;
    });
    const calls = () => ext.evaluate(() => (window as unknown as { calls: unknown[][] }).calls);
    const clickTab = (name: string) =>
      ext.evaluate((name) => {
        [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith(name))?.click();
      }, name);
    /** The row of a video: what it says, and whether it offers Show in folder. */
    const row = (name: string) =>
      ext.evaluate((name) => {
        const item = [...document.querySelectorAll('li')].find((li) => li.innerHTML.includes(name));
        if (!item) return undefined;
        return { missing: item.textContent?.includes('File missing') ?? false, show: [...item.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Show in folder') };
      }, name);
    const show = (name: string) =>
      ext.evaluate((name) => {
        const item = [...document.querySelectorAll('li')].find((li) => li.innerHTML.includes(name));
        [...(item?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.trim() === 'Show in folder')?.click();
      }, name);

    // The first opening of each tab: Chrome's look at the disk ends after its first answer.
    for (const tab of ['Queue', 'Completed']) {
      await clickTab(tab);
      await waitFor(`File missing in ${tab}`, async () => ((await row('Clip to delete'))?.missing ? true : undefined), 10_000);
      expect(await row('Clip to delete')).toEqual({ missing: true, show: false });
      expect(await row('Clip to keep')).toEqual({ missing: false, show: true });
    }
    await show('Clip to keep');
    await waitFor('the file shown', async () => ((await calls()).length > 0 ? true : undefined), 10_000);
    expect(await calls()).toEqual([['show', kept?.output.downloadId]]);

    // "Clear all" of chrome://downloads, for the file that is kept.
    await ext.evaluate((id) => chrome.downloads.erase({ id }), kept?.output.downloadId ?? 0);
    for (const tab of ['Completed', 'Queue']) {
      await clickTab(tab);
      await waitFor(`the row of ${tab}`, () => row('Clip to keep'), 10_000);
      await ext.evaluate(() => {
        (window as unknown as { calls: unknown[][] }).calls.length = 0;
      });
      await show('Clip to keep');
      await ext.waitForFunction(() => document.querySelector('[role="status"]')?.textContent?.includes('Clip to keep.webm'), { polling: 100, timeout: 10_000 });
      expect(await calls()).toEqual([['notification', "Chrome's download list was cleared", expect.stringContaining('Clip to keep.webm')], ['folder']]);
    }
    expect(existsSync(join(profile, 'Downloads', 'Clip to keep.webm'))).toBe(true);
    await filesPage.close();
    await ext.close();
  });

  it('says there is nothing to detect on a page that is not a web page (1.6.2)', async ({ skip }) => {
    skip(chromeMajor < POPUP_WINDOW_CHROME, `the popup window needs Chrome ${POPUP_WINDOW_CHROME}+`);
    const page = await browser.newPage();
    const popupText = async (url: string): Promise<string> => {
      await page.goto(url);
      await page.bringToFront();
      const known = new Set(browser.targets());
      const worker = await (await serviceWorker()).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const target = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
      const popup = await target.asPage();
      await popup.waitForFunction(() => /Nothing to detect here|No streams detected/.test(document.body.innerText), { polling: 100, timeout: 10_000 });
      const text = await popup.evaluate(() => document.body.innerText);
      await popup.close();
      return text;
    };
    expect(await popupText('chrome://version')).toContain('Nothing to detect here');
    expect(await popupText('about:blank')).toContain('Nothing to detect here');
    expect(await popupText(`${site.origin}/nothing-here`)).toContain('No streams detected on this page yet');
    await page.close();
  });

  it('ticks subtitles of the Settings languages in the real popup, puts them in the video and saves them as SRT files (0.7.0)', async ({ skip }) => {
    skip(chromeMajor < POPUP_WINDOW_CHROME, `the popup window needs Chrome ${POPUP_WINDOW_CHROME}+`);
    const ext = await extensionPage();
    const settings = () => ext.evaluate(async (key) => (await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined, STORAGE_KEYS.settings);
    await ext.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Settings'))?.click();
    });
    await ext.waitForSelector('#subtitle-languages');
    await ext.type('#subtitle-languages', 'VI');
    await ext.keyboard.press('Enter');
    await ext.evaluate(() => {
      document.querySelector<HTMLInputElement>('input[name="subtitle-mode"][value="both"]')?.click();
    });
    await waitFor(
      'the subtitle settings',
      async () => {
        const stored = await settings();
        return stored?.['subtitleLanguages'] === 'vi' && stored['subtitleMode'] === 'both' ? true : undefined;
      },
      10_000,
    );

    const demoUrl = `${site.origin}/download?subtitles`;
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    const { streams } = await detected(ext, demoUrl, ['/download/subtitled/subtitled.m3u8']);
    const stream = streams[0] as DetectedStream;
    expect(stream.media?.subtitleTracks?.map((track) => track.name)).toEqual(['English', 'Tiếng Việt']);

    // The real popup, opened for the demo tab.
    await demo.bringToFront();
    const known = new Set(browser.targets());
    const worker = await (await serviceWorker()).worker();
    await worker?.evaluate(() => chrome.action.openPopup());
    const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
    const popup = await popupTarget.asPage();
    const row = `li[data-stream-id="${stream.id}"]`;
    const toggle = `${row} button[aria-controls]`;
    await popup.waitForSelector(toggle);
    expect(await popup.$eval(toggle, (button) => button.textContent)).toBe('English · 1 sub');
    await popup.$eval(toggle, (button) => {
      (button as HTMLButtonElement).click();
    });
    await popup.waitForSelector(`${row} fieldset`);
    const subtitleBoxes = () =>
      popup.$$eval(`${row} fieldset`, (fieldsets) =>
        fieldsets
          .filter((fieldset) => fieldset.querySelector('legend')?.textContent === 'Subtitles')
          .flatMap((fieldset) => [...fieldset.querySelectorAll('input')].map((input) => ({ name: input.parentElement?.textContent, checked: input.checked }))),
      );
    expect(await subtitleBoxes()).toEqual([
      { name: 'English', checked: false },
      { name: 'Tiếng Việt', checked: true },
    ]);
    expect(await popup.$eval(row, (item) => item.textContent)).toContain('Added to the video and saved as SRT files next to the video');
    await popup.$$eval(`${row} fieldset input`, (inputs) => {
      inputs
        .find((input) => input.parentElement?.textContent === 'English' && input.closest('fieldset')?.querySelector('legend')?.textContent === 'Subtitles')
        ?.click();
    });
    expect(await popup.$eval(toggle, (button) => button.textContent)).toBe('English · 2 subs');
    await popup.$eval(`${row} button[aria-label^="Download "]`, (button) => {
      button.click();
    });

    const task = await waitFor('the subtitled video and its subtitle files', async () => {
      const found = (await tasks(ext)).find((candidate) => candidate.source.streamId === stream.id);
      if (found?.status === 'failed') throw new Error(`failed: ${englishOf(found.statusMessage ?? '')}`);
      return found?.status === 'completed' ? found : undefined;
    });
    expect(task.output).toMatchObject({ subtitleMode: 'both', subtitleFormat: 'srt' });
    const video = task.output.saved?.path ?? '';
    const base = video.replace(/\.(mp4|mkv)$/, '');
    const files = (task.output.subtitles ?? []).map((entry) => {
      const language = task.selection.subtitles?.find((subtitle) => subtitle.id === entry.trackId)?.language ?? '';
      expect(entry.embedded).toBe(true);
      expect(entry.saved?.path).toBe(`${base}.${language}.srt`);
      return { language, text: readFileSync(entry.saved?.path ?? '', 'utf8') };
    });
    // In the order picked: the Settings language first, then the one ticked.
    expect(files.map((file) => file.language)).toEqual(['vi', 'en']);
    const vietnamese = files[0]?.text ?? '';
    expect(vietnamese).toContain('Dòng tiếng Việt số 1\r\n');
    expect(vietnamese).toMatch(/^1\r\n00:00:0\d,\d{3} --> 00:00:0\d,\d{3}\r\n/);
    // A cue every 20 s of the 8-minute video.
    expect(vietnamese.match(/ --> /g)?.length).toBe(DEMO_SECONDS / 20);
    expect(files[1]?.text).toContain('English line 24');

    // Inside the video too: two subtitle streams with their languages.
    const name = `saved.${video.endsWith('.mkv') ? 'mkv' : 'mp4'}`;
    const probe = await ffmpeg.run({
      tool: 'ffprobe',
      args: ['-hide_banner', '-v', 'error', '-show_streams', '-select_streams', 's', '-of', 'json', `/in/${name}`],
      inputs: [{ name, data: new Blob([new Uint8Array(readFileSync(video))]) }],
      outputs: [],
    });
    const embedded = (JSON.parse(probe.stdout) as { streams: { tags?: Record<string, string> }[] }).streams;
    expect(embedded.map((subtitle) => subtitle.tags?.['language'])).toEqual(['vie', 'eng']);

    // The Completed tab names them.
    await popup.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Completed'))?.click();
    });
    await waitFor(
      'the subtitles in the Completed tab',
      async () =>
        (await popup.evaluate(() => document.body.innerText)).includes('Subtitles: Tiếng Việt (in video, .srt), English (in video, .srt)') ? true : undefined,
      10_000,
    );

    // Back to the defaults for whatever runs next.
    await ext.evaluate(async (key) => {
      const current = (await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined;
      await chrome.storage.local.set({ [key]: { ...current, subtitleLanguages: '', subtitleMode: 'file' } });
    }, STORAGE_KEYS.settings);
    await popup.close();
    await demo.close();
    await ext.close();
  });

  it('offers a WebVTT file the player loads on its own with the HLS video, and saves and embeds it (0.7.2)', async () => {
    const ext = await extensionPage();
    const setMode = (mode: string) =>
      ext.evaluate(
        async (key, mode) => {
          const current = (await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined;
          await chrome.storage.local.set({ [key]: { ...current, subtitleMode: mode } });
        },
        STORAGE_KEYS.settings,
        mode,
      );
    await setMode('both');

    const demoUrl = `${site.origin}/download?stream=sidecar`;
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    // Found, then timed as the page's player shows it (its hidden track moves the cues).
    const stream = await waitFor('the sidecar video with its page subtitle file, timed by the player', async () => {
      const { streams } = await detected(ext, demoUrl, ['/download/sidecar/sidecar.m3u8']);
      const found = streams[0];
      return found?.media?.subtitleTracks?.[0]?.offsetSec !== undefined ? found : undefined;
    }, 30_000);
    expect(stream.media?.subtitleTracks).toEqual([
      { id: 'page-0', name: 'Chinese', language: 'zh', isDefault: false, url: `${site.origin}${SIDECAR_SUBTITLE_PATH}`, offsetSec: SIDECAR_CUE_SHIFT_SEC },
    ]);
    expect(stream.media?.variants.every((variant) => variant.subtitleTrackIds?.includes('page-0'))).toBe(true);

    const { tabId } = await detected(ext, demoUrl, ['/download/sidecar/sidecar.m3u8']);
    const started = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', {
      requests: [{ ...request(tabId, stream), subtitleTrackIds: ['page-0'], fileName: 'Sidecar' }],
    });
    const taskId = started.created[0]?.taskId ?? '';
    const task = await waitFor('the video with its page subtitles', async () => {
      const found = (await tasks(ext)).find((candidate) => candidate.id === taskId);
      if (found?.status === 'failed') throw new Error(`failed: ${englishOf(found.statusMessage ?? '')}`);
      return found?.status === 'completed' ? found : undefined;
    });
    const video = task.output.saved?.path ?? '';
    const [entry] = task.output.subtitles ?? [];
    expect(entry).toMatchObject({ trackId: 'page-0', embedded: true });
    expect(entry?.saved?.path).toBe(`${video.replace(/\.(mp4|mkv)$/, '')}.zh.srt`);
    const text = readFileSync(entry?.saved?.path ?? '', 'utf8');
    // Where the player shows it: the file's 5 s plus the player's shift; one cue every 20 s.
    const first = /^1\r\n00:00:(\d\d),(\d{3}) --> [^\r]+\r\n中文字幕 1\r\n/.exec(text);
    expect(Number(first?.[1]) + Number(first?.[2]) / 1000).toBeCloseTo(5 + SIDECAR_CUE_SHIFT_SEC, 1);
    expect(text.match(/ --> /g)?.length).toBe(DEMO_SECONDS / 20);

    const name = `saved.${video.endsWith('.mkv') ? 'mkv' : 'mp4'}`;
    const probe = await ffmpeg.run({
      tool: 'ffprobe',
      args: ['-hide_banner', '-v', 'error', '-show_streams', '-select_streams', 's', '-of', 'json', `/in/${name}`],
      inputs: [{ name, data: new Blob([new Uint8Array(readFileSync(video))]) }],
      outputs: [],
    });
    const embedded = (JSON.parse(probe.stdout) as { streams: { tags?: Record<string, string> }[] }).streams;
    expect(embedded.map((subtitle) => subtitle.tags?.['language'])).toEqual(['zho']);

    await setMode('file');
    await demo.close();
    await ext.close();
  });

  it('lists a DASH manifest sent as JSON with one quality per height, and downloads it: inline init segments, two segment styles (1.4.2)', async () => {
    const demoUrl = `${site.origin}/download?stream=json`;
    const demo = await browser.newPage();
    await demo.goto(demoUrl);
    const ext = await extensionPage();
    const { tabId, streams } = await detected(ext, demoUrl, [JSON_PLAYLIST_PATH]);
    const [stream] = streams;
    if (!stream) throw new Error('the JSON playlist was not listed');
    // Listed without the player's omit parameter (so every codec shows), the rest of its query kept.
    expect(stream.protocol).toBe('dash');
    expect(stream.url).toBe(`${site.origin}${JSON_PLAYLIST_PATH}?pathsig=SIG&r=dXM%3D`);
    // The AV1 copy of the 360p video is in the JSON without omit, but H.264 wins its height.
    expect(stream.media?.variants.map((variant) => [variant.height, variant.videoCodec])).toEqual([
      [360, 'avc1.640014'],
      [180, 'avc1.640014'],
    ]);
    expect(stream.media?.audioTracks.map((track) => [track.codec, track.isDefault])).toEqual([['mp4a.40.2', true]]);

    const started = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests: [request(tabId, stream)] });
    expect(started.failed).toEqual([]);
    const taskId = started.created[0]?.taskId ?? '';
    const task = await waitFor('the JSON playlist video saved', async () => {
      const found = (await tasks(ext)).find((candidate) => candidate.id === taskId);
      if (found?.status === 'failed') throw new Error(`failed: ${englishOf(found.statusMessage ?? '')}`);
      return found?.status === 'completed' ? found : undefined;
    });
    const probe = await probeFile(task.output.saved?.path ?? '');
    expect(probe?.streams.map((entry) => `${entry.kind}:${entry.codec}`)).toEqual(['video:h264', 'audio:aac']);
    expect(probe?.streams[0]).toMatchObject({ width: 640, height: 360 });
    expect(probe?.durationSec).toBeCloseTo(DEMO_SECONDS, -1);
    // The video came as segment.m4s (told apart by their query), the audio as byte ranges named in the path.
    const media = site.requests.filter((entry) => entry.path.startsWith('/download/json/') && !entry.path.endsWith('/playlist.json'));
    expect(media.filter((entry) => entry.path.endsWith('/segment.m4s')).length).toBeGreaterThan(0);
    expect(media.filter((entry) => entry.path.includes('/range/prot/')).length).toBeGreaterThan(0);
    await demo.close();
    await ext.close();
  });

  it('makes a preview picture from each source a page gives, and the popup tile shows it (1.2.0)', async () => {
    const ext = await extensionPage();
    const h264 = await ext.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"'));
    const imageType: unknown = expect.stringMatching(/^image\/(webp|jpeg)$/);
    const results: Partial<Record<PreviewCaseName, unknown>> = {};
    const expected: Partial<Record<PreviewCaseName, unknown>> = {};
    let posterTab: { page: Page; tabId: number; streamId: string } | undefined;
    for (const item of PREVIEW_CASES) {
      const pageUrl = `${site.origin}${item.path}`;
      const page = await browser.newPage();
      await page.goto(pageUrl);
      await page.bringToFront();
      if (item.name === 'player' || item.name === 'ad-slot' || item.name === 'file') {
        await page.waitForSelector('body[data-playing="true"]', { timeout: 30_000 });
      }
      const streamPath = (await page.$eval('body', (body) => body.dataset['stream'])) ?? item.stream;
      const { tabId, streams } = await detected(ext, pageUrl, [streamPath]);
      const stream = streams[0];
      if (!stream) throw new Error(`no stream on ${item.path}`);
      if (item.name === 'ad-slot') {
        // The audio playlist the player loads belongs to the master, though the parser keeps one rendition per name.
        const listed = () =>
          ext.evaluate(async (key) => {
            const stored = (await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined;
            return (stored?.streams ?? []).map((candidate) => new URL(candidate.url).pathname);
          }, `detections:${tabId}`);
        await new Promise((done) => setTimeout(done, 1_000));
        expect(await listed()).toEqual([streamPath]);
      }
      results[item.name] = await askPreview(ext, tabId, stream.id);
      // Without H.264 (Chrome 116) no fMP4 segment plays in MSE: the icon.
      const source = item.expected === 'segment-frame' && !h264 ? null : item.expected;
      expected[item.name] =
        source === null
          ? expect.objectContaining({ outcome: 'none', status: 'failed' })
          : expect.objectContaining({ outcome: 'ready', status: 'ready', source, type: imageType });
      if (item.name === 'poster') posterTab = { page, tabId, streamId: stream.id };
      else await page.close();
    }
    expect(results).toEqual(expected);
    // Small pictures of the video, not black frames.
    for (const result of Object.values(results) as { status?: string; size?: number; width?: number; height?: number; colours?: number }[]) {
      if (result.status !== 'ready') continue;
      expect(result.size).toBeLessThanOrEqual(32 * 1024);
      expect(Math.max(result.width ?? 0, result.height ?? 0)).toBeLessThanOrEqual(104);
      expect(result.colours).toBeGreaterThan(8);
    }

    // Page pictures are fetched with the page as Referer (they answer 403 without it); the article's og:image never is.
    const pictureRequests = (name: PreviewCaseName) => site.requests.filter((entry) => entry.path === previewPicturePath(name));
    expect(pictureRequests('poster').some((entry) => entry.referer?.includes('/previews/poster') === true)).toBe(true);
    expect(pictureRequests('video-object').some((entry) => entry.referer?.includes('/previews/video-object') === true)).toBe(true);
    expect(pictureRequests('article-og')).toEqual([]);
    // Every request of the preview for the file from another site carried a Referer, the hidden video's range requests
    // included. Only the detection checks (the first 64 KiB) asked without one (1.4.0: a plain request first), and
    // this server answered them.
    const fileRequests = site.requests.filter((entry) => entry.path.startsWith('/previews/file/clip.'));
    expect(fileRequests.some((entry) => entry.referer !== undefined)).toBe(true);
    expect(fileRequests.filter((entry) => entry.referer === undefined).every((entry) => entry.range === 'bytes=0-65535')).toBe(true);

    if (!posterTab) throw new Error('the poster page was not kept');
    // Asked again: answered from the cache, nothing fetched.
    const before = site.requests.length;
    expect(await askPreview(ext, posterTab.tabId, posterTab.streamId)).toMatchObject({ outcome: 'ready', source: 'poster' });
    expect(site.requests.slice(before).filter((entry) => entry.path.startsWith('/previews/pictures/'))).toEqual([]);

    // The real popup shows the cached picture in the Detected tile.
    if (chromeMajor >= POPUP_WINDOW_CHROME) {
      await posterTab.page.bringToFront();
      const known = new Set(browser.targets());
      const worker = await (await serviceWorker()).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
      const popup = await popupTarget.asPage();
      await popup.waitForSelector('[data-preview="ready"] img[src^="blob:"]', { timeout: 15_000 });
      await popup.close();
    }
    await posterTab.page.close();
    await ext.close();
  });

  it('makes a poster picture before the popup opens, without cookies or Referer, and leaves a refused one to the popup (1.2.4)', async () => {
    const ext = await extensionPage();
    const background = (path: string) => site.requests.filter((entry) => entry.path === path && entry.referer === undefined);
    const load = async (name: BackgroundVideo) => {
      const pageUrl = `${site.origin}${backgroundPagePath(name)}`;
      const page = await browser.newPage();
      await page.goto(pageUrl);
      const path = (await page.$eval('body', (body) => body.dataset['stream'])) ?? '';
      const { tabId, streams } = await detected(ext, pageUrl, [path]);
      const stream = streams[0];
      if (!stream) throw new Error(`no stream on ${pageUrl}`);
      return { page, tabId, stream };
    };

    // Nothing asked: the service worker makes the open poster's picture by itself.
    const open = await load('open');
    expect(await waitFor('the picture made in the background', async () => {
      const record = await cachedPreview(ext, open.stream.id);
      return record?.status === 'ready' ? record : undefined;
    }, 30_000)).toEqual({ status: 'ready', source: 'poster' });
    // One request, without the page's cookie (its own requests carry it) and without Referer.
    expect(site.requests.some((entry) => entry.path.startsWith(backgroundPagePath('open')) && entry.cookie?.includes(BACKGROUND_COOKIE) === true)).toBe(true);
    const openRequests = background(backgroundPosterPath('open'));
    expect(openRequests).toHaveLength(1);
    expect(openRequests[0]?.cookie).toBeUndefined();
    // Asked: answered from the cache, no request.
    const before = site.requests.length;
    expect(await askPreview(ext, open.tabId, open.stream.id)).toMatchObject({ outcome: 'ready', source: 'poster' });
    expect(site.requests.slice(before).filter((entry) => entry.path.endsWith('.jpg'))).toEqual([]);

    // The guarded poster answers 403 without Referer: tried once, nothing cached, the popup makes it with its rule.
    const guarded = await load('guarded');
    await waitFor('the refused background request', () => Promise.resolve(background(backgroundPosterPath('guarded')).length > 0 ? true : undefined), 30_000);
    await new Promise((done) => setTimeout(done, 500));
    expect(await cachedPreview(ext, guarded.stream.id)).toBeUndefined();
    expect(await askPreview(ext, guarded.tabId, guarded.stream.id)).toMatchObject({ outcome: 'ready', status: 'ready', source: 'poster' });
    expect(background(backgroundPosterPath('guarded'))).toHaveLength(1);
    await open.page.close();
    await guarded.page.close();
    await ext.close();
  });

  it('keeps the frame of a video as it plays before the popup asks: a single-page site, a framed player, after an ad, five a page (1.2.4)', async () => {
    // The extension page first: the video pages must be the tab shown (no frame is taken in a hidden tab).
    const ext = await extensionPage();
    const tabOf = (pageUrl: string) =>
      waitFor('the tab', () => ext.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, pageUrl));
    const listed = (tabId: number) =>
      ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
    const streamOf = (tabId: number, path: string) =>
      waitFor(`the stream ${path}`, async () => (await listed(tabId)).find((stream) => new URL(stream.url).pathname === path));
    const framed = (streamId: string) =>
      waitFor('the frame taken as the video played', async () => {
        const record = await cachedPreview(ext, streamId);
        return record?.status === 'ready' ? record : undefined;
      }, 30_000);
    const open = async (path: string) => {
      const pageUrl = `${site.origin}${path}`;
      const page = await browser.newPage();
      await page.goto(pageUrl);
      await page.bringToFront();
      return { page, tabId: await tabOf(pageUrl) };
    };
    const played = (name: PlayedStream) => playedStreamPath(name);

    // A single-page site: each page's video gets its own frame, no popup asked.
    const spa = await open(playedPagePath('spa'));
    const one = await streamOf(spa.tabId, played('spa-one'));
    expect(await framed(one.id)).toEqual({ status: 'ready', source: 'player' });
    await spa.page.waitForFunction((next) => location.pathname === next, { timeout: 15_000 }, PLAYED_SPA_NEXT);
    const two = await streamOf(spa.tabId, played('spa-two'));
    expect(await framed(two.id)).toEqual({ status: 'ready', source: 'player' });
    // The new page lists its own video only.
    expect((await listed(spa.tabId)).map((stream) => new URL(stream.url).pathname)).toEqual([played('spa-two')]);
    // The cached frame is a picture of the video.
    const picture = await askPreview(ext, spa.tabId, two.id);
    expect(picture).toMatchObject({ outcome: 'ready', source: 'player' });
    expect((picture as { colours?: number }).colours).toBeGreaterThan(8);
    await spa.page.close();

    // A player in a frame from another site.
    const frame = await open(playedPagePath('frame'));
    const framedStream = await streamOf(frame.tabId, played('frame'));
    expect(framedStream.frameId).not.toBe(0);
    expect(await framed(framedStream.id)).toEqual({ status: 'ready', source: 'player' });
    await frame.page.close();

    // An ad plays first in the player's ad slot: hidden from the list, and its frame is never the video's.
    const ad = await open(playedPagePath('ad'));
    const video = await streamOf(ad.tabId, played('ad'));
    await ad.page.waitForSelector('body[data-ad-done="true"]', { timeout: 20_000 });
    // The ad played 3 s, long enough for its frame: the video, not playing yet, has none.
    expect(await cachedPreview(ext, video.id)).toBeUndefined();
    await ad.page.waitForSelector('body[data-playing-video="true"]', { timeout: 20_000 });
    expect(await framed(video.id)).toEqual({ status: 'ready', source: 'player' });
    const adStream = (await listed(ad.tabId)).find((stream) => new URL(stream.url).pathname.includes('/creative.'));
    expect(adStream?.hidden).toBe('ad-host');
    await ad.page.close();

    // A page of autoplaying previews: five frames, however many play (the junk filter, which hides them, off).
    const setHideJunk = (value: boolean) =>
      ext.evaluate(
        async (key, value) => {
          const current = ((await chrome.storage.local.get(key))[key] as Record<string, unknown> | undefined) ?? {};
          await chrome.storage.local.set({ [key]: { ...current, hideJunk: value } });
        },
        STORAGE_KEYS.settings,
        value,
      );
    await setHideJunk(false);
    try {
      const grid = await open(playedPagePath('grid'));
      const h264 = await grid.page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"'));
      const paths = Array.from({ length: PLAYED_GRID_SIZE }, (_, at) => playedGridPath(at, h264));
      const { streams } = await detected(ext, `${site.origin}${playedPagePath('grid')}`, paths);
      const framedCount = async () => {
        let count = 0;
        for (const stream of streams) if ((await cachedPreview(ext, stream.id))?.source === 'player') count += 1;
        return count;
      };
      await waitFor('five frames', async () => ((await framedCount()) >= 5 ? true : undefined), 30_000);
      // Every tile played long enough for a frame: still five.
      await new Promise((done) => setTimeout(done, 4000));
      expect(await framedCount()).toBe(5);
      await grid.page.close();
    } finally {
      await setHideJunk(true);
    }
    // The pages' inspections leave no header rule behind: a rule change would clear the back/forward cache of the next test.
    await waitFor('no header rule', async () => ((await ext.evaluate(() => chrome.declarativeNetRequest.getSessionRules())).length === 0 ? true : undefined), 30_000);
    await ext.close();
  });

  it('lists only the videos of the page shown after Back and Forward: a single-page site and the back/forward cache (1.2.1)', async () => {
    const page = await browser.newPage();
    await page.goto(`${site.origin}${HISTORY_WATCH_PATH}/1`);
    const ext = await extensionPage();
    const { tabId } = await detected(ext, `${site.origin}${HISTORY_WATCH_PATH}/1`, [historyVideoPath(1)]);
    /** Waits until the tab lists exactly these files, inspected. */
    const listIs = (step: string, paths: string[]) =>
      waitFor(
        `the list after ${step}: ${paths.join(', ') || 'empty'}`,
        async () => {
          const streams = await ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
          const listed = streams.map((stream) => new URL(stream.url).pathname).sort();
          return listed.join() === [...paths].sort().join() && streams.every((stream) => stream.status === 'ready') ? true : undefined;
        },
        15_000,
      );

    // The player keeps its position in the URL; the site opens its second page without loading a
    // new document, then Back (to the replaced URL) and Forward.
    await page.evaluate(() => {
      history.replaceState({}, '', `${location.pathname}?t=1`);
      (window as unknown as { openVideo: (n: number) => void }).openVideo(2);
    });
    await listIs('a page opened by the site', [historyVideoPath(2)]);
    await page.goBack();
    await listIs('Back', [historyVideoPath(1)]);
    await page.goForward();
    await listIs('Forward', [historyVideoPath(2)]);

    // A page without a video, then Back: Chrome shows the page before from its back/forward cache,
    // without a request the service worker could see.
    await page.evaluate(() => {
      (window as unknown as { kept: boolean }).kept = true;
      history.replaceState({}, '', `${location.pathname}?t=2`);
    });
    await page.goto(`${site.origin}${HISTORY_PLAIN_PATH}`);
    await listIs('a page without a video', []);
    await page.goBack();
    expect(await page.evaluate(() => (window as unknown as { kept?: boolean }).kept)).toBe(true);
    await listIs('Back from the back/forward cache', [historyVideoPath(2)]);
    await page.close();
    await ext.close();
  });

  it("starts a page's list anew when the site's own service worker answers the page load (1.2.1)", async () => {
    const page = await browser.newPage();
    const first = `${site.origin}${SW_SITE_PATH}/1`;
    await page.goto(first);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, { timeout: 10_000 });
    const ext = await extensionPage();
    const { tabId } = await detected(ext, first, [historyVideoPath(1)]);

    // The next video's page: a new document, answered by the site's service worker.
    await page.goto(`${site.origin}${SW_SITE_PATH}/2`);
    expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).workerStart > 0)).toBe(true);
    await waitFor(
      'the list of the second page only',
      async () => {
        const streams = await ext.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [], `detections:${tabId}`);
        const listed = streams.map((stream) => new URL(stream.url).pathname);
        return listed.join() === historyVideoPath(2) && streams.every((stream) => stream.status === 'ready') ? true : undefined;
      },
      15_000,
    );
    await page.close();
    await ext.close();
  });

  it('switches the theme from Settings and the header without scrolling the popup itself (0.5.0)', async () => {
    const ext = await extensionPage();
    await ext.setViewport({ width: 480, height: 520 });
    await ext.bringToFront();
    const now = () =>
      ext.evaluate(async (key) => ({
        theme: document.documentElement.dataset['theme'],
        stored: ((await chrome.storage.local.get(key))[key] as { theme?: string } | undefined)?.theme,
        // The popup never scrolls as a whole: only <main> does.
        rootScrollTop: document.scrollingElement?.scrollTop,
        headerTop: document.querySelector('header')?.getBoundingClientRect().top,
      }), STORAGE_KEYS.settings);
    const theme = (value: string) => waitFor(`the ${value} theme`, async () => ((await now()).stored === value ? now() : undefined), 10_000);

    await ext.evaluate(() => {
      [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Settings'))?.click();
    });
    await ext.waitForSelector('input[name="theme"]');
    // Settings in sections (1.1.0): headings on one scrolling page, Theme under Appearance.
    expect(await ext.$$eval('main section > h2', (headings) => headings.map((heading) => heading.textContent))).toEqual([
      'Downloads',
      'Subtitles',
      'Detection',
      'Appearance',
    ]);
    expect(await ext.$eval('input[name="theme"]', (input) => input.closest('section')?.querySelector('h2')?.textContent)).toBe('Appearance');
    await ext.evaluate(() => {
      const main = document.querySelector('main');
      if (main) main.scrollTop = main.scrollHeight;
    });
    // Real mouse clicks: they focus the hidden radio, which must sit inside its pill (it used to scroll the popup).
    const pill = (value: string) => ext.$(`label:has(> input[name="theme"][value="${value}"])`);
    const initial = await now();
    await (await pill('dark'))?.click();
    const dark = await theme('dark');
    expect(dark).toMatchObject({ theme: 'dark', rootScrollTop: 0, headerTop: 0 });
    expect(initial.rootScrollTop).toBe(0);

    await ext.click('header button[aria-label="Switch to light theme"]');
    expect(await theme('light')).toMatchObject({ theme: 'light', rootScrollTop: 0, headerTop: 0 });

    await (await pill('system'))?.click();
    expect(await theme('system')).toMatchObject({ rootScrollTop: 0, headerTop: 0 });
    await ext.close();
  });

  it('records the chosen player from its start, its resume seek held, at 4x until the end time; from a chosen start until Stop (1.3.0)', async ({ skip }) => {
    const pageUrl = `${site.origin}${RECORD_PAGE_PATH}`;
    // The extension page first: the player's tab must be the one shown (Chrome pauses a muted video in a hidden tab).
    const ext = await extensionPage();
    const page = await browser.newPage();
    await page.goto(pageUrl);
    await page.bringToFront();
    if (!(await page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"')))) {
      // Chrome for Testing 116 has no H.264 (the Phase 1 spikes recorded WebM players there).
      await page.close();
      await ext.close();
      skip();
      return;
    }
    // A new load (the old document is flagged first) whose player plays.
    const playing = () =>
      page.waitForFunction(() => !(window as unknown as { old?: boolean }).old && document.body.dataset['playing'] === 'true', { timeout: 30_000 });
    const flagOld = () =>
      page.evaluate(() => {
        (window as unknown as { old?: boolean }).old = true;
      });
    const nativeAppend = () => page.evaluate(() => SourceBuffer.prototype.appendBuffer.toString().includes('[native code]'));
    const playerTime = () => page.evaluate(() => (document.getElementById('player') as HTMLVideoElement).currentTime);
    await playing();
    // Asleep: nothing wrapped; the player resumed where the viewer left off.
    expect(await nativeAppend()).toBe(true);
    expect(await playerTime()).toBeGreaterThanOrEqual(RECORD_RESUME_SEC);
    const tabId = await waitFor('the tab', () => ext.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, pageUrl));

    // The popup's "Record from the page" lists the player (not a frame, not live: it has a length).
    const offered = (await send<{ videos: { frameId: number; videoIndex: number; live: boolean; durationSec?: number }[] }>(ext, 'recording/videos', { tabId })).videos;
    expect(offered.find((video) => video.videoIndex === RECORD_VIDEO_INDEX)).toMatchObject({ frameId: 0, live: false });

    const record = async (options: Record<string, unknown>) => {
      await flagOld();
      const before = (await tasks(ext)).length;
      const started = await send<{ taskId: string }>(ext, 'downloads/record', { tabId, frameId: 0, videoIndex: RECORD_VIDEO_INDEX, ...options });
      expect((await tasks(ext)).length).toBe(before + 1);
      return started.taskId;
    };
    const finished = (taskId: string) =>
      waitFor('the saved recording', async () => {
        const task = (await tasks(ext)).find((candidate) => candidate.id === taskId);
        if (task?.status === 'failed') throw new Error(`the recording failed: ${englishOf(task.statusMessage ?? '')}`);
        return task?.status === 'completed' ? task : undefined;
      });

    // 1. From the start, faster, until 16 s: the page reloads armed, its resume seek is held back.
    const first = await record({ endSec: 16, rate: 4 });
    await playing();
    expect(await nativeAppend()).toBe(false);
    expect(await page.evaluate((key) => sessionStorage.getItem(key), RECORD_MARK_KEY)).toBeNull();
    const firstTask = await finished(first);
    expect(firstTask.source.protocol).toBe('player');
    const firstFile = await probeFile(firstTask.output.saved?.path ?? '');
    expect(firstFile?.streams.map((stream) => stream.kind).sort()).toEqual(['audio', 'video']);
    // 0–16 s: the 4 s fragments before the end time, not from the resume position.
    expect(firstFile?.durationSec).toBeGreaterThan(15);
    expect(firstFile?.durationSec).toBeLessThan(17.5);
    // Ended: the player plays on at its own speed.
    expect(await page.evaluate(() => (document.getElementById('player') as HTMLVideoElement).playbackRate)).toBe(1);
    // Its picture (1.3.1): what the player showed, under the task's own stream id, never another recording's.
    expect(firstTask.source.streamId).toBe(`player:${first}`);
    await waitFor('the recording picture', async () => (await tasks(ext)).find((task) => task.id === first)?.recording?.previewAt, 30_000);
    const firstPicture = await askPreview(ext, tabId, firstTask.source.streamId);
    expect(firstPicture).toMatchObject({ outcome: 'ready', source: 'player' });
    expect((firstPicture as { colours?: number }).colours).toBeGreaterThan(8);

    // The next load sleeps again.
    await flagOld();
    await page.reload();
    await playing();
    expect(await nativeAppend()).toBe(true);

    // 2. From a chosen start, until Stop: the hook seeks there itself.
    const second = await record({ startSec: 40, rate: 2 });
    await playing();
    expect(await playerTime()).toBeGreaterThanOrEqual(40);
    const recorded = await waitFor('8 s recorded', async () => {
      const progress = (await tasks(ext)).find((task) => task.id === second)?.progress?.recording;
      return progress && progress.recordedSec >= 8 ? progress.recordedSec : undefined;
    }, 60_000);
    // The Queue tab shows it as a recording, with Stop.
    // Polled by timer: the extension page is in the background, where animation frames never come.
    await ext.evaluate(() => document.querySelector<HTMLElement>('[data-tab="queue"]')?.click());
    await ext.waitForFunction(() => document.body.innerText.includes('Recording ·') && document.body.innerText.includes('Playing at 2×'), { timeout: 15_000, polling: 500 });
    expect((await send<{ stopped: number }>(ext, 'downloads/stop', { taskIds: [second] })).stopped).toBe(1);
    const secondTask = await finished(second);
    const secondFile = await probeFile(secondTask.output.saved?.path ?? '');
    expect(secondFile?.streams.map((stream) => stream.kind).sort()).toEqual(['audio', 'video']);
    // From 40 s on (nothing of 0–40 s), as long as what was recorded up to Stop.
    expect(secondFile?.durationSec).toBeGreaterThanOrEqual(recorded - 4);
    expect(secondFile?.durationSec).toBeLessThan(recorded + 12);

    await page.close();
    await ext.close();
  });

  it("shows a recording's picture in Queue once stored, also of a player in a frame from another site (1.3.1)", async ({ skip }) => {
    const pageUrl = `${site.origin}${RECORD_FRAMED_PATH}`;
    // The extension page first: the player's tab must be the one shown (Chrome pauses a muted video in a hidden tab).
    const ext = await extensionPage();
    const page = await browser.newPage();
    await page.goto(pageUrl);
    await page.bringToFront();
    if (!(await page.evaluate(() => MediaSource.isTypeSupported('video/mp4; codecs="avc1.640014"')))) {
      await page.close();
      await ext.close();
      skip();
      return;
    }
    // The framed player of a new load (the old document is flagged first) plays.
    const playing = () =>
      waitFor('the framed player', async () => {
        const frame = page.frames().find((candidate) => candidate.url().endsWith(RECORD_PAGE_PATH));
        const shown = await frame
          ?.evaluate(() => !(window as unknown as { old?: boolean }).old && document.body.dataset['playing'] === 'true')
          .catch(() => false);
        return shown === true ? frame : undefined;
      }, 30_000);
    const frame = await playing();
    const tabId = await waitFor('the tab', () => ext.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, pageUrl));
    // Listed once the frame told the service worker it shows a video.
    const framed = await waitFor('the framed player in "Record from the page"', async () =>
      (await send<{ videos: { frameId: number; videoIndex: number }[] }>(ext, 'recording/videos', { tabId })).videos.find(
        (video) => video.frameId !== 0 && video.videoIndex === RECORD_VIDEO_INDEX,
      ),
    );

    await frame.evaluate(() => {
      (window as unknown as { old?: boolean }).old = true;
    });
    const { taskId } = await send<{ taskId: string }>(ext, 'downloads/record', { tabId, frameId: framed.frameId, videoIndex: RECORD_VIDEO_INDEX });
    // The real popup's Queue is open before the picture exists: its tile asks again once the task says it is stored.
    let popup: Page | undefined;
    if (chromeMajor >= POPUP_WINDOW_CHROME) {
      const known = new Set(browser.targets());
      const worker = await (await serviceWorker()).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
      popup = await popupTarget.asPage();
      await popup.waitForSelector('[data-tab="queue"]', { timeout: 10_000 });
      await popup.click('[data-tab="queue"]');
    }
    // The tab reloads armed: the frame comes back with a new ID, and the picture is asked of that one.
    await playing();
    await waitFor('the recording picture', async () => (await tasks(ext)).find((task) => task.id === taskId)?.recording?.previewAt, 40_000);
    const recordingFrame = (await tasks(ext)).find((task) => task.id === taskId)?.progress?.recording?.frameId;
    expect(recordingFrame).toBeDefined();
    expect(recordingFrame).not.toBe(framed.frameId);
    const picture = await askPreview(ext, tabId, `player:${taskId}`);
    expect(picture).toMatchObject({ outcome: 'ready', source: 'player' });
    expect((picture as { colours?: number }).colours).toBeGreaterThan(8);
    if (popup) {
      // Its own row (rows of earlier recordings may show pictures too): a recording runs, so it comes first.
      const title = (await tasks(ext)).find((task) => task.id === taskId)?.source.title ?? '';
      expect(title).not.toBe('');
      await popup.waitForFunction(
        (title) => [...document.querySelectorAll('li')].some((row) => row.textContent.includes(title) && row.querySelector('[data-preview="ready"] img[src^="blob:"]') !== null),
        { timeout: 15_000 },
        title,
      );
      await popup.close();
    }

    expect((await send<{ stopped: number }>(ext, 'downloads/stop', { taskIds: [taskId] })).stopped).toBe(1);
    await waitFor('the saved recording', async () => {
      const task = (await tasks(ext)).find((candidate) => candidate.id === taskId);
      if (task?.status === 'failed') throw new Error(`the recording failed: ${englishOf(task.statusMessage ?? '')}`);
      return task?.status === 'completed' ? task : undefined;
    });
    await page.close();
    await ext.close();
  });

  it('shows the rating tab when the fifth download ends, until the user answers (1.5.0)', async () => {
    const ext = await extensionPage();
    await ext.evaluate(
      async (downloads, answer) => {
        await chrome.storage.local.remove(answer);
        await chrome.storage.local.set({ [downloads]: 4 });
      },
      STORAGE_KEYS.ratingDownloads,
      STORAGE_KEYS.ratingAnswer,
    );
    const tabNames = () => ext.$$eval('[role="tab"]', (tabs) => tabs.map((tab) => (tab as HTMLElement).dataset['tab']));
    expect(await tabNames()).not.toContain('rate');
    const page = await browser.newPage();
    try {
      const demoUrl = `${site.origin}/download?subtitles`;
      await page.goto(demoUrl);
      const { tabId, streams } = await detected(ext, demoUrl, ['/download/subtitled/subtitled.m3u8']);
      await send(ext, 'downloads/start', { requests: [{ ...request(tabId, streams[0] as DetectedStream), fileName: 'fifth' }] });
      await waitFor('the rating tab', async () => ((await tabNames()).includes('rate') ? true : undefined));
      expect(await tabNames()).toEqual(['detected', 'queue', 'completed', 'settings', 'rate']);

      const answered = await ext.evaluate(async () => {
        document.querySelector<HTMLElement>('[data-tab="rate"]')?.click();
        await new Promise((done) => setTimeout(done, 200));
        [...document.querySelectorAll<HTMLElement>('main button')].find((button) => button.textContent === "Don't ask again")?.click();
        await new Promise((done) => setTimeout(done, 500));
        return document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.dataset['tab'];
      });
      expect(answered).toBe('detected');
      expect(await tabNames()).not.toContain('rate');
      await ext.reload();
      await ext.waitForSelector('[role="tab"]');
      await new Promise((done) => setTimeout(done, 300));
      expect(await tabNames()).not.toContain('rate');
    } finally {
      await page.close();
      await ext.close();
    }
  });

  /**
   * Room for each language (1.5.0 Phase 3a): the real popup in that language, every tab, the folded
   * parts of Detected open. A text that is cut off or runs out of its box is reported: an element
   * wider than its box (`scrollWidth` > `clientWidth`) or, when it clips, taller, unless it is meant
   * to truncate (an ellipsis, a line clamp) or to scroll.
   */
  it.for(AVAILABLE_LOCALES)('fits every tab of the popup in %s at 480 × 520, no text cut off or overflowing (1.5.0)', async (code, { skip }) => {
    skip(chromeMajor < POPUP_WINDOW_CHROME, `the popup window needs Chrome ${POPUP_WINDOW_CHROME}+`);
    const ext = await extensionPage();
    const setSetting = (name: 'language' | 'theme', value: string) =>
      ext.evaluate(
        async (key, field, chosen) => {
          const stored = ((await chrome.storage.local.get(key))[key] ?? {}) as Record<string, unknown>;
          await chrome.storage.local.set({ [key]: { ...stored, [field]: chosen } });
        },
        STORAGE_KEYS.settings,
        name,
        value,
      );
    await setSetting('language', code);
    // With the rating tab, the fullest the tab bar gets.
    await ext.evaluate(
      async (downloads, answer) => {
        await chrome.storage.local.remove(answer);
        await chrome.storage.local.set({ [downloads]: 5 });
      },
      STORAGE_KEYS.ratingDownloads,
      STORAGE_KEYS.ratingAnswer,
    );
    const demo = await browser.newPage();
    let popup: Page | undefined;
    const problems: string[] = [];
    try {
      const demoUrl = `${site.origin}/download?subtitles`;
      await demo.goto(demoUrl);
      const { tabId, streams } = await detected(ext, demoUrl, ['/download/subtitled/subtitled.m3u8']);
      const stream = streams[0] as DetectedStream;
      // Rows in Completed and Queue: a saved video with its subtitles, and one cancelled.
      const saved = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [request(tabId, stream)] });
      const savedId = saved.created[0]?.taskId;
      await waitFor('the subtitled video saved', async () => {
        const found = (await tasks(ext)).find((task) => task.id === savedId);
        if (found?.status === 'failed') throw new Error(`failed: ${englishOf(found.statusMessage ?? '')}`);
        return found?.status === 'completed' ? found : undefined;
      });
      const again = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [{ ...request(tabId, stream), fileName: `cancelled-${code}` }] });
      await send(ext, 'downloads/cancel', { taskIds: again.created.map((created) => created.taskId) });

      await demo.bringToFront();
      const known = new Set(browser.targets());
      const worker = await (await serviceWorker()).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const popupTarget = await browser.waitForTarget((target) => !known.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 });
      const page = await popupTarget.asPage();
      popup = page;
      await page.waitForSelector('[data-tab="rate"]');
      expect(await page.evaluate(() => document.documentElement.lang)).toBe(code.replace('_', '-'));

      const measure = () =>
        page.evaluate(() => {
          const describe = (element: Element, sizes: string) => {
            const name = `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ''}`;
            return `${name} "${(element.textContent ?? '').trim().slice(0, 60)}" ${sizes}`;
          };
          // Who holds each text: the nearest box around it (inline spans only colour or bolden it).
          const owners = new Set<HTMLElement>();
          const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.textContent?.trim()) continue;
            let owner = node.parentElement;
            while (owner && ['inline', 'contents'].includes(getComputedStyle(owner).display)) owner = owner.parentElement;
            if (owner) owners.add(owner);
          }
          const found: string[] = [];
          for (const element of owners) {
            // Hidden, screen-reader only, or meant to cut the text short.
            if (element.closest('[hidden], .sr-only, option, select, script, style')) continue;
            const style = getComputedStyle(element);
            if (style.display === 'none' || style.visibility === 'hidden' || element.getClientRects().length === 0) continue;
            if (style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none') continue;
            const scrolls = (value: string) => value === 'auto' || value === 'scroll';
            const wide = !scrolls(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
            const clipsY = style.overflowY === 'hidden' || style.overflowY === 'clip';
            const tall = clipsY && element.scrollHeight > element.clientHeight + 1;
            if (wide || tall) found.push(describe(element, `${String(element.scrollWidth)}/${String(element.clientWidth)} × ${String(element.scrollHeight)}/${String(element.clientHeight)}`));
          }
          // Tabs, buttons and option pills hold one line: a second line breaks the row they sit in.
          for (const element of document.querySelectorAll<HTMLElement>('button, [role="tab"], label:has(> input[type="radio"])')) {
            if (element.closest('[hidden], .sr-only') || element.getClientRects().length === 0 || !element.textContent?.trim()) continue;
            // Lines of its text only: an icon beside the text sits on its own baseline.
            const lines = new Set<number>();
            const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            for (let node = texts.nextNode(); node; node = texts.nextNode()) {
              if (!node.textContent?.trim() || node.parentElement?.closest('.sr-only')) continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              for (const rect of range.getClientRects()) if (rect.width > 0) lines.add(Math.round(rect.top + rect.height / 2));
            }
            if (lines.size > 1) found.push(describe(element, `on ${String(lines.size)} lines`));
          }
          // A drop-down cuts its chosen option's text: measure that text against the room it has.
          const canvas = document.createElement('canvas').getContext('2d');
          for (const select of document.querySelectorAll('select')) {
            if (!canvas || select.getClientRects().length === 0) continue;
            const style = getComputedStyle(select);
            canvas.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
            const text = select.selectedOptions[0]?.textContent ?? '';
            const room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
            const need = canvas.measureText(text).width;
            if (need > room + 1) found.push(`select#${select.id} "${text}" ${need.toFixed(0)}/${room.toFixed(0)}`);
          }
          return found;
        });

      const tabCount = await page.$$eval('[role="tab"]', (tabs) => tabs.length);
      expect(tabCount).toBe(5);
      // Room left in the tab bar, also for the Queue count (19 px and its gap; 27 px with two digits).
      const bar = await page.$eval('[role="tablist"]', (list) => {
        const label = list.querySelector<HTMLElement>('[data-tab="rate"] span');
        const end = list.lastElementChild?.getBoundingClientRect().right ?? 0;
        const room = list.getBoundingClientRect().right - parseFloat(getComputedStyle(list).paddingRight) - end;
        // Without the label (and the gap before it), as when the star stands alone.
        return { room, labelHidden: label?.hidden, starRoom: room + (label && !label.hidden ? label.offsetWidth + 6 : 0) };
      });
      expect(bar.starRoom).toBeGreaterThanOrEqual(27);
      expect(bar.room).toBeGreaterThanOrEqual(0);
      // German has no room for the label; English has.
      if (code === 'de' || code === 'en') expect(bar.labelHidden).toBe(code === 'de');
      // Nothing makes the popup itself wider than its window.
      const width = await page.evaluate(() => ({ window: window.innerWidth, page: document.documentElement.scrollWidth, body: document.body.getBoundingClientRect().width }));
      expect(width.page).toBeLessThanOrEqual(width.window);
      for (let index = 0; index < tabCount; index++) {
        const name = await page.$$eval('[role="tab"]', (tabs, at) => {
          const tab = tabs[at] as HTMLElement;
          tab.click();
          return tab.textContent ?? '';
        }, index);
        await new Promise((done) => setTimeout(done, 300));
        if (index === 0) {
          // Detected: the options of each stream and the recording section, open.
          await page.$$eval('main button[aria-expanded="false"]', (buttons) => {
            for (const button of buttons) (button).click();
          });
          await new Promise((done) => setTimeout(done, 300));
        }
        // Each once: the header and tab bar are measured on every tab.
        for (const problem of await measure()) if (!problems.some((seen) => seen.endsWith(`: ${problem}`))) problems.push(`${name}: ${problem}`);
        if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) problems.push(`${name}: the popup is wider than its window`);
      }
      // STREAMGRAB_SHOTS=<folder>: a picture of every tab in the light and the dark theme, for a look.
      const shots = process.env['STREAMGRAB_SHOTS'];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        for (const theme of ['light', 'dark']) {
          await setSetting('theme', theme);
          for (let index = 0; index < tabCount; index++) {
            await page.$$eval('[role="tab"]', (tabs, at) => {
              (tabs[at] as HTMLElement).click();
            }, index);
            await new Promise((done) => setTimeout(done, 400));
            await page.screenshot({ path: join(shots, `${code}-${theme}-${String(index)}.png`) });
            // And the end of a tab that scrolls.
            const scrolled = await page.evaluate(() => {
              const main = document.querySelector('main');
              if (!main || main.scrollHeight <= main.clientHeight) return false;
              main.scrollTop = main.scrollHeight;
              return true;
            });
            if (scrolled) await page.screenshot({ path: join(shots, `${code}-${theme}-${String(index)}-end.png`) });
          }
        }
      }
    } finally {
      // Whatever the result, the next tests run in Chrome's language and theme again.
      await setSetting('language', 'auto');
      if (process.env['STREAMGRAB_SHOTS']) await setSetting('theme', 'system');
      await popup?.close();
      await demo.close();
      await ext.close();
    }
    expect(problems).toEqual([]);
  });
});
