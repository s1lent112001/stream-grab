import type { ArmRecordingRequest } from '@/shared/types/recording';
import { isRecord } from '@/shared/utils/guards';
import { markFrame, parseRecordMark, RECORD_MARK_KEY, type RecordMark } from './record-mark';

/**
 * "Record this video" in the frame of the chosen `<video>` (1.3.0): writes
 * the mark into the frame's `sessionStorage` for the player hook of the page
 * load that follows (the service worker reloads the tab next).
 * @throws Error with a message for the user.
 */
export function armRecording(doc: Document, win: Window, request: ArmRecordingRequest, now = Date.now()): { armed: true } {
  if (!isRecord(request)) throw new Error('Invalid recording request.');
  const candidate = {
    at: now,
    taskId: request.taskId,
    frame: markFrame(win.location),
    index: request.videoIndex,
    start: request.startSec,
    end: request.endSec,
    live: request.live,
    rate: request.rate,
  };
  const mark: RecordMark | undefined = parseRecordMark(JSON.stringify(candidate));
  if (!mark) throw new Error('Invalid recording request.');
  if (doc.getElementsByTagName('video')[mark.index] === undefined) throw new Error('This video is no longer on the page.');
  try {
    win.sessionStorage.setItem(RECORD_MARK_KEY, JSON.stringify(mark));
  } catch {
    throw new Error('This page does not let StreamGrab record its player (its storage is blocked).');
  }
  return { armed: true };
}
