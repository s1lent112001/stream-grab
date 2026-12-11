import type { DownloadTask } from '@/core/models/download-task';
import type { RecordingEndReason } from '@/core/recording/recording-journal';
import { formatBytes, formatDuration } from './format';

/** A task recorded from the page's player (1.3.0), not downloaded from the network. */
export const isPlayerRecording = (task: DownloadTask): boolean => task.source.protocol === 'player' && task.recording !== undefined;

/** Why a recording ended, for the Completed tab and the Queue (what was recorded is always kept). */
export const END_REASON_TEXT: Record<RecordingEndReason, string> = {
  stopped: 'Stopped by you.',
  ended: 'The video ended.',
  gone: 'The page was closed or left before the video ended; what was recorded is saved.',
  limit: 'Stopped at the recording limit; what was recorded is saved.',
  error: 'The recording ended with an error; what was recorded is saved.',
  interrupted: 'The browser closed during the recording; what was recorded is saved.',
};

/**
 * A recording whose player changed quality (a new initialization segment): the parts are joined as they
 * are, never re-encoded, so when the picture size changed the file holds two sizes in one video track
 * and some players (VLC) draw the smaller part in a corner of the first size. The cause is not known: a
 * player on Auto changes quality with the connection speed or its own size. Shown behind a warning icon (InfoTip).
 */
export const QUALITY_CHANGE_TEXT =
  'The player changed quality while recording. A player on Auto switches quality as the connection speed or the player size changes. If the picture size changed, some players (such as VLC) show the part after it wrongly. Next time, pick a fixed quality in the player before recording.';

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
  if (!recording) return task.status === 'queued' ? 'Waiting for the page to reload…' : 'Waiting for the page to start the player…';
  const time = formatDuration(recording.recordedSec);
  const size = formatBytes(progress?.bytes ?? 0);
  if (recording.state === 'stopping') return `Stopping · ${time} · ${size}`;
  if (recording.state === 'finished') return `Recorded ${time} · ${size}`;
  return `Recording · ${time} · ${size}`;
}

/** Short notes on a running recording: a paused player, a quality change, a faster playback. */
export function recordingNotes(task: DownloadTask): RecordingNote[] {
  const recording = task.progress?.recording;
  if (!recording || recording.state === 'finished') return [];
  const notes: RecordingNote[] = [];
  if (recording.paused) notes.push({ text: 'Player paused', warn: true });
  if (recording.qualityChanges) {
    const text = recording.qualityChanges === 1 ? 'Quality changed' : `Quality changed ${recording.qualityChanges} times`;
    notes.push({ text, warn: true, info: QUALITY_CHANGE_TEXT });
  }
  if (recording.rate && recording.rate !== 1) notes.push({ text: `Playing at ${recording.rate}×`, warn: false });
  return notes;
}

/** Once the recording ended: the warning that a quality change may play badly (QUALITY_CHANGE_TEXT). */
export function recordingQualityNote(task: DownloadTask): string | undefined {
  const recording = task.progress?.recording;
  return recording?.state === 'finished' && recording.qualityChanges ? QUALITY_CHANGE_TEXT : undefined;
}

/** The end reason of a finished recording, when the file is not simply "the video ended" / "you stopped". */
export function recordingEndNote(task: DownloadTask): string | undefined {
  const reason = task.progress?.recording?.reason;
  return reason === undefined ? undefined : END_REASON_TEXT[reason];
}
