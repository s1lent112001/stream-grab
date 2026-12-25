import { describe, expect, it, vi } from 'vitest';
import { DetectionManager, streamIdFor, type DetectionCandidate } from '@/core/detection/detection-manager';
import { SessionDetectionStore } from '@/core/detection/detection-store';
import type { InspectionKind, InspectionOutcome } from '@/core/detection/stream-inspector';
import type { DetectedStream, FileTracks, ProgressiveInfo } from '@/core/models/detected-stream';
import type { NamedLink } from '@/core/network/named-link';
import { defaultChoice, toRequest, withCurrentName, withVariant } from '@/popup/selection';
import type { PageLinks } from '@/shared/types/page-files';
import { dedupeKey } from '@/shared/utils/url';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

/** From the files a page names beside its player to the qualities of a listed video (1.6.1). */

const ORIGIN = 'https://www.example.com';
const link = (name: string, sig = '1', host = 'v1.example.com') => `https://${host}/v/${name}.mp4?sig=${sig}`;
const PICTURE: FileTracks = { video: 'avc1' };
const SOUND: FileTracks = { audio: 'mp4a' };
const BOTH: FileTracks = { video: 'avc1', audio: 'mp4a' };

function setup(area = new FakeStorageArea('session'), limits: { soundWaitMs?: number; maxStreamsPerTab?: number } = {}) {
  let clock = 1000;
  /** What the server has under each link. */
  const server = new Map<string, InspectionOutcome>();
  /** Requests for links only the page names. */
  const asked: { url: string; named: NamedLink }[] = [];
  let hold: Promise<unknown> | undefined;
  const inspect = vi.fn(async (url: string, _context: unknown, _kind: InspectionKind, named?: NamedLink): Promise<InspectionOutcome> => {
    if (named !== undefined) {
      asked.push({ url, named });
      await hold;
    }
    return server.get(url) ?? { kind: 'failed', reason: 'HTTP 403' };
  });
  const manager = new DetectionManager({ store: new SessionDetectionStore(area), inspect, resolvePageInfo: () => Promise.resolve({}), getTabUrl: () => Promise.resolve(`${ORIGIN}/feed`), now: () => clock, flushDelayMs: 0, limits });
  /** Puts a file on the server, `height` as for a wide picture. */
  const put = (url: string, tracks: FileTracks, height = 0, info: Partial<ProgressiveInfo> = {}) => {
    const size = height > 0 ? { width: Math.round((height * 16) / 9), height } : {};
    server.set(url, { kind: 'progressive', finalUrl: url, info: { container: 'mp4', acceptsRanges: true, bytes: Math.max(height, 100) * 10_000, durationSec: 30, tracks, print: `print ${new URL(url).pathname}`, ...size, ...info } });
  };
  const load = (url: string, more: Partial<DetectionCandidate> = {}) =>
    manager.handleCandidate({ tabId: 1, frameId: 0, url, match: { protocol: 'progressive', evidence: 'script' }, progressive: { container: 'mp4' }, requestContext: { referer: `${ORIGIN}/` }, timestamp: clock, ...more });
  const note = (files: PageLinks[], { durationSec = 30, origin = ORIGIN, at = clock } = {}) => manager.notePageFiles(1, 0, origin, { at, videos: [{ durationSec, groups: [{ own: [], files }] }] });
  const rows = () => manager.getStreams(1);
  const row = async () => (await rows())[0]!;
  const read = async (watched?: string) => manager.readPageFiles(1, (await rows()).map(({ id }) => id), watched ?? (await rows())[0]?.id);
  return { manager, area, server, asked, inspect, put, load, note, rows, row, read, at: (time: number) => (clock = time), holdOn: (until: Promise<unknown> | undefined) => (hold = until) };
}
type Page = ReturnType<typeof setup>;

const heights = (stream: DetectedStream) => stream.media?.variants.map((variant) => variant.height);
const silent = (stream: DetectedStream) => stream.media?.variants.some((variant) => variant.silent === true);

/** A player that loaded 360p and its sound, beside a page that names three qualities. */
async function shortVideo(page: Page) {
  for (const height of [360, 720, 1080]) page.put(link(`p${height}`), PICTURE, height);
  page.put(link('sound'), SOUND);
  await Promise.all([page.load(link('p360')), page.load(link('sound'))]);
  await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('p720')], height: 720 }, { urls: [link('p1080')], height: 1080 }, { urls: [link('sound')], kind: 'audio' }]);
}

describe('the qualities a page names (1.6.1)', () => {
  it('are listed once their first bytes are of the video, and not asked for before the popup opens', async () => {
    const page = setup();
    await shortVideo(page);
    expect(page.asked).toEqual([]);
    expect(heights(await page.row())).toEqual([360]);
    const before = await page.row();
    page.at(9000);
    await page.read();
    const stream = await page.row();
    expect(await page.rows()).toHaveLength(1);
    expect(heights(stream)).toEqual([1080, 720, 360]);
    expect(silent(stream)).toBe(false);
    // The page's own site: with cookies, as the page itself could; never as an ordinary link.
    expect(page.asked).toEqual([{ url: link('p1080'), named: 'include' }, { url: link('p720'), named: 'include' }]);
    // The row stays where it was, and its own link is one the player loaded: previews ask for that one as it is.
    expect(stream).toMatchObject({ id: before.id, firstSeen: before.firstSeen, lastSeen: before.lastSeen, url: link('p360') });
    expect(stream.files?.map(({ url, named }) => [url, named])).toEqual([[link('p360'), undefined], [link('sound'), undefined], [link('p1080'), 'include'], [link('p720'), 'include']]);
    // Known now: nothing is asked for twice.
    await page.read();
    expect(page.asked).toHaveLength(2);

    // After a restart of the worker they are still the page's word.
    await page.manager.idle();
    const again = setup(page.area);
    expect((await again.row()).files?.map(({ named }) => named)).toEqual([undefined, undefined, 'include', 'include']);
    expect(heights(await again.row())).toEqual([1080, 720, 360]);
  });

  it('are asked for without cookies when they are not of the page’s own site', async () => {
    const page = setup();
    page.put(link('a'), BOTH, 360);
    page.put(link('b'), BOTH, 720);
    await page.load(link('a'));
    await page.note([{ urls: [link('a')], height: 360 }, { urls: [link('b')], height: 720 }], { origin: 'https://social.example.org' });
    await page.read();
    expect(page.asked).toEqual([{ url: link('b'), named: 'omit' }]);
    expect((await page.row()).files?.at(-1)?.named).toBe('omit');
  });

  it('are left out when the page lies: another length, another shape, no media, a refused link, a codec nobody plays', async () => {
    const page = setup();
    page.put(link('a'), BOTH, 360);
    page.put(link('other-video'), BOTH, 1080, { durationSec: 31 });
    page.put(link('no-length'), BOTH, 720);
    page.server.set(link('no-length'), { kind: 'progressive', finalUrl: '', info: { container: 'mp4', width: 1280, height: 720, tracks: BOTH } });
    page.put(link('upright'), BOTH, 540, { width: 540, height: 960 });
    page.put(link('strange'), { video: 'bvc2' }, 480);
    page.server.set(link('web-page'), { kind: 'failed', reason: 'A web page' });
    page.server.set(link('segment'), { kind: 'not-manifest', reason: 'segment', segment: true });
    await page.load(link('a'));
    const names = ['other-video', 'no-length', 'upright', 'strange', 'web-page', 'segment', 'refused'];
    await page.note([{ urls: [link('a')], height: 360 }, ...names.map((name, n) => ({ urls: [link(name)], height: 1000 + n }))]);
    await page.read();
    expect(page.asked.map(({ url }) => url).sort()).toEqual(names.map((name) => link(name)).sort());
    expect((await page.row()).files).toHaveLength(1);
    expect(await page.rows()).toHaveLength(1);
    // What is something else is not asked for again; what failed may be there the next time.
    page.asked.length = 0;
    await page.read();
    expect(page.asked.map(({ url }) => url).sort()).toEqual([link('refused'), link('web-page')].sort());
  });

  it('never come from an answer that only names what the page named before', async () => {
    const page = setup();
    await shortVideo(page);
    await page.read();
    // The next answer holds no file the player loaded: one the page named is no proof.
    await page.note([{ urls: [link('p1080')], height: 1080 }, { urls: [link('elsewhere', '1', 'v9.example.com')], height: 1440 }]);
    page.asked.length = 0;
    await page.read();
    expect(page.asked).toEqual([]);
  });

  it('are one entry per height and codec: the best of the page’s, or the player’s when that is as good', async () => {
    const page = setup();
    page.put(link('low'), BOTH, 720, { bytes: 1_000_000 });
    page.put(link('good'), BOTH, 720, { bytes: 4_000_000 });
    page.put(link('new'), { video: 'hvc1', audio: 'mp4a' }, 720, { bytes: 2_000_000 });
    page.put(link('sd'), BOTH, 360, { bytes: 900_000 });
    page.put(link('sd-2'), BOTH, 360, { bytes: 910_000 });
    await page.load(link('low'));
    await page.load(link('sd'));
    const rate = (bytes: number) => Math.round((bytes * 8) / 30);
    await page.note([
      { urls: [link('low')], height: 720, bitrate: rate(1e6), codec: 'h264' },
      { urls: [link('worse')], height: 720, bitrate: rate(2e6), codec: 'h264' },
      { urls: [link('good')], height: 720, bitrate: rate(4e6), codec: 'h264' },
      { urls: [link('new')], height: 720, bitrate: rate(2e6), codec: 'bytevc1' },
      { urls: [link('sd')], height: 360, bitrate: rate(9e5), codec: 'h264' },
      { urls: [link('sd-2')], height: 360, bitrate: rate(9.1e5), codec: 'h264' },
      { urls: [link('future')], height: 2160, bitrate: rate(9e6), codec: 'bytevc2' },
    ]);
    const first = (await page.row()).media?.variants.map(({ id }) => id);
    await page.read();
    expect(page.asked.map(({ url }) => url).sort()).toEqual([link('good'), link('new')].sort());
    const stream = await page.row();
    expect(stream.media?.variants.map(({ height, videoCodec, bandwidth }) => [height, videoCodec, bandwidth])).toEqual([[720, 'avc1', rate(4e6)], [720, 'hvc1', rate(2e6)], [360, 'avc1', rate(9e5)]]);
    // A better file for a quality does not change which one it is: what the user picked stays picked.
    expect(stream.media?.variants.map(({ id }) => id)).toEqual(expect.arrayContaining(first ?? ['none']));
  });

  it('become one entry per height also when the player loaded every file itself', async () => {
    const page = setup();
    const of = (name: string) => `${link(name)}&video_id=7000000000000011111`;
    for (const [name, height, bytes] of [['low', 720, 1e6], ['high', 720, 3e6], ['full', 1080, 5e6]] as const) page.put(of(name), PICTURE, height, { bytes });
    page.put(of('sound'), SOUND);
    await Promise.all(['low', 'high', 'full', 'sound'].map((name) => page.load(of(name))));
    expect(heights(await page.row())).toEqual([1080, 720, 720]);
    await page.note([{ urls: [of('low')], height: 720 }, { urls: [of('high')], height: 720 }, { urls: [of('full')], height: 1080 }, { urls: [of('sound')], kind: 'audio' }]);
    const { media } = await page.row();
    expect(media?.variants.map(({ height, bandwidth, silent }) => [height, bandwidth, silent])).toEqual([[1080, Math.round((5e6 * 8) / 30), undefined], [720, (3e6 * 8) / 30, undefined]]);
    expect(page.asked).toEqual([]);
  });

  it('never bring another video along by the id in a link', async () => {
    const page = setup();
    const of = (name: string, id: string) => `${link(name)}&video_id=${id}`;
    for (const [url, height] of [[of('a', '7000000000000011111'), 360], [of('b', '7000000000000022222'), 360], [of('c', '7000000000000022222'), 720]] as const) page.put(url, BOTH, height);
    await page.load(of('a', '7000000000000011111'));
    page.at(60_000);
    await page.load(of('b', '7000000000000022222'));
    await page.note([{ urls: [of('a', '7000000000000011111')], height: 360 }, { urls: [of('c', '7000000000000022222')], height: 720 }]);
    await page.read();
    const rows = await page.rows();
    expect(rows.map((row) => row.files?.map(({ url }) => new URL(url).pathname))).toEqual([['/v/a.mp4', '/v/c.mp4'], ['/v/b.mp4']]);
  });

  it('find the sound for silent pictures beside a file with both, also when the looks at pictures are used up', async () => {
    const page = setup();
    page.put(link('whole'), BOTH, 240);
    const pictures = [360, 480, 720, 1080];
    for (const height of pictures) page.put(link(`p${height}`), PICTURE, height);
    page.put(link('sound'), SOUND);
    await page.load(link('whole'));
    await page.note([{ urls: [link('whole')], height: 240 }, ...pictures.map((height) => ({ urls: [link(`p${height}`)], height })), { urls: [link('sound')], kind: 'audio' }]);
    const inspect = page.inspect.getMockImplementation()!;
    let pending: boolean | undefined;
    page.inspect.mockImplementation(async (url, ...rest) => {
      if (url === link('sound')) pending = (await page.row()).soundPending;
      return inspect(url, ...rest);
    });
    // Not the one being watched: four looks, and the sound.
    await page.read('another');
    expect(page.asked.map(({ url }) => url).sort()).toEqual([...pictures.map((height) => link(`p${height}`)), link('sound')].sort());
    expect(heights(await page.row())).toEqual([1080, 720, 480, 360, 240]);
    expect(silent(await page.row())).toBe(false);
    expect([pending, (await page.row()).soundPending]).toEqual([true, undefined]);
  });

  it('leave the sound the player loaded alone, also when the page names one of a higher bitrate', async () => {
    const page = setup();
    page.put(link('p360'), PICTURE, 360);
    page.put(link('sound'), SOUND, 0, { bytes: 100_000 });
    page.put(link('dub'), SOUND, 0, { bytes: 900_000 });
    await Promise.all([page.load(link('p360')), page.load(link('sound'))]);
    // Nothing says that it is a sound, so it is looked at.
    await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('sound')], kind: 'audio' }, { urls: [link('dub')] }]);
    await page.read();
    expect(page.asked.map(({ url }) => url)).toEqual([link('dub')]);
    expect((await page.row()).files?.map(({ url }) => url).sort()).toEqual([link('p360'), link('sound')]);
  });

  it('join a quality the player loads later, also from a server the page names third or on another site', async () => {
    for (const host of ['v3.example.com', 'cdn.other.net']) {
      const page = setup();
      const urls = (name: string) => ['v1.example.com', 'v2.example.com', host].map((server) => link(name, '1', server));
      page.put(link('p360'), PICTURE, 360);
      page.put(link('sound'), SOUND);
      page.put(link('p720', '1', host), PICTURE, 720);
      await Promise.all([page.load(link('p360')), page.load(link('sound'))]);
      await page.note([{ urls: urls('p360'), height: 360 }, { urls: urls('p720'), height: 720 }, { urls: [link('sound')], kind: 'audio' }]);
      page.at(60_000);
      await page.load(link('p720', '1', host));
      expect(await page.rows()).toHaveLength(1);
      expect(heights(await page.row())).toEqual([720, 360]);
      expect(silent(await page.row())).toBe(false);
      // Known, not asked for.
      expect(page.asked).toEqual([]);
    }
  });

  it('give an element no say in the links of a file the player loaded', async () => {
    const page = setup();
    page.put(link('p360'), BOTH, 360);
    page.put(link('alias'), BOTH, 360, { print: 'print /v/p360.mp4' });
    await page.load(link('p360'));
    await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('alias')], height: 720 }]);
    await page.read();
    expect(page.asked.map(({ url }) => url)).toEqual([link('alias')]);
    await page.load(link('alias', 'evil'), { match: { protocol: 'progressive', evidence: 'dom' } });
    const { url, files } = await page.row();
    expect([url, files?.map((file) => file.url)]).toEqual([link('p360'), [link('p360')]]);
  });

  it('find the sound a player did not load, and say nothing of missing sound while they look', async () => {
    const page = setup();
    page.put(link('p360'), PICTURE, 360);
    page.put(link('sound'), SOUND);
    await page.load(link('p360'));
    // The page's own word for the sound's codec may be the picture's.
    await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('gone')], kind: 'audio' }, { urls: [link('sound')], codec: 'h264' }]);
    expect(silent(await page.row())).toBe(true);
    let go = (_: unknown): void => undefined;
    void page.holdOn(new Promise((resolve) => (go = resolve)));
    const reading = page.read();
    await vi.waitFor(async () => { expect((await page.row()).soundPending).toBe(true); });
    go(undefined);
    await reading;
    expect(silent(await page.row())).toBe(false);
    expect((await page.row()).soundPending).toBeUndefined();
  });

  describe('while the sound of a larger picture is being checked (1.6.2)', () => {
    /** A whole small file beside a larger picture and its sound, whose answer waits for `answer`. */
    const slowSound = async (options: { soundWaitMs?: number; maxStreamsPerTab?: number } = {}) => {
      const page = setup(undefined, options);
      page.put(link('whole'), BOTH, 360);
      page.put(link('p1080'), PICTURE, 1080);
      await page.load(link('whole'));
      await page.note([{ urls: [link('whole')], height: 360 }, { urls: [link('p1080')], height: 1080 }, { urls: [link('sound')], kind: 'audio' }]);
      const inspect = page.inspect.getMockImplementation()!;
      let answer = (): void => undefined;
      const answered = new Promise<void>((done) => (answer = done));
      page.inspect.mockImplementation(async (url, ...rest) => {
        if (url === link('sound')) await answered;
        return inspect(url, ...rest);
      });
      const { id } = await page.row();
      const reading = page.read();
      await vi.waitFor(async () => { expect(await page.row()).toMatchObject({ soundPending: true, files: [{}, {}] }); });
      return { ...page, id, reading, answer: () => { answer(); } };
    };
    const byDefault = (stream: DetectedStream) => defaultChoice(stream, 'highest')?.fileName;

    it('is the best quality from the moment it is listed, and stays it when the sound is found', async () => {
      const page = await slowSound();
      page.put(link('sound'), SOUND);
      expect([heights(await page.row()), byDefault(await page.row())]).toEqual([[1080, 360], expect.stringContaining('1080p')]);
      const checked = page.manager.soundChecked(1, page.id);
      page.answer();
      expect(await checked).toBe(page.id);
      const stream = await page.row();
      expect([heights(stream), silent(stream), stream.soundPending, byDefault(stream)]).toEqual([[1080, 360], false, undefined, expect.stringContaining('1080p')]);
      await page.reading;
    });

    it('goes last when there is none: the default falls back, the quality the user picked stays', async () => {
      const page = await slowSound();
      const before = await page.row();
      const picked = withVariant(before, defaultChoice(before, 'lowest')!, before.media!.variants[0]!.id);
      expect(toRequest(before, picked)).not.toHaveProperty('withoutSound');
      page.answer();
      await page.manager.soundChecked(1, page.id);
      const stream = await page.row();
      expect([heights(stream), stream.soundPending, byDefault(stream)]).toEqual([[360, 1080], undefined, expect.stringContaining('360p')]);
      expect(toRequest(stream, withCurrentName(stream, picked))).toMatchObject({ variantId: picked.variantId, withoutSound: true });
      expect(toRequest(stream, defaultChoice(stream, 'highest')!)).not.toHaveProperty('withoutSound');
      await page.reading;
    });

    it('is waited for until the time is up, the row is removed, or the tab is left or closed', async () => {
      const late = await slowSound({ soundWaitMs: 200 });
      expect(await late.manager.soundChecked(1, late.id)).toBe(late.id);
      expect((await late.row()).soundPending).toBe(true);
      const ends: ((page: Awaited<ReturnType<typeof slowSound>>) => Promise<unknown>)[] = [
        ({ manager, id }) => manager.removeStream(1, id),
        ({ manager }) => manager.clearTab(1),
        ({ manager }) => manager.resetTab(1, `${ORIGIN}/other`),
        ({ manager }) => manager.dropTab(1),
      ];
      for (const end of ends) {
        const page = await slowSound();
        const checked = page.manager.soundChecked(1, page.id);
        await end(page);
        expect(await checked).toBeUndefined();
      }
      // Nothing to wait for.
      expect(await late.manager.soundChecked(1, 'unknown')).toBeUndefined();
    });

    it('stays in a full list while a download waits for it, and no longer', async () => {
      const page = await slowSound({ maxStreamsPerTab: 3 });
      let time = 2000;
      const scroll = async (count: number) => {
        for (let n = 0; n < count; n++) {
          const url = `https://media.example.net/feed/${(time += 1)}.mp4`;
          page.put(url, BOTH, 360);
          await page.load(url, { match: { protocol: 'progressive', evidence: 'content-type' }, timestamp: time });
        }
        // The list is cut a moment later.
        await vi.waitFor(async () => { expect(await page.rows()).toHaveLength(3); });
      };
      const checked = page.manager.soundChecked(1, page.id);
      await scroll(5);
      expect((await page.rows()).map(({ id }) => id)).toContain(page.id);
      page.put(link('sound'), SOUND);
      page.answer();
      expect(await checked).toBe(page.id);
      await page.reading;
      await scroll(3);
      expect((await page.rows()).map(({ id }) => id)).not.toContain(page.id);
    });

    it('is not taken for the best after the worker was started anew: that check ended with it', async () => {
      const page = await slowSound();
      await vi.waitFor(async () => { expect(JSON.stringify(await page.area.get(null))).toContain('"soundPending":true'); });
      const again = setup(page.area);
      const stream = await again.row();
      expect([heights(stream), stream.soundPending]).toEqual([[360, 1080], undefined]);
    });
  });

  it('cost a feed little: a few files each, all of them only for the video being watched, nothing for the rest', async () => {
    const page = setup();
    const sizes = [360, 480, 540, 720, 1080, 1440, 2160];
    for (let n = 0; n < 6; n++) {
      page.at(1000 + n * 5000);
      for (const height of sizes) page.put(link(`v${n}-${height}`), BOTH, height, { durationSec: 30 + n * 5 });
      await page.load(link(`v${n}-360`));
      await page.note(sizes.map((height) => ({ urls: [link(`v${n}-${height}`)], height })), { durationSec: 30 + n * 5 });
    }
    const streams = await page.rows();
    await page.manager.readPageFiles(1, streams.slice(1).map(({ id }) => id), streams[3]!.id);
    const count = (n: number) => page.asked.filter(({ url }) => url.includes(`/v${n}-`)).length;
    expect([0, 1, 2, 3, 4, 5].map(count)).toEqual([0, 4, 4, 6, 4, 4]);
    expect((await page.rows()).map(heights)[1]).toEqual([2160, 1440, 1080, 720, 360]);
  });

  it('become the player’s own once it loads them, but not when an element only names them', async () => {
    const page = setup();
    await shortVideo(page);
    await page.read();
    await page.load(link('p1080', '2'), { match: { protocol: 'progressive', evidence: 'dom' }, requestContext: {} });
    const file = async () => (await page.row()).files?.find(({ key }) => key === dedupeKey(link('p1080')));
    expect(await file()).toMatchObject({ named: 'include', url: link('p1080') });
    await page.load(link('p1080', '2'));
    expect(await file()).toMatchObject({ url: link('p1080', '2') });
    expect((await file())?.named).toBeUndefined();
    expect((await page.row()).url).toBe(link('p1080', '2'));
  });

  it('leave with their video: removed, or gone from the list', async () => {
    const page = setup();
    await shortVideo(page);
    await page.read();
    await page.manager.removeStream(1, (await page.row()).id);
    expect(await page.rows()).toEqual([]);
    // Another quality of it, loaded later: still removed.
    page.put(link('p480'), PICTURE, 480);
    await page.load(link('p1080'));
    expect(await page.rows()).toEqual([]);
    await page.manager.idle();
    expect(await setup(page.area).rows()).toEqual([]);
  });

  it('are found though the player adds parameters of its own to the page’s links', async () => {
    const page = setup();
    const adds = '&vid=v0d&retry=0';
    for (const height of [360, 720, 1080]) page.put(link(`w${height}`), BOTH, height);
    page.put(`${link('w360')}${adds}`, BOTH, 360);
    await page.load(`${link('w360')}${adds}`);
    const files = [360, 720, 1080].map((height) => ({ urls: [link(`w${height}`)], height, bytes: height * 10_000 }));
    await page.note(files);
    await page.read();
    expect(page.asked.map(({ url }) => url)).toEqual([link('w1080'), link('w720')]);
    const stream = await page.row();
    expect(heights(stream)).toEqual([1080, 720, 360]);
    // What the row itself is asked for by stays the player's link.
    expect(stream.url).toBe(`${link('w360')}${adds}`);
    // Another quality, chosen in the player: asked for in its way, and known.
    page.put(`${link('w720')}&vid=v0d&retry=1`, BOTH, 720);
    page.at(60_000);
    await page.load(`${link('w720')}&vid=v0d&retry=1`);
    expect((await page.rows()).map(heights)).toEqual([[1080, 720, 360]]);
  });

  it('are found when a link with less in it is another quality', async () => {
    const page = setup();
    const clip = 'https://v1.example.com/v/clip.mp4';
    for (const [url, height] of [[clip, 1080], [`${clip}?q=360`, 360], [`${clip}?q=720`, 720]] as const) page.put(url, BOTH, height, { print: url });
    await page.load(`${clip}?q=360`);
    await page.note([{ urls: [clip], height: 1080 }, { urls: [`${clip}?q=360`], height: 360 }, { urls: [`${clip}?q=720`], height: 720 }]);
    await page.read();
    expect(heights(await page.row())).toEqual([1080, 720, 360]);
  });

  it('are looked at again under a new link, also when the player loaded one with something added', async () => {
    const page = setup();
    const unknown = { bytes: 0, print: '' };
    page.put(link('low'), BOTH, 360);
    // A server that tells no size: nothing but the link says that it is one file.
    for (const url of [link('high'), link('high', '2'), `${link('high')}&player=1`]) {
      page.put(url, BOTH, 1080, unknown);
      const { bytes: _, print: __, ...info } = (page.server.get(url) as { info: ProgressiveInfo }).info;
      page.server.set(url, { kind: 'progressive', finalUrl: url, info });
    }
    await page.load(link('low'));
    await page.note([{ urls: [link('low')], height: 360 }, { urls: [link('high')], height: 1080 }]);
    await page.read();
    await page.load(`${link('high')}&player=1`);
    await page.note([{ urls: [link('low')], height: 360 }, { urls: [link('high', '2')], height: 1080 }]);
    page.asked.length = 0;
    await page.manager.renewPageFiles(1, (await page.row()).id, { key: dedupeKey(link('high')) }, 30);
    expect(page.asked).toEqual([{ url: link('high', '2'), named: 'include' }]);
  });

  it('are one row with the whole file the player goes on with, loaded by script and by its element', async () => {
    const page = setup();
    const whole = (time: number) => `${link('whole')}&time=${time}`;
    page.put(`${link('p720')}&player=1`, PICTURE, 720);
    page.put(`${link('sound')}&player=1`, SOUND);
    for (const time of [1, 2, 3]) page.put(whole(time), BOTH, 1080);
    page.put(link('p1080'), PICTURE, 1080);
    await Promise.all([page.load(`${link('p720')}&player=1`), page.load(`${link('sound')}&player=1`)]);
    page.at(3000);
    await page.load(whole(1));
    await page.load(whole(2), { match: { protocol: 'progressive', evidence: 'content-type' } });
    await page.manager.idle();
    expect((await page.rows()).length).toBeGreaterThan(1);
    const [older] = await page.rows();
    await page.note([{ urls: [link('whole')], height: 1080 }, { urls: [link('p720')], height: 720 }, { urls: [link('sound')], kind: 'audio' }]);
    await page.read((await page.rows()).at(-1)?.id);
    const rows = await page.rows();
    expect(rows.map(heights)).toEqual([[1080, 720]]);
    expect(rows[0]?.id).toBe(older?.id);
    expect(silent(rows[0]!)).toBe(false);
    // And with what it asks for from here on.
    page.at(9000);
    await page.load(whole(3));
    expect(await page.rows()).toHaveLength(1);
  });

  it('are looked for beside a file a media element loads', async () => {
    const page = setup();
    page.put(link('a'), BOTH, 360);
    page.put(link('b'), BOTH, 720);
    await page.load(link('a'), { match: { protocol: 'progressive', evidence: 'content-type' } });
    await page.manager.idle();
    await page.note([{ urls: [link('a')], height: 360 }, { urls: [link('b')], height: 720 }]);
    const { id } = await page.row();
    await page.read();
    const stream = await page.row();
    expect(stream).toMatchObject({ id, url: link('a'), progressive: { height: 360 } });
    expect(heights(stream)).toEqual([720, 360]);
    expect(stream.media?.variants.map((variant) => variant.id)).toContain('file');
  });
});

describe('the page’s data as a sign that files are one video (1.6.1)', () => {
  it('makes the two rows of one video in two encodings one, the older', async () => {
    const page = setup();
    page.put(link('h264'), BOTH, 720);
    page.put(link('h265'), { video: 'hvc1', audio: 'mp4a' }, 720, { durationSec: 30.02 });
    await page.load(link('h264'));
    page.at(2000);
    await page.load(link('h265'));
    expect(await page.rows()).toHaveLength(2);
    const [older] = await page.rows();
    await page.note([{ urls: [link('h264')], height: 720, codec: 'h264' }, { urls: [link('h265')], height: 720, codec: 'h265' }]);
    const rows = await page.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: older!.id, firstSeen: 1000, media: { variants: [{ videoCodec: 'avc1' }, { videoCodec: 'hvc1' }] } });
    // The other row's id leads here: what the user did with it is not lost.
    expect(rows[0]!.childKeys?.map(streamIdFor)).toContain(streamIdFor(dedupeKey(link('h265'))));
  });

  it('keeps a clip of the same length out of a video whose qualities the page lists', async () => {
    const page = setup();
    await shortVideo(page);
    // Another clip of 30 s, another size, its sound never seen: without the page's data it was taken for a quality.
    page.put(link('clip'), PICTURE, 540);
    page.at(5000);
    await page.load(link('clip'));
    expect((await page.rows()).map(heights)).toEqual([[360], [540]]);
    // One the page lists is a quality, also when the player asks for it much later.
    page.at(9000);
    await page.load(link('p720'));
    expect((await page.rows()).map(heights)).toEqual([[720, 360], [540]]);
  });

  it('gives both qualities in the folder of one sound their sound', async () => {
    const page = setup();
    const name = (file: string) => link(`o8R5PmAeRI/${file}`);
    page.put(name('low'), PICTURE, 360);
    page.put(name('high'), PICTURE, 720);
    page.put(name('sound'), SOUND);
    for (const [n, file] of ['low', 'sound', 'high'].entries()) {
      page.at(1000 + n * 2000);
      await page.load(name(file));
    }
    expect((await page.rows()).map(silent)).toEqual([true, true]);
    await page.note([{ urls: [name('low')], height: 360 }, { urls: [name('high')], height: 720 }, { urls: [name('sound')], kind: 'audio' }]);
    const rows = await page.rows();
    expect(rows.map(heights)).toEqual([[720, 360]]);
    expect(silent(rows[0]!)).toBe(false);
  });

  it('never pairs the files of two lists, though they were asked for in one moment', async () => {
    const page = setup();
    for (const name of ['one', 'two']) page.put(link(`${name}-picture`), PICTURE, 720);
    page.put(link('two-sound'), SOUND);
    await page.load(link('one-picture'));
    await page.note([{ urls: [link('one-picture')], height: 720 }, { urls: [link('one-more')], height: 1080 }]);
    await page.load(link('two-sound'));
    expect((await page.rows()).map(silent)).toEqual([false]);
    page.at(3000);
    await page.load(link('two-picture'));
    await page.note([{ urls: [link('two-picture')], height: 720 }, { urls: [link('two-sound')], kind: 'audio' }]);
    expect((await page.rows()).map((stream) => [stream.url, silent(stream)])).toEqual([[link('one-picture'), true], [link('two-picture'), false]]);
  });
});

describe('links that expired, for a download (1.6.1)', () => {
  it('are read from the page again and checked before they are used', async () => {
    const page = setup();
    await shortVideo(page);
    await page.read();
    const { id } = await page.row();
    const ref = { key: dedupeKey(link('p1080')), print: 'print /v/p1080.mp4' };
    const url = async () => (await page.row()).files?.find((file) => file.info.print === ref.print)?.url;
    const signedAnew = async (sig: string, print?: string) => {
      page.put(link('p1080', sig), PICTURE, 1080, print === undefined ? {} : { print });
      await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('p720')], height: 720 }, { urls: [link('p1080', sig)], height: 1080 }, { urls: [link('sound')], kind: 'audio' }]);
      page.asked.length = 0;
      await page.manager.renewPageFiles(1, id, ref, 30);
    };
    // Named, and not looked at yet: the list keeps the link it checked.
    await signedAnew('2');
    expect(page.asked).toEqual([{ url: link('p1080', '2'), named: 'include' }]);
    expect(await url()).toBe(link('p1080', '2'));
    // The new link leads to nothing: the old one stays.
    page.server.delete(link('p1080', '3'));
    await page.note([{ urls: [link('p360')], height: 360 }, { urls: [link('p720')], height: 720 }, { urls: [link('p1080', '3')], height: 1080 }, { urls: [link('sound')], kind: 'audio' }]);
    await page.manager.renewPageFiles(1, id, ref, 30);
    expect(await url()).toBe(link('p1080', '2'));
    // The path of another file now: no longer the download's.
    await signedAnew('4', 'another file');
    expect(await url()).toBeUndefined();
  });

  it('are found again after a reload, where the player loaded another quality', async () => {
    const page = setup();
    await shortVideo(page);
    await page.manager.renewPageFiles(1, 'an id from before', { key: 'gone', print: 'print /v/p1080.mp4' }, 30);
    expect((await page.row()).files?.some((file) => file.info.print === 'print /v/p1080.mp4')).toBe(true);
    page.asked.length = 0;
    // A download of a video of another length asks for nothing.
    await page.manager.renewPageFiles(1, 'another', { key: 'other', print: 'p' }, 60);
    expect(page.asked).toEqual([]);
  });
});
