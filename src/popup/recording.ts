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
export function recordingNotes(task: DownloadTask): { text: string; warn: boolean }[] {
  const recording = task.progress?.recording;
  if (!recording || recording.state === 'finished') return [];
  const notes: { text: string; warn: boolean }[] = [];
  if (recording.paused) notes.push({ text: 'Player paused', warn: true });
  if (recording.qualityChanges) {
    notes.push({ text: recording.qualityChanges === 1 ? 'Quality changed' : `Quality changed ${recording.qualityChanges} times`, warn: false });
  }
  if (recording.rate && recording.rate !== 1) notes.push({ text: `Playing at ${recording.rate}×`, warn: false });
  return notes;
}

/** The end reason of a finished recording, when the file is not simply "the video ended" / "you stopped". */
export function recordingEndNote(task: DownloadTask): string | undefined {
  const reason = task.progress?.recording?.reason;
  return reason === undefined ? undefined : END_REASON_TEXT[reason];
}
