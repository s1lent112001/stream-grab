/**
 * A page that keeps the files of its videos in its own data beside each player (1.6.1), as pages built
 * with a component library do: `/files/data`. The shapes are those found on real sites:
 *
 * 1. a list of picture files, each with links to two hosts, and a list of sound files; beside them the
 *    next videos, loaded ahead;
 * 2. one list of whole files;
 * 3. a DASH manifest as text.
 *
 * `/files/data/qualities` (PAGE_LIES) names, beside one good file, files that are not what it says and
 * a link that sends on to another site; its links can expire.
 *
 * `/files/data/slow-sound` (PAGE_SLOW, 1.6.2): players with whole small files, and data that names a larger
 * picture and its sound, which the server takes its time to answer.
 *
 * Each player loads one quality only. The data also holds what a page should not get away with: links
 * to another site, over plain HTTP, to an address, and objects that throw when they are read.
 *
 * It needs HTTPS and hosts of one site (`PAGE_DATA_HOSTS`, mapped to this machine by the end-to-end
 * tests). Pure: the files are injected. Plain relative imports only (scripts/fixture-server.ts runs this in Node).
 */
import type { DemoRequest } from './download-routes.ts';
import type { FixtureResponse } from './fixture-routes.ts';
import { withLength, type SyntheticFiles } from './media/synthetic-files.ts';
import { serveFile } from './progressive-routes.ts';
import { feedTrack, paddedMp4 } from './script-files-routes.ts';

export const PAGE_DATA_PATH = '/files/data';
export const PAGE_DATA_HOSTS = { page: 'www.streamgrab-fixture.com', cdn: ['v1.streamgrab-fixture.com', 'v2.streamgrab-fixture.com'], other: 'bank.other-fixture.org' } as const;
const MEDIA = '/files/data-media/';
export const PAGE_DATA_WEBM_PATH = `${MEDIA}player.webm`;

/** `loads`: what the player asks for, `adds`: with this added to the link; `names`: the other files the page's data names. */
export const PAGE_DATA_VIDEOS = [
  { seconds: 9, adds: '', loads: ['one-picture-360', 'one-sound'], names: ['one-picture-720', 'one-sound-low'] },
  { seconds: 11, adds: '&player_id=v0d00f&retry=0', loads: ['two-360'], names: ['two-720'] },
  { seconds: 13, adds: '', loads: ['three-picture-360', 'three-sound'], names: ['three-picture-720'] },
] as const;
/** One player; of the files its page names only `good` is what the page says. */
export const PAGE_LIES_PATH = '/files/data/qualities';
export const PAGE_LIES = { seconds: 17, loads: ['lies-picture-360', 'lies-sound'], good: 'lies-picture-720', moved: 'lies-picture-1080', long: 'lies-picture-1440', text: 'lies-picture-480' } as const;
/** Asked for, it makes the links signed so far send on to the other site, as `moved` always does. */
export const PAGE_LIES_EXPIRE_PATH = '/files/data/expire';
/** Where those links lead: nothing may ever ask for it. */
export const PAGE_LIES_TARGET_PATH = `${MEDIA}account.mp4`;
/** Each player loads a whole file; the page names a larger picture and the sound for it, answered after `PAGE_SLOW_MS`. */
export const PAGE_SLOW_PATH = '/files/data/slow-sound';
export const PAGE_SLOW = [
  { seconds: 19, loads: ['slow-one-360'], names: ['slow-one-picture-720', 'slow-one-sound'] },
  { seconds: 23, loads: ['slow-two-360'], names: ['slow-two-picture-720', 'slow-two-sound'] },
] as const;
const PAGE_SLOW_MS = 4_000;
/** Set by the page for all hosts of its site. */
export const PAGE_DATA_COOKIE = 'data_pass=secret';
export const pageDataLink = (name: string, host: string = PAGE_DATA_HOSTS.cdn[0]): string => `https://${host}${MEDIA}${name}.mp4?sig=fixture`;

const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT13S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>
<AdaptationSet contentType="video" mimeType="video/mp4">${[360, 720]
  .map((height) => `<Representation id="v${height}" bandwidth="${height}000" width="${(height * 16) / 9}" height="${height}" codecs="avc1.64001f"><BaseURL>${pageDataLink(`three-picture-${height}`)}</BaseURL><SegmentBase indexRange="1279-1400"><Initialization range="0-1278"/></SegmentBase></Representation>`)
  .join('')}</AdaptationSet>
<AdaptationSet contentType="audio" mimeType="audio/mp4"><Representation id="a" bandwidth="64000" codecs="mp4a.40.2"><BaseURL>${pageDataLink('three-sound')}</BaseURL><SegmentBase indexRange="700-800"/></Representation></AdaptationSet>
</Period></MPD>`;

/** Fills a player from files by Media Source, as such pages do. */
const PLAYER = `
const codecs = (name) => 'video/mp4; codecs="' + (name.includes('sound') ? 'mp4a.40.2' : name.includes('picture') ? 'avc1.64000b' : 'avc1.64000b,mp4a.40.2') + '"';
// Chrome for Testing 116 has no H.264: the files are loaded all the same, and a WebM of the same length plays.
const h264 = MediaSource.isTypeSupported('video/mp4; codecs="avc1.64000b"');
async function fill(video, names, seconds, adds = '') {
  const source = new MediaSource();
  video.src = URL.createObjectURL(source);
  await new Promise((done) => source.addEventListener('sourceopen', done, { once: true }));
  const buffers = h264 ? names.map((name) => source.addSourceBuffer(codecs(name))) : [source.addSourceBuffer('video/webm; codecs="vp8,opus"')];
  let bodies = await Promise.all(names.map((name) => fetch(link(name) + adds, { credentials: 'include' }).then((r) => r.arrayBuffer())));
  if (!h264) bodies = [await fetch('${PAGE_DATA_WEBM_PATH}').then((r) => r.arrayBuffer())];
  await Promise.all(bodies.map((body, n) => new Promise((done) => { buffers[n].addEventListener('updateend', done, { once: true }); buffers[n].appendBuffer(body); })));
  if (!h264) source.duration = seconds;
}`;

const html = (title: string, text: string, script: string): FixtureResponse => ({
  status: 200,
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font:14px system-ui;margin:24px"><h1>Files named by the page</h1>
<p>${text}</p><script>${script}</script></body></html>`,
});

function page(): FixtureResponse {
  const script = `
const link = (name, host = '${PAGE_DATA_HOSTS.cdn[0]}') => 'https://' + host + '${MEDIA}' + name + '.mp4?sig=fixture';
const both = (name) => [link(name), link(name, '${PAGE_DATA_HOSTS.cdn[1]}')];
const videos = ${JSON.stringify(PAGE_DATA_VIDEOS)};
window.trapped = 0;
const trap = { enumerable: true, get() { window.trapped += 1; return link('trap'); } };
const hostile = () => ({
  angry: new Proxy({}, { getPrototypeOf() { throw new Error('page trap'); }, ownKeys() { throw new Error('page trap'); } }),
  getter: Object.defineProperty({}, 'url', trap), node: document.body, page: window,
});
const data = [
  { children: [{ props: { source: {
      playUrl: link('one-picture-360'),
      qualities: [
        { bitrate: 360000, codec: 'h264', address: { Width: 640, Height: 360, UrlList: both('one-picture-360') } },
        { bitrate: 720000, codec: 'h264', address: { Width: 1280, Height: 720, UrlList: both('one-picture-720') } },
        { bitrate: 900000, codec: 'h264', address: { Width: 1920, Height: 1080, UrlList: ['https://${PAGE_DATA_HOSTS.other}/pay?to=page', 'http://${PAGE_DATA_HOSTS.cdn[0]}${MEDIA}plain.mp4', 'https://127.0.0.1/router'] } },
      ],
      sounds: [{ mediaType: 'audio', bitrate: 64000, url: both('one-sound') }, { mediaType: 'audio', bitrate: 32000, url: both('one-sound-low') }],
      subtitles: [{ url: link('subtitles'), size: 1800, format: 'webvtt' }],
    }, next: [{ width: 640, height: 360, url: link('two-360'), qualities: [{ height: 360, url: link('two-360') }, { height: 720, url: link('two-720') }] }], hostile: hostile() } }] },
  { children: { props: { sources: [{ src: link('two-360'), type: 'video/mp4', label: '360p' }, { src: link('two-720'), type: 'video/mp4', label: '720p' }], hostile: hostile() } } },
  { children: { props: { manifest: ${JSON.stringify(manifest)}, hostile: hostile() } } },
];
data[0].self = data[0];
${PLAYER}
window.errors = [];
addEventListener('error', (event) => window.errors.push(event.message));
(async () => {
  for (const [n, { loads, seconds, adds }] of videos.entries()) {
    const item = document.createElement('article');
    item.innerHTML = '<div><video muted width="320" height="180"></video></div>';
    document.body.append(item);
    const video = item.querySelector('video');
    video.muted = true;
    (n === 0 ? item : video.parentElement)['__props$' + Math.random().toString(36).slice(2)] = data[n];
    await fill(video, loads, seconds, adds);
    await video.play();
    await new Promise((done) => setTimeout(done, 700));
  }
  document.body.dataset.done = 'true';
})();`;
  return html('StreamGrab page data', "Each player loads one quality; the page's own data names the others.", script);
}

function liesPage(): FixtureResponse {
  const { seconds, loads, good, moved, long, text } = PAGE_LIES;
  return html(
    'StreamGrab page that lies',
    "Of the qualities the page's data names, one is what it says.",
    `
let sig = 'first';
const link = (name) => 'https://${PAGE_DATA_HOSTS.cdn[0]}${MEDIA}' + name + '.mp4?sig=' + sig;
const names = ${JSON.stringify([[loads[0], 360], [good, 720], [moved, 1080], [long, 1440], [text, 480]])};
const data = () => ({ children: { props: { source: {
  qualities: names.map(([name, height]) => ({ bitrate: height * 1000, codec: 'h264', width: height * 16 / 9, height, url: link(name) })),
  sounds: [{ mediaType: 'audio', bitrate: 64000, url: link('${loads[1]}') }],
} } } });
${PLAYER}
(async () => {
  const item = document.createElement('article');
  item.innerHTML = '<div><video muted width="320" height="180"></video></div>';
  document.body.append(item);
  const video = item.querySelector('video');
  video.muted = true;
  const key = '__props$' + Math.random().toString(36).slice(2);
  item[key] = data();
  /** The page signs its links anew, as after it asked its server for the video again. */
  window.sign = (next) => { sig = next; item[key] = data(); };
  await fill(video, ${JSON.stringify(loads)}, ${seconds});
  await video.play();
  document.body.dataset.done = 'true';
})();`,
  );
}

function slowPage(): FixtureResponse {
  return html(
    'StreamGrab slow sound',
    `The larger quality's sound is answered after ${PAGE_SLOW_MS / 1000} seconds.`,
    `
const link = (name) => 'https://${PAGE_DATA_HOSTS.cdn[0]}${MEDIA}' + name + '.mp4?sig=fixture';
${PLAYER}
(async () => {
  for (const { seconds, loads, names } of ${JSON.stringify(PAGE_SLOW)}) {
    const item = document.createElement('article');
    item.innerHTML = '<div><video muted width="320" height="180"></video></div>';
    document.body.append(item);
    const video = item.querySelector('video');
    video.muted = true;
    item['__props$' + Math.random().toString(36).slice(2)] = { children: { props: { source: {
      qualities: [[loads[0], 360], [names[0], 720]].map(([name, height]) => ({ bitrate: height * 1000, codec: 'h264', width: height * 16 / 9, height, url: link(name) })),
      sounds: [{ mediaType: 'audio', bitrate: 64000, url: link(names[1]) }],
    } } } };
    await fill(video, loads, seconds);
    await video.play();
  }
  document.body.dataset.done = 'true';
})();`,
  );
}

export function createPageDataRouter(files: SyntheticFiles): (pathname: string, request?: DemoRequest) => FixtureResponse | undefined {
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>();
  const put = (name: string, seconds: number, padding: number): void => {
    const large = /-(?:7|10|14)\d+$/.test(name);
    const file = name.includes('sound')
      ? feedTrack(files.mp4SoundOnly, seconds)
      : name.includes('picture')
        ? feedTrack(large ? files.mp4LargePictureOnly : files.mp4PictureOnly, seconds)
        : withLength(large ? files.mp4Large : files.mp4Fragmented, seconds * 1000);
    bodies.set(`${MEDIA}${name}.mp4`, paddedMp4(file, padding));
  };
  for (const { seconds, loads, names } of PAGE_DATA_VIDEOS) for (const [n, name] of [...loads, ...names].entries()) put(name, seconds, 100 * (n + 1));
  for (const [n, name] of [...PAGE_LIES.loads, PAGE_LIES.good].entries()) put(name, PAGE_LIES.seconds, 1000 + 100 * n);
  put(PAGE_LIES.long, 40, 2000);
  for (const [n, { seconds, loads, names }] of PAGE_SLOW.entries()) for (const [m, name] of [...loads, ...names].entries()) put(name, seconds, 4000 + 100 * (3 * n + m));
  const slow = new Set<string>(PAGE_SLOW.map(({ names }) => names[1]));
  put('account', PAGE_LIES.seconds, 3000);
  /** Links with this signature lead to the other site from now on. */
  let expired = '';
  return (pathname, request) => {
    if (pathname === PAGE_DATA_PATH) return page();
    if (pathname === PAGE_LIES_PATH) return { ...liesPage(), headers: { 'set-cookie': `${PAGE_DATA_COOKIE}; Domain=streamgrab-fixture.com; Path=/; SameSite=None; Secure` } };
    if (pathname === PAGE_SLOW_PATH) return slowPage();
    if (pathname === PAGE_LIES_EXPIRE_PATH) {
      expired = 'first';
      return { status: 200, contentType: 'text/plain', body: 'expired' };
    }
    if (pathname === PAGE_DATA_WEBM_PATH) return serveFile(files.webm, 'video/webm', request?.range);
    // With credentials, so for one origin by name.
    const cors = { 'access-control-allow-origin': request?.origin ?? '*', 'access-control-allow-credentials': 'true' };
    const name = pathname.startsWith(MEDIA) ? pathname.slice(MEDIA.length, -'.mp4'.length) : '';
    const sig = new URLSearchParams(request?.search).get('sig');
    if (name === PAGE_LIES.moved || (name === PAGE_LIES.good && sig === expired)) {
      return { status: 302, contentType: 'text/plain', body: '', headers: { ...cors, location: `https://${PAGE_DATA_HOSTS.other}${PAGE_LIES_TARGET_PATH}` } };
    }
    if (name === PAGE_LIES.text) return { status: 200, contentType: 'video/mp4', body: '<!doctype html><title>Sign in</title>', headers: cors };
    const body = bodies.get(pathname);
    if (!body) return undefined;
    const response = serveFile(body, 'video/mp4', request?.range);
    return { ...response, headers: { ...response.headers, ...cors }, ...(slow.has(name) ? { delayMs: PAGE_SLOW_MS } : {}) };
  };
}
