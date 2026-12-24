/**
 * Recording bridge (1.3.0), declared in the manifest: isolated world,
 * `document_start`, every http(s) frame. Idle until the armed player hook of
 * its frame says hello; then it carries the recording to the engine
 * (src/content/recording/recording-bridge.ts). It also agrees with the reader of the
 * page's data on the name of its event (1.6.1, src/content/page-files/channel.ts).
 */
import { namePageReads } from './page-files/channel';
import { startRecordingBridge, webLock } from './recording/recording-bridge';

namePageReads(window);
startRecordingBridge({
  win: window,
  connect: (name) => chrome.runtime.connect({ name }),
  holdLock: webLock(navigator),
});
