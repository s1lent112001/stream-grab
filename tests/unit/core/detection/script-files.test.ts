import { describe, expect, it, vi } from 'vitest';
import { DetectionManager, type DetectionCandidate } from '@/core/detection/detection-manager';
import { SessionDetectionStore } from '@/core/detection/detection-store';
import { MAX_SCRIPT_MISSES } from '@/core/detection/script-files';
import type { InspectionKind, InspectionOutcome } from '@/core/detection/stream-inspector';
import type { FileTracks, ProgressiveInfo } from '@/core/models/detected-stream';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

const PAGE = 'https://site.example/feed';
const BOTH: FileTracks = { video: 'avc1', audio: 'mp4a' };

function file(url: string, tracks: FileTracks = BOTH, print: string | undefined = `print of ${url}`): InspectionOutcome {
  const info: ProgressiveInfo = { container: 'mp4', acceptsRanges: true, bytes: 1000, durationSec: 30, width: 720, height: 1280, tracks };
  if (print !== undefined) info.print = print;
  return { kind: 'progressive', info, finalUrl: url };
}
const SEGMENT: InspectionOutcome = { kind: 'not-manifest', reason: 'segment', segment: true };
const FAILED: InspectionOutcome = { kind: 'failed', reason: 'HTTP 403' };

function hls(mediaUrls: string[], role: 'master' | 'media' = 'media', childUrls: string[] = [], live = false): InspectionOutcome {
  return {
    kind: 'manifest',
    info: { protocol: 'hls', role, live, drmSystems: [], encryption: 'none', childUrls, mediaUrls, media: { variants: [], audioTracks: [] } },
    finalUrl: '',
  };
}

function setup(area = new FakeStorageArea('session')) {
  const outcomes: Record<string, InspectionOutcome | Promise<InspectionOutcome>> = {};
  let clock = 1_000;
  const inspect = vi.fn((url: string, _context: unknown, _kind: InspectionKind) => Promise.resolve(outcomes[url] ?? FAILED));
  const badge: number[] = [];
  const manager = new DetectionManager({
    store: new SessionDetectionStore(area),
    inspect,
    resolvePageInfo: () => Promise.resolve({}),
    onTabChanged: (_tabId, streams) => badge.push(streams.length),
    now: () => clock,
    flushDelayMs: 0,
  });
  const seen = (url: string, overrides: Partial<DetectionCandidate> = {}): Promise<void> =>
    manager.handleCandidate({
      tabId: 1,
      frameId: 0,
      url,
      match: { protocol: 'progressive', evidence: 'script' },
      progressive: { container: 'mp4', mimeType: 'video/mp4' },
      requestContext: { referer: PAGE },
      timestamp: clock,
      ...overrides,
    });
  const manifest = (url: string): Promise<void> => seen(url, { match: { protocol: 'hls', evidence: 'extension' } });
  const urls = async (): Promise<string[]> => (await manager.getStreams(1)).map((stream) => stream.url);
  const checks = (): string[] => inspect.mock.calls.filter((call) => call[2] === 'script').map((call) => call[0]);
  const stored = async () => (await new SessionDetectionStore(area).load(1)) ?? undefined;
  return { manager, outcomes, inspect, seen, manifest, urls, checks, badge, stored, area, at: (time: number) => (clock = time) };
}

describe('files loaded by script (1.6.0)', () => {
  it('lists a file with picture and sound once it is checked, and checks it once', async () => {
    const t = setup();
    const url = 'https://cdn.example/v/abc.mp4';
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    t.outcomes[url] = new Promise((resolve) => (answer = resolve));
    const first = t.seen(url);
    const second = t.seen(url, { timestamp: 1_500 });
    await vi.waitFor(() => {
      expect(t.checks()).toEqual([url]);
    });
    expect(await t.urls()).toEqual([]); // nothing is listed before its bytes are known
    answer(file(url));
    await Promise.all([first, second]);
    await t.seen(url, { timestamp: 2_000 });
    await t.manager.idle();
    expect(await t.manager.getStreams(1)).toMatchObject([
      { url, protocol: 'progressive', status: 'ready', evidence: ['script'], firstSeen: 1_000, lastSeen: 2_000, requestContext: { referer: PAGE }, media: { variants: [{ id: 'file' }], durationSec: 30 } },
    ]);
    expect(t.checks()).toEqual([url]);
    expect(t.badge.at(-1)).toBe(1);
  });

  it('keeps a picture file and a sound file unlisted, also across a worker restart', async () => {
    const t = setup();
    const [picture, sound] = ['https://cdn.example/a/picture', 'https://cdn.example/a/sound'];
    t.outcomes[picture] = file(picture, { video: 'hvc1' });
    t.outcomes[sound] = file(sound, { audio: 'mp4a' });
    await Promise.all([t.seen(picture), t.seen(sound)]);
    await t.manager.idle();
    expect(await t.urls()).toEqual([]);
    expect(t.badge.every((count) => count === 0)).toBe(true);
    expect((await t.stored())?.trackFiles).toMatchObject([
      { url: picture, info: { tracks: { video: 'hvc1' }, durationSec: 30, print: `print of ${picture}` }, requestContext: { referer: PAGE } },
      { url: sound, info: { tracks: { audio: 'mp4a' } } },
    ]);

    const restarted = setup(t.area);
    await restarted.seen(picture, { timestamp: 3_000 });
    await restarted.manager.idle();
    expect(restarted.checks()).toEqual([]);
    await restarted.manager.resetTab(1, 'https://site.example/other', 4_000);
    expect(await restarted.stored()).toBeUndefined();
  });

  it('folds other links to the same file under one entry with the newest link', async () => {
    const t = setup();
    const [first, second, unknownSize] = ['https://a.example/s1/clip', 'https://b.example/s2/clip', 'https://b.example/s3/clip'];
    t.outcomes[first] = file(first, BOTH, 'same');
    t.outcomes[second] = file(second, BOTH, 'same');
    t.outcomes[unknownSize] = file(unknownSize, BOTH, undefined);
    delete (t.outcomes[unknownSize] as { info: ProgressiveInfo }).info.print;
    await t.seen(first);
    await t.seen(second, { timestamp: 1_200 });
    await t.seen(second, { timestamp: 1_300 });
    expect(await t.manager.getStreams(1)).toMatchObject([{ url: second, childKeys: [first, second].slice(1), lastSeen: 1_300 }]);
    await t.seen(unknownSize);
    expect(await t.urls()).toHaveLength(2); // without a size nothing says it is the same file
    expect(t.checks()).toEqual([first, second, unknownSize]);

    // The same for a track file.
    const [p1, p2] = ['https://a.example/s1/pic', 'https://b.example/s2/pic'];
    t.outcomes[p1] = file(p1, { video: 'avc1' }, 'pic');
    t.outcomes[p2] = file(p2, { video: 'avc1' }, 'pic');
    await t.seen(p1);
    await t.seen(p2);
    await t.manager.idle();
    expect((await t.stored())?.trackFiles).toMatchObject([{ key: p1, otherKeys: [p2], url: p2 }]);
  });

  it('does not list a removed file again under a new link', async () => {
    const t = setup();
    const [first, second] = ['https://a.example/s1/clip', 'https://a.example/s2/clip'];
    t.outcomes[first] = file(first, BOTH, 'same');
    t.outcomes[second] = file(second, BOTH, 'same');
    await t.seen(first);
    const [stream] = await t.manager.getStreams(1);
    await t.manager.removeStream(1, stream?.id ?? '');
    await t.seen(first);
    await t.seen(second);
    expect(await t.urls()).toEqual([]);
  });

  it('checks one of the numbered segments of a stream, and gives up on a page of other things', async () => {
    const t = setup();
    const segment = (n: number) => `https://cdn.example/x/seg-${n}.mp4`;
    for (let n = 0; n < 5; n++) t.outcomes[segment(n)] = SEGMENT;
    await Promise.all([0, 1, 2, 3, 4].map((n) => t.seen(segment(n))));
    expect(t.checks()).toEqual([segment(0)]);

    const letters = [...'abcdefghijklmnopqrstuvwxyz'].map((letter) => `https://cdn.example/${letter}`);
    for (const url of letters) t.outcomes[url] = SEGMENT;
    for (const url of letters) await t.seen(url);
    expect(t.checks()).toHaveLength(MAX_SCRIPT_MISSES);
    // The next page starts over.
    await t.manager.resetTab(1, PAGE, 5_000);
    const video = 'https://cdn.example/v/1';
    t.outcomes[video] = file(video);
    await t.seen(video, { timestamp: 5_001 });
    expect(await t.urls()).toEqual([video]);
  });

  it('checks a file that could not be fetched once more, later', async () => {
    const t = setup();
    const url = 'https://cdn.example/v/abc.mp4';
    await t.seen(url);
    await t.seen(url);
    expect(t.checks()).toHaveLength(1);
    t.at(10_000);
    await t.seen(url);
    t.at(20_000);
    await t.seen(url);
    expect(t.checks()).toHaveLength(2);
    expect(await t.urls()).toEqual([]);
  });

  it('never lists the single-file tracks of a stream, whichever is read first', async () => {
    const t = setup();
    const master = 'https://cdn.example/m/master.m3u8';
    const children = ['https://cdn.example/m/high/index.m3u8', 'https://cdn.example/m/low/index.m3u8'];
    const [high, low, other] = ['https://cdn.example/m/high/main.mp4', 'https://cdn.example/m/low/main.mp4', 'https://cdn.example/m/extra/trailer.mp4'];
    for (const url of [high, low, other]) t.outcomes[url] = file(url);
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    t.outcomes[master] = new Promise((resolve) => (answer = resolve));
    const reading = t.manifest(master);
    // Loaded while the manifest is still being read: the check waits for it.
    const loading = t.seen(low);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.checks()).toEqual([]);
    answer(hls([high], 'master', children));
    await Promise.all([reading, loading]);
    await t.seen(high);
    await t.seen(other);
    await t.manager.idle();
    expect(t.checks()).toEqual([other]);
    expect(await t.urls()).toEqual([master, other]);

    // The file first, the manifest after it.
    const late = setup();
    const media = 'https://cdn.example/n/index.m3u8';
    late.outcomes[high] = file(high);
    late.outcomes[low] = file(low, { video: 'avc1' });
    late.outcomes[media] = hls([high, low]);
    await late.seen(high);
    await late.seen(low);
    expect(await late.urls()).toEqual([high]);
    await late.manifest(media);
    await late.manager.idle();
    expect(await late.urls()).toEqual([media]);
    expect((await late.stored())?.trackFiles).toBeUndefined();
    // Kept with the stream: known after a restart too.
    const restarted = setup(late.area);
    await restarted.seen(high, { timestamp: 9_000 });
    expect(restarted.checks()).toEqual([]);
  });

  it('keeps a file a media element plays, also when a stream names it', async () => {
    const t = setup();
    const url = 'https://cdn.example/v/main.mp4';
    const media = 'https://cdn.example/v/index.m3u8';
    t.outcomes[url] = file(url);
    t.outcomes[media] = hls([url]);
    await t.seen(url);
    await t.seen(url, { match: { protocol: 'progressive', evidence: 'content-type' } });
    await t.manifest(media);
    await t.manager.idle();
    expect((await t.urls()).sort()).toEqual([media, url].sort());
  });

  it('leaves the segments of a live stream alone', async () => {
    const t = setup();
    const live = 'https://cdn.example/live/index.m3u8';
    t.outcomes[live] = hls(['https://cdn.example/live/chunk-100.mp4'], 'media', [], true);
    await t.manifest(live);
    await t.manager.idle();
    await t.seen('https://cdn.example/live/chunk-117.mp4');
    expect(t.checks()).toEqual([]);
  });

  it('drops a check of the page before, and keeps what the next page of a single-page site asks for too', async () => {
    const t = setup();
    const [old, shared] = ['https://cdn.example/v/old', 'https://cdn.example/w/shared'];
    const answers: ((outcome: InspectionOutcome) => void)[] = [];
    for (const url of [old, shared]) t.outcomes[url] = new Promise((resolve) => answers.push(resolve));
    const checks = [t.seen(old), t.seen(shared)];
    await vi.waitFor(() => {
      expect(t.checks()).toHaveLength(2);
    });
    await t.manager.changePage(1, { kind: 'push', url: 'https://site.example/watch/2', from: PAGE, at: 2_000 });
    const again = t.seen(shared, { timestamp: 2_100 });
    answers[0]?.(file(old));
    answers[1]?.(file(shared));
    await Promise.all([...checks, again]);
    await t.manager.idle();
    expect(await t.urls()).toEqual([shared]);
  });

  it('knows the files of a variant that was not read when media and playlists are on different hosts', async () => {
    const t = setup();
    const master = 'https://api.example/a/master.m3u8';
    t.outcomes[master] = hls(['https://cdn.example/a/low.mp4'], 'master', ['https://api.example/a/low.m3u8', 'https://api.example/a/high.m3u8']);
    const [high, elsewhere] = ['https://cdn.example/a/high.mp4', 'https://cdn.example/b/c/clip.mp4'];
    t.outcomes[high] = file(high);
    t.outcomes[elsewhere] = file(elsewhere);
    await t.manifest(master);
    await t.manager.idle();
    await t.seen(high);
    await t.seen(elsewhere);
    expect(await t.urls()).toEqual([master, elsewhere]);
  });

  it('does not bring a stream back as its file once it left the list: removed, cleared, or on the next page of the site', async () => {
    const media = 'https://cdn.example/v/index.m3u8';
    const main = 'https://cdn.example/v/main.mp4';
    const leave: ((t: ReturnType<typeof setup>) => Promise<unknown>)[] = [
      async (t) => t.manager.removeStream(1, (await t.manager.getStreams(1))[0]?.id ?? ''),
      (t) => t.manager.clearTab(1),
      (t) => t.manager.changePage(1, { kind: 'push', url: 'https://site.example/other', from: PAGE, at: 2_000 }),
    ];
    for (const action of leave) {
      const t = setup();
      t.outcomes[media] = hls([main]);
      t.outcomes[main] = file(main);
      await t.manifest(media);
      await t.manager.idle();
      expect(await t.urls()).toEqual([media]);
      await action(t);
      await t.seen(main, { timestamp: 3_000 });
      expect(await t.urls()).toEqual([]);
      // A new document knows nothing of it.
      await t.manager.resetTab(1, PAGE, 4_000);
      await t.seen(main, { timestamp: 4_001 });
      expect(await t.urls()).toEqual([main]);
    }
  });

  it('does not fetch the waiting files of a page that was left', async () => {
    const t = setup();
    const answers: ((outcome: InspectionOutcome) => void)[] = [];
    const old = [...'abcdefgh'].map((letter) => `https://cdn.example/${letter}`);
    for (const url of old) t.outcomes[url] = new Promise((resolve) => answers.push(resolve));
    const checks = old.map((url) => t.seen(url));
    await vi.waitFor(() => {
      expect(t.checks()).toHaveLength(2);
    });
    await t.manager.resetTab(1, PAGE, 5_000);
    for (const answer of answers) answer(SEGMENT);
    await Promise.all(checks);
    expect(t.checks()).toHaveLength(2);
  });

  it('takes the newest signature of any link to a file', async () => {
    const t = setup();
    const [a, b] = ['https://a.example/s1/clip', 'https://b.example/s2/clip'];
    t.outcomes[a] = file(a, BOTH, 'same');
    t.outcomes[`${b}?token=1`] = file(b, BOTH, 'same');
    await t.seen(a);
    await t.seen(`${b}?token=1`);
    await t.seen(`${b}?token=2`, { timestamp: 1_100 });
    expect(await t.manager.getStreams(1)).toMatchObject([{ url: `${b}?token=2`, lastSeen: 1_100 }]);

    const [p, q] = ['https://a.example/s1/pic', 'https://b.example/s2/pic'];
    t.outcomes[p] = file(p, { video: 'avc1' }, 'pic');
    t.outcomes[`${q}?token=1`] = file(q, { video: 'avc1' }, 'pic');
    await t.seen(p);
    await t.seen(`${q}?token=1`);
    await t.seen(`${q}?token=2`);
    await t.manager.idle();
    expect((await t.stored())?.trackFiles).toMatchObject([{ key: p, url: `${q}?token=2` }]);
  });
});
