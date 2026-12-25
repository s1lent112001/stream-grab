import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Browser as BrowserKind, getInstalledBrowsers } from '@puppeteer/browsers';
import puppeteer, { TargetType, type Browser, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PageFiles } from '@/core/models/page-files';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { DownloadRequest, DownloadTask } from '@/core/models/download-task';
import { mergeStoredTasks } from '@/core/download/task-store';
import { parseProbeOutput, probeJob } from '@/core/media/probe';
import { defaultChoice, toRequest, withVariant } from '@/popup/selection';
import { STORAGE_KEYS } from '@/shared/constants';
import { englishOf } from '@/shared/i18n/i18n';
import { stableHash } from '@/shared/utils/hash';
import { dedupeKey } from '@/shared/utils/url';
import { NodeFfmpegRunner } from '@tests/fakes/ffmpeg-node';
import { PAGE_DATA_COOKIE, PAGE_DATA_HOSTS, PAGE_DATA_PATH, PAGE_DATA_VIDEOS, PAGE_DATA_WEBM_PATH, PAGE_LIES, PAGE_LIES_EXPIRE_PATH, PAGE_LIES_PATH, PAGE_LIES_TARGET_PATH, PAGE_SLOW, PAGE_SLOW_PATH, pageDataLink } from '@tests/fixtures/page-data-routes';
import { startFixtureSite, type FixtureSite } from './fixture-site';

/**
 * Reading a page's own data (1.6.1) in Chrome for Testing: the page's world, the content script and
 * the service worker for real, over HTTPS on hosts of one site that are this machine.
 */

const root = resolve(import.meta.dirname, '../..');
const dist = resolve(process.env['STREAMGRAB_EXTENSION_DIR'] ?? resolve(root, 'dist'));
const chromeBuild = process.env['STREAMGRAB_CHROME_BUILD'];

let site: FixtureSite;
let browser: Browser;
let profile: string;
let chromeMajor = 0;

beforeAll(async () => {
  const chrome = (await getInstalledBrowsers({ cacheDir: resolve(root, '.cache/chrome') }))
    .filter((candidate) => candidate.browser === BrowserKind.CHROME && (!chromeBuild || candidate.buildId.startsWith(`${chromeBuild}.`)))
    .sort((x, y) => y.buildId.localeCompare(x.buildId, 'en', { numeric: true }))[0];
  if (!chrome) throw new Error('Chrome for Testing is missing: run `npm run e2e:install` first.');
  chromeMajor = Number.parseInt(chrome.buildId, 10);
  site = await startFixtureSite({ latencyMs: 0, https: true });
  const port = new URL(site.origin).port;
  profile = mkdtempSync(join(tmpdir(), 'streamgrab-data-'));
  mkdirSync(join(profile, 'Default', 'Downloads'), { recursive: true });
  writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: join(profile, 'Default', 'Downloads'), prompt_for_download: false, directory_upgrade: true } }));
  browser = await puppeteer.launch({
    executablePath: chrome.executablePath,
    headless: true,
    userDataDir: profile,
    args: [
      `--disable-extensions-except=${dist}`,
      `--load-extension=${dist}`,
      '--ignore-certificate-errors',
      `--host-resolver-rules=MAP *.streamgrab-fixture.com 127.0.0.1:${port}, MAP *.other-fixture.org 127.0.0.1:${port}`,
    ],
  });
});

afterAll(async () => {
  await browser?.close();
  await site?.close();
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
});

async function extensionPage(): Promise<Page> {
  const worker = await browser.waitForTarget((target) => target.type() === TargetType.SERVICE_WORKER, { timeout: 30_000 });
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${new URL(worker.url()).host}/popup/index.html`);
  await page.waitForSelector('[role="tab"]');
  return page;
}

async function send<T>(ext: Page, type: string, payload: unknown): Promise<T> {
  const answer = (await ext.evaluate((type, payload): Promise<unknown> => chrome.runtime.sendMessage({ channel: 'streamgrab/v1', target: 'background', type, payload }), type, payload)) as { ok: boolean; data: T };
  if (!answer.ok) throw new Error(`${type}: ${JSON.stringify(answer)}`);
  return answer.data;
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, state?: () => unknown): Promise<T> {
  for (const deadline = Date.now() + 30_000; ; ) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${state ? `: ${JSON.stringify(state())}` : ''}`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

/** The tab at `url` and the videos listed for it, once `enough`. */
const listOf = (ext: Page, url: string, enough: (streams: DetectedStream[]) => boolean) => {
  let last: unknown;
  return waitFor(`the list of ${url}`, async () => {
    const { tabId, streams } = await ext.evaluate(async (url) => {
      const tabId = (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id;
      const key = `detections:${tabId}`;
      return { tabId, streams: ((await chrome.storage.session.get(key))[key] as { streams: DetectedStream[] } | undefined)?.streams ?? [] };
    }, url);
    last = { tabId, streams: streams.map(({ url, status, files, media }) => ({ url, status, seconds: media?.durationSec, heights: media?.variants.map(({ height }) => height), files: files?.map((file) => [file.url, file.group]) })) };
    return tabId !== undefined && enough(streams) ? { tabId, streams } : undefined;
  }, () => last);
};

const task = async (ext: Page, id: string): Promise<DownloadTask | undefined> => {
  const items = await ext.evaluate((keys) => chrome.storage.local.get(keys), [STORAGE_KEYS.tasks, STORAGE_KEYS.taskProgress]);
  return mergeStoredTasks(items[STORAGE_KEYS.tasks], items[STORAGE_KEYS.taskProgress]).find((candidate) => candidate.id === id);
};
const ended = (ext: Page, id: string) =>
  waitFor(`the end of ${id}`, async () => {
    const found = await task(ext, id);
    return found?.status === 'completed' || found?.status === 'failed' ? found : undefined;
  });

describe('the page’s own data beside its players', () => {
  it('names the other files of each video, once checked, and asks for none of them', async () => {
    const worker = await browser.waitForTarget((target) => target.type() === TargetType.SERVICE_WORKER, { timeout: 30_000 });
    // First, for Chrome pauses a muted video in a tab that goes to the back.
    const popup = await browser.newPage();
    await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup/index.html`);
    const page = await browser.newPage();
    await page.goto(`https://${PAGE_DATA_HOSTS.page}${PAGE_DATA_PATH}`);
    await page.waitForSelector('body[data-done]', { timeout: 20_000 });

    const stored = () =>
      popup.evaluate(async () => {
        const all = await chrome.storage.session.get(null);
        const of = (prefix: string) => Object.entries(all).find(([key]) => key.startsWith(prefix))?.[1] as Record<string, unknown> | undefined;
        return { streams: (of('detections:')?.['streams'] ?? []) as DetectedStream[], answers: (of('detectionPageFiles:')?.['pageFiles'] ?? []) as PageFiles[] };
      });
    let found = await stored();
    for (const deadline = Date.now() + 20_000; found.answers.length < 3 && Date.now() < deadline; found = await stored()) await new Promise((done) => setTimeout(done, 250));

    expect(found.answers.map(({ durationSec }) => durationSec)).toEqual(PAGE_DATA_VIDEOS.map(({ seconds }) => seconds));
    for (const [n, { loads, names, adds }] of PAGE_DATA_VIDEOS.entries()) {
      const { files, loaded } = found.answers[n]!;
      expect(files.map(({ urls }) => urls[0]).sort()).toEqual([...loads, ...names].map((name) => pageDataLink(name)).sort());
      expect(files.every((file) => file.cookies === true)).toBe(true);
      expect(loaded.sort()).toEqual(loads.map((name) => stableHash(dedupeKey(pageDataLink(name) + adds))).sort());
      // It belongs to the listed video.
      const row = found.streams.find((stream) => stream.media?.durationSec === found.answers[n]?.durationSec || stream.progressive?.durationSec === found.answers[n]?.durationSec);
      expect([row?.dedupeKey, ...(row?.childKeys ?? [])]).toContain(dedupeKey(pageDataLink(loads[0]) + adds));
    }
    const [first] = found.answers;
    expect(first?.files.find(({ urls }) => urls[0] === pageDataLink('one-picture-720'))).toEqual({
      urls: [pageDataLink('one-picture-720'), pageDataLink('one-picture-720', PAGE_DATA_HOSTS.cdn[1])],
      cookies: true,
      width: 1280,
      height: 720,
      bitrate: 720_000,
      codec: 'h264',
    });
    // Nothing was asked for but what the players loaded, and the page noticed nothing.
    const asked = new Set(site.requests.map(({ path }) => path).filter((path) => path !== PAGE_DATA_PATH && path !== PAGE_DATA_WEBM_PATH && path !== '/favicon.ico'));
    expect([...asked].sort()).toEqual(PAGE_DATA_VIDEOS.flatMap(({ loads }) => loads.map((name) => new URL(pageDataLink(name)).pathname)).sort());
    expect(await page.evaluate(() => [Reflect.get(window, 'trapped'), Reflect.get(window, 'errors')] as unknown)).toEqual([0, []]);
  });

  it('is asked again when the popup opens, and forgotten with the page', async () => {
    const [page, popup] = [(await browser.pages()).find((candidate) => candidate.url().includes(PAGE_DATA_PATH))!, (await browser.pages()).find((candidate) => candidate.url().startsWith('chrome-extension:'))!];
    const read = () =>
      popup.evaluate(async (url) => {
        const tabId = (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id;
        const key = `detectionPageFiles:${tabId}`;
        const count = async () => ((await chrome.storage.session.get(key))[key] as { pageFiles: unknown[] } | undefined)?.pageFiles.length;
        await chrome.storage.session.remove(key);
        const answer: unknown = await chrome.runtime.sendMessage({ channel: 'streamgrab/v1', target: 'background', type: 'detections/readPage', payload: { tabId } });
        // The list is written a moment after it changed.
        for (let tries = 0; tries < 20 && (await count()) === undefined; tries++) await new Promise((done) => setTimeout(done, 100));
        return { answer, count: await count(), tabId };
      }, page.url());
    const again = await read();
    expect(again).toMatchObject({ answer: { ok: true }, count: 3 });

    await page.goto(`https://${PAGE_DATA_HOSTS.page}/files/nothing`);
    const left = () => popup.evaluate(async (key) => ((await chrome.storage.session.get(key))[key] as { pageFiles: unknown[] } | undefined)?.pageFiles.length ?? 0, `detectionPageFiles:${again.tabId}`);
    for (let tries = 0; tries < 20 && (await left()) > 0; tries++) await new Promise((done) => setTimeout(done, 100));
    expect(await left()).toBe(0);
  });

  it('gives every shape of data its qualities', async () => {
    const ext = await extensionPage();
    // The popup hides two of these videos as short clips beside a longer one, and reads nothing for them.
    await ext.evaluate((key) => chrome.storage.local.set({ [key]: { hideJunk: false } }), STORAGE_KEYS.settings);
    const page = await browser.newPage();
    const url = `https://${PAGE_DATA_HOSTS.page}${PAGE_DATA_PATH}`;
    await page.goto(url);
    await page.waitForSelector('body[data-done]', { timeout: 20_000 });
    // Without H.264 (Chrome for Testing 116) the players are fed a WebM instead, which is listed too.
    const videos = (all: DetectedStream[]) => all.filter((stream) => !stream.url.endsWith(PAGE_DATA_WEBM_PATH));
    const { tabId } = await listOf(ext, url, (streams) => videos(streams).length === PAGE_DATA_VIDEOS.length);
    await send(ext, 'detections/readPage', { tabId });
    const listed = await listOf(ext, url, (all) => videos(all).every((stream) => (stream.media?.variants.length ?? 0) > 1));
    const streams = videos(listed.streams);
    // 90 and 180 lines are what the files hold, whatever the page calls them.
    expect(streams.map((stream) => stream.media?.variants.map(({ height, silent }) => [height, silent ?? false]))).toEqual(PAGE_DATA_VIDEOS.map(() => [[180, false], [90, false]]));
    await ext.evaluate((key) => chrome.storage.local.remove(key), STORAGE_KEYS.settings);
    await page.close();
    await ext.close();
  });

  it('is never believed: lists only what is of the video, sends no cookies to another site, follows no redirect, on check, download and Retry', async () => {
    const { good, moved, long, text, loads } = PAGE_LIES;
    const pathOf = (name: string) => new URL(pageDataLink(name)).pathname;
    const asked = (name: string, since = 0) => site.requests.slice(since).filter(({ path }) => path === pathOf(name));
    const ext = await extensionPage();
    const page = await browser.newPage();
    /** Opens the page on one of the hosts and lists its qualities as the popup does. */
    const open = async (host: string) => {
      const url = `https://${host}${PAGE_LIES_PATH}`;
      await page.bringToFront();
      await page.goto(url);
      await page.waitForSelector('body[data-done]', { timeout: 20_000 });
      const { tabId } = await listOf(ext, url, (streams) => streams[0]?.files?.length === 2);
      const since = site.requests.length;
      await send(ext, 'detections/readPage', { tabId });
      const { streams } = await listOf(ext, url, (all) => all[0]?.files?.length === 3);
      const [stream] = streams;
      expect(stream?.media?.variants.map(({ height, silent }) => [height, silent ?? false])).toEqual([[180, false], [90, false]]);
      for (const name of [good, moved, long]) expect(asked(name, since)).toHaveLength(1);
      // Asked for once more with the page as Referer, like any answer that is no media.
      expect(asked(text, since)).toHaveLength(2);
      return { tabId, stream: stream!, since };
    };
    const start = async (tabId: number, stream: DetectedStream) => {
      const { created } = await send<{ created: { taskId: string }[] }>(ext, 'downloads/start', { requests: [{ tabId, streamId: stream.id, variantId: stream.media?.variants[0]?.id, audioTrackIds: [], fileName: '' }] });
      return created[0]!.taskId;
    };
    const cookies = (requests: FixtureSite['requests']) => [...new Set(requests.map(({ cookie }) => cookie ?? ''))];

    // The page's own site: asked for as the page itself could.
    const own = await open(PAGE_DATA_HOSTS.page);
    expect(cookies(asked(good, own.since))).toEqual([PAGE_DATA_COOKIE]);

    // Another site's page names the same files: Chrome holds the cookie of their host, and none of these requests has it.
    const { tabId, stream, since } = await open('www.other-fixture.org');
    const saved = await ended(ext, await start(tabId, stream));
    expect(englishOf(saved.statusMessage ?? '')).toBe('');
    const ffmpeg = new NodeFfmpegRunner();
    const probe = parseProbeOutput((await ffmpeg.run(probeJob('saved.mp4', new Blob([new Uint8Array(readFileSync(saved.output.saved!.path))])))).stdout);
    expect(probe?.streams.map(({ kind, codec, height }) => [kind, codec, height])).toEqual([['video', 'h264', 180], ['audio', 'aac', undefined]]);
    expect(asked(good, since).length).toBeGreaterThan(1);
    // The file the player loaded is still asked for as in 1.6.0.
    expect(cookies(asked(loads[1], since))).toEqual([PAGE_DATA_COOKIE]);

    // Its links expire and now lead elsewhere: an expired link, and the page still names the same one.
    await ext.evaluate((url) => fetch(url).then(() => undefined), `${site.origin}${PAGE_LIES_EXPIRE_PATH}`);
    const taskId = await start(tabId, stream);
    expect((await ended(ext, taskId)).status).toBe('failed');
    // Signed anew by the page: Retry reads it again and goes on with the new link.
    await page.evaluate(() => Reflect.apply(Reflect.get(window, 'sign') as (sig: string) => void, undefined, ['second']));
    await send(ext, 'downloads/retry', { taskIds: [taskId] });
    const retried = await waitFor('the retried download', async () => {
      const found = await task(ext, taskId);
      return found?.status === 'completed' ? found : undefined;
    });
    expect(readFileSync(retried.output.saved!.path).equals(readFileSync(saved.output.saved!.path))).toBe(true);

    for (const name of [good, moved, long, text]) expect(cookies(asked(name, since))).toEqual(['']);
    expect(site.requests.filter(({ path, host }) => path === PAGE_LIES_TARGET_PATH || host?.startsWith(PAGE_DATA_HOSTS.other))).toEqual([]);
    await page.close();
    await ext.close();
  });

  it('saves the higher quality with its sound, also when Download is pressed while the sound is still being checked (1.6.2)', async () => {
    const ext = await extensionPage();
    const page = await browser.newPage();
    const url = `https://${PAGE_DATA_HOSTS.page}${PAGE_SLOW_PATH}`;
    // Without H.264 (Chrome for Testing 116) the players load a WebM too, which is listed as a row of its own.
    const videos = (all: DetectedStream[]) => all.filter((stream) => !stream.url.endsWith(PAGE_DATA_WEBM_PATH));
    /** The page opened anew and read as the popup does, at the moment both pictures are listed and no sound is known. */
    const open = async () => {
      await page.bringToFront();
      await page.goto(url);
      await page.waitForSelector('body[data-done]', { timeout: 20_000 });
      const { tabId } = await listOf(ext, url, (all) => videos(all).length === PAGE_SLOW.length && videos(all).every((stream) => stream.files?.length !== 2));
      const read = send(ext, 'detections/readPage', { tabId });
      // Awaited by the test; not left unhandled when that fails first.
      read.catch(() => undefined);
      const pending = (all: DetectedStream[]) => videos(all).length === PAGE_SLOW.length && videos(all).every((stream) => stream.soundPending === true && stream.media?.variants.length === 2);
      const { streams } = await listOf(ext, url, pending);
      return { streams: videos(streams), read };
    };
    const start = async (requests: DownloadRequest[]) => {
      const answer = await send<{ created: { taskId: string }[]; failed: unknown[] }>(ext, 'downloads/start', { requests });
      expect(answer.failed).toEqual([]);
      return answer.created.map(({ taskId }) => taskId);
    };
    const ffmpeg = new NodeFfmpegRunner();
    const tracksOf = async (id: string) => {
      const saved = await ended(ext, id);
      expect(englishOf(saved.statusMessage ?? '')).toBe('');
      const probe = parseProbeOutput((await ffmpeg.run(probeJob('saved.mp4', new Blob([new Uint8Array(readFileSync(saved.output.saved!.path))])))).stdout);
      return probe?.streams.map(({ kind, height }) => [kind, height]);
    };
    const complete = [['video', 180], ['audio', undefined]];

    // The default, "Highest".
    const first = await open();
    const [one] = first.streams;
    const [byDefault] = await start([toRequest(one!, defaultChoice(one!, 'highest')!)]);
    expect(await tracksOf(byDefault!)).toEqual(complete);
    await first.read;

    // The same quality picked by hand, with a lower one as the default.
    const second = await open();
    const [again] = second.streams;
    const high = again!.media!.variants.find(({ height }) => height === 180)!;
    const [byHand] = await start([toRequest(again!, withVariant(again!, defaultChoice(again!, 'lowest')!, high.id))]);
    expect(await tracksOf(byHand!)).toEqual(complete);
    await second.read;

    // "Download selected" with both videos; in the real popup where a test can open it (Chrome 127+).
    const known = new Set((await ext.evaluate((key) => chrome.storage.local.get(key), STORAGE_KEYS.tasks).then((items) => mergeStoredTasks(items[STORAGE_KEYS.tasks], undefined))).map(({ id }) => id));
    if (chromeMajor >= 127) {
      await page.bringToFront();
      await page.goto(url);
      await page.waitForSelector('body[data-done]', { timeout: 20_000 });
      await listOf(ext, url, (all) => videos(all).length === PAGE_SLOW.length);
      const before = new Set(browser.targets());
      const worker = await (await browser.waitForTarget((target) => target.type() === TargetType.SERVICE_WORKER)).worker();
      await worker?.evaluate(() => chrome.action.openPopup());
      const popup = await (await browser.waitForTarget((target) => !before.has(target) && target.url().includes('/popup/index.html'), { timeout: 10_000 })).asPage();
      // Both rows show the higher quality, and no word of missing sound.
      await popup.waitForFunction(() => {
        const shown = [...document.querySelectorAll<HTMLSelectElement>('li[data-stream-id] select')].map((select) => select.selectedOptions[0]?.textContent);
        return shown.length === 2 && shown.every((text) => text === '180p');
      }, { timeout: 15_000, polling: 50 });
      await popup.evaluate(() => {
        for (const box of document.querySelectorAll<HTMLInputElement>('li[data-stream-id] input[type="checkbox"]')) box.click();
      });
      await popup.waitForFunction(() => document.querySelectorAll('li[data-selected="true"]').length === 2);
      await popup.evaluate(() => {
        [...document.querySelectorAll('button')].find((button) => /^Download selected/.test(button.textContent.trim()))?.click();
      });
      await popup.waitForFunction(() => document.querySelector('[role="status"]') !== null, { timeout: 20_000 });
      await popup.close();
    } else {
      const { streams, read } = await open();
      await start(streams.map((stream) => toRequest(stream, defaultChoice(stream, 'highest')!)));
      await read;
    }
    const both = await waitFor('both downloads', async () => {
      const items = await ext.evaluate((key) => chrome.storage.local.get(key), STORAGE_KEYS.tasks);
      const added = mergeStoredTasks(items[STORAGE_KEYS.tasks], undefined).filter(({ id }) => !known.has(id));
      return added.length === 2 ? added : undefined;
    });
    for (const { id } of both) expect(await tracksOf(id)).toEqual(complete);
    await page.close();
    await ext.close();
  });
});
