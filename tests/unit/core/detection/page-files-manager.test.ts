import { describe, expect, it } from 'vitest';
import { DetectionManager, type DetectionCandidate } from '@/core/detection/detection-manager';
import { detectionPageFilesKey, detectionStorageKey, SessionDetectionStore } from '@/core/detection/detection-store';
import type { InspectionOutcome } from '@/core/detection/stream-inspector';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

/** What the detection manager keeps of a page's own data about its videos (1.6.1). */

const ORIGIN = 'https://www.example.com';
const link = (name: string) => `https://v1.example.com/${name}.mp4`;

function setup(area = new FakeStorageArea('session')) {
  let clock = 1000;
  const waiting = new Map<string, Promise<unknown>>();
  let tabUrl = `${ORIGIN}/feed`;
  const manager = new DetectionManager({
    store: new SessionDetectionStore(area),
    inspect: async (url): Promise<InspectionOutcome> => {
      await waiting.get(url);
      const seconds = Number(/(\d+)s/.exec(url)?.[1] ?? 30);
      return { kind: 'progressive', finalUrl: url, info: { container: 'mp4', bytes: 1000, durationSec: seconds, width: 1280, height: 720, tracks: { video: 'avc1', audio: 'mp4a' }, print: url } };
    },
    resolvePageInfo: () => Promise.resolve({}),
    getTabUrl: () => Promise.resolve(tabUrl),
    now: () => clock,
    flushDelayMs: 0,
  });
  const load = (name: string, overrides: Partial<DetectionCandidate> = {}) =>
    manager.handleCandidate({ tabId: 1, frameId: 0, url: link(name), match: { protocol: 'progressive', evidence: 'script' }, progressive: { container: 'mp4' }, requestContext: {}, timestamp: clock, ...overrides });
  const note = (name: string, { at = clock, origin = ORIGIN, durationSec = 30 } = {}) =>
    manager.notePageFiles(1, 0, origin, { at, videos: [{ durationSec, groups: [{ own: [], files: [{ urls: [link(name)], height: 720 }, { urls: [link(`${name}-hd`)], height: 1080 }] }] }] });
  /** Which listed videos have the page's word, by their name. */
  const known = async () => {
    const streams = await manager.getStreams(1);
    const files = await Promise.all(streams.map((stream) => manager.getPageFiles(1, stream.id)));
    return streams.filter((_, n) => files[n] !== undefined).map((stream) => stream.url.split('/').at(-1)!.replace('.mp4', ''));
  };
  return { manager, area, waiting, load, note, known, at: (time: number) => (clock = time), show: (url: string) => (tabUrl = url) };
}

describe('DetectionManager: the page’s own data (1.6.1)', () => {
  it('is kept with the video, across a restart of the worker, outside the record the popup reads', async () => {
    const page = setup();
    await page.manager.resetTab(1, `${ORIGIN}/feed`, 900);
    await page.load('a');
    await page.note('a');
    await page.manager.idle();
    expect(await page.known()).toEqual(['a']);
    expect(JSON.stringify(page.area.data.get(detectionStorageKey(1)))).not.toContain('a-hd');

    const again = setup(page.area);
    expect(await again.known()).toEqual(['a']);
    const [stream] = await again.manager.getStreams(1);
    expect((await again.manager.getPageFiles(1, stream!.id))?.files.map(({ urls }) => urls[0])).toEqual([link('a'), link('a-hd')]);
    expect(await again.manager.getPageFiles(1, 'nothing')).toBeUndefined();
  });

  it('waits for the check of the file the player plays', async () => {
    const page = setup();
    let done = (_: unknown): void => undefined;
    page.waiting.set(link('a'), new Promise((resolve) => (done = resolve)));
    const loading = page.load('a');
    const noted = page.note('a');
    done(undefined);
    await Promise.all([loading, noted]);
    expect(await page.known()).toEqual(['a']);
  });

  it('does not count for a file the tab did not load, nor one only named by an element', async () => {
    const page = setup();
    await page.load('a', { match: { protocol: 'progressive', evidence: 'dom' } });
    await page.manager.idle();
    expect(await page.manager.getStreams(1)).toHaveLength(1);
    await page.note('a');
    await page.note('b');
    expect(await page.known()).toEqual([]);
    // The element asks for it: seen on the network.
    await page.load('a', { match: { protocol: 'progressive', evidence: 'content-type' } });
    await page.manager.idle();
    await page.note('a');
    expect(await page.known()).toEqual(['a']);
  });

  it('is dropped with its page, and never kept for a page already left', async () => {
    const page = setup();
    await page.manager.resetTab(1, `${ORIGIN}/feed`, 900);
    await page.load('a');
    await page.note('a');
    page.at(2000);
    await page.manager.resetTab(1, `${ORIGIN}/next`, 2000);
    await page.load('a');
    expect(await page.known()).toEqual([]);
    // Read before the page was left, handled after.
    await page.note('a', { at: 1999 });
    expect(await page.known()).toEqual([]);
    await page.manager.idle();
    expect(page.area.data.get(detectionPageFilesKey(1))).toEqual({ version: 1, pageFiles: [] });

    // The page is left while the answer waits for a check.
    let done = (_: unknown): void => undefined;
    page.waiting.set(link('b'), new Promise((resolve) => (done = resolve)));
    const loading = page.load('b');
    const noted = page.note('b');
    page.at(3000);
    await page.manager.resetTab(1, `${ORIGIN}/last`, 3000);
    done(undefined);
    await Promise.all([loading, noted]);
    await page.load('b');
    expect(await page.known()).toEqual([]);
  });

  it('goes on to the page a feed opens for the video it plays', async () => {
    const page = setup();
    await page.manager.resetTab(1, `${ORIGIN}/feed`, 900);
    await page.load('a-10s');
    await page.load('b-20s');
    page.at(5000);
    // The next video plays, is read, and then gets its own page; the click came before.
    await page.note('b-20s', { durationSec: 20 });
    await page.note('a-10s', { durationSec: 10, at: 4000 });
    await page.manager.changePage(1, { kind: 'push', url: `${ORIGIN}/b`, from: `${ORIGIN}/feed`, at: 4500 });
    await page.manager.playerStarted(1, { durationSec: 20, pageStart: 4500, documentStart: 900 });
    expect(await page.known()).toEqual(['b-20s']);
    // Read on the new page, for a video loaded on the one before.
    await page.note('b-20s', { durationSec: 20 });
    expect(await page.known()).toEqual(['b-20s']);
  });

  it('is removed with the tab, and cleared with the list', async () => {
    const page = setup();
    await page.load('a');
    await page.note('a');
    await page.manager.clearTab(1);
    await page.load('a');
    expect(await page.known()).toEqual([]);
    await page.note('a');
    await page.manager.idle();
    expect(page.area.data.has(detectionPageFilesKey(1))).toBe(true);
    const late = page.note('a');
    await page.manager.dropTab(1);
    await late;
    await page.manager.idle();
    expect(page.area.data.size).toBe(0);
  });

  it('gives way first when session storage is nearly full, and can be read again', async () => {
    const page = setup();
    await page.load('a');
    await page.note('a');
    await page.manager.idle();
    const used = await page.area.getBytesInUse(null);
    page.area.QUOTA_BYTES = Math.round(used * 1.05);
    await page.load('b');
    await page.manager.idle();
    expect(page.area.data.has(detectionPageFilesKey(1))).toBe(false);
    expect(await page.manager.getStreams(1)).toHaveLength(2);
    expect(await page.known()).toEqual([]);
    page.area.QUOTA_BYTES = 1e7;
    await page.note('a');
    await page.manager.idle();
    expect(await setup(page.area).known()).toEqual(['a']);
  });

  it('is not read on a blocked site', async () => {
    const page = setup();
    await page.load('a');
    page.show('https://www.youtube.com/watch?v=1');
    await page.note('a');
    page.show(`${ORIGIN}/feed`);
    await page.note('a', { origin: 'https://www.youtube.com' });
    expect(await page.known()).toEqual([]);
  });
});
