/**
 * Progressive files of the fixture site (0.3.0): real MP4 and WebM files
 * (tests/fixtures/media/synthetic-files.ts) played by <video> elements on
 * /files, served the way file servers and CDNs do: byte ranges (206 with
 * Content-Range), a redirect to the real location, a file that needs the
 * page as Referer, and an .mp4 fetched by script the way Media Source
 * Extensions players fetch segments (never a video of its own).
 *
 * Shared by the manual server (scripts/fixture-server.ts), the end-to-end
 * tests and the progressive detection integration test. Pure: the files are
 * injected. Plain relative imports only (scripts/fixture-server.ts runs this in Node).
 */
import type { DemoRequest } from './download-routes.ts';
import type { FixtureResponse } from './fixture-routes.ts';
import { withLength, type SyntheticFiles } from './media/synthetic-files.ts';

export const PROGRESSIVE_PAGE_PATH = '/files';

export interface ProgressiveFixture {
  /** What the page's <video> element points at. */
  path: string;
  /** The element's title attribute (what the popup should show). */
  title: string;
  container: 'mp4' | 'webm';
  /** Bytes of the file actually served. */
  file: keyof SyntheticFiles;
  note: string;
}

export const PROGRESSIVE_FILES: readonly ProgressiveFixture[] = [
  { path: '/files/sample.mp4', title: 'MP4 sample', container: 'mp4', file: 'mp4FastStart', note: 'MP4 with its index first (faststart), byte ranges' },
  { path: '/files/sample.webm', title: 'WebM sample', container: 'webm', file: 'webm', note: 'WebM (VP8 + Opus) in a <source type="video/webm">' },
  {
    path: '/files/protected.mp4',
    title: 'Referer-protected MP4',
    container: 'mp4',
    file: 'mp4',
    note: 'Answers 403 without this page as Referer: listed as ready only if the extension replays it',
  },
  {
    path: '/files/go/redirect.mp4',
    title: 'Redirected MP4',
    container: 'mp4',
    file: 'mp4Fragmented',
    note: 'Redirects (302) to /files/cdn/redirect-target.mp4, a fragmented MP4: listed once',
  },
];

export const REDIRECT_TARGET_PATH = '/files/cdn/redirect-target.mp4';
/** Fetched by the page's script like an MSE player's segment: must not be listed. */
export const MSE_SEGMENT_PATH = '/files/mse/chunk-1.mp4';

/**
 * A page with one slow file (6 MiB at 1 MiB/s, byte ranges, ETag): a download
 * that takes a few seconds, to cancel, retry and interrupt by closing Chrome.
 */
export const SLOW_PAGE_PATH = '/files/slow';
export const SLOW_FILE_PATH = '/files/slow/movie.mp4';
export const SLOW_FILE_TITLE = 'Slow MP4';
export const SLOW_BYTES_PER_SECOND = 1024 * 1024;
const SLOW_FILE_BYTES = 6 * 1024 * 1024;

/** The slow file's bytes: the faststart MP4 followed by padding (players and Chrome do not mind). */
export function slowFileBytes(files: SyntheticFiles): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(SLOW_FILE_BYTES);
  out.set(files.mp4FastStart);
  return out;
}

/**
 * A page with one slow file that needs the page as Referer (24 MiB at 4 MiB/s,
 * byte ranges, a strong ETag honoured in If-Range): Chrome's own download is
 * refused, so the engine fetches it (0.3.0) and, interrupted, continues it
 * with a Range request (0.6.0). Bigger than the engine's 8 MiB write parts,
 * so some of it is on disk when Chrome is killed.
 */
export const SLOW_PROTECTED_PAGE_PATH = '/files/slow-protected';
export const SLOW_PROTECTED_FILE_PATH = '/files/slow-protected/movie.mp4';
export const SLOW_PROTECTED_TITLE = 'Slow protected MP4';
export const SLOW_PROTECTED_ETAG = '"slow-protected-v1"';
const SLOW_PROTECTED_BYTES = 24 * 1024 * 1024;
const SLOW_PROTECTED_RATE = 4 * 1024 * 1024;

/** The slow protected file's bytes: the faststart MP4 followed by padding. */
export function slowProtectedBytes(files: SyntheticFiles): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(SLOW_PROTECTED_BYTES);
  out.set(files.mp4FastStart);
  for (let at = files.mp4FastStart.byteLength; at < out.length; at++) out[at] = at % 251; // not all zeros: misplaced bytes show
  return out;
}

/**
 * A page with one real video and two things the junk filter (1.1.0) hides: a 2-second, 160×90
 * hover preview under a `previews` path, and an ad served by a known ad host (the e2e Chrome
 * resolves JUNK_AD_HOST to the fixture site). The real video is an HLS master of unknown length.
 */
export const JUNK_PAGE_PATH = '/files/junk';
export const JUNK_VIDEO_PATH = '/junk/movie/master.m3u8';
export const JUNK_PREVIEW_PATH = '/files/junk/previews/hover-1.mp4';
export const JUNK_AD_PATH = '/files/junk/ad-creative.mp4';
/** On the junk filter's ad host list; not on Chrome's HSTS preload list, so plain http works. */
export const JUNK_AD_HOST = 'ads.stickyadstv.com';

function junkPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab junk filter</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1>A video, a hover preview and an ad</h1>
<p>The popup should list one video (the HLS stream) and say that 2 ads or previews are hidden.</p>
<video title="Hover preview" src="${JUNK_PREVIEW_PATH}" preload="auto" muted width="160"></video>
<div id="ad"></div>
<script>
fetch('${JUNK_VIDEO_PATH}').then((r) => r.text());
const ad = document.createElement('video');
ad.title = 'Sponsored';
ad.muted = true;
ad.preload = 'auto';
ad.src = 'http://${JUNK_AD_HOST}:' + location.port + '${JUNK_AD_PATH}';
document.getElementById('ad').append(ad);
</script>
</body></html>`;
}

/**
 * Links signed anew on every request (1.6.2): each answer redirects to an address with a new time and
 * signature in its path, so what the player loads is another address than what a check of the link
 * finds. A video of the site, an ad of Google's as measured (the e2e Chrome resolves the hosts to the
 * fixture site), and a file of the same host that is no ad.
 */
export const SIGNED_PAGE_PATH = '/files/signed';
export const SIGNED_VIDEO_PATH = '/files/signed/go/talk.mp4';
export const SIGNED_TITLE = 'A signed talk';
export const SIGNED_AD_HOST = 'redirector.gvt1.com';
export const SIGNED_AD_PATH = '/files/signed/videoplayback/id/6bf0a1/itag/22/source/dclk_video_ads/acao/yes/file/file.mp4';
export const SIGNED_OTHER_PATH = '/files/signed/edgedl/film.mp4';
const SIGNED_TARGET = /^\/files\/signed\/t\d+\/s[0-9a-f]+\/talk\.mp4$/;
const SIGNED_AD_TARGET = /^\/files\/signed\/videoplayback\/id\/6bf0a1\/itag\/22\/source\/dclk_video_ads\/expire\/\d+\/signature\/[0-9A-F]+\/file\/file\.mp4$/;

function signedPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab signed links</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1>Links signed anew on every request</h1>
<p>The popup should list the talk and the film once each, and hide one ad. <button onclick="again()">Load all again</button> changes nothing.</p>
<div id="players"></div>
<script>
const at = 'http://${SIGNED_AD_HOST}:' + location.port;
const players = [['${SIGNED_VIDEO_PATH}', '${SIGNED_TITLE}'], [at + '${SIGNED_AD_PATH}', ''], [at + '${SIGNED_OTHER_PATH}', 'A film']].map(([src, title]) => {
  const video = document.createElement('video');
  if (title) video.title = title;
  video.muted = true;
  video.preload = 'auto';
  video.width = 240;
  video.src = src;
  document.getElementById('players').append(video);
  return video;
});
const again = () => players.forEach((video) => video.load());
</script>
</body></html>`;
}

/**
 * Back and Forward (1.2.1): a single-page site whose pages each play one video (/files/history/watch/N,
 * another page opened with history.pushState, Back and Forward with popstate) and a page without
 * a video. They may be kept in Chrome's back/forward cache: no `no-store`.
 */
export const HISTORY_WATCH_PATH = '/files/history/watch';
export const HISTORY_PLAIN_PATH = '/files/history/plain';
export const historyVideoPath = (n: number): string => `/files/history/video-${n}.mp4`;

function historyWatchPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab single-page site</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1 id="heading"></h1>
<p>Each page of this site plays its own video; <button onclick="openVideo(2)">Video 2</button> opens another page without loading a new document.
After Back and Forward the popup should list only the video of the page shown.</p>
<div id="player"></div>
<script>
function show() {
  const n = location.pathname.split('/').pop();
  document.getElementById('heading').textContent = 'Video ' + n;
  const video = document.createElement('video');
  video.title = 'Video ' + n;
  video.muted = true;
  video.preload = 'auto';
  video.width = 320;
  video.src = '/files/history/video-' + n + '.mp4';
  document.getElementById('player').replaceChildren(video);
}
window.openVideo = (n) => {
  history.pushState({}, '', '${HISTORY_WATCH_PATH}/' + n);
  show();
};
addEventListener('popstate', show);
show();
</script>
</body></html>`;
}

const HISTORY_PLAIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab page without a video</title></head>
<body style="font:14px system-ui"><p>No video here. Go Back: the popup should list the video of the page before again.</p></body></html>`;

/**
 * A site whose own service worker answers its page loads (1.2.1): `webRequest` sees no main-frame
 * response for them. Pages /files/sw-site/N each play video N; the worker passes page loads on
 * with `fetch` and leaves every other request alone.
 */
export const SW_SITE_PATH = '/files/sw-site';
const SW_SITE_WORKER = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request));
});`;

function swSitePage(n: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab site with a service worker</title></head>
<body style="font:14px system-ui"><h1>Video ${n}</h1>
<p>This site's service worker answers its page loads, so the extension sees no page load on the network.
<a href="${SW_SITE_PATH}/${Number(n) + 1}">Next video</a></p>
<video title="Video ${n}" src="/files/history/video-${n}.mp4" preload="auto" muted width="320"></video>
<script>navigator.serviceWorker.register('${SW_SITE_PATH}/sw.js');</script>
</body></html>`;
}

/** Pages Chrome may keep in its back/forward cache. */
const CACHEABLE_PAGE = { 'cache-control': 'no-cache' };

const CONTENT_TYPES = { mp4: 'video/mp4', webm: 'video/webm' } as const;

function page(): string {
  const videos = PROGRESSIVE_FILES.map((fixture) =>
    fixture.container === 'webm'
      ? `<figure><video title="${fixture.title}" preload="auto" muted controls width="320"><source src="${fixture.path}" type="video/webm"></video><figcaption>${fixture.note}</figcaption></figure>`
      : `<figure><video title="${fixture.title}" src="${fixture.path}" preload="auto" muted controls width="320"></video><figcaption>${fixture.note}</figcaption></figure>`,
  ).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab progressive files</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1>Progressive MP4 / WebM files</h1>
<p>Each video below is one plain file played by a &lt;video&gt; element. Open the StreamGrab popup on this tab:
it should list the ${PROGRESSIVE_FILES.length} files below, once each, and not the .mp4 this page fetches by script (${MSE_SEGMENT_PATH}).</p>
${videos}
<script>fetch('${MSE_SEGMENT_PATH}').then((r) => r.arrayBuffer());</script>
</body></html>`;
}

/** The first media segment of a fragmented MP4: from its first `moof` on. */
export function firstFragment(file: Uint8Array): Uint8Array<ArrayBuffer> {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = 0;
  while (at + 8 <= file.byteLength && String.fromCharCode(...file.subarray(at + 4, at + 8)) !== 'moof') at += view.getUint32(at);
  return new Uint8Array(file.subarray(at));
}

/** A file with byte-range support, as static file servers answer. */
export function serveFile(body: Uint8Array<ArrayBuffer>, contentType: string, range: string | undefined): FixtureResponse {
  const size = body.byteLength;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range?.trim() ?? '');
  if (!match || (match[1] === '' && match[2] === '')) {
    return { status: 200, contentType, body, headers: { 'accept-ranges': 'bytes', 'content-length': String(size) } };
  }
  let start: number;
  let end: number;
  if (match[1] === '') {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) {
    return { status: 416, contentType: 'text/plain', body: '', headers: { 'content-range': `bytes */${size}` } };
  }
  const part = body.subarray(start, end + 1);
  return {
    status: 206,
    contentType,
    body: part,
    headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(part.byteLength) },
  };
}

/** The same video as a file of its own, `n` bytes of filler longer: one file under two links is one video (1.6.2). */
export function anotherFile(file: Uint8Array<ArrayBuffer>, container: 'mp4' | 'webm', n: number): Uint8Array<ArrayBuffer> {
  // An MP4 `free` box, or a WebM Void element.
  const head = container === 'mp4' ? [0, 0, 0, 8 + n, 0x66, 0x72, 0x65, 0x65] : [0xec, 0x80 + n];
  const out = new Uint8Array(file.length + head.length + n);
  out.set(file);
  out.set(head, file.length);
  return out;
}

/** True when the request comes from (or replays the Referer of) this page (the /files page by default). */
function fromFilesPage(referer: string | undefined, page = PROGRESSIVE_PAGE_PATH): boolean {
  if (referer === undefined) return false;
  try {
    return new URL(referer).pathname === page;
  } catch {
    return false;
  }
}

export function createProgressiveRouter(files: SyntheticFiles): (pathname: string, request?: DemoRequest) => FixtureResponse | undefined {
  const forbidden: FixtureResponse = { status: 403, contentType: 'text/plain', body: 'Forbidden: open the video on its page' };
  const slow = slowFileBytes(files);
  const mseSegment = firstFragment(files.mp4Fragmented);
  const slowProtected = slowProtectedBytes(files);
  const junkAd = anotherFile(files.mp4FastStart, 'mp4', 1);
  /** Longer than a preview; the talk and the film have one size. */
  const [signedTalk, signedFilm] = [withLength(files.mp4Fragmented, 26_000), withLength(files.mp4Fragmented, 40_000)];
  const signedAd = anotherFile(signedTalk, 'mp4', 1);
  let signed = 0;
  const moved = (location: string): FixtureResponse => ({ status: 302, contentType: 'text/plain', body: '', headers: { location, 'cache-control': 'no-store' } });
  return (pathname, request) => {
    if (pathname === PROGRESSIVE_PAGE_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: page() };
    if (pathname === SLOW_PAGE_PATH) {
      const body = `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab slow file</title></head>
<body style="font:14px system-ui"><video title="${SLOW_FILE_TITLE}" src="${SLOW_FILE_PATH}" preload="metadata" muted controls width="320"></video>
<p>A ${SLOW_FILE_BYTES / 1024 ** 2} MiB file served at ${SLOW_BYTES_PER_SECOND / 1024 ** 2} MiB/s: to cancel, retry, or close Chrome during the download.</p></body></html>`;
      return { status: 200, contentType: 'text/html; charset=utf-8', body };
    }
    if (pathname === SLOW_FILE_PATH) {
      // Validators let Chrome resume the download (If-Range) where it stopped.
      const response = serveFile(slow, 'video/mp4', request?.range);
      return { ...response, headers: { ...response.headers, etag: '"slow-v1"', 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }, bytesPerSecond: SLOW_BYTES_PER_SECOND };
    }
    if (pathname === SLOW_PROTECTED_PAGE_PATH) {
      const body = `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab slow protected file</title></head>
<body style="font:14px system-ui"><video title="${SLOW_PROTECTED_TITLE}" src="${SLOW_PROTECTED_FILE_PATH}" preload="metadata" muted controls width="320"></video>
<p>A ${SLOW_PROTECTED_BYTES / 1024 ** 2} MiB file served at ${SLOW_PROTECTED_RATE / 1024 ** 2} MiB/s, only with this page as Referer: the extension fetches it, and continues it after an interruption.</p></body></html>`;
      return { status: 200, contentType: 'text/html; charset=utf-8', body };
    }
    if (pathname === SLOW_PROTECTED_FILE_PATH) {
      if (!fromFilesPage(request?.referer, SLOW_PROTECTED_PAGE_PATH)) return forbidden;
      // If-Range: the range only while the ETag still matches, else the whole file.
      const range = request?.ifRange === undefined || request.ifRange === SLOW_PROTECTED_ETAG ? request?.range : undefined;
      const response = serveFile(slowProtected, 'video/mp4', range);
      return { ...response, headers: { ...response.headers, etag: SLOW_PROTECTED_ETAG }, bytesPerSecond: SLOW_PROTECTED_RATE };
    }
    if (pathname.startsWith(`${HISTORY_WATCH_PATH}/`)) {
      return { status: 200, contentType: 'text/html; charset=utf-8', body: historyWatchPage(), headers: CACHEABLE_PAGE };
    }
    if (pathname === `${SW_SITE_PATH}/sw.js`) return { status: 200, contentType: 'text/javascript; charset=utf-8', body: SW_SITE_WORKER };
    const swPage = /^\/files\/sw-site\/(\d+)$/.exec(pathname);
    if (swPage?.[1] !== undefined) return { status: 200, contentType: 'text/html; charset=utf-8', body: swSitePage(swPage[1]) };
    if (pathname === HISTORY_PLAIN_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: HISTORY_PLAIN_PAGE, headers: CACHEABLE_PAGE };
    if (/^\/files\/history\/video-\d+\.mp4$/.test(pathname)) return serveFile(files.mp4FastStart, 'video/mp4', request?.range);
    if (pathname === JUNK_PAGE_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: junkPage() };
    if (pathname === JUNK_PREVIEW_PATH || pathname === JUNK_AD_PATH) return serveFile(pathname === JUNK_AD_PATH ? junkAd : files.mp4FastStart, 'video/mp4', request?.range);
    if (pathname === SIGNED_PAGE_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: signedPage() };
    if (pathname === SIGNED_VIDEO_PATH || pathname === SIGNED_AD_PATH) {
      const [time, signature] = [1_766_000_000 + (signed += 1), (signed * 7919).toString(16)];
      return moved(pathname === SIGNED_VIDEO_PATH ? `/files/signed/t${time}/s${signature}/talk.mp4` : pathname.replace('/acao/yes/', `/expire/${time}/signature/${signature.toUpperCase()}/`));
    }
    if (SIGNED_TARGET.test(pathname)) return serveFile(signedTalk, 'video/mp4', request?.range);
    if (SIGNED_AD_TARGET.test(pathname)) return serveFile(signedAd, 'video/mp4', request?.range);
    if (pathname === SIGNED_OTHER_PATH) return serveFile(signedFilm, 'video/mp4', request?.range);
    if (pathname === MSE_SEGMENT_PATH) return serveFile(mseSegment, 'video/mp4', request?.range);
    if (pathname === REDIRECT_TARGET_PATH) return serveFile(files.mp4Fragmented, 'video/mp4', request?.range);
    const fixture = PROGRESSIVE_FILES.find((candidate) => candidate.path === pathname);
    if (!fixture) return undefined;
    if (pathname === '/files/go/redirect.mp4') {
      return { status: 302, contentType: 'text/plain', body: '', headers: { location: REDIRECT_TARGET_PATH } };
    }
    if (pathname === '/files/protected.mp4' && !fromFilesPage(request?.referer)) return forbidden;
    return serveFile(files[fixture.file], CONTENT_TYPES[fixture.container], request?.range);
  };
}
