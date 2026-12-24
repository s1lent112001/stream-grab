import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Browser as BrowserKind, getInstalledBrowsers } from '@puppeteer/browsers';
import puppeteer, { TargetType, type Browser } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PageFiles } from '@/core/models/page-files';
import type { DetectedStream } from '@/core/models/detected-stream';
import { stableHash } from '@/shared/utils/hash';
import { dedupeKey } from '@/shared/utils/url';
import { PAGE_DATA_HOSTS, PAGE_DATA_PATH, PAGE_DATA_VIDEOS, PAGE_DATA_WEBM_PATH, pageDataLink } from '@tests/fixtures/page-data-routes';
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

beforeAll(async () => {
  const chrome = (await getInstalledBrowsers({ cacheDir: resolve(root, '.cache/chrome') }))
    .filter((candidate) => candidate.browser === BrowserKind.CHROME && (!chromeBuild || candidate.buildId.startsWith(`${chromeBuild}.`)))
    .sort((x, y) => y.buildId.localeCompare(x.buildId, 'en', { numeric: true }))[0];
  if (!chrome) throw new Error('Chrome for Testing is missing: run `npm run e2e:install` first.');
  site = await startFixtureSite({ latencyMs: 0, https: true });
  const port = new URL(site.origin).port;
  profile = mkdtempSync(join(tmpdir(), 'streamgrab-data-'));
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
    for (const [n, { loads, names }] of PAGE_DATA_VIDEOS.entries()) {
      const { files, loaded } = found.answers[n]!;
      expect(files.map(({ urls }) => urls[0]).sort()).toEqual([...loads, ...names].map((name) => pageDataLink(name)).sort());
      expect(files.every((file) => file.cookies === true)).toBe(true);
      expect(loaded.sort()).toEqual(loads.map((name) => stableHash(dedupeKey(pageDataLink(name)))).sort());
      // It belongs to the listed video.
      const row = found.streams.find((stream) => stream.media?.durationSec === found.answers[n]?.durationSec || stream.progressive?.durationSec === found.answers[n]?.durationSec);
      expect([row?.dedupeKey, ...(row?.childKeys ?? [])]).toContain(dedupeKey(pageDataLink(loads[0])));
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
});
