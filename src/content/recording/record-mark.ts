/**
 * The mark that arms the player hook (1.3.0, ARCHITECTURE "Recording from
 * the page"): written into the frame's `sessionStorage` by the content
 * script just before the service worker reloads the tab, read and removed
 * by the hook (record-hook.ts) at `document_start` of the reloaded page.
 * Without a fresh mark for its own address the hook wraps nothing.
 *
 * The page can read and write its own `sessionStorage`, so the mark carries
 * nothing secret, and the hook validates it like any page data.
 */

/** `sessionStorage` key of the mark. */
export const RECORD_MARK_KEY = '__streamgrab_record';

/** A mark older than this is ignored (the reload follows the mark at once). */
export const RECORD_MARK_TTL_MS = 30_000;

export interface RecordMark {
  /** Epoch ms when it was written. */
  at: number;
  /** The recording task: names the runtime port the bridge opens. */
  taskId: string;
  /** `origin + pathname + search` of the frame it was written in: another frame of the origin shares the storage. */
  frame: string;
  /** Index of the `<video>` among the frame's `<video>` elements. */
  index: number;
  /** Player time (seconds) to start from. */
  start?: number;
  /** Player time (seconds) to end at. */
  end?: number;
  /** A live stream: the player's own seek to its live edge is never held, never played faster. */
  live?: true;
  /** Playback rate while recording (2 or 4); absent: normal speed. */
  rate?: number;
}

const TASK_ID = /^[\w-]{1,64}$/;

const seconds = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e7 ? value : undefined;

/** The address part a mark is tied to. */
export function markFrame(location: { origin: string; pathname: string; search: string }): string {
  // The query too: embeds of one provider often differ by it only (`/embed?id=1`, `/embed?id=2`).
  return `${location.origin}${location.pathname}${location.search}`;
}

/** A mark from storage text; undefined when malformed. */
export function parseRecordMark(text: string): RecordMark | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { at, taskId, frame, index, start, end, live, rate } = raw as Record<string, unknown>;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId) || typeof frame !== 'string' || frame.length > 4096) return undefined;
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > 1000) return undefined;
  const mark: RecordMark = { at, taskId, frame, index };
  const startSec = seconds(start);
  const endSec = seconds(end);
  if (startSec !== undefined) mark.start = startSec;
  if (endSec !== undefined && endSec > (startSec ?? 0)) mark.end = endSec;
  if (live === true) mark.live = true;
  else if (rate === 2 || rate === 4) mark.rate = rate;
  return mark;
}

/**
 * Reads the mark meant for this frame and removes it, so the next load sleeps again. A mark of
 * another frame of the origin (same storage) is left for that frame; a stale one is removed.
 */
export function takeRecordMark(storage: Storage, frame: string, now: number): RecordMark | undefined {
  const text = storage.getItem(RECORD_MARK_KEY);
  if (text === null) return undefined;
  const mark = parseRecordMark(text);
  if (mark && mark.frame !== frame && now - mark.at < RECORD_MARK_TTL_MS) return undefined;
  storage.removeItem(RECORD_MARK_KEY);
  return mark && now - mark.at >= 0 && now - mark.at < RECORD_MARK_TTL_MS ? mark : undefined;
}
