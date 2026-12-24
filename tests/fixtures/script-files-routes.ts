/**
 * Files a player loads by script (1.6.0): the ways of loading found on real sites, as `fetch` and XHR
 * of a page (or its worker) that plays them through Media Source Extensions. Nothing here is named by
 * a media element or by the page's HTML, and every type is `video/mp4`.
 *
 * - `/files/script`: videos in one file with sound (Range headers, needing the page's cookie and
 *   Referer; the byte range in the query, from a worker; one file from two hosts under two signed
 *   links); videos whose picture and sound are two files: one linked by the moment of the requests
 *   (needing cookie and Referer), one by an id in the links, with two qualities; and what must not be
 *   listed: a silent effect, subtitles, segments.
 * - `/files/script/cut`: a feed scrolled fast (1.6.1): the picture file is answered, and the request
 *   for its sound file, sent with it, is cut off before the answer.
 * - `/files/script/streams`: a DASH and an HLS stream whose tracks are single files with sound, read
 *   by byte range. Only the two streams are videos.
 * - `/files/script/feed/N`: a feed that opens a page per video (`history.pushState`). The first page
 *   loads all its videos, one with picture and sound in two files, and later pages ask for nothing.
 *   `/files/script/feed/still`: the same, for a feed that keeps one page (`play(n)` changes no URL).
 *
 * Shared by the manual server, the end-to-end tests and script-files.test.ts. Pure: the files are
 * injected. Plain relative imports only (scripts/fixture-server.ts runs this in Node).
 */
import type { DemoRequest } from './download-routes.ts';
import type { FixtureResponse } from './fixture-routes.ts';
import { withLength, type SyntheticFiles } from './media/synthetic-files.ts';
import { firstFragment, serveFile } from './progressive-routes.ts';

export const SCRIPT_PAGE_PATH = '/files/script';
export const SCRIPT_STREAMS_PAGE_PATH = '/files/script/streams';
/** Answers 403 without the page's cookie and Referer. */
export const SCRIPT_PROTECTED_PATH = '/files/script/guarded/7301.mp4';
export const SCRIPT_COOKIE = 'script_pass=1';
/** Loaded by a worker, each part as `?bytestart=…&byteend=…`. */
export const SCRIPT_WORKER_PATH = '/files/script/worker/AQNf3x.mp4';
/** One file behind two signed links; the page asks for the second on another host. */
export const SCRIPT_SIGNED_PATHS = ['/files/script/cdn/0a1b2c/6a5f/clip-42/', '/files/script/cdn/9f8e7d/6b60/clip-42/'] as const;
export const SCRIPT_PICTURE_PATH = '/files/script/split/AQMpicture.mp4';
export const SCRIPT_SOUND_PATH = '/files/script/split/AQOsound.mp4';
/** One id for all three files, in base64 JSON as seen on real sites; two of them loaded in the same instant as other files. */
export const SCRIPT_QUALITY_PATHS = ['/files/script/split/BQhigh.mp4', '/files/script/split/BQlow.mp4'] as const;
export const SCRIPT_QUALITY_SOUND_PATH = '/files/script/split/BQsound.mp4';
/** The query of a file's link: what the player says about it. */
export const scriptIdQuery = (tag: string): string => `efg=${btoa(`{"vencode_tag":"${tag}","video_id":null,"xpv_asset_id":17841400000000123,"duration_s":2}`).replace(/=+$/, '')}`;
/** 12 s: long enough to be a video even without its sound. The page's own request for the sound is answered late. */
export const SCRIPT_CUT_PAGE_PATH = '/files/script/cut';
export const SCRIPT_CUT_PATHS = ['/files/script/cut-media/p7/picture', '/files/script/cut-media/s9/sound'] as const;
export const SCRIPT_EFFECT_PATH = '/files/script/effect/hearts';
export const SCRIPT_CAPTIONS_PATH = '/files/script/captions/7301';
export const scriptSegmentPath = (n: number): string => `/files/script/chunks/${n}.mp4`;
const SEGMENTS = 5;

export const SCRIPT_DASH_PATH = '/files/script/dash/movie.mpd';
export const SCRIPT_DASH_FILE_PATH = '/files/script/dash/media/movie-720.mp4';
export const SCRIPT_HLS_PATH = '/files/script/hls/master.m3u8';
/** The file of the variant the page plays; the extension reads the first variant's playlist only. */
export const SCRIPT_HLS_FILE_PATH = '/files/script/hls/low/main.mp4';

export const SCRIPT_FEED_PATH = '/files/script/feed';
export const SCRIPT_STILL_FEED_PATH = `${SCRIPT_FEED_PATH}/still`;
/** The videos of the feed: the length its header names, and its files. */
export const SCRIPT_FEED_VIDEOS = [
  { seconds: 9, author: 'mia.films', caption: 'The first video of the feed #feed #first', files: ['/files/script/feed-media/one.mp4'] },
  { seconds: 11, author: 'noah', caption: '', files: ['/files/script/feed-media/two-picture.mp4', '/files/script/feed-media/two-sound.mp4'] },
  { seconds: 13, author: 'lea', caption: 'Nothing ever goes as planned', files: ['/files/script/feed-media/three.mp4'] },
] as const;

/** The file with `size` bytes of padding (a `free` box) after it: another video, as far as anyone can tell. */
export function paddedMp4(file: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(file.byteLength + 8 + size);
  out.set(file);
  new DataView(out.buffer).setUint32(file.byteLength, 8 + size);
  out.set([0x66, 0x72, 0x65, 0x65], file.byteLength + 4);
  return out;
}

const LOAD = `
// As a Media Source player: the start of the file, then the next parts.
const ranges = [[0, 1278], [1279, 4095], [4096, 8191]];
const load = async (url) => { for (const [a, b] of ranges) await fetch(url, { headers: { Range: 'bytes=' + a + '-' + b } }).then((r) => r.arrayBuffer()); };
const loadParts = async (url, query = '_nc_gid=x') => { for (const [a, b] of ranges) await fetch(url + '?' + query + '&bytestart=' + a + '&byteend=' + b + '&oh=s').then((r) => r.arrayBuffer()); };
`;

const html = (title: string, text: string, script: string): FixtureResponse => ({
  status: 200,
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4"><h1>${title}</h1><p>${text}</p>
<script>${LOAD}${script}</script></body></html>`,
});

function page(): FixtureResponse {
  const segments = Array.from({ length: SEGMENTS }, (_, n) => scriptSegmentPath(n));
  return html(
    'StreamGrab files loaded by script',
    'Nothing plays here: the page loads files the way Media Source players do. The popup should list five videos, two of them made of a picture file and a sound file, and not the effect, the subtitles or the segments.',
    `
document.cookie = '${SCRIPT_COOKIE}; path=/files/script';
(async () => {
  await load('${SCRIPT_PROTECTED_PATH}');
  const code = ${JSON.stringify(LOAD)} + "loadParts('" + location.origin + "${SCRIPT_WORKER_PATH}').then(() => postMessage('done'));";
  const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
  await new Promise((done) => { worker.onmessage = done; });
  await load('${SCRIPT_SIGNED_PATHS[0]}');
  await load('http://localhost:' + location.port + '${SCRIPT_SIGNED_PATHS[1]}').catch(() => load('${SCRIPT_SIGNED_PATHS[1]}'));
  // Nothing else within the moment that links a picture to its sound.
  const pause = () => new Promise((done) => setTimeout(done, 600));
  await pause();
  await Promise.all([load('${SCRIPT_PICTURE_PATH}'), load('${SCRIPT_SOUND_PATH}')]);
  await pause();
  await Promise.all(${JSON.stringify([
    [SCRIPT_QUALITY_PATHS[1], scriptIdQuery('dash_low')],
    [SCRIPT_QUALITY_PATHS[0], scriptIdQuery('dash_high')],
    [SCRIPT_QUALITY_SOUND_PATH, scriptIdQuery('dash_audio')],
  ])}.map(([path, query]) => loadParts(path, query)));
  await pause();
  await load('${SCRIPT_EFFECT_PATH}');
  await fetch('${SCRIPT_CAPTIONS_PATH}').then((r) => r.text());
  for (const url of ${JSON.stringify(segments)}) await fetch(url).then((r) => r.arrayBuffer());
  document.body.dataset.done = 'true';
})();`,
  );
}

function cutPage(): FixtureResponse {
  return html(
    'StreamGrab sound cut off',
    'The page asks for a picture file and its sound file together, and leaves the video before the sound is answered. The popup should list one video, with sound.',
    `
(async () => {
  const leave = new AbortController();
  const sound = fetch('${SCRIPT_CUT_PATHS[1]}', { headers: { Range: 'bytes=0-1278' }, signal: leave.signal }).catch(() => undefined);
  await fetch('${SCRIPT_CUT_PATHS[0]}', { headers: { Range: 'bytes=0-1278' } }).then((r) => r.arrayBuffer());
  leave.abort();
  await sound;
  document.body.dataset.done = 'true';
})();`,
  );
}

function streamsPage(): FixtureResponse {
  return html(
    'StreamGrab streams in single files',
    'A DASH and an HLS stream whose player reads one MP4 file by byte range. The popup should list the two streams only.',
    `
(async () => {
  await fetch('${SCRIPT_DASH_PATH}').then((r) => r.text());
  await load('${SCRIPT_DASH_FILE_PATH}');
  await fetch('${SCRIPT_HLS_PATH}').then((r) => r.text());
  await fetch('${SCRIPT_HLS_PATH.replace('master', 'low/index')}').then((r) => r.text());
  await load('${SCRIPT_HLS_FILE_PATH}');
  document.body.dataset.done = 'true';
})();`,
  );
}

/** Real players: each file goes into a SourceBuffer, so the `<video>` has a `blob:` URL and the length the file names. */
function feedPage(): FixtureResponse {
  return html(
    'StreamGrab feed',
    'A feed that opens a page per video without loading a new document. <button onclick="show(2)">Video 2</button> <button onclick="show(3)">Video 3</button> The first page loads every video; the popup should list on each later page the one it plays.',
    `
const videos = ${JSON.stringify(SCRIPT_FEED_VIDEOS)};
const players = videos.map(({ author, caption }) => {
  const item = document.createElement('article');
  item.className = 'item';
  item.innerHTML = '<video muted width="160"></video><div><a href="/' + author + '">' + author + '</a></div>' + (caption ? '<div>' + caption + '</div>' : '') + '<div>1,460</div>';
  document.body.append(item);
  return item.querySelector('video');
});
players.forEach((video) => { video.muted = true; });
const type = (path) => 'video/mp4; codecs="' + (path.includes('sound') ? 'mp4a.40.2' : path.includes('picture') ? 'avc1.64000b' : 'avc1.64000b,mp4a.40.2') + '"';
async function fill(video, files) {
  const source = new MediaSource();
  video.src = URL.createObjectURL(source);
  await new Promise((done) => source.addEventListener('sourceopen', done, { once: true }));
  const buffers = files.map((path) => source.addSourceBuffer(type(path)));
  const bodies = await Promise.all(files.map((path) => fetch(path).then((r) => r.arrayBuffer())));
  await Promise.all(bodies.map((body, n) => new Promise((done) => { buffers[n].addEventListener('updateend', done, { once: true }); buffers[n].appendBuffer(body); })));
}
function play(n) { players.forEach((video, index) => { if (index === n - 1) video.play(); else video.pause(); }); }
window.show = (n) => { play(n); history.pushState({}, '', '${SCRIPT_FEED_PATH}/' + n); };
addEventListener('popstate', () => play(Number(location.pathname.split('/').pop())));
(async () => {
  for (const [n, { files }] of videos.entries()) await fill(players[n], files);
  play(1);
  document.body.dataset.done = 'true';
})();`,
  );
}

const MPD = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
<Period><AdaptationSet mimeType="video/mp4"><Representation id="720" bandwidth="100000" width="160" height="90" codecs="avc1.640014,mp4a.40.2">
<BaseURL>media/movie-720.mp4</BaseURL><SegmentBase indexRange="1279-1400"><Initialization range="0-1278"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`;
const MASTER = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90,CODECS="avc1.640014,mp4a.40.2"
high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=100000,RESOLUTION=160x90,CODECS="avc1.640014,mp4a.40.2"
low/index.m3u8
`;
const MEDIA = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="main.mp4",BYTERANGE="1279@0"
#EXTINF:2,
#EXT-X-BYTERANGE:4000@1279
main.mp4
#EXT-X-ENDLIST
`;

const VTT = 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n';

/** A track file whose header (`mvex/mehd`) names another length. */
export function feedTrack(file: Uint8Array, seconds: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(file);
  const mehd = Buffer.from(out.buffer).indexOf('mehd');
  new DataView(out.buffer).setUint32(mehd + 8, seconds * 1000);
  return out;
}

/** Need the page's cookie and Referer. */
const GUARDED = new Set<string>([SCRIPT_PROTECTED_PATH, SCRIPT_PICTURE_PATH, SCRIPT_SOUND_PATH]);

export function createScriptFilesRouter(files: SyntheticFiles): (pathname: string, request?: DemoRequest) => FixtureResponse | undefined {
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>([
    [SCRIPT_PROTECTED_PATH, paddedMp4(files.mp4FastStart, 100)],
    [SCRIPT_WORKER_PATH, paddedMp4(files.mp4Fragmented, 200)],
    ...SCRIPT_SIGNED_PATHS.map((path): [string, Uint8Array<ArrayBuffer>] => [path, paddedMp4(files.mp4FastStart, 300)]),
    [SCRIPT_PICTURE_PATH, files.mp4PictureOnly],
    [SCRIPT_SOUND_PATH, files.mp4SoundOnly],
    [SCRIPT_QUALITY_PATHS[0], paddedMp4(files.mp4PictureOnly, 3000)],
    [SCRIPT_QUALITY_PATHS[1], paddedMp4(files.mp4PictureOnly, 60)],
    [SCRIPT_QUALITY_SOUND_PATH, paddedMp4(files.mp4SoundOnly, 60)],
    [SCRIPT_CUT_PATHS[0], feedTrack(files.mp4PictureOnly, 12)],
    [SCRIPT_CUT_PATHS[1], feedTrack(files.mp4SoundOnly, 12)],
    [SCRIPT_EFFECT_PATH, paddedMp4(files.mp4PictureOnly, 50)],
    [SCRIPT_CAPTIONS_PATH, new TextEncoder().encode(VTT)],
    ...Array.from({ length: SEGMENTS }, (_, n): [string, Uint8Array<ArrayBuffer>] => [scriptSegmentPath(n), firstFragment(files.mp4Fragmented)]),
    [SCRIPT_DASH_FILE_PATH, paddedMp4(files.mp4Fragmented, 400)],
    [SCRIPT_HLS_FILE_PATH, paddedMp4(files.mp4Fragmented, 500)],
    ...SCRIPT_FEED_VIDEOS.flatMap(({ seconds, files: paths }) =>
      paths.map((path): [string, Uint8Array<ArrayBuffer>] => [
        path,
        path.includes('two-') ? feedTrack(path.includes('sound') ? files.mp4SoundOnly : files.mp4PictureOnly, seconds) : withLength(files.mp4Fragmented, seconds * 1000),
      ]),
    ),
  ]);
  const text = (contentType: string, body: string): FixtureResponse => ({ status: 200, contentType, body });
  return (pathname, request) => {
    if (pathname === SCRIPT_PAGE_PATH) return page();
    if (pathname === SCRIPT_CUT_PAGE_PATH) return cutPage();
    if (pathname === SCRIPT_STREAMS_PAGE_PATH) return streamsPage();
    if (pathname.startsWith(`${SCRIPT_FEED_PATH}/`)) return feedPage();
    if (pathname === SCRIPT_DASH_PATH) return text('application/dash+xml', MPD);
    if (pathname === SCRIPT_HLS_PATH) return text('application/vnd.apple.mpegurl', MASTER);
    if (/^\/files\/script\/hls\/(?:low|high)\/index\.m3u8$/.test(pathname)) return text('application/vnd.apple.mpegurl', MEDIA);
    const body = bodies.get(pathname);
    if (!body) return undefined;
    if (GUARDED.has(pathname) && !(request?.referer?.endsWith(SCRIPT_PAGE_PATH) === true && request.cookie?.includes(SCRIPT_COOKIE) === true)) {
      return { status: 403, contentType: 'text/plain', body: 'Forbidden' };
    }
    const query = new URLSearchParams(request?.search);
    const start = query.get('bytestart');
    const end = query.get('byteend');
    const response = start !== null && end !== null ? { status: 200, contentType: 'video/mp4', body: body.subarray(Number(start), Number(end) + 1) } : serveFile(body, 'video/mp4', request?.range);
    const late = pathname === SCRIPT_CUT_PATHS[1] && request?.range === 'bytes=0-1278' ? { delayMs: 10_000 } : {};
    return { ...response, ...late, headers: { ...response.headers, 'access-control-allow-origin': '*' } };
  };
}
