/**
 * What the service worker sends the content script of the recorded frame
 * (1.3.0): the mark it writes before the tab reloads
 * (src/content/recording/record-mark.ts).
 */
export interface ArmRecordingRequest {
  taskId: string;
  /** Position among the frame's `<video>` elements, as `content/getMetadata` listed them. */
  videoIndex: number;
  startSec?: number;
  endSec?: number;
  live?: true;
  /** 2 or 4: played faster while recording (not live). */
  rate?: number;
}
