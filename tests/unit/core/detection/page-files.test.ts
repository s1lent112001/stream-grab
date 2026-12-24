import { describe, expect, it } from 'vitest';
import { checkPageFiles, linkRule, MAX_TAB_ANSWERS_LENGTH, pageFilesOf, withPageFiles, type LoadedFile } from '@/core/detection/page-files';
import { MAX_PAGE_FILES, MAX_TAB_ANSWERS, parseStoredPageFiles, type PageFiles } from '@/core/models/page-files';
import type { ProgressiveInfo } from '@/core/models/detected-stream';
import { PAGE_FILES_LIMITS, parsePageFilesReport, type PageGroup, type PageVideo } from '@/shared/types/page-files';
import { dedupeKey } from '@/shared/utils/url';

/** What the service worker takes of a page's own data about its videos (1.6.1). */

const ORIGIN = 'https://www.example.com';
const PAGE = { frameId: 0, at: 1000, origin: ORIGIN };
const link = (name: string, host = 'v1.example.com') => `https://${host}/video/${name}.mp4?sig=abc`;
const loaded = (url: string, info: Partial<ProgressiveInfo> = {}): LoadedFile => ({ key: dedupeKey(url), url, frameId: 0, info: { container: 'mp4', durationSec: 30, width: 1280, height: 720, tracks: { video: 'avc1' }, ...info } });
const sound = (url: string, durationSec = 30): LoadedFile => ({ key: dedupeKey(url), url, frameId: 0, info: { container: 'mp4', durationSec, tracks: { audio: 'mp4a' } } });
const list = (...files: PageGroup['files']): PageGroup => ({ own: [], files });
const video = (groups: PageGroup[], props: Partial<PageVideo> = {}): PageVideo => ({ durationSec: 30, width: 1280, height: 720, groups, ...props });
const urlsOf = (found: PageFiles | undefined) => found?.files.map(({ urls }) => urls);

describe('checkPageFiles: what one answer says', () => {
  it('takes the qualities and the sound of the object that names a loaded file', () => {
    const found = checkPageFiles(
      video([
        list(
          { urls: [link('720', 'v2.example.com'), link('720')], width: 1280, height: 720, bitrate: 2e6, codec: 'h264' },
          { urls: [link('1080'), link('1080', 'v2.example.com'), link('1080', 'v3.example.com')], width: 1920, height: 1080, codec: 'h265' },
          { urls: [link('sound')], kind: 'audio', bitrate: 96_000 },
        ),
      ]),
      PAGE,
      [loaded(link('720'))],
    );
    expect(found).toMatchObject({ frameId: 0, at: 1000, durationSec: 30 });
    expect(found?.files).toEqual([
      // The link the page used first; two of each file are kept.
      { urls: [link('720'), link('720', 'v2.example.com')], cookies: true, width: 1280, height: 720, bitrate: 2e6, codec: 'h264' },
      { urls: [link('1080'), link('1080', 'v2.example.com')], cookies: true, width: 1920, height: 1080, codec: 'h265' },
      { urls: [link('sound')], cookies: true, kind: 'audio', bitrate: 96_000 },
    ]);
  });

  it('puts the lists of one video together by the files they share, and leaves the other videos out', () => {
    const next = list({ urls: [link('next-720')], height: 720 }, { urls: [link('next-1080')], height: 1080 });
    const found = checkPageFiles(
      video([
        { own: [link('720'), link('api')], files: [] },
        next,
        list({ urls: [link('720')], height: 720 }, { urls: [link('1080')], height: 1080 }),
        list({ urls: [link('1080')], height: 1080, codec: 'av01.0.08M.08' }, { urls: [link('sound')], kind: 'audio' }),
      ]),
      PAGE,
      // The page has loaded the next video ahead: another length.
      [loaded(link('next-720'), { durationSec: 12 }), loaded(link('720')), sound(link('sound'))],
    );
    expect(urlsOf(found)).toEqual([[link('720')], [link('sound')], [link('1080')]]);
    expect(found?.files[2]).toMatchObject({ height: 1080, codec: 'av01.0.08M.08' });
  });

  it('is soon done with thousands of links that hang together', () => {
    const chain = Array.from({ length: PAGE_FILES_LIMITS.groups }, (_, g) =>
      list(...Array.from({ length: PAGE_FILES_LIMITS.files }, (_, n) => ({ urls: [link(`f${g * PAGE_FILES_LIMITS.files + n}`), link(`f${n + 1}`)] }))),
    );
    const start = performance.now();
    const found = checkPageFiles(video(chain), PAGE, [loaded(link('f1'))]);
    // It took 5 s when every pair of links was compared; about 30 ms now.
    expect(performance.now() - start).toBeLessThan(1000);
    expect(found?.files[0]?.urls[0]).toBe(link('f1'));
    expect(found?.files.length).toBeLessThanOrEqual(MAX_PAGE_FILES);
  });

  it('reads a manifest of single files, and no manifest of segments', () => {
    const representation = (id: string, body: string, attributes: string) => `<Representation id="${id}" ${attributes}>${body}</Representation>`;
    const mpd = (hd: string) => `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT30S"><Period>
<AdaptationSet contentType="video" mimeType="video/mp4">${representation('sd', `<BaseURL>${link('sd').replace('?', '?a=1&amp;')}</BaseURL><SegmentBase indexRange="900-1000"><Initialization range="0-899"/></SegmentBase>`, 'bandwidth="300000" width="640" height="360" codecs="vp09.00.30.08"')}${representation('hd', hd, 'bandwidth="900000" width="1280" height="720" codecs="vp09.00.31.08"')}</AdaptationSet>
<AdaptationSet contentType="audio" mimeType="audio/mp4">${representation('a', `<BaseURL>${link('a')}</BaseURL><SegmentBase indexRange="800-900"/>`, 'bandwidth="64000" codecs="mp4a.40.5"')}</AdaptationSet></Period></MPD>`;
    const single = `<BaseURL>${link('hd', 'v9.example.com')}</BaseURL><SegmentBase indexRange="900-1000"/>`;
    const files = [loaded(link('a'), { tracks: { audio: 'mp4a' } })];
    const read = (manifest: string) => checkPageFiles(video([{ own: [link('muxed')], files: [], manifest }]), PAGE, files)?.files;
    expect(read(mpd(single))).toEqual([
      { urls: [link('a')], cookies: true, kind: 'audio', bitrate: 64_000, codec: 'mp4a.40.5' },
      { urls: [link('sd').replace('?', '?a=1&')], cookies: true, kind: 'video', width: 640, height: 360, bitrate: 300_000, codec: 'vp09.00.30.08' },
      { urls: [link('hd', 'v9.example.com')], cookies: true, kind: 'video', width: 1280, height: 720, bitrate: 900_000, codec: 'vp09.00.31.08' },
    ]);
    // Relative links have no address, a foreign one is not used, segments are no file.
    expect(read(mpd('<BaseURL>hd.mp4</BaseURL><SegmentBase indexRange="900-1000"/>'))).toHaveLength(2);
    expect(read(mpd('<BaseURL>https://bank.example.org/pay.mp4</BaseURL><SegmentBase indexRange="900-1000"/>'))).toHaveLength(2);
    expect(read(mpd(`<BaseURL>${link('')}</BaseURL><SegmentTemplate media="$Number$.m4s" duration="2" startNumber="1"/>`))).toBeUndefined();
    expect(read(mpd(single).replace('<Period>', '<!DOCTYPE x [<!ENTITY a "b">]><Period>'))).toBeUndefined();
    expect(read(mpd(single).replace('type="static"', 'type="dynamic"'))).toBeUndefined();
    expect(read('<MPD broken')).toBeUndefined();
  });

  it('takes single links beside the player when there is no list', () => {
    const found = checkPageFiles(video([{ own: [link('hd'), link('sd')], files: [] }]), PAGE, [loaded(link('sd'))]);
    expect(urlsOf(found)).toEqual([[link('sd')], [link('hd')]]);
  });

  it('knows a loaded file by its signature-free link, its redirect and without its byte range', () => {
    const file = { ...loaded(link('a')), otherKeys: [dedupeKey(link('a-moved'))] };
    const answer = (url: string) => checkPageFiles(video([list({ urls: [url], height: 720 }, { urls: [link('b')], height: 360 })]), PAGE, [file]);
    expect(answer('https://v1.example.com/video/a.mp4?sig=other&bytestart=0&byteend=99')?.files[0]?.urls).toEqual(['https://v1.example.com/video/a.mp4?sig=other']);
    expect(answer(link('a-moved'))).toBeDefined();
    expect(answer(link('else'))).toBeUndefined();
  });

  it('takes no other video through a link both have, an author’s page or a file of another length', () => {
    const post = (name: string) => ({ own: ['https://www.example.com/author'], files: [{ urls: [link(`${name}-720`)], height: 720 }, { urls: [link(`${name}-1080`)], height: 1080 }] });
    const files = [loaded(link('a-720')), loaded(link('b-720'), { durationSec: 40 })];
    const found = checkPageFiles(video([post('a'), post('b')]), PAGE, files)!;
    expect(urlsOf(found)?.flat()).toEqual([link('a-720'), link('a-1080')]);
    expect(pageFilesOf([found], [dedupeKey(link('b-720'))], 0)).toBeUndefined();
    // One list in common is one video, unless a loaded file says otherwise.
    const mixed = list({ urls: [link('a-1080')], height: 1080 }, { urls: [link('b-720')], height: 720 });
    expect(urlsOf(checkPageFiles(video([post('a'), mixed]), PAGE, files))?.flat()).toEqual([link('a-720'), link('a-1080')]);
  });

  it('takes a single link for a file only when it looks like one', () => {
    const src = 'https://www.example.com/media/77/clip?q=1';
    const own = (...others: string[]) => urlsOf(checkPageFiles(video([{ own: [src, ...others], files: [] }]), PAGE, [loaded(src)]))?.flat();
    expect(own('https://www.example.com/post/1/report?confirm=1', 'https://www.example.com/unfollow')).toBeUndefined();
    expect(own('https://www.example.com/post/1/report?confirm=1', 'https://www.example.com/media/77/clip-hd?q=1', 'https://v1.example.com/x/other.mp4')).toEqual([src, 'https://www.example.com/media/77/clip-hd?q=1', 'https://v1.example.com/x/other.mp4']);
  });

  it('keeps the signature nearest to the player', () => {
    const signed = (sig: string) => `https://v1.example.com/video/b.mp4?sig=${sig}`;
    const found = checkPageFiles(video([list({ urls: [link('a')], height: 720 }, { urls: [signed('new')], height: 360 }), list({ urls: [signed('old')], height: 360 }, { urls: [link('a')], height: 720 })]), PAGE, [loaded(link('a'))]);
    expect(urlsOf(found)).toEqual([[link('a')], [signed('new')]]);
  });

  it('says nothing when it has one file only', () => {
    expect(checkPageFiles(video([list({ urls: [link('a')], height: 720 })]), PAGE, [loaded(link('a'))])).toBeUndefined();
  });

  it('keeps the loaded files and the best of each height and codec of too many', () => {
    const many = Array.from({ length: 40 }, (_, n) => ({ urls: [link(`f${n}`)], height: [360, 720, 1080, 2160][n % 4]!, codec: n % 8 < 4 ? 'avc1.64001f' : 'hvc1.1', bitrate: 1e6 + n }));
    const found = checkPageFiles(video([list(...many)]), PAGE, [loaded(link('f0'))]);
    expect(found?.files).toHaveLength(MAX_PAGE_FILES);
    expect(found?.files[0]?.urls).toEqual([link('f0')]);
    const best = found?.files.slice(1, 9).map(({ height, codec }) => `${height} ${codec}`);
    expect(new Set(best).size).toBe(8);
  });
});

describe('checkPageFiles: pages that lie', () => {
  const answer = (others: string[], files = [loaded(link('a'))], origin: string | undefined = ORIGIN) =>
    urlsOf(checkPageFiles(video([list({ urls: [link('a')], height: 720 }, { urls: [link('ok')], height: 360 }, ...others.map((url) => ({ urls: [url], height: 1080 })))]), { ...PAGE, origin }, files))?.flat();

  it('counts for nothing without a file the tab loaded, of the length and shape on the screen', () => {
    expect(answer([], [])).toBeUndefined();
    expect(answer([], [loaded(link('other'))])).toBeUndefined();
    expect(answer([], [loaded(link('a'), { durationSec: 31 })])).toBeUndefined();
    expect(answer([], [loaded(link('a'), { width: 720, height: 1280 })])).toBeUndefined();
    // Another quality of the same shape may be on the screen.
    expect(answer([], [loaded(link('a'), { width: 1920, height: 1080 })])).toHaveLength(2);
    const { durationSec: _, ...unknown } = loaded(link('a')).info;
    expect(answer([], [{ ...loaded(link('a')), info: unknown }])).toBeUndefined();
  });

  it('never uses another site, plain HTTP, a user name, or a local address', () => {
    expect(
      answer([
        'https://bank.example.org/pay?to=me',
        'https://example.com.evil.org/video/a.mp4',
        'https://notexample.com/a.mp4',
        'http://v1.example.com/video/b.mp4',
        'https://user:pass@v1.example.com/video/b.mp4',
        'https://user@v1.example.com/video/b.mp4',
        'https://v1.example.com.:443/video/b.mp4',
        'https://v1.example.com:8443/admin',
        'https://192.168.1.1/reboot',
        'https://127.0.0.1/x',
        'https://[::1]/x',
        'https://localhost/x',
        'https://nas.local/x',
        'ftp://v1.example.com/x',
        'data:video/mp4;base64,AAAA',
        'nonsense',
      ]),
    ).toEqual([link('a'), link('ok')]);
  });

  it('keeps the customers of a shared host apart', () => {
    const own = 'https://one.cloudfront.net/a.mp4';
    const files = checkPageFiles(video([list({ urls: [own], height: 720 }, { urls: ['https://one.cloudfront.net/b.mp4'], height: 360 }, { urls: ['https://two.cloudfront.net/c.mp4'], height: 1080 })]), PAGE, [loaded(own)]);
    expect(urlsOf(files)?.flat()).toEqual([own, 'https://one.cloudfront.net/b.mp4']);
  });

  it('marks what may be asked for with cookies: only links of the page’s own site', () => {
    const cookies = (origin: string | undefined) => checkPageFiles(video([list({ urls: [link('a')], height: 720 }, { urls: [link('b')], height: 360 })]), { ...PAGE, origin }, [loaded(link('a'))])?.files.map((file) => file.cookies ?? false);
    expect(cookies(ORIGIN)).toEqual([true, true]);
    // A page that plays a file of another site could name any address there.
    expect(cookies('https://evil.example.org')).toEqual([false, false]);
    expect(cookies('http://www.example.com')).toEqual([false, false]);
    expect(cookies('null')).toEqual([false, false]);
    expect(cookies(undefined)).toEqual([false, false]);
  });

  it('does not let one frame speak for what another loaded', () => {
    expect(answer([], [{ ...loaded(link('a')), frameId: 4 }])).toBeUndefined();
  });

  it('reads a hostile manifest in no time', () => {
    const parts = ['<MPD type="static"><Period><AdaptationSet mimeType="video/mp4">', '</AdaptationSet></Period></MPD>'];
    const timeline = '<Representation id="1"><SegmentTemplate media="$Time$"><SegmentTimeline><S t="0" d="1" r="999999999"/></SegmentTimeline></SegmentTemplate></Representation>';
    const fill = (text: string) => text.repeat(Math.floor(199_000 / text.length));
    const bases = `${'<BaseURL>https://v1.example.com/</BaseURL>'.repeat(100)}<Representation id="1">${'<BaseURL>https://v1.example.com/a.mp4</BaseURL>'.repeat(100)}</Representation>`;
    const manifests = [timeline, bases, fill('<!--'), fill('<ContentProtection '), fill('<Representation '), fill('<BaseURL>'), fill('a="'), fill("x='"), fill('&amp;'), `<Representation ${'a'.repeat(190_000)}`].map((body) => parts.join(body));
    const start = performance.now();
    for (const manifest of manifests) expect(checkPageFiles(video([{ own: [], files: [], manifest }]), PAGE, [loaded(link('a'))])).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('takes no list whose loaded files are different videos', () => {
    const files = [loaded(link('a')), loaded(link('ok'), { durationSec: 95 })];
    expect(answer([], files)).toBeUndefined();
  });
});

describe('linkRule on addresses without a site', () => {
  it('allows the page’s own origin only, over HTTPS', () => {
    const nas = 'https://192.168.1.5:8443';
    expect(linkRule([`${nas}/a.mp4`], nas)(`${nas}/b.mp4`)).toBe(true);
    expect(linkRule([`${nas}/a.mp4`], 'https://evil.example.org')(`${nas}/b.mp4`)).toBe(false);
    expect(linkRule([`${nas}/a.mp4`], nas)('https://192.168.1.5/b.mp4')).toBe(false);
    expect(linkRule(['http://192.168.1.5/a.mp4'], 'http://192.168.1.5')('http://192.168.1.5/b.mp4')).toBe(false);
  });
});

describe('parsePageFilesReport', () => {
  const group = { own: [], files: [{ urls: [link('a')], height: 720 }] };
  const report = (videos: unknown, at: unknown = 500) => parsePageFilesReport({ at, videos }, 1000);

  it('keeps what has the right shape, and bounds it', () => {
    expect(report([{ durationSec: 30, groups: [group] }], 5000)).toEqual({ at: 1000, videos: [{ durationSec: 30, groups: [group] }] });
    const files = [{ urls: 'x' }, { urls: [] }, null, { urls: [5, link('b'), 'x'.repeat(5000)], width: -1, height: 1e9, bitrate: '5', bytes: NaN, kind: 'text', codec: '<script>', evil: { a: 1 } }];
    expect(report([{ durationSec: 30, width: 5, groups: [{ own: 'x', files, manifest: 7 }, 'x', null] }])?.videos).toEqual([{ durationSec: 30, groups: [{ own: [], files: [{ urls: [link('b')] }] }] }]);
    const huge = { own: Array(500).fill(link('a')), files: Array(500).fill(group.files[0]), manifest: '<MPD>'.padEnd(PAGE_FILES_LIMITS.manifestLength + 1) };
    const bounded = report(Array(50).fill({ durationSec: 30, groups: Array(100).fill(huge) }))?.videos;
    expect(bounded).toHaveLength(PAGE_FILES_LIMITS.videos);
    expect(bounded?.[0]?.groups).toHaveLength(PAGE_FILES_LIMITS.groups);
    expect(bounded?.[0]?.groups[0]?.files).toHaveLength(PAGE_FILES_LIMITS.files);
    expect(bounded?.[0]?.groups[0]).not.toHaveProperty('manifest');
  });

  it('refuses anything else', () => {
    for (const raw of [null, 'x', {}, { at: 1 }, { videos: [] }, { at: 'now', videos: [] }, { at: NaN, videos: [] }]) expect(parsePageFilesReport(raw, 1000)).toBeNull();
    for (const durationSec of [undefined, 0, -1, NaN, Infinity, '30']) expect(report([{ durationSec, groups: [group] }])?.videos).toEqual([]);
    // Far more than the reader ever answers.
    const long = { own: Array.from({ length: 60 }, (_, n) => `https://v1.example.com/${n}${'x'.repeat(4000)}`), files: [] };
    expect(report(Array(6).fill({ durationSec: 30, groups: Array(24).fill(long) }))).toBeNull();
  });
});

describe('the answers of a tab', () => {
  const answer = (name: string, at: number, length = 100): PageFiles => ({ loaded: [name], frameId: 0, at, durationSec: 30, files: [{ urls: [`https://v1.example.com/${name}/${'x'.repeat(length)}`] }] });

  it('are the newest, one for each video, and never too many characters', () => {
    let answers: PageFiles[] = [];
    for (let n = 0; n < 15; n++) answers = withPageFiles(answers, answer(`v${n}`, n));
    expect(answers).toHaveLength(MAX_TAB_ANSWERS);
    answers = withPageFiles(answers, answer('v10', 99));
    expect(answers).toHaveLength(MAX_TAB_ANSWERS);
    expect(answers.at(-1)?.at).toBe(99);
    // A fuller answer read a moment ago stays: the new one was cut short.
    const [full] = [{ ...answer('v50', 100), files: [...answer('v50', 100).files, ...answer('v51', 100).files] }];
    answers = withPageFiles(withPageFiles(answers, full), answer('v50', 200));
    expect(answers.at(-1)).toEqual(full);
    expect(withPageFiles(answers, answer('v50', 3_600_000)).at(-1)?.files).toHaveLength(1);
    // The same file in another frame is another video.
    expect(withPageFiles([full], { ...answer('v50', 200), frameId: 3 })).toHaveLength(2);
    for (let n = 20; n < 30; n++) answers = withPageFiles(answers, answer(`v${n}`, n, 35_000));
    expect(JSON.stringify(answers).length).toBeLessThanOrEqual(MAX_TAB_ANSWERS_LENGTH);
    expect(answers.at(-1)?.at).toBe(29);
  });

  it('come back from storage as they were, and only over HTTPS', () => {
    const found = checkPageFiles(video([list({ urls: [link('a')], height: 720, codec: 'h264' }, { urls: [link('b')], kind: 'audio' })]), PAGE, [loaded(link('a'))])!;
    expect(parseStoredPageFiles(JSON.parse(JSON.stringify([found])))).toEqual([found]);
    expect(pageFilesOf([found], [dedupeKey(link('a'))], 0)).toEqual(found);
    expect(pageFilesOf([found], [dedupeKey(link('a'))], 7)).toBeUndefined();
    expect(pageFilesOf([found], [dedupeKey(link('b'))], 0)).toBeUndefined();
    expect(parseStoredPageFiles([{ ...found, files: [{ urls: ['http://v1.example.com/a', 5] }] }, 'x', { files: [] }])).toEqual([{ ...found, files: [] }]);
    expect(parseStoredPageFiles(undefined)).toEqual([]);
  });
});
