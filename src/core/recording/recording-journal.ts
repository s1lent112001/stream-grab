import type { ContainerFormat } from '@/core/models/media-segment';
import { isOneOf, isRecord } from '@/shared/utils/guards';

/**
 * The journal of a recording from the player (1.3.0): each stored append's
 * completion marker carries its entry (same IndexedDB transaction), and the
 * plan record holds what is true for the whole recording. The layout
 * (recording-layout.ts) is built from these two only, the same after Stop and
 * after a crash.
 *
 * Storage keys: a track's appends are stored in the order the player made
 * them, index 0, 1, 2… (initialization segments included), every one of
 * them: players append out of order (a resume fragment before the held seek)
 * and again (a quality switch, a seek back), and only the layout decides
 * what is played in which order.
 */

/** Journal entry of one stored append. */
export interface RecordingEntry {
  /** Serial of the MediaSource the append went to (a new one: the player started over). */
  source: number;
  /** An initialization segment. */
  init?: true;
  /** Where the append starts on the player's timeline (media time + timestampOffset), seconds. */
  time?: number;
  /** The SourceBuffer's timestampOffset at that append (a change starts a new run). */
  offset?: number;
}

export const RECORDING_TRACK_TYPES = ['main', 'audio'] as const;

/** A recorded track: one SourceBuffer kind of the player (video or muxed → main, audio-only → audio). */
export interface RecordingTrackInfo {
  trackId: string;
  trackType: (typeof RECORDING_TRACK_TYPES)[number];
  /** MIME type and codecs given to addSourceBuffer (the first one seen). */
  mime: string;
  container: ContainerFormat;
}

/**
 * Why a recording ended: Stop (`stopped`), the page's `endOfStream()` (`ended`), the page closed or
 * navigated away (`gone`), a size or time limit (`limit`), a failure (`error`), or found unfinished
 * after the engine or the browser restarted (`interrupted`).
 */
export const RECORDING_END_REASONS = ['stopped', 'ended', 'gone', 'limit', 'error', 'interrupted'] as const;
export type RecordingEndReason = (typeof RECORDING_END_REASONS)[number];

/** The plan record's `recording` field. */
export interface RecordingPlanInfo {
  startedAt: number;
  tracks: RecordingTrackInfo[];
  /** Player time (seconds) the user chose to start from: media before it is left out. */
  startSec?: number;
  /** Player time (seconds) the user chose to end at: media from it on is left out. */
  endSec?: number;
  /** Set when the recording was finalised. */
  endReason?: RecordingEndReason;
}

/** Signature of a recording's plan: one per task (nothing is ever re-planned). */
export const recordingSignature = (taskId: string): string => `recording:${taskId}`;

export const isRecordingSignature = (signature: string): boolean => signature.startsWith('recording:');

const CONTAINERS: readonly ContainerFormat[] = ['mpeg-ts', 'fmp4', 'webm', 'packed-audio', 'webvtt', 'unknown'];
const MAX_TRACKS = 8;

const nonNegativeInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < 1e9;

/** A marker's recording entry as read back from IndexedDB; undefined when absent or damaged. */
export function parseRecordingEntry(raw: unknown): RecordingEntry | undefined {
  if (!isRecord(raw) || !nonNegativeInt(raw['source'])) return undefined;
  const entry: RecordingEntry = { source: raw['source'] };
  if (raw['init'] === true) entry.init = true;
  if (isTime(raw['time'])) entry.time = raw['time'];
  if (isTime(raw['offset'])) entry.offset = raw['offset'];
  return entry;
}

/** The plan record's `recording` field as read back from IndexedDB; undefined when absent or damaged. */
export function parseRecordingPlan(raw: unknown): RecordingPlanInfo | undefined {
  if (!isRecord(raw) || typeof raw['startedAt'] !== 'number' || !Number.isFinite(raw['startedAt']) || !Array.isArray(raw['tracks'])) return undefined;
  if (raw['tracks'].length > MAX_TRACKS) return undefined;
  const tracks: RecordingTrackInfo[] = [];
  for (const item of raw['tracks'] as unknown[]) {
    if (!isRecord(item)) return undefined;
    const { trackId, trackType, mime, container } = item;
    if (typeof trackId !== 'string' || trackId.length === 0 || trackId.length > 64) return undefined;
    if (!isOneOf(trackType, RECORDING_TRACK_TYPES) || typeof mime !== 'string' || mime.length > 200 || !isOneOf(container, CONTAINERS)) return undefined;
    tracks.push({ trackId, trackType, mime, container });
  }
  const info: RecordingPlanInfo = { startedAt: raw['startedAt'], tracks };
  if (isTime(raw['startSec']) && raw['startSec'] >= 0) info.startSec = raw['startSec'];
  if (isTime(raw['endSec']) && raw['endSec'] > (info.startSec ?? 0)) info.endSec = raw['endSec'];
  if (isOneOf(raw['endReason'], RECORDING_END_REASONS)) info.endReason = raw['endReason'];
  return info;
}
