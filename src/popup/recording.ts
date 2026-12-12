import type { DownloadTask } from '@/core/models/download-task';
import type { RecordingEndReason } from '@/core/recording/recording-journal';
import { formatNumber, t, tn, type MessageKey } from '@/shared/i18n/i18n';
import { formatBytes, formatDuration } from './format';

/** A task recorded from the page's player (1.3.0), not downloaded from the network. */
export const isPlayerRecording = (task: DownloadTask): boolean => task.source.protocol === 'player' && task.recording !== undefined;

const END_REASON_KEYS = {
  stopped: 'recEndStopped',
  ended: 'recEndEnded',
  gone: 'recEndGone',
  limit: 'recEndLimit',
  error: 'recEndError',
  interrupted: 'recEndInterrupted',
} as const satisfies Record<RecordingEndReason, MessageKey>;

/** Why a recording ended, for the Completed tab and the Queue (what was recorded is always kept). */
export function endReasonText(reason: RecordingEndReason): string {
  return t(END_REASON_KEYS[reason]);
}

/**
 * A recording whose player changed quality (a new initialization segment): the parts are joined as they
 * are, never re-encoded, so when the picture size changed the file holds two sizes in one video track
 * and some players (VLC) draw the smaller part in a corner of the first size. The cause is not known: a
 * player on Auto changes quality with the connection speed or its own size. Shown behind a warning icon (InfoTip).
 */
export function qualityChangeText(): string {
  return t('recQualityChangeInfo');
}

/** A short note on a running recording; `info` opens behind a warning icon next to it. */
export interface RecordingNote {
  text: string;
  warn: boolean;
  info?: string;
}

/** "Recording · 12:34 · 220 MB", "Stopping…" or "Recorded 12:34 · 220 MB": the line under a recording's name. */
export function recordingLine(task: DownloadTask): string {
  const progress = task.progress;
  const recording = progress?.recording;
  if (!recording) return task.status === 'queued' ? t('recWaitingReload') : t('recWaitingPlayer');
  const time = formatDuration(recording.recordedSec);
  const size = formatBytes(progress?.bytes ?? 0);
  if (recording.state === 'stopping') return t('recLineStopping', time, size);
  if (recording.state === 'finished') return t('recLineRecorded', time, size);
  return t('recLineRecording', time, size);
}

/** Short notes on a running recording: a paused player, a quality change, a faster playback. */
export function recordingNotes(task: DownloadTask): RecordingNote[] {
  const recording = task.progress?.recording;
  if (!recording || recording.state === 'finished') return [];
  const notes: RecordingNote[] = [];
  if (recording.paused) notes.push({ text: t('recNotePaused'), warn: true });
  if (recording.qualityChanges) {
    notes.push({ text: tn('recNoteQuality', recording.qualityChanges), warn: true, info: qualityChangeText() });
  }
  if (recording.rate && recording.rate !== 1) notes.push({ text: t('recNoteRate', formatNumber(recording.rate)), warn: false });
  return notes;
}

/** Once the recording ended: the warning that a quality change may play badly (qualityChangeText). */
export function recordingQualityNote(task: DownloadTask): string | undefined {
  const recording = task.progress?.recording;
  return recording?.state === 'finished' && recording.qualityChanges ? qualityChangeText() : undefined;
}

/** The end reason of a finished recording, when the file is not simply "the video ended" / "you stopped". */
export function recordingEndNote(task: DownloadTask): string | undefined {
  const reason = task.progress?.recording?.reason;
  return reason === undefined ? undefined : endReasonText(reason);
}
