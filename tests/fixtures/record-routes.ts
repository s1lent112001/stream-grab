/**
 * Pages of recordings from the player (1.3.0), below /record/. The player is a
 * small seek-aware MSE player of the download demo's DASH fMP4 media
 * (/download/dash/: 4 s segments, H.264 v180 + AAC, two SourceBuffers): it
 * keeps 12 s ahead of the playhead, fetches from the segment of each seek,
 * and plays muted at once.
 *
 * - `/record/player`: a decoy `<video>` first (index 0), the player second
 *   (index 1), which seeks to its "resume position" (RECORD_RESUME_SEC) once
 *   it has its metadata, as players that remember where the viewer left
 *   off do. Recorded from the start, that seek must be held back.
 * - `/record/framed` (1.3.1): that page in a frame from the other local host
 *   (127.0.0.1 ↔ localhost). Starting a recording reloads the tab, and the
 *   frame comes back with a new frame ID.
 *
 * Without H.264 (Chrome for Testing 116) the page shows a note and plays nothing. The tab must be the one
 * shown: Chrome pauses a muted video in a hidden tab ("video-only background media").
 *
 * Plain relative imports only (scripts/fixture-server.ts runs this in Node).
 */
import type { DemoRequest } from './download-routes.ts';
import type { FixtureResponse } from './fixture-routes.ts';
import { AAC_CODEC, H264_CODEC } from './media/synthetic-manifests.ts';

export const RECORD_PAGE_PATH = '/record/player';
export const RECORD_FRAMED_PATH = '/record/framed';
/** Where the player resumes (seconds). */
export const RECORD_RESUME_SEC = 24;
/** The player's `<video>` among the page's `<video>` elements. */
export const RECORD_VIDEO_INDEX = 1;
export const RECORD_SEGMENT_SEC = 4;
const SEGMENTS = 120;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Record: an MSE player</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1>Record: an MSE player</h1>
<p>An MSE player (two SourceBuffers) that resumes at ${RECORD_RESUME_SEC} s. A recording from its start must hold that seek back.</p>
<video id="decoy" width="160" height="90"></video>
<video id="player" width="320" height="180" muted controls></video>
<p id="state"></p>
<script>
(() => {
  const SEG = ${RECORD_SEGMENT_SEC}, COUNT = ${SEGMENTS}, AHEAD = 12;
  const VIDEO = 'video/mp4; codecs="${H264_CODEC}"', AUDIO = 'audio/mp4; codecs="${AAC_CODEC}"';
  const video = document.getElementById('player');
  if (!MediaSource.isTypeSupported(VIDEO)) {
    document.getElementById('state').textContent = 'No H.264 in this browser: nothing plays.';
    return;
  }
  const get = (path) => fetch('/download/dash/' + path).then((r) => r.arrayBuffer());
  const append = (sb, data) => new Promise((done, fail) => {
    sb.addEventListener('updateend', done, { once: true });
    sb.addEventListener('error', fail, { once: true });
    sb.appendBuffer(data);
  });
  const source = new MediaSource();
  video.muted = true;
  video.src = URL.createObjectURL(source);
  const appended = new Set();
  let tracks = [];
  let ended = false;
  async function loop() {
    for (;;) {
      if (ended) return;
      const from = Math.floor(video.currentTime / SEG);
      let next = -1;
      for (let i = from; i < COUNT && i * SEG < video.currentTime + AHEAD; i++) if (!appended.has(i)) { next = i; break; }
      if (next < 0) {
        let all = true;
        for (let i = from; i < COUNT; i++) if (!appended.has(i)) { all = false; break; }
        if (all) { ended = true; source.endOfStream(); return; }
        await new Promise((done) => setTimeout(done, 100));
        continue;
      }
      appended.add(next);
      const parts = await Promise.all(tracks.map((track) => get(track.dir + '/seg-' + (next + 1) + '.m4s')));
      for (let t = 0; t < tracks.length; t++) await append(tracks[t].sb, parts[t]);
    }
  }
  source.addEventListener('sourceopen', async () => {
    source.duration = SEG * COUNT;
    tracks = [{ sb: source.addSourceBuffer(VIDEO), dir: 'v180' }, { sb: source.addSourceBuffer(AUDIO), dir: 'audio-en' }];
    video.addEventListener('loadedmetadata', () => { video.currentTime = ${RECORD_RESUME_SEC}; }, { once: true });
    for (const track of tracks) await append(track.sb, await get(track.dir + '/init.mp4'));
    loop();
    video.play().catch(() => undefined);
  }, { once: true });
  const shown = () => {
    if (video.currentTime > 0.3 && !video.paused) document.body.dataset.playing = 'true';
    document.getElementById('state').textContent = 'at ' + video.currentTime.toFixed(1) + ' s, rate ' + video.playbackRate;
  };
  video.addEventListener('timeupdate', shown);
})();
</script>
</body></html>`;

const FRAMED = `<!doctype html><html><head><meta charset="utf-8"><title>Record: a player in a frame</title></head>
<body style="font:14px system-ui;max-width:760px;margin:24px auto;line-height:1.4">
<h1>Record: a player in a frame from another site</h1>
<iframe id="frame" width="720" height="460" style="border:0" allow="autoplay"></iframe>
<script>
const other = location.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
document.getElementById('frame').src = 'http://' + other + ':' + location.port + '${RECORD_PAGE_PATH}';
</script>
</body></html>`;

export function createRecordRouter(): (pathname: string, request?: DemoRequest) => FixtureResponse | undefined {
  return (pathname) => {
    if (pathname === RECORD_PAGE_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: PAGE };
    if (pathname === RECORD_FRAMED_PATH) return { status: 200, contentType: 'text/html; charset=utf-8', body: FRAMED };
    return undefined;
  };
}
