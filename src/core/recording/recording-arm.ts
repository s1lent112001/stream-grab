import type { DownloadTask } from '@/core/models/download-task';
import type { ArmRecordingRequest } from '@/shared/types/recording';
import { errorMessage } from '@/shared/utils/errors';

/**
 * Arms the page of a recording from the player (1.3.0): the content script
 * of the recorded frame writes the mark (src/content/recording/record-mark.ts),
 * then the tab reloads, so the player hook wraps the player before it
 * starts. Used when a recording starts and when Retry finds that a
 * recording stored nothing (its page must be armed again).
 *
 * The reload comes only once the engine runs the task: the bridge of the
 * reloaded page connects at `document_start`, and a runtime port opened
 * before the offscreen document exists reaches nobody (the mark is valid
 * 30 s, the engine starts in about a second).
 */

export interface RecordingArmDeps {
  /** The tab's URL; undefined when the tab is gone. */
  tabUrl(tabId: number): Promise<string | undefined>;
  /** `content/armRecording` to one frame of the tab. */
  sendMark(tabId: number, frameId: number, request: ArmRecordingRequest): Promise<void>;
  reload(tabId: number): Promise<void>;
}

export const RECORDING_TAB_CLOSED_MESSAGE = 'The tab of this recording is closed. Open the page again and record it from there.';
export const RECORDING_PAGE_LEFT_MESSAGE = 'The tab of this recording shows another page now. Open the page again and record it from there.';
export const RECORDING_RELOAD_MESSAGE = 'StreamGrab cannot reach this page yet. Reload the page, then record again.';
export const RECORDING_FRAME_MESSAGE = 'This video plays in a frame of the page, which changed when the page reloaded. Record it again from the popup.';
export const RECORDING_TAB_BUSY_MESSAGE = 'A video of this tab is already being recorded. Retry once that recording ends.';

const withoutHash = (url: string): string => url.split('#')[0] ?? url;

/** The mark a recording task writes into its frame. */
export function armRequest(task: DownloadTask): ArmRecordingRequest | undefined {
  const info = task.recording;
  if (!info) return undefined;
  const request: ArmRecordingRequest = { taskId: task.id, videoIndex: info.videoIndex };
  if (info.startSec !== undefined) request.startSec = info.startSec;
  if (info.endSec !== undefined) request.endSec = info.endSec;
  if (info.live) request.live = true;
  else if (info.rate !== undefined) request.rate = info.rate;
  return request;
}

/**
 * Writes the mark; resolves with the tab's reload, to run once the engine runs the task.
 * @throws Error with a message for the user when the page cannot be armed.
 */
export async function armRecordingPage(task: DownloadTask, deps: RecordingArmDeps): Promise<() => Promise<void>> {
  const request = armRequest(task);
  const tabId = task.source.tabId;
  if (!request || tabId === undefined || !task.recording) throw new Error('This is not a recording from the player.');
  const url = await deps.tabUrl(tabId);
  if (url === undefined) throw new Error(RECORDING_TAB_CLOSED_MESSAGE);
  const page = task.source.pageUrl ?? task.source.manifestUrl;
  if (withoutHash(url) !== withoutHash(page)) throw new Error(RECORDING_PAGE_LEFT_MESSAGE);
  try {
    await deps.sendMark(tabId, task.recording.frameId, request);
  } catch (error) {
    const message = errorMessage(error);
    // No content script in that frame (the page loaded before StreamGrab, or the frame is gone).
    if (/receiving end does not exist|could not establish connection|no frame with id/i.test(message)) throw new Error(RECORDING_RELOAD_MESSAGE, { cause: error });
    throw new Error(message, { cause: error });
  }
  return () => deps.reload(tabId);
}

/**
 * Retry of a recording that stored nothing: arms its page again. Only a player of the top frame:
 * the frames of a page get new frame IDs when it reloads, and starting the recording reloaded it.
 * @throws Error with a message for the user when the page cannot be armed.
 */
export async function rearmRecordingPage(task: DownloadTask, deps: RecordingArmDeps): Promise<() => Promise<void>> {
  if (task.recording && task.recording.frameId !== 0) throw new Error(RECORDING_FRAME_MESSAGE);
  return armRecordingPage(task, deps);
}

/** `downloads/record` from the popup: the chosen `<video>` of a tab (page URL and title come from the tab). */
export interface RecordingStartRequest {
  tabId: number;
  frameId: number;
  videoIndex: number;
  fileName?: string;
  startSec?: number;
  endSec?: number;
  live?: boolean;
  rate?: number;
}

const index = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
const seconds = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e7;

/** Validates a `downloads/record` payload; undefined when malformed. */
export function parseRecordingStart(raw: unknown): RecordingStartRequest | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { tabId, frameId, videoIndex, fileName, startSec, endSec, live, rate } = raw as Record<string, unknown>;
  if (!index(tabId, Number.MAX_SAFE_INTEGER) || !index(frameId, Number.MAX_SAFE_INTEGER) || !index(videoIndex, 1000)) return undefined;
  const request: RecordingStartRequest = { tabId, frameId, videoIndex };
  if (typeof fileName === 'string' && fileName.length <= 255) request.fileName = fileName;
  if (seconds(startSec)) request.startSec = startSec;
  if (seconds(endSec)) request.endSec = endSec;
  if (live === true) request.live = true;
  else if (rate === 2 || rate === 4) request.rate = rate;
  return request;
}

export interface StartRecordingDeps extends RecordingArmDeps {
  tab(tabId: number): Promise<{ url?: string | undefined; title?: string | undefined } | undefined>;
  /** TaskService.record: the queued task. */
  record(request: RecordingStartRequest & { pageUrl: string; title: string }): Promise<{ taskId: string; baseName: string }>;
  task(taskId: string): Promise<DownloadTask | undefined>;
  remove(taskIds: string[]): Promise<unknown>;
  /** The coordinator's cancel: stops a task another start may have begun meanwhile. */
  cancel(taskIds: string[]): Promise<unknown>;
  /** Starts queued tasks (the coordinator's pump): resolves once the engine runs them. */
  start(): Promise<void>;
}

/**
 * "Record this video": a queued recording task, its page armed, the task started, then the page
 * reloaded. A page that cannot be armed leaves no task behind. @throws Error with a message for the user.
 */
export async function startRecording(raw: unknown, deps: StartRecordingDeps): Promise<{ taskId: string; baseName: string }> {
  const request = parseRecordingStart(raw);
  if (!request) throw new Error('Invalid recording request.');
  const tab = await deps.tab(request.tabId);
  if (tab?.url === undefined) throw new Error(RECORDING_TAB_CLOSED_MESSAGE);
  const created = await deps.record({ ...request, pageUrl: tab.url, title: tab.title ?? '' });
  let reload: () => Promise<void>;
  try {
    const task = await deps.task(created.taskId);
    if (!task) throw new Error('The recording could not be started.');
    reload = await armRecordingPage(task, deps);
  } catch (error) {
    // Anything else may have started the queued task meanwhile (1.4.0): a running task is not
    // removed, so it is cancelled first (nothing was recorded, the page was not reloaded).
    await deps.cancel([created.taskId]).catch(() => undefined);
    await deps.remove([created.taskId]).catch(() => undefined);
    throw error;
  }
  await deps.start();
  // A tab closed meanwhile: the recording fails by itself (its page never comes).
  await reload().catch(() => undefined);
  return created;
}
