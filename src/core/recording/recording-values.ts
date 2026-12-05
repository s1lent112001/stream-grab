import {
  RECORDING_STATES,
  type RecordingOptions,
  type RecordingProgress,
  type RecordingTaskInfo,
} from '@/core/models/download-task';
import { isOneOf, isRecord } from '@/shared/utils/guards';
import { RECORDING_END_REASONS } from './recording-journal';

/**
 * Validation of a recording's values (1.3.0) where they cross a boundary:
 * the engine's task spec and reports (engine-messages.ts) and the task store
 * (task-store.ts).
 */

/** Playback rates a recording may use for a video that is not live. */
export const RECORDING_RATES = [2, 4] as const;

const time = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1e7 ? value : undefined;

const positive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/** A chosen start and end: the end only after the start. */
function times(raw: Record<string, unknown>): { startSec?: number; endSec?: number } {
  const startSec = time(raw['startSec']);
  const endSec = time(raw['endSec']);
  return {
    ...(startSec !== undefined && startSec > 0 ? { startSec } : {}),
    ...(endSec !== undefined && endSec > (startSec ?? 0) ? { endSec } : {}),
  };
}

export function parseRecordingOptions(raw: unknown): RecordingOptions | undefined {
  if (!isRecord(raw)) return undefined;
  const options: RecordingOptions = times(raw);
  const tabId = raw['tabId'];
  if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId >= 0) options.tabId = tabId;
  const maxSeconds = positive(raw['maxSeconds']);
  const maxBytes = positive(raw['maxBytes']);
  if (maxSeconds !== undefined) options.maxSeconds = maxSeconds;
  if (maxBytes !== undefined) options.maxBytes = Math.floor(maxBytes);
  return options;
}

export function parseRecordingProgress(raw: unknown): RecordingProgress | undefined {
  if (!isRecord(raw) || !isOneOf(raw['state'], RECORDING_STATES)) return undefined;
  const recordedSec = time(raw['recordedSec']);
  if (recordedSec === undefined) return undefined;
  const progress: RecordingProgress = { recordedSec, state: raw['state'] };
  if (isOneOf(raw['reason'], RECORDING_END_REASONS)) progress.reason = raw['reason'];
  if (raw['paused'] === true) progress.paused = true;
  const changes = raw['qualityChanges'];
  if (typeof changes === 'number' && Number.isSafeInteger(changes) && changes > 0) progress.qualityChanges = changes;
  const rate = raw['rate'];
  if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate <= 16 && rate !== 1) progress.rate = rate;
  const frameId = raw['frameId'];
  if (typeof frameId === 'number' && Number.isSafeInteger(frameId) && frameId >= 0) progress.frameId = frameId;
  if (isDocumentId(raw['documentId'])) progress.documentId = raw['documentId'];
  return progress;
}

/** Chrome's ID of a document (a port's `sender.documentId`): hexadecimal. */
export function isDocumentId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9A-Fa-f]{8,64}$/.test(value);
}

/**
 * A recording task's stream id (1.3.1): unique per task, so its picture in the preview cache is its
 * own and is kept while the task is listed. Tasks of 1.3.0 have `player:<frameId>:<videoIndex>`.
 */
export function recordingStreamId(taskId: string): string {
  return `player:${taskId}`;
}

export function parseRecordingTask(raw: unknown): RecordingTaskInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const { frameId, videoIndex } = raw;
  if (typeof frameId !== 'number' || !Number.isSafeInteger(frameId) || frameId < 0) return undefined;
  if (typeof videoIndex !== 'number' || !Number.isSafeInteger(videoIndex) || videoIndex < 0 || videoIndex > 1000) return undefined;
  const info: RecordingTaskInfo = { frameId, videoIndex, ...times(raw) };
  if (raw['live'] === true) info.live = true;
  else if (isOneOf(raw['rate'], RECORDING_RATES)) info.rate = raw['rate'];
  const previewAt = raw['previewAt'];
  if (typeof previewAt === 'number' && Number.isSafeInteger(previewAt) && previewAt > 0) info.previewAt = previewAt;
  return info;
}
