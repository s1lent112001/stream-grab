/**
 * Player hook (1.3.0), declared in the manifest: main world, `document_start`,
 * every http(s) frame and their about:blank children. It sleeps on every page:
 * it only reads a mark in the frame's `sessionStorage` and wraps nothing,
 * unless the mark was written for this frame moments ago by "Record this
 * video" (src/content/recording/record-mark.ts), which then reloaded the tab.
 * Armed, it records the chosen player (src/content/recording/player-hook.ts).
 *
 * It runs next to page code, so it never uses extension APIs: it talks only
 * to the bridge of its frame (record-bridge.ts).
 */
import { sleepUnlessMarked } from './recording/sleep-unless-marked';

sleepUnlessMarked(window);
