import { describe, expect, it, vi } from 'vitest';
import { DetectionManager, type DetectionCandidate, type DetectionManagerOptions } from '@/core/detection/detection-manager';
import { removable } from '@/core/detection/eviction';
import { detectionPagesKey, detectionStorageKey, parseStoredTabDetections, SessionDetectionStore } from '@/core/detection/detection-store';
import { inspectManifest } from '@/core/detection/manifest-inspector';
import type { DetectedStream } from '@/core/models/detected-stream';
import hlsMaster from '@tests/fixtures/manifests/hls/master.m3u8?raw';
import hlsTs from '@tests/fixtures/manifests/hls/media-ts.m3u8?raw';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

/** Long feeds (1.6.1): 50 videos per tab, and what gives way when session storage is full. */

const video = (tab: number, n: number): string => `https://cdn.example.com/feed/${tab}/${n}/index.m3u8`;

function setup(keptStreams?: DetectionManagerOptions['keptStreams']) {
  const area = new FakeStorageArea('session');
  area.QUOTA_BYTES = 10_485_760;
  const badge = new Map<number, number>();
  const manager = new DetectionManager({
    store: new SessionDetectionStore(area),
    inspect: (url) => {
      const result = inspectManifest(hlsTs, url);
      return Promise.resolve(result.ok ? { kind: 'manifest', info: result.info, finalUrl: url } : { kind: 'failed', reason: result.reason });
    },
    resolvePageInfo: () => Promise.resolve({}),
    onTabChanged: (tabId, streams) => badge.set(tabId, streams.length),
    flushDelayMs: 0,
    ...(keptStreams ? { keptStreams } : {}),
  });
  /** Videos `from`..`to` of a tab's feed, one every 4 seconds; long titles, so a row takes room. */
  const scroll = async (tabId: number, from: number, to: number, titleLength = 0): Promise<void> => {
    for (let n = from; n <= to; n++) {
      const candidate: DetectionCandidate = {
        tabId,
        frameId: 0,
        url: video(tabId, n),
        match: { protocol: 'hls', evidence: 'extension' },
        requestContext: {},
        timestamp: n * 4_000,
        ...(titleLength > 0 ? { title: 'x'.repeat(titleLength) } : {}),
      };
      await manager.handleCandidate(candidate);
    }
    await manager.idle();
  };
  const numbers = (streams: readonly DetectedStream[]) => streams.map((stream) => Number(stream.url.split('/').at(-2)));
  const listed = async (tabId: number) => numbers(await manager.getStreams(tabId));
  const stored = (tabId: number) => numbers(parseStoredTabDetections(area.data.get(detectionStorageKey(tabId)))?.streams ?? []);
  const used = () => area.getBytesInUse(null);
  return { manager, area, badge, scroll, listed, stored, used };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('DetectionManager: long feeds (1.6.1)', () => {
  it('keeps 50 videos of a feed of 200, in each of several tabs, the newest', async () => {
    const page = setup();
    for (const tab of [1, 2, 3, 4]) await page.scroll(tab, 1, 200);
    for (const tab of [1, 2, 3, 4]) {
      expect(await page.listed(tab)).toEqual(range(151, 200));
      expect(page.stored(tab)).toEqual(range(151, 200));
      expect(page.badge.get(tab)).toBe(50);
    }
    // Four full tabs: about 0.2 MB of the 10 MB.
    expect(await page.used()).toBeLessThan(400_000);
  });

  it('never drops the video being watched, one with an unfinished download, nor the newest', async () => {
    const page = setup(() => Promise.resolve((stream) => stream.url === video(1, 3) || stream.url === video(1, 7)));
    await page.scroll(1, 1, 120);
    expect(await page.listed(1)).toEqual([3, 7, ...range(73, 120)]);

    const all = setup(() => Promise.resolve(() => true));
    await all.scroll(1, 1, 60);
    // Nothing may leave: the list is longer rather than losing one.
    expect(await all.listed(1)).toEqual(range(1, 60));
  });

  it('drops nothing when which videos to keep cannot be told (the downloads cannot be read)', async () => {
    const page = setup(() => Promise.reject(new Error('storage is not available')));
    await page.scroll(1, 1, 60);
    expect(await page.listed(1)).toEqual(range(1, 60));
  });

  it('takes nothing from a list the tab moved to while room was being made', async () => {
    let reload: (() => Promise<void>) | undefined;
    const page = await filled(async (tabId) => {
      // Tab 2 answers late: tab 1 has reloaded meanwhile and lists a video of before again.
      if (tabId === 2) await reload?.();
      return () => false;
    });
    await page.manager.changePage(1, { kind: 'push', url: 'https://site.example/c', at: 400_000 });
    await page.scroll(1, 101, 130, 2_000);
    reload = async () => {
      reload = undefined;
      await page.manager.resetTab(1, 'https://site.example/c', 0);
      await page.manager.handleCandidate({ tabId: 1, frameId: 0, url: video(1, 101), match: { protocol: 'hls', evidence: 'extension' }, requestContext: {}, timestamp: 500_000 });
    };
    page.area.QUOTA_BYTES = Math.round((await page.used()) * 0.5);
    await page.scroll(2, 31, 31, 2_000);
    expect(await page.listed(1)).toEqual([101]);
    expect(page.stored(1)).toEqual([101]);
  });

  it('saves a list while a tab is slow to say what it keeps', async () => {
    const answers: (() => void)[] = [];
    let slow = false;
    const page = await filled(async (tabId) => {
      if (slow && tabId === 2) await new Promise<void>((resolve) => answers.push(resolve));
      return () => false;
    });
    slow = true;
    page.area.QUOTA_BYTES = Math.round((await page.used()) * 0.5);
    void page.manager.handleCandidate({ tabId: 1, frameId: 0, url: video(1, 81), match: { protocol: 'hls', evidence: 'extension' }, requestContext: {}, timestamp: 600_000 });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    page.area.QUOTA_BYTES = 10_485_760;
    // The tab moves on: its empty list is written although tab 2 has not answered.
    await page.manager.resetTab(1, 'https://site.example/d', 700_000);
    expect(page.stored(1)).toEqual([]);
    slow = false;
    answers.forEach((answer) => answer());
    await page.manager.idle();
  });

  /** Tab 1 with the list of a page it left and a current one, tab 2 with a list of its own. */
  async function filled(keptStreams?: DetectionManagerOptions['keptStreams']) {
    const page = setup(keptStreams);
    await page.manager.resetTab(1, 'https://site.example/a', 0);
    await page.scroll(1, 1, 30, 2_000);
    await page.manager.changePage(1, { kind: 'push', url: 'https://site.example/b', at: 200_000 });
    await page.scroll(1, 51, 80, 2_000);
    await page.scroll(2, 1, 30, 2_000);
    await page.manager.idle();
    expect(page.area.data.has(detectionPagesKey(1))).toBe(true);
    return page;
  }

  it('forgets the pages left first when a save fails, and drops no video for it', async () => {
    const page = await filled();
    page.area.QUOTA_BYTES = await page.used();
    await page.scroll(1, 81, 81, 2_000);
    expect(page.area.data.has(detectionPagesKey(1))).toBe(false);
    expect(page.stored(1)).toEqual(range(51, 81));
    expect(page.stored(2)).toEqual(range(1, 30));
    // Back finds no list kept of the page left.
    await page.manager.changePage(1, { kind: 'traverse', url: 'https://site.example/a', at: 400_000 });
    expect(await page.listed(1)).toEqual([]);
  });

  it('then drops the oldest videos of all tabs, never the newest 10 of a list nor one to keep', async () => {
    const page = await filled(() => Promise.resolve((stream) => stream.url === video(2, 1)));
    await page.manager.changePage(1, { kind: 'push', url: 'https://site.example/c', at: 400_000 });
    await page.scroll(1, 101, 130, 2_000);
    // Only the current lists: the pages are dropped and there is still no room.
    page.area.QUOTA_BYTES = Math.round((await page.used()) * 0.5);
    await page.scroll(1, 131, 131, 2_000);
    expect(page.stored(1)).toEqual(await page.listed(1));
    expect(page.stored(1).slice(-10)).toEqual(range(122, 131));
    expect(page.stored(1).length).toBeLessThan(31);
    expect(page.stored(2)).toEqual(await page.listed(2));
    expect(page.stored(2)).toContain(1);
    expect(page.stored(2)).toEqual(expect.arrayContaining(range(21, 30)));
    expect(page.stored(2).length).toBeLessThan(30);
    expect(await page.used()).toBeLessThanOrEqual(page.area.QUOTA_BYTES);
    expect(page.badge.get(2)).toBe(page.stored(2).length);
  });

  it('makes room before a save fails, when the storage is nearly full', async () => {
    const page = await filled();
    page.area.QUOTA_BYTES = Math.round((await page.used()) / 0.85);
    await page.scroll(2, 31, 31);
    expect(page.area.data.has(detectionPagesKey(1))).toBe(false);
    expect(page.stored(1)).toEqual(range(51, 80));
    expect(page.stored(2)).toEqual(range(1, 31));
  });

  it('drops no video when a save fails for another reason than room', async () => {
    const page = await filled();
    page.area.failWrites = true;
    await page.scroll(2, 31, 31);
    expect(await page.listed(1)).toEqual(range(51, 80));
    // Nor a remembered page.
    expect(page.area.data.has(detectionPagesKey(1))).toBe(true);
    page.area.failWrites = false;
    await page.scroll(2, 32, 32);
    expect(page.stored(2)).toEqual(range(1, 32));
  });
});

describe('DetectionManager: what leaves a full list first (1.6.1)', () => {
  /** A tab whose manifests are the fixture's, and whose files are previews: 320x180, 8 seconds. */
  function watch(area = new FakeStorageArea('session')) {
    const manager = new DetectionManager({
      store: new SessionDetectionStore(area),
      inspect: (url, _context, kind) => {
        if (kind !== 'manifest') return Promise.resolve({ kind: 'progressive', finalUrl: url, info: { container: 'mp4', bytes: 300_000 + url.length, durationSec: 8, width: 320, height: 180 } });
        const result = inspectManifest(hlsMaster, url);
        return Promise.resolve(result.ok ? { kind: 'manifest', info: result.info, finalUrl: url } : { kind: 'failed', reason: result.reason });
      },
      resolvePageInfo: () => Promise.resolve({}),
      keptStreams: () => Promise.resolve(() => false),
      flushDelayMs: 0,
    });
    const ask = async (url: string, timestamp: number, props: Partial<DetectionCandidate> = {}): Promise<void> => {
      await manager.handleCandidate({ tabId: 1, frameId: 0, url, match: { protocol: 'hls', evidence: 'extension' }, requestContext: {}, timestamp, ...props });
    };
    const listed = async () => (await manager.getStreams(1)).map((stream) => stream.url);
    return { manager, ask, listed };
  }
  const main = 'https://cdn.example.com/main/master.m3u8';
  const other = (n: number): string => `https://cdn.example.com/more/${n}/index.m3u8`;

  it('lets the hidden previews leave before the video of the page', async () => {
    const page = watch();
    await page.ask(main, 1_000);
    await page.manager.idle();
    for (let n = 1; n <= 60; n++) {
      await page.ask(`https://cdn.example.com/previews/${n}.mp4`, 2_000 + n * 500, { match: { protocol: 'progressive', evidence: 'content-type' }, progressive: { container: 'mp4' } });
    }
    await page.manager.idle();
    const rows = await page.listed();
    expect(rows).toHaveLength(50);
    expect(rows).toContain(main);
  });

  it('takes no mark of a video still being inspected for a reason to leave', () => {
    const row = (name: string, lastSeen: number, extra: Partial<DetectedStream> = {}) => ({ url: name, lastSeen, status: 'ready', ...extra }) as DetectedStream;
    const rows = [row('old', 1), row('film', 2, { hidden: 'preview-path', status: 'pending' }), row('preview', 3, { hidden: 'preview-path' })];
    expect(removable(rows, () => false, new Set()).map((stream) => stream.url)).toEqual(['preview', 'old', 'film']);
  });

  it('forgets a tab that was closed while its write failed', async () => {
    const area = new FakeStorageArea('session');
    area.QUOTA_BYTES = 10_485_760;
    const page = watch(area);
    await page.manager.resetTab(1, 'https://a.example/', 0);
    await page.manager.resetTab(2, 'https://b.example/', 0);
    await page.ask(other(1), 1, { tabId: 2 });
    await page.manager.idle();
    const set = area.set.bind(area);
    let fail: (() => void) | undefined;
    area.set = async (items) => {
      if (!items[detectionStorageKey(1)]) return set(items);
      await new Promise<void>((resolve) => (fail = resolve));
      throw new Error('QUOTA_BYTES quota exceeded');
    };
    await page.ask(main, 5, { title: 'x'.repeat(20_000) });
    await vi.waitFor(() => expect(fail).toBeDefined());
    const closed = page.manager.dropTab(1);
    fail!();
    await closed;
    await page.manager.idle();
    area.set = set;
    // Room for a little more, but not for that and the closed tab's list.
    area.QUOTA_BYTES = (await area.getBytesInUse(null)) + 8_000;
    await page.manager.changePage(2, { kind: 'push', url: 'https://b.example/next', at: 100 });
    await page.ask(other(2), 200, { tabId: 2 });
    await page.manager.idle();
    expect(area.data.has(detectionPagesKey(2))).toBe(true);
  });
});
