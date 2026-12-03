/**
 * Recording bridge (1.3.0), declared in the manifest: isolated world,
 * `document_start`, every http(s) frame. Idle until the armed player hook of
 * its frame says hello; then it carries the recording to the engine
 * (src/content/recording/recording-bridge.ts).
 */
import { startRecordingBridge, webLock } from './recording/recording-bridge';

startRecordingBridge({
  win: window,
  connect: (name) => chrome.runtime.connect({ name }),
  holdLock: webLock(navigator),
});
