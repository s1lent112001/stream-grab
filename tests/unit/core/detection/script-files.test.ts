import { describe, expect, it, vi } from 'vitest';
import { DetectionManager, type DetectionCandidate, type UnansweredRequest } from '@/core/detection/detection-manager';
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
  const unanswered: UnansweredRequest[] = [];
  const manager = new DetectionManager({
    store: new SessionDetectionStore(area),
    inspect,
    resolvePageInfo: () => Promise.resolve({}),
    unansweredRequests: () => unanswered,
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
  return { manager, outcomes, inspect, seen, manifest, urls, checks, badge, stored, area, unanswered, at: (time: number) => (clock = time) };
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

  it('lists a picture file and its sound file as one video, also across a worker restart', async () => {
    const t = setup();
    const [picture, sound] = ['https://cdn.example/a/picture', 'https://cdn.example/a/sound'];
    t.outcomes[picture] = file(picture, { video: 'hvc1' });
    t.outcomes[sound] = file(sound, { audio: 'mp4a' });
    await Promise.all([t.seen(picture), t.seen(sound)]);
    await t.manager.idle();
    expect(t.badge.every((count) => count <= 1)).toBe(true);
    expect((await t.stored())?.trackFiles).toBeUndefined();
    expect((await t.stored())?.streams).toMatchObject([
      {
        url: picture,
        childKeys: [sound],
        media: { durationSec: 30, variants: [{ height: 1280, videoCodec: 'hvc1', audioCodec: 'mp4a' }] },
        files: [
          { url: picture, info: { tracks: { video: 'hvc1' }, durationSec: 30, print: `print of ${picture}` }, requestContext: { referer: PAGE } },
          { url: sound, info: { tracks: { audio: 'mp4a' } } },
        ],
      },
    ]);
    expect((await t.manager.getStreams(1))[0]?.media?.variants[0]?.silent).toBeUndefined();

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

    // The same for a file that is not listed: a sound without its picture.
    const [p1, p2] = ['https://a.example/s1/pic', 'https://b.example/s2/pic'];
    t.outcomes[p1] = file(p1, { audio: 'mp4a' }, 'pic');
    t.outcomes[p2] = file(p2, { audio: 'mp4a' }, 'pic');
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

  it('does not list the files of a live master, also of a variant it did not read', async () => {
    const t = setup();
    const master = 'https://cdn.example/live/master.m3u8';
    const children = ['https://cdn.example/live/low/index.m3u8', 'https://cdn.example/live/high/index.m3u8'];
    const [early, later] = ['https://cdn.example/live/high/part.mp4', 'https://cdn.example/live/high/seg3.mp4'];
    for (const url of [early, later]) t.outcomes[url] = file(url);
    await t.seen(early);
    expect(await t.urls()).toEqual([early]); // the manifest is not read yet
    t.outcomes[master] = hls(['https://cdn.example/live/low/seg0.mp4'], 'master', children, true);
    await t.manifest(master);
    await t.seen(later);
    await t.manager.idle();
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
    late.outcomes[low] = file(low, { audio: 'mp4a' });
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

  it('says that files are being checked, also those a page before asked for', async () => {
    const t = setup();
    const url = 'https://cdn.example/v/next';
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    t.outcomes[url] = new Promise((resolve) => (answer = resolve));
    expect(await t.manager.isCheckingFiles(1)).toBe(false);
    const check = t.seen(url);
    await vi.waitFor(() => {
      expect(t.checks()).toEqual([url]);
    });
    await t.manager.changePage(1, { kind: 'push', url: 'https://site.example/watch/2', from: PAGE, at: 2_000 });
    expect(await t.manager.isCheckingFiles(1)).toBe(true);
    let known = false;
    const checked = t.manager.filesChecked(1).then(() => (known = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(known).toBe(false);
    answer(file(url));
    await Promise.all([check, checked]);
    expect(await t.manager.isCheckingFiles(1)).toBe(false);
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
    t.outcomes[p] = file(p, { audio: 'mp4a' }, 'pic');
    t.outcomes[`${q}?token=1`] = file(q, { audio: 'mp4a' }, 'pic');
    await t.seen(p);
    await t.seen(`${q}?token=1`);
    await t.seen(`${q}?token=2`);
    await t.manager.idle();
    expect((await t.stored())?.trackFiles).toMatchObject([{ key: p, url: `${q}?token=2` }]);
  });
});

const linkId = (id: string, tag = 'x'): string => `efg=${btoa(JSON.stringify({ tag, video_id: null, app_media_id: 936619743392459, xpv_asset_id: `asset${id}` })).replace(/=+$/, '')}`;

describe('videos made of several files loaded by script (1.6.0)', () => {
  /** The file as the page asks for it: its tracks, length and the moment of the request. */
  const page = () => {
    const t = setup();
    const add = (path: string, tracks: FileTracks, at: number, info: Partial<ProgressiveInfo> = {}): Promise<void> => {
      const url = `https://cdn.example/${path}`;
      const outcome = file(url, tracks);
      if (outcome.kind === 'progressive') Object.assign(outcome.info, info);
      t.outcomes[url] = outcome;
      return t.seen(url, { timestamp: at + 50, requestedAt: at });
    };
    const rows = async () => {
      await t.manager.idle();
      return (await t.manager.getStreams(1)).map((stream) => ({
        id: stream.id,
        files: (stream.files ?? []).map((entry) => new URL(entry.url).pathname.slice(1)),
        silent: stream.media?.variants.map((variant) => variant.silent === true),
        heights: stream.media?.variants.map((variant) => variant.height),
      }));
    };
    return { ...t, add, rows };
  };
  const PICTURE: FileTracks = { video: 'avc1' };
  const SOUND: FileTracks = { audio: 'mp4a' };

  it('puts the qualities and the sound of one id together, whatever the moment and the order', async () => {
    const t = page();
    // Four files of two videos of one length, all asked for at once.
    await Promise.all([
      t.add(`a/low?${linkId('1', 'low')}`, PICTURE, 1_000, { height: 640, bytes: 500 }),
      t.add(`b/pic?${linkId('2')}`, PICTURE, 1_000),
      t.add(`b/snd?${linkId('2', 'audio')}`, SOUND, 1_000, { durationSec: 30.11 }),
      t.add(`a/snd?${linkId('1', 'audio')}`, SOUND, 1_000, { durationSec: 30.11 }),
    ]);
    const before = await t.rows();
    expect(before.map((row) => [...row.files].sort()).sort()).toEqual([['a/low', 'a/snd'], ['b/pic', 'b/snd']]);
    const first = before.find((row) => row.files.includes('a/low'));
    await t.add(`a/high?${linkId('1', 'high')}`, PICTURE, 60_000);
    const after = await t.rows();
    expect(after.find((row) => row.files.includes('a/high'))).toMatchObject({ id: first?.id, heights: [1280, 640], silent: [false, false] });
    expect(after).toHaveLength(2);
  });

  it('goes by the next id in a link when the first names no video', async () => {
    const t = page();
    for (const [id, durationSec] of [['1', 30], ['2', 90]] as const) {
      await t.add(`${id}/pic?${linkId(id)}`, PICTURE, 1_000, { durationSec });
      await t.add(`${id}/snd?${linkId(id, 'audio')}`, SOUND, 1_000, { durationSec: durationSec + 0.13 });
    }
    expect((await t.rows()).map((row) => row.files)).toEqual([['1/pic', '1/snd'], ['2/pic', '2/snd']]);
  });

  it('takes no id that files of different lengths share for the id of a video', async () => {
    const t = page();
    await t.add('one?media_id=12345', BOTH, 1_000, { durationSec: 20 });
    await t.add('two?media_id=12345', BOTH, 2_000, { durationSec: 90 });
    expect((await t.rows()).map((row) => row.files)).toEqual([['one'], ['two']]);
  });

  it('pairs files without an id by moment and length, and says when the sound is missing rather than guess', async () => {
    const t = page();
    await t.add('p1', PICTURE, 1_000);
    await t.add('s1', SOUND, 1_002, { durationSec: 30.04 });
    await t.add('p2', PICTURE, 5_000);
    await t.add('s2', SOUND, 5_001);
    expect((await t.rows()).map((row) => [row.files, row.silent])).toEqual([[['p1', 's1'], [false]], [['p2', 's2'], [false]]]);

    // Two videos of one length in the same instant: which sound belongs to which cannot be told.
    const unsure = page();
    for (const [path, tracks] of [['p1', PICTURE], ['s1', SOUND], ['p2', PICTURE], ['s2', SOUND]] as const) await unsure.add(path, tracks, 1_000);
    expect((await unsure.rows()).map((row) => [row.files, row.silent])).toEqual([[['p1'], [true]], [['p2'], [true]]]);

    // Another length, another moment, another frame: no pair.
    const apart = page();
    await apart.add('p1', PICTURE, 1_000);
    await apart.add('s1', SOUND, 1_002, { durationSec: 30.4 });
    await apart.add('s2', SOUND, 1_800);
    expect((await apart.rows()).map((row) => [row.files, row.silent])).toEqual([[['p1'], [true]]]);
  });

  it('takes the closest sound when two videos of one length are asked for one after the other', async () => {
    const t = page();
    await t.add('p1', PICTURE, 1_000);
    await t.add('p2', PICTURE, 1_200);
    await t.add('s2', SOUND, 1_201);
    await t.add('s1', SOUND, 1_001);
    expect((await t.rows()).map((row) => row.files)).toEqual([['p1', 's1'], ['p2', 's2']]);
  });

  it('never lists a picture file while its sound is being checked, nor a short silent effect', async () => {
    const t = page();
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    const sound = 'https://cdn.example/x/sound';
    t.outcomes[sound] = new Promise((resolve) => (answer = resolve));
    const checking = t.seen(sound, { requestedAt: 1_001 });
    await t.add('y/picture', PICTURE, 1_000);
    expect(await t.urls()).toEqual([]);
    answer(file(sound, SOUND));
    await checking;
    expect(await t.rows()).toMatchObject([{ files: ['y/picture', 'x/sound'], silent: [false] }]);
    await t.add('effect', PICTURE, 9_000, { durationSec: 3 });
    expect(await t.rows()).toHaveLength(1);
  });

  /** The file's check ends when told to. */
  const slow = (t: ReturnType<typeof page>, path: string) => {
    const url = `https://cdn.example/${path}`;
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    t.outcomes[url] = new Promise((resolve) => (answer = resolve));
    return { url, answer: (outcome: InspectionOutcome) => { answer(outcome); } };
  };

  it('lists no pair while a file of the same moment is being checked, nor when that one could not be fetched', async () => {
    const t = page();
    const real = slow(t, 'x/s1');
    const checking = t.seen(real.url, { requestedAt: 1_001 });
    await t.add('y/p1', PICTURE, 1_000);
    await t.add('z/s2', SOUND, 1_100);
    expect(await t.urls()).toEqual([]);
    real.answer(file(real.url, SOUND));
    await checking;
    expect((await t.rows()).map((row) => row.files)).toEqual([['y/p1', 'x/s1']]);

    const failing = page();
    const gone = slow(failing, 'x/s1');
    const failed = failing.seen(gone.url, { requestedAt: 1_001 });
    await failing.add('y/p1', PICTURE, 1_000);
    await failing.add('z/s2', SOUND, 1_100);
    gone.answer(FAILED);
    await failed;
    expect((await failing.rows()).map((row) => [row.files, row.silent])).toEqual([[['y/p1'], [true]]]);
    // Asked for again later and fetched: it belongs to the moment of its first request.
    failing.outcomes[gone.url] = file(gone.url, SOUND);
    failing.at(20_000);
    await failing.seen(gone.url, { timestamp: 20_000, requestedAt: 20_000 });
    expect((await failing.rows()).map((row) => row.files)).toEqual([['y/p1', 'x/s1']]);
  });

  it('does not say that the sound is missing while a file of that moment or folder is being checked (1.6.1)', async () => {
    const t = page();
    const pending = async () => (await t.manager.getStreams(1)).map((stream) => [stream.media?.variants[0]?.silent === true, stream.soundPending === true]);
    await t.add('o8R5PmAeRI/p1', PICTURE, 1_000);
    await t.add('b/p2', PICTURE, 50_000, { durationSec: 90 });
    expect(await pending()).toEqual([[true, false], [true, false]]);
    // Asked for long after its picture: only the folder says that it may be its sound.
    const late = slow(t, 'o8R5PmAeRI/s1');
    const checking = t.seen(late.url, { timestamp: 60_000, requestedAt: 60_000 });
    await vi.waitFor(async () => {
      expect(await pending()).toEqual([[true, true], [true, false]]);
    });
    late.answer(file(late.url, SOUND));
    await checking;
    expect(await pending()).toEqual([[false, false], [true, false]]);
    // Not found after all: now the row says so.
    const failing = slow(t, 'c/s2');
    const failed = t.seen(failing.url, { timestamp: 60_000, requestedAt: 50_100 });
    await vi.waitFor(async () => {
      expect((await pending())[1]).toEqual([true, true]);
    });
    failing.answer(FAILED);
    await failed;
    expect((await pending())[1]).toEqual([true, false]);
  });

  it('takes a picture whose sound is being checked for the best quality, also beside a whole file, and lets a download wait (1.6.2)', async () => {
    const t = page();
    await t.add(`a/whole?${linkId('1')}`, BOTH, 1_000, { width: 360, height: 640 });
    await t.add(`b/large?${linkId('1')}`, PICTURE, 60_000, { width: 1080, height: 1920 });
    expect(await t.rows()).toMatchObject([{ heights: [640, 1920], silent: [false, true] }]);
    const sound = slow(t, `c/snd?${linkId('1')}`);
    const checking = t.seen(sound.url, { timestamp: 60_050, requestedAt: 60_001 });
    const row = async () => (await t.manager.getStreams(1))[0];
    await vi.waitFor(async () => { expect((await row())?.soundPending).toBe(true); });
    expect((await row())?.media?.variants.map(({ height }) => height)).toEqual([1920, 640]);
    const checked = t.manager.soundChecked(1, (await row())?.id ?? '');
    sound.answer(file(sound.url, SOUND));
    expect(await checked).toBe((await row())?.id);
    await checking;
    expect(await t.rows()).toMatchObject([{ heights: [1920, 640], silent: [false, false] }]);
  });

  it('checks the sound whose request the page cut off before its answer, once (1.6.1)', async () => {
    const t = page();
    const sound = 'https://cdn.example/tos/b/sound';
    t.outcomes[sound] = file(sound, SOUND);
    const cut = (url: string, at: number, frameId = 0) => t.unanswered.push({ url, at, frameId, requestContext: { referer: PAGE } });
    cut(`${sound}?bytestart=0&byteend=900`, 1_001);
    cut('https://cdn.example/tos/b/later', 1_100); // another moment
    cut('https://cdn.example/report', 1_000); // no path like the picture's
    cut('https://api.example/tos/b/list', 1_000);
    cut('https://cdn.example/tos/b/other', 1_000, 3);
    await t.add('tos/a/picture', PICTURE, 1_000);
    expect(await t.rows()).toMatchObject([{ files: ['tos/a/picture', 'tos/b/sound'], silent: [false] }]);
    expect(t.badge.every((count) => count <= 1)).toBe(true);
    await t.add('other', BOTH, 9_000);
    await t.rows();
    expect(t.checks()).toEqual(['https://cdn.example/tos/a/picture', sound, 'https://cdn.example/other']);

    // Not fetched: the picture is listed without sound, and nothing is asked for again and again.
    const refused = page();
    refused.unanswered.push({ url: sound, at: 1_001, frameId: 0, requestContext: {} });
    await refused.add('tos/a/picture', PICTURE, 1_000);
    await refused.add('other', BOTH, 9_000);
    expect(await refused.rows()).toMatchObject([{ files: ['tos/a/picture'], silent: [true] }, { files: ['other'] }]);
    expect(refused.checks().filter((url) => url === sound)).toHaveLength(1);
  });

  it('checks a cut-off request once even when its file is forgotten again, and few for one picture (1.6.1)', async () => {
    const t = page();
    const cut = (path: string) => t.unanswered.push({ url: `https://cdn.example/tos/${path}`, at: 1_001, frameId: 0, requestContext: {} });
    cut('b/sound');
    const sound = file('https://cdn.example/tos/b/sound', SOUND);
    if (sound.kind === 'progressive') sound.info.durationSec = 45; // of another video
    t.outcomes['https://cdn.example/tos/b/sound'] = sound;
    await t.add('tos/a/picture', PICTURE, 1_000);
    // More loose files than are kept: the oldest go.
    for (let n = 0; n < 70; n++) await t.add(`loose/${n}x/${'abcdefghij'[n % 10]}${n}`, SOUND, 100_000 + n * 1_000, { durationSec: 100 + n });
    await t.rows();
    expect(t.checks().filter((url) => url.endsWith('/tos/b/sound'))).toHaveLength(1);

    // Clips loaded in one instant, the first really without sound: each has its own share of checks.
    const clips = page();
    for (let n = 0; n < 6; n++) clips.unanswered.push({ url: `https://cdn.example/tos/s${n}/sound`, at: 1_001, frameId: 0, requestContext: {} });
    for (let n = 0; n < 6; n++) await clips.add(`tos/p${n}/picture`, PICTURE, 1_000, { durationSec: 30 + n });
    await clips.rows();
    expect(clips.checks().filter((url) => url.endsWith('/sound'))).toHaveLength(6);

    // Requests that are no media: a few are looked at, and the page's own videos are still listed.
    const busy = page();
    for (let n = 0; n < 15; n++) {
      const url = `https://cdn.example/tos/c/${'abcdefghijklmno'[n]}`;
      busy.outcomes[url] = SEGMENT;
      busy.unanswered.push({ url, at: 1_001, frameId: 0, requestContext: {} });
    }
    await busy.add('tos/a/picture', PICTURE, 1_000);
    await busy.rows();
    expect(busy.checks()).toHaveLength(4);
    await busy.add('tos/a/video', BOTH, 9_000);
    expect((await busy.rows()).map((row) => row.files)).toEqual([['tos/a/picture'], ['tos/a/video']]);
  });

  it('keeps each entry with its own picture when a pair is corrected', async () => {
    const t = page();
    await t.add('p1', PICTURE, 1_000);
    await t.add('s2', SOUND, 1_201);
    const [wrong] = await t.rows();
    expect(wrong?.files).toEqual(['p1', 's2']); // the only match so far
    await t.add('p2', PICTURE, 1_200);
    await t.add('s1', SOUND, 1_001);
    const rows = await t.rows();
    expect(rows.map((row) => row.files)).toEqual([['p1', 's1'], ['p2', 's2']]);
    expect(rows[0]?.id).toBe(wrong?.id);
  });

  it('does not give the sound of a removed video to another one', async () => {
    const t = page();
    await t.add('p1', PICTURE, 1_000);
    await t.add('p2', PICTURE, 1_000);
    await t.add('s', SOUND, 1_000);
    const [, second] = await t.rows();
    await t.manager.removeStream(1, second?.id ?? '');
    await t.add('other', BOTH, 9_000);
    expect((await t.rows()).map((row) => [row.files, row.silent])).toEqual([[['p1'], [true]], [['other'], [false]]]);
  });

  it('lists a picture file whose sound was being checked when the worker stopped', async () => {
    const t = page();
    const sound = slow(t, 'x/s1');
    void t.seen(sound.url, { requestedAt: 1_001 });
    await t.add('y/p1', PICTURE, 1_000);
    await vi.waitFor(async () => {
      expect((await t.stored())?.trackFiles).toHaveLength(1);
    });
    const restarted = setup(t.area);
    expect(await restarted.manager.getStreams(1)).toMatchObject([{ files: [{ key: 'https://cdn.example/y/p1' }] }]);
  });

  it('takes the title of a media element that plays any of the files, and finds the video by any of them', async () => {
    const t = page();
    await t.add(`a/low?${linkId('1', 'low')}`, PICTURE, 1_000, { height: 640 });
    await t.add(`a/high?${linkId('1', 'high')}`, PICTURE, 1_000);
    const high = `https://cdn.example/a/high?${linkId('1', 'high')}`;
    await t.seen(high, { match: { protocol: 'progressive', evidence: 'dom' }, title: 'The clip', timestamp: 2_000 });
    const [stream] = await t.manager.getStreams(1);
    expect(stream).toMatchObject({ title: 'The clip', evidence: ['script', 'dom'], url: high });
    const byPrint = await t.manager.findStreams('another id', [1], { key: 'https://cdn.example/signed/anew', print: `print of ${high}` });
    expect(byPrint.map((found) => found.id)).toEqual([stream?.id]);
    expect(await t.manager.findStreams('another id', [1], { key: 'https://cdn.example/none' })).toEqual([]);
  });

  it('never merges two files with sound that only have the same length', async () => {
    const t = page();
    await t.add('one', { video: 'avc1', audio: 'mp4a' }, 1_000);
    await t.add('two', { video: 'hvc1', audio: 'mp4a' }, 1_001);
    expect((await t.rows()).map((row) => row.files)).toEqual([['one'], ['two']]);
  });

  it('keeps a removed video away, also its other qualities, and renews the link of the file asked for', async () => {
    const t = page();
    await t.add(`a/pic?${linkId('1')}`, PICTURE, 1_000);
    await t.add(`a/snd?${linkId('1', 's')}`, SOUND, 1_000);
    await t.add(`b/pic?${linkId('2')}&token=1`, PICTURE, 2_000);
    await t.add(`b/snd?${linkId('2', 's')}&token=1`, SOUND, 2_000);
    await t.seen(`https://cdn.example/b/snd?${linkId('2', 's')}&token=2`, { timestamp: 3_000 });
    const [first, second] = await t.manager.getStreams(1);
    expect(second?.url).toContain('/b/pic?');
    expect(second?.files?.map((entry) => entry.url.slice(-7))).toEqual(['token=1', 'token=2']);
    await t.manager.removeStream(1, first?.id ?? '');
    await t.add(`a/high?${linkId('1', 'high')}`, PICTURE, 4_000);
    await t.seen(`https://cdn.example/a/snd?${linkId('1', 's')}`, { timestamp: 4_100 });
    expect((await t.rows()).map((row) => row.id)).toEqual([second?.id]);
  });
});

describe('a feed that opens a page per video (1.6.0)', () => {
  const PICTURE: FileTracks = { video: 'avc1' };
  const SOUND: FileTracks = { audio: 'mp4a' };
  const next = (n: number) => `https://site.example/v/${n}`;

  /** The first page, opened at 1_000, loads the videos `one`, `two` (picture and sound) and `three`. */
  async function feed() {
    const t = setup();
    const load = async (path: string, durationSec: number, tracks: FileTracks, timestamp: number): Promise<void> => {
      const url = `https://cdn.example/${path}`;
      const outcome = file(url, tracks) as { info: ProgressiveInfo };
      outcome.info.durationSec = durationSec;
      t.outcomes[url] = outcome as InspectionOutcome;
      await t.seen(url, { timestamp, requestedAt: timestamp });
    };
    await t.manager.resetTab(1, PAGE, 1_000);
    await load('a/one', 20, BOTH, 1_100);
    await Promise.all([load('b/pic', 40, PICTURE, 2_000), load('b/snd', 40.03, SOUND, 2_001)]);
    await load('c/three', 60, BOTH, 3_000);
    await t.manager.idle();
    const open = (n: number, at: number) => t.manager.changePage(1, { kind: 'push', url: next(n), at });
    const plays = async (durationSec: number, pageStart: number, extra = {}) => {
      await t.manager.playerStarted(1, { durationSec, width: 720, height: 1280, pageStart, documentStart: 1_000, ...extra });
      await t.manager.idle();
      return (await t.urls()).map((url) => url.slice('https://cdn.example/'.length));
    };
    return { ...t, load, open, plays };
  }

  it('lists the video a page plays, though it was loaded on a page before', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    expect(await t.plays(40.15, 10_000)).toEqual(['b/pic']);
    const [stream] = await t.manager.getStreams(1);
    expect(stream).toMatchObject({ pageUrl: next(2), status: 'ready', files: [{ url: 'https://cdn.example/b/pic' }, { url: 'https://cdn.example/b/snd' }] });
    // The next page plays one the first page loaded; Back shows what each page listed.
    await t.open(3, 20_000);
    expect(await t.plays(60.1, 20_000)).toEqual(['c/three']);
    await t.manager.changePage(1, { kind: 'traverse', url: next(2), at: 30_000 });
    expect(await t.urls()).toEqual(['https://cdn.example/b/pic']);
    await t.manager.changePage(1, { kind: 'traverse', url: PAGE, at: 40_000 });
    expect(await t.urls()).toHaveLength(3);
    expect(t.checks()).toHaveLength(4);
  });

  it('names a video after its post, also on the next page; the name of another post changes nothing', async () => {
    const t = await feed();
    const id = (await t.manager.getStreams(1)).find((stream) => stream.url.endsWith('b/pic'))?.id ?? '';
    const title = async () => (await t.manager.getStream(1, id))?.title;
    await t.manager.nameStream(1, id, 'ann');
    await t.manager.nameStream(1, id, 'bob - Another post');
    expect(await title()).toBe('ann');
    await t.manager.nameStream(1, id, 'ann - A caption');
    expect(await title()).toBe('ann - A caption');
    await t.open(2, 10_000);
    await t.plays(40.15, 10_000);
    expect(await t.manager.getStreams(1)).toMatchObject([{ title: 'ann - A caption', titleFrom: 'post', pageUrl: next(2) }]);
  });

  it('gives a guessed name up for a sure one, or one that adds to it (1.6.1)', async () => {
    const t = await feed();
    const id = (await t.manager.getStreams(1)).find((stream) => stream.url.endsWith('b/pic'))?.id ?? '';
    const named = async (title: string, guess?: boolean) => {
      await t.manager.nameStream(1, id, title, guess);
      const stream = await t.manager.getStream(1, id);
      return [stream?.title, stream?.titleFrom];
    };
    expect(await named('A caption', true)).toEqual(['A caption', 'guess']);
    expect(await named('Another text', true)).toEqual(['A caption', 'guess']);
    expect(await named('ann - A caption', true)).toEqual(['ann - A caption', 'guess']);
    expect(await named('ann - A caption - more', true)).toEqual(['ann - A caption - more', 'guess']);
    expect(await named('bob')).toEqual(['bob', 'post']);
    expect(await named('bob - A guess', true)).toEqual(['bob', 'post']);
    expect(await named('bob - A caption')).toEqual(['bob - A caption', 'post']);
  });

  describe('a guessed name (1.6.1)', () => {
    /** A page of www.site.example with this title, and one video. */
    const page = async (title: string) => {
      const now = { url: 'https://www.site.example/1', title };
      const manager = new DetectionManager({
        store: new SessionDetectionStore(new FakeStorageArea('session')),
        inspect: (url) => Promise.resolve(file(url)),
        resolvePageInfo: () => Promise.resolve({ title: now.title, pageTitle: now.title, pageUrl: now.url }),
        flushDelayMs: 0,
      });
      await manager.resetTab(1, now.url, 0);
      await manager.handleCandidate({ tabId: 1, frameId: 0, url: 'https://cdn.example/clip', match: { protocol: 'progressive', evidence: 'script' }, progressive: { container: 'mp4' }, requestContext: {}, timestamp: 1 });
      await manager.idle();
      const row = async () => (await manager.getStreams(1))[0];
      const id = (await row())?.id ?? '';
      const length = (await row())?.media?.durationSec ?? 0;
      const goTo = async (next: string, plays = true) => {
        Object.assign(now, { url: 'https://www.site.example/2', title: next });
        await manager.changePage(1, { kind: 'push', url: now.url, at: 5_000 });
        if (plays) await manager.playerStarted(1, { durationSec: length, pageStart: 5_000, documentStart: 0 });
        await manager.idle();
      };
      return { manager, id, row, goTo };
    };

    it('takes the place of a title that names the site, not of one that says more', async () => {
      const site = await page('(3) Site');
      await site.manager.nameStream(1, site.id, 'ann - A caption', true);
      expect(await site.row()).toMatchObject({ title: 'ann - A caption', titleFrom: 'guess' });
      const titled = await page('A cat at home');
      await titled.manager.nameStream(1, titled.id, 'ann - A caption', true);
      expect((await titled.row())?.title).toBe('A cat at home');
      expect(await titled.row()).not.toHaveProperty('titleFrom');
    });

    it('goes along to the next page of a feed, but not over a title of that page', async () => {
      for (const [title, expected] of [['Site', 'ann - A caption'], ['A cat at home', 'A cat at home']] as const) {
        const feed = await page('Site');
        await feed.manager.nameStream(1, feed.id, 'ann - A caption', true);
        await feed.goTo(title);
        expect(await feed.row()).toMatchObject({ title: expected, pageUrl: 'https://www.site.example/2' });
        expect((await feed.row())?.titleFrom).toBe(title === 'Site' ? 'guess' : undefined);
      }
    });

    it('is not replaced by the title of a page that plays another video', async () => {
      const feed = await page('Site');
      await feed.manager.nameStream(1, feed.id, 'bob - A dog', true);
      // Asked for again as the page moves on: its row goes along.
      await feed.manager.handleCandidate({ tabId: 1, frameId: 0, url: 'https://cdn.example/clip', match: { protocol: 'progressive', evidence: 'script' }, progressive: { container: 'mp4' }, requestContext: {}, timestamp: 5_010 });
      await feed.goTo('The cat of ann', false);
      expect(await feed.row()).toMatchObject({ title: 'bob - A dog', titleFrom: 'guess', pageUrl: 'https://www.site.example/2' });
    });
  });

  it('leaves the title a video element gives its video', async () => {
    const t = setup();
    const url = 'https://cdn.example/clip.mp4';
    t.outcomes[url] = file(url);
    await t.seen(url, { match: { protocol: 'progressive', evidence: 'dom' }, title: 'The clip' });
    await t.manager.idle();
    const [stream] = await t.manager.getStreams(1);
    await t.manager.nameStream(1, stream?.id ?? '', 'ann - A caption');
    expect((await t.manager.getStreams(1))[0]?.title).toBe('The clip');
  });

  it('names a file of a video element that has only its page\'s title', async () => {
    const manager = new DetectionManager({
      store: new SessionDetectionStore(new FakeStorageArea('session')),
      inspect: (url) => Promise.resolve(file(url)),
      resolvePageInfo: () => Promise.resolve({ title: 'The feed', pageTitle: 'The feed' }),
      flushDelayMs: 0,
    });
    await manager.handleCandidate({ tabId: 1, frameId: 0, url: 'https://cdn.example/clip.mp4', match: { protocol: 'progressive', evidence: 'dom' }, progressive: { container: 'mp4' }, requestContext: {}, timestamp: 1 });
    await manager.idle();
    const [stream] = await manager.getStreams(1);
    expect(stream?.title).toBe('The feed');
    await manager.nameStream(1, stream?.id ?? '', 'ann - A caption');
    expect((await manager.getStreams(1))[0]?.title).toBe('ann - A caption');
  });

  it('brings nothing when the page lists what plays, for another length or size, or a report of a page left', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    expect(await t.plays(45, 10_000)).toEqual([]);
    expect(await t.plays(40, 10_000, { width: 640, height: 360 })).toEqual([]);
    expect(await t.plays(40, 9_000)).toEqual([]);
    await t.load('d/own', 60, BOTH, 11_000);
    expect(await t.plays(60.1, 10_000)).toEqual(['d/own']);
  });

  it('brings no video of another document or site, and none the user removed here', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    expect(await t.plays(40, 10_000, { documentStart: 9_000 })).toEqual([]);
    expect(await t.plays(40, 10_000)).toEqual(['b/pic']);
    await t.manager.removeStream(1, (await t.manager.getStreams(1))[0]?.id ?? '');
    expect(await t.plays(40, 10_000)).toEqual([]);
    await t.manager.resetTab(1, 'https://other.example/', 20_000);
    await t.manager.changePage(1, { kind: 'push', url: 'https://other.example/2', at: 21_000 });
    expect(await t.plays(40, 21_000)).toEqual([]);
  });

  it('knows a video by one file: its picture asked for again keeps the sound of the page before', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    await t.seen('https://cdn.example/b/pic', { timestamp: 11_000 });
    await t.manager.idle();
    expect(await t.manager.getStreams(1)).toMatchObject([{ url: 'https://cdn.example/b/pic', lastSeen: 11_000, files: [{}, { url: 'https://cdn.example/b/snd' }] }]);
    expect(t.checks()).toHaveLength(4);
    // A new document loads everything again.
    await t.manager.resetTab(1, PAGE, 20_000);
    await t.seen('https://cdn.example/b/pic', { timestamp: 21_000 });
    await t.manager.idle();
    expect(t.checks()).toHaveLength(5);
    expect((await t.manager.getStreams(1)).map((stream) => stream.files?.length)).toEqual([1]);
  });

  it('waits for what the page is still checking, and brings nothing when a listed one may be what plays', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    // The page's own video, as long as one of the page before.
    const own = 'https://cdn.example/e/own';
    let answer: (outcome: InspectionOutcome) => void = () => undefined;
    t.outcomes[own] = new Promise((resolve) => (answer = resolve));
    const checking = t.seen(own, { timestamp: 10_100 });
    await vi.waitFor(() => {
      expect(t.checks()).toContain(own);
    });
    const playing = t.plays(60, 10_000);
    const outcome = file(own) as { info: ProgressiveInfo };
    outcome.info.durationSec = 60;
    answer(outcome as InspectionOutcome);
    await checking;
    expect(await playing).toEqual(['e/own']);

    // A stream whose length is not known.
    await t.open(3, 20_000);
    const media = 'https://cdn.example/f/index.m3u8';
    t.outcomes[media] = hls([]);
    await t.seen(media, { match: { protocol: 'hls', evidence: 'extension' }, timestamp: 20_100 });
    await t.manager.idle();
    expect(await t.plays(40, 20_000)).toEqual(['f/index.m3u8']);
  });

  it('lists what was still being checked when its page was left', async () => {
    const t = await feed();
    const answers: Record<string, (outcome: InspectionOutcome) => void> = {};
    const load = (path: string, tracks: FileTracks): (() => void) => {
      const url = `https://cdn.example/${path}`;
      t.outcomes[url] = new Promise((resolve) => (answers[url] = resolve));
      void t.seen(url, { timestamp: 4_000, requestedAt: 4_000 });
      const outcome = file(url, tracks) as { info: ProgressiveInfo };
      outcome.info.durationSec = 90;
      return () => answers[url]?.(outcome as InspectionOutcome);
    };
    const done = [load('g/pic', PICTURE), load('h/snd', SOUND)];
    await vi.waitFor(() => {
      expect(t.checks()).toHaveLength(6);
    });
    await t.open(2, 10_000);
    const playing = t.plays(90.1, 10_000);
    for (const finish of done) finish();
    expect(await playing).toEqual(['g/pic']);
    expect(await t.manager.getStreams(1)).toMatchObject([{ pageUrl: next(2), files: [{}, { url: 'https://cdn.example/h/snd' }], media: { durationSec: 90 } }]);
    expect((await t.manager.getStreams(1))[0]?.media?.variants[0]?.silent).toBeUndefined();
  });

  it('keeps the sound of a page before after a worker restart, and takes the title of the page that plays', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    const restarted = setup(t.area);
    await restarted.seen('https://cdn.example/b/pic', { timestamp: 11_000 });
    await restarted.manager.idle();
    expect((await restarted.manager.getStreams(1)).map((stream) => stream.files?.length)).toEqual([2]);
    expect(restarted.checks()).toEqual([]);

    let title = 'One';
    const manager = new DetectionManager({
      store: new SessionDetectionStore(new FakeStorageArea('session')),
      inspect: (url) => Promise.resolve(file(url)),
      resolvePageInfo: () => Promise.resolve({ title, pageTitle: title }),
      flushDelayMs: 0,
    });
    await manager.resetTab(1, PAGE, 1_000);
    const url = 'https://cdn.example/v';
    await manager.handleCandidate({ tabId: 1, frameId: 0, url, match: { protocol: 'progressive', evidence: 'script' }, progressive: { container: 'mp4' }, requestContext: {}, timestamp: 1_100 });
    await manager.idle();
    title = 'Two';
    await manager.changePage(1, { kind: 'push', url: next(2), at: 10_000 });
    await manager.playerStarted(1, { durationSec: 30, pageStart: 10_000, documentStart: 1_000 });
    await manager.idle();
    expect(await manager.getStreams(1)).toMatchObject([{ url, title: 'Two', pageTitle: 'Two' }]);
  });

  it('checks a picture again whose sound no page loaded: this page may ask for both at once', async () => {
    const t = await feed();
    await t.load('p/pic', 50, PICTURE, 5_000);
    await t.manager.idle();
    await t.open(2, 10_000);
    await Promise.all([t.load('p/pic', 50, PICTURE, 11_000), t.load('p/snd', 50, SOUND, 11_001)]);
    expect(await t.plays(50.1, 10_000)).toEqual(['p/pic']);
    const [stream] = await t.manager.getStreams(1);
    expect(stream?.files).toHaveLength(2);
    expect(stream?.media?.variants[0]?.silent).toBeUndefined();
  });

  it('joins the sound this page loaded to the picture of a page before, by the id in their links', async () => {
    const t = await feed();
    await t.load('q/pic?video_id=77001', 50, PICTURE, 5_000);
    await t.manager.idle();
    await t.open(2, 10_000);
    await t.load('q/snd?video_id=77001', 50, SOUND, 11_000);
    await t.plays(50.1, 10_000);
    expect((await t.manager.getStreams(1)).map((stream) => [stream.files?.length, stream.media?.variants[0]?.silent])).toEqual([[2, undefined]]);
  });

  it('compares the picture size of a single file too', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    expect(await t.plays(60, 10_000, { width: 640, height: 360 })).toEqual([]);
    expect(await t.plays(60, 10_000)).toEqual(['c/three']);
  });

  it('brings a video whole after it was removed on another page', async () => {
    const t = await feed();
    await t.open(2, 10_000);
    await t.plays(40, 10_000);
    await t.manager.removeStream(1, (await t.manager.getStreams(1))[0]?.id ?? '');
    await t.open(3, 20_000);
    await t.manager.changePage(1, { kind: 'traverse', url: next(2), at: 30_000 });
    expect(await t.plays(40, 30_000)).toEqual(['b/pic']);
    expect((await t.manager.getStreams(1))[0]?.files).toHaveLength(2);
  });

  it('brings nothing another document loaded before the page came back from the back/forward cache', async () => {
    const t = await feed();
    await t.manager.resetTab(1, 'https://site.example/other', 10_000);
    await t.load('x/clip', 70, BOTH, 11_000);
    await t.manager.idle();
    await t.manager.changePage(1, { kind: 'restored', url: PAGE, at: 20_000 });
    await t.open(2, 30_000);
    expect(await t.plays(70, 30_000)).toEqual([]);
  });
});
