/**
 * A page that keeps the files of its videos in its own data beside each player (1.6.1), as pages built
 * with a component library do: `/files/data`. The shapes are those found on real sites:
 *
 * 1. a list of picture files, each with links to two hosts, and a list of sound files; beside them the
 *    next videos, loaded ahead;
 * 2. one list of whole files;
 * 3. a DASH manifest as text.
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

/** `loads`: what the player asks for; `names`: the other files the page's data names. */
export const PAGE_DATA_VIDEOS = [
  { seconds: 9, loads: ['one-picture-360', 'one-sound'], names: ['one-picture-720', 'one-sound-low'] },
  { seconds: 11, loads: ['two-360'], names: ['two-720'] },
  { seconds: 13, loads: ['three-picture-360', 'three-sound'], names: ['three-picture-720'] },
] as const;
export const pageDataLink = (name: string, host: string = PAGE_DATA_HOSTS.cdn[0]): string => `https://${host}${MEDIA}${name}.mp4?sig=fixture`;

const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT13S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>
<AdaptationSet contentType="video" mimeType="video/mp4">${[360, 720]
  .map((height) => `<Representation id="v${height}" bandwidth="${height}000" width="${(height * 16) / 9}" height="${height}" codecs="avc1.64001f"><BaseURL>${pageDataLink(`three-picture-${height}`)}</BaseURL><SegmentBase indexRange="1279-1400"><Initialization range="0-1278"/></SegmentBase></Representation>`)
  .join('')}</AdaptationSet>
<AdaptationSet contentType="audio" mimeType="audio/mp4"><Representation id="a" bandwidth="64000" codecs="mp4a.40.2"><BaseURL>${pageDataLink('three-sound')}</BaseURL><SegmentBase indexRange="700-800"/></Representation></AdaptationSet>
</Period></MPD>`;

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
const codecs = (name) => 'video/mp4; codecs="' + (name.includes('sound') ? 'mp4a.40.2' : name.includes('picture') ? 'avc1.64000b' : 'avc1.64000b,mp4a.40.2') + '"';
// Chrome for Testing 116 has no H.264: the files are loaded all the same, and a WebM of the same length plays.
const h264 = MediaSource.isTypeSupported('video/mp4; codecs="avc1.64000b"');
async function fill(video, names, seconds) {
  const source = new MediaSource();
  video.src = URL.createObjectURL(source);
  await new Promise((done) => source.addEventListener('sourceopen', done, { once: true }));
  const buffers = h264 ? names.map((name) => source.addSourceBuffer(codecs(name))) : [source.addSourceBuffer('video/webm; codecs="vp8,opus"')];
  let bodies = await Promise.all(names.map((name) => fetch(link(name)).then((r) => r.arrayBuffer())));
  if (!h264) bodies = [await fetch('${PAGE_DATA_WEBM_PATH}').then((r) => r.arrayBuffer())];
  await Promise.all(bodies.map((body, n) => new Promise((done) => { buffers[n].addEventListener('updateend', done, { once: true }); buffers[n].appendBuffer(body); })));
  if (!h264) source.duration = seconds;
}
window.errors = [];
addEventListener('error', (event) => window.errors.push(event.message));
(async () => {
  for (const [n, { loads, seconds }] of videos.entries()) {
    const item = document.createElement('article');
    item.innerHTML = '<div><video muted width="320" height="180"></video></div>';
    document.body.append(item);
    const video = item.querySelector('video');
    video.muted = true;
    (n === 0 ? item : video.parentElement)['__props$' + Math.random().toString(36).slice(2)] = data[n];
    await fill(video, loads, seconds);
    await video.play();
    await new Promise((done) => setTimeout(done, 700));
  }
  document.body.dataset.done = 'true';
})();`;
  return {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html><head><meta charset="utf-8"><title>StreamGrab page data</title></head><body style="font:14px system-ui;margin:24px"><h1>Files named by the page</h1>
<p>Each player loads one quality; the page's own data names the others.</p><script>${script}</script></body></html>`,
  };
}

export function createPageDataRouter(files: SyntheticFiles): (pathname: string, request?: DemoRequest) => FixtureResponse | undefined {
  const bodies = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const { seconds, loads, names } of PAGE_DATA_VIDEOS) {
    for (const [n, name] of [...loads, ...names].entries()) {
      const file = name.includes('sound') ? feedTrack(files.mp4SoundOnly, seconds) : name.includes('picture') ? feedTrack(files.mp4PictureOnly, seconds) : withLength(files.mp4Fragmented, seconds * 1000);
      bodies.set(`${MEDIA}${name}.mp4`, paddedMp4(file, 100 * (n + 1)));
    }
  }
  return (pathname, request) => {
    if (pathname === PAGE_DATA_PATH) return page();
    if (pathname === PAGE_DATA_WEBM_PATH) return serveFile(files.webm, 'video/webm', request?.range);
    const body = bodies.get(pathname);
    if (!body) return undefined;
    const response = serveFile(body, 'video/mp4', request?.range);
    return { ...response, headers: { ...response.headers, 'access-control-allow-origin': '*' } };
  };
}
