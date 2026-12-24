/**
 * Player hook (1.3.0), declared in the manifest: main world, `document_start`,
 * every http(s) frame and their about:blank children. It sleeps on every page:
 * it only reads a mark in the frame's `sessionStorage` and wraps nothing,
 * unless the mark was written for this frame moments ago by "Record this
 * video" (src/content/recording/record-mark.ts), which then reloaded the tab.
 * Armed, it records the chosen player (src/content/recording/player-hook.ts).
 *
 * It also answers one question of the content script (1.6.1): which media links the page keeps in its
 * own data beside a `<video>` (src/content/page-files/). Asked, it reads and changes nothing; until
 * then it only waits for the event.
 *
 * It runs next to page code, so it never uses extension APIs: it talks only
 * to the bridge of its frame (record-bridge.ts).
 */
import { answerPageReads } from './page-files/channel';
import { sleepUnlessMarked } from './recording/sleep-unless-marked';

// An about:blank child has no content script to ask.
if (location.protocol !== 'about:') answerPageReads(window);
sleepUnlessMarked(window);
