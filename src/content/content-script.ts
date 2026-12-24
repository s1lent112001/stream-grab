/**
 * Content script, injected into every http(s) frame at document_idle.
 *
 * It runs in an isolated world: page scripts cannot see its variables, but the
 * DOM it reads is page-controlled, so the service worker validates everything
 * it reports. It never executes page-provided code.
 *
 * Responsibilities:
 *  - answer metadata requests (titles, <video> elements) for detected streams,
 *  - report manifests referenced directly by <video>/<source> elements,
 *  - answer what cues the frame's players hold (page subtitle file timing, 0.7.2),
 *  - draw what a <video> shows now as a small preview picture (1.2.0),
 *  - send the frame a <video> showed as it played, for its preview (1.2.4),
 *  - tell when the top frame moves to another page without loading a new
 *    document: a single-page site, Back/Forward, the back/forward cache (1.2.1),
 *  - tell which video starts to play on such a page: the page before may have loaded it (1.6.0),
 *  - ask the page's own data which files stand beside a video that plays, or that
 *    is on the screen when the popup opens (1.6.1, page-files/),
 *  - arm the player hook for "Record this video": a mark for the next load (1.3.0).
 */
import { sendToBackground } from '@/shared/messaging/client';
import { createMessageRouter } from '@/shared/messaging/router';
import { collectFrameMetadata } from './page-metadata';
import { armRecording } from './recording/arm-recording';
import { askPage } from './page-files/channel';
import { readShownVideos, watchPageFiles } from './page-files/page-files';
import { capturePlayerFrame } from './player-frame';
import { watchPlayback } from './play-capture';
import { documentStart, watchPageChanges } from './page-changes';
import { watchPlayerStarts } from './player-starts';
import { collectTextTracks } from './text-tracks';
import { watchDomSources } from './video-detector';

const askReader = (video: HTMLVideoElement) => askPage(window, video);

chrome.runtime.onMessage.addListener(
  createMessageRouter('content', {
    'content/ping': () => ({ isTopFrame: window.top === window }),
    'content/getMetadata': () => collectFrameMetadata(document, window),
    'content/getTextTracks': () => collectTextTracks(document),
    'content/getPlayerFrame': (request) => capturePlayerFrame(document, request),
    'content/readPageFiles': async () => {
      const report = readShownVideos(document, window, askReader);
      if (report.videos.length > 0) await sendToBackground('content/pageFiles', report);
      return undefined;
    },
    'content/armRecording': (request) => armRecording(document, window, request),
  }),
);

/** The extension was reloaded or updated: this script is orphaned and can no longer talk to it. */
function stopIfOrphaned(): void {
  if (chrome.runtime.id) return;
  watcher.stop();
  playback.stop();
  pageFiles.stop();
  starts?.stop();
  pages?.stop();
}

const watcher = watchDomSources(document, (sources) => {
  sendToBackground('content/domSources', { sources }).catch(stopIfOrphaned);
});

const playback = watchPlayback(document, window, (frame) => {
  sendToBackground('content/playedFrame', frame).catch(stopIfOrphaned);
});

const pageFiles = watchPageFiles(document, window, askReader, (report) => {
  sendToBackground('content/pageFiles', report).catch(stopIfOrphaned);
});

// Before the page watcher, which tells it about each new page.
const starts =
  window.top === window
    ? watchPlayerStarts(
        document,
        window,
        (start) => {
          sendToBackground('content/playerStarted', start).catch(stopIfOrphaned);
        },
        documentStart(window),
      )
    : undefined;

// Only the tab's page matters: a frame moving inside it is part of that page.
const pages =
  window.top === window
    ? watchPageChanges(window, (change) => {
        // Another page of a single-page site has its own frames to send (a replaced URL is the same page,
        // and a new document's watcher started with it).
        if (change.kind !== 'replace' && change.kind !== 'load') playback.newPage(change.at);
        if (change.kind === 'push' || change.kind === 'traverse') starts?.newPage(change);
        // Once the service worker started the new page's list, the sources the page shows now go into it.
        sendToBackground('content/pageChanged', change)
          .catch(stopIfOrphaned)
          .finally(() => {
            // A replaced URL is the same page, and a new document's watcher reports its sources anyway.
            if (change.kind === 'replace' || change.kind === 'load' || !chrome.runtime.id) return;
            watcher.reportAgain();
            pageFiles.newPage();
          });
      })
    : undefined;
