import { describe, expect, it, vi } from 'vitest';
import { DetectionManager, streamIdFor, type DetectionCandidate } from '@/core/detection/detection-manager';
import { SessionDetectionStore } from '@/core/detection/detection-store';
import { isFile, isVideoOf, samePrint } from '@/core/detection/video-files';
import type { InspectionKind, InspectionOutcome } from '@/core/detection/stream-inspector';
import type { ProgressiveInfo } from '@/core/models/detected-stream';
import { dedupeKey } from '@/shared/utils/url';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

/** One file of a media element under two links is one row (1.6.2). */

const PAGE = 'https://talks.example/watch/7';
/** An ad as measured: the link redirects to one with a time and a signature in its path, new on every request. */
const AD = 'https://redirector.gvt1.com/videoplayback/id/6bf0a1/itag/22/source/dclk_video_ads/acao/yes/file/file.mp4';
const signed = (n: number) => `https://r${n}---sn-abc.gvt1.com/videoplayback/id/6bf0a1/itag/22/source/dclk_video_ads/expire/17666${n}/signature/A${n}F/file/file.mp4`;
const FILM = 'https://media.example/films/7.mp4';
/** The same with a link of the site's own: a real video. */
const PLAY = 'https://site.example/play/7.mp4';
const edge = (n: number) => `https://edge.cdn.example/t${n}/s1g${n}/7.mp4`;

const DOM = { match: { protocol: 'progressive', evidence: 'dom' } } as const;

function setup(area = new FakeStorageArea('session'), onRemoved?: (ids: string[]) => void) {
  const server = new Map<string, () => InspectionOutcome | Promise<InspectionOutcome>>();
  let clock = 1_000;
  const inspect = vi.fn(async (url: string, _context: unknown, _kind: InspectionKind): Promise<InspectionOutcome> => (await server.get(url)?.()) ?? { kind: 'failed', reason: 'HTTP 403' });
  const manager = new DetectionManager({
    store: new SessionDetectionStore(area),
    inspect,
    resolvePageInfo: () => Promise.resolve({ title: 'The talk', pageTitle: 'The talk', pageUrl: PAGE }),
    now: () => clock,
    flushDelayMs: 0,
    ...(onRemoved ? { onRemoved } : {}),
  });
  /** Puts a file of `bytes` under a link; a link that signs anew leads to another address each time. */
  const put = (url: string, bytes: number | undefined, { to = () => url, info = {}, hash = 'h' }: { to?: () => string; info?: Partial<ProgressiveInfo>; hash?: string } = {}) =>
    server.set(url, () => ({
      kind: 'progressive',
      finalUrl: to(),
      info: { container: 'mp4', acceptsRanges: true, durationSec: 26, ...(bytes === undefined ? {} : { bytes, print: `${bytes}-${hash}` }), ...info },
    }));
  const see = (url: string, more: Partial<DetectionCandidate> = {}) =>
    manager.handleCandidate({ tabId: 1, frameId: 0, url, match: { protocol: 'progressive', evidence: 'content-type' }, progressive: { container: 'mp4' }, requestContext: { referer: PAGE }, timestamp: clock, ...more });
  /** The ad and a link of the page's own video, both signed anew on every request. */
  let requests = 0;
  const signs = (link: string, target: (n: number) => string, bytes: number | undefined) => {
    put(link, bytes, { to: () => target(100 + requests++) });
    for (let n = 1; n < 10; n++) put(target(n), bytes);
  };
  signs(AD, signed, 4_000_000);
  signs(PLAY, edge, 90_000_000);
  put(FILM, 700_000_000, { info: { durationSec: 1200 } });
  const rows = () => manager.getStreams(1);
  return { manager, area, server, inspect, put, signs, see, rows, at: (time: number) => (clock = time) };
}
type Tab = ReturnType<typeof setup>;

/** What the player asks for (the network names the address it ended at), and what its element names a moment later. */
const loaded = (tab: Tab, target: string, at: number) => tab.see(target, { timestamp: at });
const named = (tab: Tab, link: string, at: number, more: Partial<DetectionCandidate> = {}) => tab.see(link, { ...DOM, timestamp: at, ...more });

describe('one file under two links (1.6.2)', () => {
  it('lists an ad signed anew on every request once, and hides it', async () => {
    const tab = setup();
    await tab.see(FILM, { timestamp: 1 });
    await loaded(tab, signed(1), 2);
    await named(tab, AD, 3);
    await tab.manager.idle();
    expect((await tab.rows()).map(({ dedupeKey: key, hidden }) => [key, hidden])).toEqual([[FILM, undefined], [signed(1), 'ad-host']]);
  });

  for (const elementFirst of [false, true]) {
    for (const answeredFirst of ['element', 'network'] as const) {
      it(`is one row, the older: the ${elementFirst ? 'element' : 'network'} seen first, the ${answeredFirst}'s link checked first`, async () => {
        const tab = setup();
        // The other check ends only once this one has.
        const [first, second] = answeredFirst === 'element' ? [PLAY, edge(1)] : [edge(1), PLAY];
        let done: () => void = () => undefined;
        const before = new Promise<void>((resolve) => (done = resolve));
        const [one, two] = [tab.server.get(first)!, tab.server.get(second)!];
        tab.server.set(first, () => one());
        tab.server.set(second, async () => {
          await before;
          return two();
        });
        if (elementFirst) {
          await named(tab, PLAY, 1, { title: 'My talk' });
          await loaded(tab, edge(1), 2);
        } else {
          await loaded(tab, edge(1), 1);
          await named(tab, PLAY, 2, { title: 'My talk' });
        }
        await vi.waitFor(async () => expect((await tab.rows()).filter(({ status }) => status === 'ready')).toHaveLength(1));
        done();
        await tab.manager.idle();

        const rows = await tab.rows();
        const [older, other] = elementFirst ? [PLAY, edge(1)] : [edge(1), PLAY];
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: streamIdFor(older), dedupeKey: older, firstSeen: 1, lastSeen: 2, title: 'My talk', titleFrom: 'element' });
        expect(rows[0]?.childKeys).toContain(other);
        // The link that signs anew works for longer than one already signed.
        expect(rows[0]?.url).toBe(PLAY);
        expect(rows[0]?.evidence).toEqual(expect.arrayContaining(['dom', 'content-type']));
      });
    }
  }

  it('keeps two files apart: another size, one size and other bytes, one length, or no size', async () => {
    const tab = setup();
    const other = (name: string) => `https://r1---sn-abc.gvt1.com/edgedl/${name}${name}/film.mp4`;
    tab.put(other('a'), 4_000_001);
    tab.put(other('b'), 4_000_000, { hash: 'x' });
    tab.put(other('c'), undefined);
    tab.put(other('d'), undefined);
    let at = 0;
    for (const url of [signed(1), other('a'), other('b'), other('c'), other('d')]) await loaded(tab, url, (at += 1));
    await named(tab, AD, 9);
    await tab.manager.idle();
    // All 26 s long. Only the ad's two links are one, and the host alone makes no ad.
    expect((await tab.rows()).map(({ dedupeKey: key, hidden }) => [key, hidden])).toEqual([[signed(1), 'ad-host'], ...['a', 'b', 'c', 'd'].map((name) => [other(name), undefined])]);
  });

  it('does not look at files of another tab', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await tab.see(edge(2), { tabId: 2, timestamp: 2 });
    await tab.manager.idle();
    expect(await tab.rows()).toHaveLength(1);
    expect(await tab.manager.getStreams(2)).toHaveLength(1);
  });

  it('follows the file under each new link, and asks for none of the known ones again', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await named(tab, PLAY, 2);
    await loaded(tab, edge(2), 3);
    await loaded(tab, edge(3), 4);
    await tab.manager.idle();
    const checks = tab.inspect.mock.calls.length;
    await loaded(tab, edge(2), 50);
    await named(tab, PLAY, 60);
    await tab.manager.idle();
    expect(tab.inspect).toHaveBeenCalledTimes(checks);
    expect(await tab.rows()).toMatchObject([{ dedupeKey: edge(1), url: PLAY, lastSeen: 60 }]);
  });

  it('takes the newest of two links that lead nowhere else: the older may have expired', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await loaded(tab, edge(2), 2);
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ dedupeKey: edge(1), url: edge(2), childKeys: [edge(2)] }]);
    // Asked for again with a new token: the server has just answered that one. An element naming a link proves nothing.
    const fresh = `${edge(1)}?token=2`;
    await loaded(tab, fresh, 3);
    await named(tab, edge(2), 4);
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ dedupeKey: edge(1), url: fresh, lastSeen: 4 }]);
  });

  it('keeps the title and the subtitles of the element, whenever it names them', async () => {
    const subtitles = [{ id: 'track-0', name: 'English', language: 'en', isDefault: true, url: 'https://site.example/7.vtt' }];
    for (const late of [false, true]) {
      const tab = setup();
      await loaded(tab, edge(1), 1);
      await named(tab, PLAY, 2, late ? {} : { title: 'My talk', subtitles });
      await tab.manager.idle();
      if (late) await named(tab, PLAY, 3, { title: 'My talk', subtitles });
      // Another element that plays it names none.
      await tab.see(edge(1), { ...DOM, subtitles: [] });
      await loaded(tab, edge(2), 5);
      await tab.manager.idle();
      expect(await tab.rows()).toMatchObject([{ title: 'My talk', titleFrom: 'element', media: { subtitleTracks: subtitles, variants: [{ subtitleTrackIds: ['track-0'] }] } }]);
      // Gone from the element that had them.
      await named(tab, PLAY, 6, { subtitles: [] });
      expect((await tab.rows())[0]?.media).not.toHaveProperty('subtitleTracks');
    }
  });

  it('keeps the name of a post, but for that of an element', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await loaded(tab, edge(2), 2);
    await tab.manager.nameStream(1, streamIdFor(edge(2)), 'Jo - A day out');
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ title: 'Jo - A day out', titleFrom: 'post' }]);
    await named(tab, PLAY, 3, { title: 'My talk' });
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ title: 'My talk', titleFrom: 'element' }]);
  });

  it('stays away once removed, under every link it had and every new one', async () => {
    const tab = setup();
    await tab.see(FILM, { timestamp: 1 });
    await loaded(tab, signed(1), 2);
    await named(tab, AD, 3);
    await tab.manager.idle();
    // The popup may still name the row that was folded.
    expect(await tab.manager.removeStream(1, streamIdFor(AD))).toBe(true);
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([FILM]);
    await loaded(tab, signed(1), 4);
    await named(tab, AD, 5);
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([FILM]);
    await loaded(tab, signed(2), 6);
    await tab.manager.idle();
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([FILM]);

    // Another page may list it again.
    await tab.manager.resetTab(1, 'https://talks.example/watch/8');
    await loaded(tab, signed(3), 2_000);
    await tab.manager.idle();
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([signed(3)]);
  });

  it('stays away when it is removed before its other link was checked', async () => {
    const tab = setup();
    let answer: () => void = () => undefined;
    const check = tab.server.get(PLAY)!;
    tab.server.set(PLAY, () => new Promise((resolve) => (answer = () => resolve(check()))));
    await loaded(tab, edge(1), 1);
    await named(tab, PLAY, 2);
    await vi.waitFor(async () => expect((await tab.rows()).map(({ status }) => status)).toEqual(['ready', 'pending']));
    await tab.manager.removeStream(1, streamIdFor(edge(1)));
    answer();
    await tab.manager.idle();
    expect(await tab.rows()).toEqual([]);
  });

  it('goes on after a restart of the worker: folded rows stay so, and one still being checked is folded then', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await named(tab, PLAY, 2, { title: 'My talk' });
    await tab.manager.idle();
    // Never answered: the worker stopped.
    tab.server.set(edge(2), () => new Promise(() => undefined));
    await loaded(tab, edge(2), 3);
    await vi.waitFor(async () => expect((await new SessionDetectionStore(tab.area).load(1))?.streams).toHaveLength(2));

    const again = setup(tab.area);
    await again.rows();
    await again.manager.idle();
    expect(await again.rows()).toMatchObject([{ id: streamIdFor(edge(1)), title: 'My talk', url: expect.stringMatching(/7\.mp4$/) as string }]);
    expect((await again.rows())[0]?.childKeys).toEqual(expect.arrayContaining([PLAY, edge(2)]));
    const checks = again.inspect.mock.calls.length;
    await named(again, PLAY, 9);
    await again.manager.idle();
    expect(again.inspect).toHaveBeenCalledTimes(checks);
  });

  it('is found by the id and the links it had, for a download that has to go on', async () => {
    const tab = setup();
    await loaded(tab, edge(1), 1);
    await named(tab, PLAY, 2);
    await tab.manager.idle();
    const id = streamIdFor(edge(1));
    expect(await tab.manager.getStream(1, streamIdFor(PLAY))).toMatchObject({ id });
    expect(await tab.manager.findStreams(streamIdFor(PLAY), [1], { key: dedupeKey(PLAY) })).toMatchObject([{ id }]);
    // A page loaded anew signs its links anew: the file is still the same.
    const [row] = await tab.rows();
    expect(await tab.manager.findStreams('gone', [1], { key: edge(77), print: row!.progressive!.print })).toMatchObject([{ id }]);
    expect(await tab.manager.findStreams('gone', [1], { key: edge(77) })).toEqual([]);
  });

  it('is one row on a page shown again that has it under another link', async () => {
    const tab = setup();
    const go = (kind: 'push' | 'traverse', url: string, at: number) => {
      tab.at(at);
      return tab.manager.changePage(1, { kind, url, at });
    };
    await go('push', PAGE, 1_000);
    await loaded(tab, edge(1), 1_001);
    await tab.manager.idle();
    await go('push', 'https://talks.example/watch/8', 2_000);
    await loaded(tab, edge(2), 2_001);
    await tab.manager.idle();
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([edge(2)]);
    // Back: its player asks for the file a moment before the page change is heard of.
    await loaded(tab, edge(3), 3_001);
    await tab.manager.idle();
    await go('traverse', PAGE, 3_000);
    expect(await tab.rows()).toMatchObject([{ dedupeKey: edge(1), url: edge(3), childKeys: expect.arrayContaining([edge(2), edge(3)]) as string[] }]);
  });

  it('is one row on a page shown again where one of the two has files loaded by script', async () => {
    const script = { match: { protocol: 'progressive', evidence: 'script' } } as const;
    const tracks = { info: { tracks: { video: 'avc1', audio: 'mp4a' } } };
    for (const [before, after] of [[script, {}], [{}, script]] as const) {
      const tab = setup();
      for (const n of [1, 2]) tab.put(edge(n), 90_000_000, tracks);
      const go = (kind: 'push' | 'traverse', url: string, at: number) => {
        tab.at(at);
        return tab.manager.changePage(1, { kind, url, at });
      };
      await go('push', PAGE, 1_000);
      await tab.see(edge(1), { ...before, timestamp: 1_001 });
      await tab.manager.idle();
      await go('push', 'https://talks.example/watch/8', 2_000);
      await tab.manager.idle();
      tab.at(3_001);
      await tab.see(edge(2), { ...after, timestamp: 3_001 });
      await tab.manager.idle();
      await go('traverse', PAGE, 3_000);
      await tab.manager.idle();
      const rows = await tab.rows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.files).toHaveLength(1);
      // Removed by the id of either.
      expect(await tab.manager.removeStream(1, streamIdFor(edge(1)))).toBe(true);
      expect(await tab.rows()).toEqual([]);
    }
  });

  it('is brought once from pages before that had it under several links', async () => {
    const tab = setup();
    for (const n of [1, 2]) {
      tab.at(n * 1_000);
      await tab.manager.changePage(1, { kind: 'push', url: `${PAGE}${n}`, at: n * 1_000 });
      await loaded(tab, edge(n), n * 1_000 + 1);
      await tab.manager.idle();
    }
    tab.at(3_000);
    await tab.manager.changePage(1, { kind: 'push', url: 'https://talks.example/watch/9', at: 3_000 });
    await tab.manager.playerStarted(1, { durationSec: 26, pageStart: 3_000, documentStart: 0 });
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([edge(2)]);
  });

  it('is not brought from a page before when this one has it under another link', async () => {
    const tab = setup();
    await tab.manager.changePage(1, { kind: 'push', url: PAGE, at: 1_000 });
    await loaded(tab, edge(1), 1_001);
    await tab.manager.idle();
    tab.at(2_000);
    await tab.manager.changePage(1, { kind: 'push', url: 'https://talks.example/watch/8', at: 2_000 });
    const plays = { durationSec: 26, pageStart: 2_000, documentStart: 0 };
    await loaded(tab, edge(2), 2_001);
    await tab.manager.playerStarted(1, plays);
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([edge(2)]);
    await tab.manager.removeStream(1, streamIdFor(edge(2)));
    await tab.manager.playerStarted(1, plays);
    expect(await tab.rows()).toEqual([]);
  });

  it('lets the page name the other qualities of a file it plays by another link', async () => {
    const tab = setup();
    const script = (url: string, height: number) => tab.put(url, height * 100_000, { info: { width: (height * 16) / 9, height, tracks: { video: 'avc1', audio: 'mp4a' } } });
    const link = 'https://www.example.com/play/7.mp4';
    const cdn = (name: string) => `https://edge.example.net/${name}.mp4`;
    const [low, high] = [cdn('t1/7'), cdn('other/7-high')];
    script(low, 360);
    script(high, 720);
    const known = tab.server.get(low)!;
    tab.server.set(link, async () => ({ ...((await known()) as Extract<InspectionOutcome, { kind: 'progressive' }>), finalUrl: cdn('t5/7') }));
    await loaded(tab, low, 1);
    await named(tab, link, 2);
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ url: link }]);
    await tab.manager.notePageFiles(1, 0, 'https://www.example.com', { at: 5, videos: [{ durationSec: 26, groups: [{ own: [], files: [{ urls: [link], height: 360 }, { urls: [high], height: 720 }] }] }] });
    const id = streamIdFor(low);
    await tab.manager.readPageFiles(1, [id], id);
    expect((await tab.rows()).map((row) => [row.id, row.media?.variants.map(({ height }) => height)])).toEqual([[id, [720, 360]]]);
    // The player asks again, under a new link: the row with its files takes that too.
    script(cdn('t7/7'), 360);
    await loaded(tab, cdn('t7/7'), 9);
    await tab.manager.idle();
    expect(await tab.rows()).toMatchObject([{ id, childKeys: expect.arrayContaining([cdn('t7/7'), link]) as string[] }]);
  });

  it('is one row with the files a player loads by script, whichever is known first', async () => {
    const script = { match: { protocol: 'progressive', evidence: 'script' } } as const;
    const tracks = { info: { tracks: { video: 'avc1', audio: 'mp4a' } } };
    for (const scriptFirst of [true, false]) {
      const tab = setup();
      tab.put(edge(2), 90_000_000, tracks);
      if (scriptFirst) await tab.see(edge(2), { ...script, timestamp: 1 });
      await named(tab, PLAY, 2, { title: 'My talk' });
      await tab.manager.idle();
      if (!scriptFirst) await tab.see(edge(2), { ...script, timestamp: 3 });
      await tab.manager.idle();
      expect(await tab.rows()).toMatchObject([{ title: 'My talk', files: [{ key: edge(2), otherKeys: expect.arrayContaining([PLAY]) as string[] }] }]);
      expect((await tab.rows())[0]?.childKeys).toContain(PLAY);
    }
  });
});

describe('two files behind one key (1.6.2)', () => {
  /** `dedupeKey` leaves out the token: one key for every video. */
  const cdn = (token: string) => `https://cdn.example/stream?token=${token}`;
  const KEY = dedupeKey(cdn('a'));
  const play = (n: number) => `https://site.example/play/${n}`;
  const [ONE, TWO] = ['1000-h', '2000-h'];
  const SCRIPT = { match: { protocol: 'progressive', evidence: 'script' } } as const;

  function shared(info: Partial<ProgressiveInfo> = {}) {
    const tab = setup();
    for (const token of ['a', 'a1', 'a2']) tab.put(cdn(token), 1000, { info });
    for (const token of ['b', 'b1', 'b2']) tab.put(cdn(token), 2000, { info });
    tab.put(play(1), 1000, { to: () => cdn('a1') });
    tab.put(play(2), 2000, { to: () => cdn('b1') });
    const prints = async () => (await tab.rows()).map(({ dedupeKey: key, progressive }) => [key, progressive?.print]);
    return { ...tab, prints };
  }

  it('lists both, whichever is known first', async () => {
    const both = shared();
    await named(both, play(1), 1);
    await named(both, play(2), 2);
    await both.manager.idle();
    expect(await both.prints()).toEqual([[play(1), ONE], [play(2), TWO]]);

    const network = shared();
    await loaded(network, cdn('a'), 1);
    await network.manager.idle();
    await named(network, play(2), 2, { title: 'Two' });
    await named(network, play(1), 3, { title: 'One' });
    await network.manager.idle();
    expect((await network.rows()).map((row) => [row.dedupeKey, row.progressive?.print, row.title])).toEqual([[play(2), TWO, 'Two'], [play(1), ONE, 'One']]);
    // The shared key stays with the file that had it first: its old id is never the other video's.
    expect(await network.manager.getStream(1, streamIdFor(KEY))).toMatchObject({ progressive: { print: ONE } });
    expect((await network.rows())[0]).not.toHaveProperty('childKeys');
  });

  it('does not take another file for one a player loaded by script', async () => {
    const tab = shared({ tracks: { video: 'avc1', audio: 'mp4a' } });
    await tab.see(cdn('a'), { ...SCRIPT, timestamp: 1 });
    await tab.manager.idle();
    await named(tab, play(2), 2, { title: 'Two' });
    await tab.manager.idle();
    expect((await tab.rows()).map((row) => [row.dedupeKey, row.progressive?.print, row.title])).toEqual([[KEY, ONE, 'The talk'], [play(2), TWO, 'Two']]);
  });

  it('removes one and not the other, listed or still to come', async () => {
    const listed = shared();
    await named(listed, play(1), 1);
    await named(listed, play(2), 2);
    await listed.manager.idle();
    await listed.manager.removeStream(1, streamIdFor(play(1)));
    await loaded(listed, cdn('b'), 3);
    await listed.manager.idle();
    expect(await listed.prints()).toEqual([[play(2), TWO]]);

    for (const first of [play(1), cdn('a')]) {
      const tab = shared();
      await loaded(tab, first, 1);
      await tab.manager.idle();
      await tab.manager.removeStream(1, streamIdFor(dedupeKey(first)));
      // The removed one again: known addresses at once, a new one after its check.
      await named(tab, first, 2);
      expect(await tab.rows()).toEqual([]);
      await loaded(tab, cdn('a2'), 3);
      await tab.manager.idle();
      expect(await tab.rows()).toEqual([]);
      const checks = tab.inspect.mock.calls.length;
      await loaded(tab, cdn('a2'), 4);
      expect(await tab.rows()).toEqual([]);
      expect(tab.inspect).toHaveBeenCalledTimes(checks);
      await loaded(tab, cdn('b'), 5);
      await tab.manager.idle();
      expect(await tab.prints()).toEqual([[KEY, TWO]]);
    }
  });

  it('checks the other when it is asked for while the removed one is being checked again', async () => {
    const tab = shared();
    await loaded(tab, cdn('a'), 1);
    await tab.manager.idle();
    await tab.manager.removeStream(1, streamIdFor(KEY));
    let answer: () => void = () => undefined;
    const check = tab.server.get(cdn('a2'))!;
    tab.server.set(cdn('a2'), () => new Promise((resolve) => (answer = () => resolve(check()))));
    await loaded(tab, cdn('a2'), 2);
    await vi.waitFor(() => expect(tab.inspect).toHaveBeenLastCalledWith(cdn('a2'), expect.anything(), 'progressive'));
    await loaded(tab, cdn('b'), 3);
    answer();
    await tab.manager.idle();
    expect(await tab.prints()).toEqual([[KEY, TWO]]);
  });

  it('does not bring a removed one back as a file that cannot be read', async () => {
    const tab = shared();
    await loaded(tab, cdn('a'), 1);
    await tab.manager.idle();
    await tab.manager.removeStream(1, streamIdFor(KEY));
    await loaded(tab, cdn('refused'), 2);
    await tab.manager.idle();
    expect(await tab.rows()).toEqual([]);
  });

  it('does not bring a removed one back when its new address gives no print, or one of fewer bytes', async () => {
    const info = { tracks: { video: 'avc1', audio: 'mp4a' } };
    for (const more of [{}, SCRIPT]) {
      const tab = shared(info);
      await tab.see(cdn('a'), { ...more, timestamp: 1 });
      await tab.manager.idle();
      await tab.manager.removeStream(1, streamIdFor(KEY));
      tab.put(cdn('none'), undefined, { info });
      tab.put(cdn('short'), 1000, { info, hash: 'x-300' });
      for (const [n, token] of ['none', 'short'].entries()) {
        await tab.see(cdn(token), { ...more, timestamp: 2 + n });
        await tab.manager.idle();
        expect(await tab.rows()).toEqual([]);
        const checks = tab.inspect.mock.calls.length;
        await tab.see(cdn(token), { ...more, timestamp: 4 + n });
        expect(tab.inspect).toHaveBeenCalledTimes(checks);
      }
      await tab.see(cdn('b'), { ...more, timestamp: 9 });
      await tab.manager.idle();
      expect(await tab.prints()).toEqual([[KEY, TWO]]);
    }
  });

  it('tells which ids a removed video had: the other may get one', async () => {
    const removed = vi.fn();
    const tab = setup(undefined, removed);
    tab.put(play(1), 1000, { to: () => cdn('a1') });
    await named(tab, play(1), 1);
    await tab.manager.idle();
    await tab.manager.removeStream(1, streamIdFor(play(1)));
    expect(removed.mock.calls).toEqual([[[streamIdFor(play(1)), streamIdFor(KEY)]]]);
  });

  it('takes no title or subtitles from an element that may play the other', async () => {
    const tab = shared();
    await named(tab, play(1), 1, { title: 'One' });
    await tab.manager.idle();
    await named(tab, cdn('b'), 2, { title: 'Two', subtitles: [{ id: 'track-0', name: 'English', isDefault: true, url: 'https://site.example/2.vtt' }] });
    const [row] = await tab.rows();
    expect(row).toMatchObject({ title: 'One', url: play(1) });
    expect(row?.media).not.toHaveProperty('subtitleTracks');
  });

  it('compares prints of one number of bytes only; one stored before says none', () => {
    expect(samePrint('9-a', '9-a')).toBe(true);
    expect(samePrint('9-a', '9-b')).toBe(false);
    expect(samePrint('9-a-3', '9-a-3')).toBe(true);
    expect(samePrint('9-a-3', '9-b-3')).toBe(false);
    expect(samePrint('9-a-3', '9-b-4')).toBeUndefined();
    expect(samePrint('9-a', '9-b-3')).toBeUndefined();
    expect(samePrint('9-a', '9-a-3')).toBe(true);
    expect(samePrint('8-a', '9-b-3')).toBe(false);
    expect(samePrint(undefined, '9-a')).toBeUndefined();
  });

  it('removes one loaded by script and not the other', async () => {
    const tab = shared({ tracks: { video: 'avc1', audio: 'mp4a' } });
    await tab.see(cdn('a'), { ...SCRIPT, timestamp: 1 });
    await tab.manager.idle();
    await tab.manager.removeStream(1, streamIdFor(KEY));
    await tab.see(cdn('a2'), { ...SCRIPT, timestamp: 2 });
    await tab.manager.idle();
    expect(await tab.rows()).toEqual([]);
    await tab.see(cdn('b'), { ...SCRIPT, timestamp: 3 });
    await tab.manager.idle();
    expect(await tab.prints()).toEqual([[KEY, TWO]]);
  });

  it('is never found for a download of the other', async () => {
    const tab = shared();
    await named(tab, play(2), 1);
    await tab.manager.idle();
    const [row] = await tab.rows();
    expect(row?.childKeys).toEqual([KEY]);
    expect(isVideoOf(row!, { key: KEY, print: ONE })).toBe(false);
    expect(isVideoOf(row!, { key: KEY, print: TWO })).toBe(true);
    // Without a print only the link can say.
    expect(isVideoOf(row!, { key: KEY })).toBe(true);
    expect(await tab.manager.findStreams(streamIdFor(KEY), [1], { key: KEY, print: ONE })).toEqual([]);
    const file = { key: KEY, frameId: 0, url: cdn('b'), info: row!.progressive!, requestContext: {}, requestedAt: 1, firstSeen: 1, lastSeen: 1 };
    expect([isFile(file, { key: KEY, print: ONE }), isFile(file, { key: 'other', print: TWO }), isFile(file, { key: KEY })]).toEqual([false, true, true]);
  });
});

describe('a removed file, and a link that signs anew, beside files loaded by script (1.6.2)', () => {
  const SCRIPT = { match: { protocol: 'progressive', evidence: 'script' } } as const;
  const BOTH = { tracks: { video: 'avc1', audio: 'mp4a' } };

  it('keeps away a twin that waits for a check', async () => {
    const tab = setup();
    tab.put(edge(2), 90_000_000, { info: { tracks: { video: 'avc1' }, width: 640, height: 360 } });
    let answer: () => void = () => undefined;
    const other = 'https://media.example/other.mp4';
    tab.server.set(other, () => new Promise((resolve) => (answer = () => resolve({ kind: 'not-manifest', reason: 'x' }))));
    await loaded(tab, edge(1), 1);
    await tab.manager.idle();
    void tab.see(other, { ...SCRIPT, timestamp: 5_000 });
    await vi.waitFor(() => expect(tab.inspect).toHaveBeenCalledWith(other, expect.anything(), 'script'));
    await tab.see(edge(2), { ...SCRIPT, timestamp: 2 });
    expect((await tab.rows()).map(({ dedupeKey: key }) => key)).toEqual([edge(1)]);
    await tab.manager.removeStream(1, streamIdFor(edge(1)));
    answer();
    await tab.manager.idle();
    expect(await tab.rows()).toEqual([]);
  });

  it('keeps the lasting link once an element\'s file is part of a video loaded by script', async () => {
    const tab = setup();
    tab.put(edge(2), 90_000_000, { info: BOTH });
    await tab.see(edge(2), { ...SCRIPT, timestamp: 1 });
    await named(tab, PLAY, 2);
    await tab.manager.idle();
    const lasting = { url: PLAY, progressive: { redirects: true }, files: [{ key: edge(2), url: PLAY, info: { redirects: true, ...BOTH } }] };
    expect(await tab.rows()).toMatchObject([lasting]);
    // Asked for again, at an address already signed.
    await tab.see(edge(2), { ...SCRIPT, timestamp: 3, requestContext: { referer: 'https://other.example/' } });
    expect(await tab.rows()).toMatchObject([{ ...lasting, lastSeen: 3, requestContext: { referer: PAGE } }]);
  });

  it('keeps the lasting link once the page names other qualities, also those at the address it leads to', async () => {
    const tab = setup();
    const site = 'https://www.example.com';
    const [link, high, best] = [`${site}/play/7.mp4`, 'https://edge.example.net/hd/7.mp4', 'https://edge.example.net/uhd/7.mp4'];
    const at = (n: number) => `https://edge.example.net/t${n}/7.mp4`;
    const size = (height: number) => ({ info: { ...BOTH, width: (height * 16) / 9, height } });
    tab.put(at(1), 1000, size(360));
    tab.put(link, 1000, { to: () => at(5), ...size(360) });
    tab.put(high, 2000, size(720));
    tab.put(best, 3000, size(1080));
    await loaded(tab, at(1), 1);
    await named(tab, link, 2);
    await tab.manager.idle();
    const id = streamIdFor(at(1));
    const read = async (time: number, ...more: { urls: string[]; height: number }[]) => {
      await tab.manager.notePageFiles(1, 0, site, { at: time, videos: [{ durationSec: 26, groups: [{ own: [], files: [{ urls: [link], height: 360 }, ...more] }] }] });
      await tab.manager.readPageFiles(1, [id], id);
    };
    await read(5, { urls: [high], height: 720 });
    await loaded(tab, at(1), 9);
    expect((await tab.rows())[0]?.files?.map(({ url, info }) => [url, info.redirects])).toEqual([[link, true], [high, undefined]]);
    await read(10, { urls: [high], height: 720 }, { urls: [best], height: 1080 });
    expect((await tab.rows())[0]?.media?.variants.map(({ height }) => height)).toEqual([1080, 720, 360]);
  });

  it('keeps the title and the subtitles of a row that turns out to be a quality of an older one', async () => {
    const tab = setup();
    const site = 'https://www.example.com';
    const [low, high] = [`${site}/a.mp4`, `${site}/b.mp4`];
    for (const [url, height] of [[low, 360], [high, 720]] as const) tab.put(url, height * 1000, { info: { ...BOTH, width: (height * 16) / 9, height } });
    const subtitles = [{ id: 'track-0', name: 'English', language: 'en', isDefault: true, url: `${site}/7.vtt` }];
    await loaded(tab, low, 1);
    await tab.see(high, { timestamp: 2, title: 'My talk', subtitles });
    await tab.manager.idle();
    await tab.manager.notePageFiles(1, 0, site, { at: 5, videos: [{ durationSec: 26, groups: [{ own: [], files: [{ urls: [low], height: 360 }, { urls: [high], height: 720 }] }] }] });
    const ids = (await tab.rows()).map(({ id }) => id);
    await tab.manager.readPageFiles(1, ids, ids[0]);
    expect(await tab.rows()).toMatchObject([{ id: streamIdFor(low), title: 'My talk', titleFrom: 'element', files: [{}, {}], media: { subtitleTracks: subtitles } }]);
  });
});
