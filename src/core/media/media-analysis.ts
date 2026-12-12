import type { MessageKey } from '@/shared/i18n/i18n';
import { note, type Note, type NoteArg } from '@/shared/i18n/text';
import { TextError } from '@/shared/i18n/text-error';
import type { Text } from '@/shared/i18n/text';
import type { SegmentStorage } from '@/core/download/download-storage';
import type { MediaFailureReason, MediaProgress } from '@/core/models/download-task';
import type { MediaAnalysis, TrackAnalysis, TrackLayout } from '@/core/models/media-info';
import type { ContainerFormat } from '@/core/models/media-segment';
import type { OutputFormat } from '@/shared/settings/settings';
import { chooseContainer } from './containers';
import type { FfmpegRunner } from './ffmpeg-job';
import { trackRuns } from './merge-plan';
import { parseProbeOutput, probeError, probeJob } from './probe';
import { prepareTrack, type PreparedTrack } from './track-data';

/** A media job failed for a reason the user can act on. */
export class MediaFailure extends TextError {
  /** The stored data cannot be used by any later run: delete it (Retry downloads again). */
  readonly discardData: boolean;
  /** Set when the user has a one-click fix for it (the Queue offers it). */
  readonly reason: MediaFailureReason | undefined;
  /** A merge with embedded subtitles failed in a way they may have caused (0.7.0): merging without them may work. */
  readonly withSubtitles: boolean;

  constructor(text: Text, options: ErrorOptions & { discardData?: boolean; reason?: MediaFailureReason; withSubtitles?: boolean } = {}) {
    super(text, options);
    this.name = 'MediaFailure';
    this.discardData = options.discardData ?? false;
    this.reason = options.reason;
    this.withSubtitles = options.withSubtitles ?? false;
  }
}

export const NO_DATA_MESSAGE = note('twoSentences', note('errNoData'), note('errRetryDownloadVideoAgain'));
export const OLD_LAYOUT_MESSAGE = note('errOldLayout');

/** What FFmpeg found, and the stored layout it was found in (the merge needs both). */
export interface Analysed {
  media: MediaAnalysis;
  layout: TrackLayout[];
  /** Each media track's stored segments as prepared for FFmpeg (prepareTrack), by track id: read once, reused by the merge (1.4.0). */
  prepared: Map<string, PreparedTrack>;
}

export interface AnalyseOptions {
  storage: SegmentStorage;
  ffmpeg: FfmpegRunner;
  format: OutputFormat;
  signal: AbortSignal;
  progress(update: Omit<MediaProgress, 'startedAt' | 'percent'> & { percent?: number }): void;
  now?: () => number;
  /** Per ffprobe command. */
  timeoutMs?: number;
}

const EXTENSIONS: Record<ContainerFormat, string> = {
  'mpeg-ts': '.ts',
  fmp4: '.mp4',
  webm: '.webm',
  'packed-audio': '.aac',
  webvtt: '.vtt',
  unknown: '.bin',
};

/** A sentence about a track: the video track, a named audio track or an unnamed one. */
function aboutTrack(track: TrackLayout, video: MessageKey, audio: MessageKey, named: MessageKey, ...args: NoteArg[]): Note {
  if (track.trackType === 'main') return note(video, ...args);
  return track.name ? note(named, track.name, ...args) : note(audio, ...args);
}

/**
 * Checks a downloaded task's data with FFmpeg before anything is merged:
 *
 * 1. Storage holds every segment of the stored plan (markers and parts) and
 *    the plan's track layout.
 * 2. Each track's segments, concatenated in order as one Blob (references to
 *    the stored Blobs, not copies), are mounted into FFmpeg and probed:
 *    container, codecs, resolution, channels, duration.
 * 3. Data FFmpeg cannot read as media (an error page saved instead of
 *    segments, a different format) fails the task and is discarded, so Retry
 *    downloads it again. A track without the streams it should carry fails
 *    the same way.
 * 4. The output container follows from the streams and the task's format.
 *
 * Probing reads the first megabytes of each track (and, for MPEG-TS, its end
 * to estimate the duration), so it takes seconds even for long videos;
 * FFmpeg loading dominates the first job.
 */
export async function analyseTask(taskId: string, options: AnalyseOptions): Promise<Analysed> {
  const { storage, signal } = options;
  options.progress({ stage: 'preparing', step: 1, steps: 1 });
  const plan = await storage.getPlan(taskId);
  if (!plan) throw new MediaFailure(NO_DATA_MESSAGE);
  const layout = plan.layout;
  if (!layout) throw new MediaFailure(OLD_LAYOUT_MESSAGE);

  const { complete } = await storage.inspectTask(taskId);
  signal.throwIfAborted();
  const stored = new Map<string, { segments: number; bytes: number }>();
  for (const segment of complete) {
    const entry = stored.get(segment.trackId) ?? { segments: 0, bytes: 0 };
    entry.segments += 1;
    entry.bytes += segment.bytes;
    stored.set(segment.trackId, entry);
  }
  const expected = layout.reduce((sum, track) => sum + track.segments, 0);
  const found = layout.reduce((sum, track) => sum + Math.min(track.segments, stored.get(track.trackId)?.segments ?? 0), 0);
  if (found < expected) {
    throw new MediaFailure(note('twoSentences', note('errSegmentsMissing', expected - found, expected), note('errRetryDownloadThem')));
  }

  const tracks: TrackAnalysis[] = [];
  const prepared = new Map<string, PreparedTrack>();
  let loaded = false;
  // Subtitle tracks are text for the subtitle files (subtitle-files.ts), not media FFmpeg merges.
  const mediaTracks = layout.filter((track) => track.trackType !== 'subtitle');
  if (mediaTracks.length === 0) throw new MediaFailure(OLD_LAYOUT_MESSAGE);
  for (const [position, track] of mediaTracks.entries()) {
    const step = { step: position + 1, steps: mediaTracks.length, ...(track.name !== undefined ? { detail: track.name } : {}) };
    const done = (position / mediaTracks.length) * 100;
    const parts = await storage.trackData(taskId, track.trackId);
    signal.throwIfAborted();
    const data = new Blob(parts.map((part) => part.data));
    const bytes = stored.get(track.trackId)?.bytes ?? 0;
    if (data.size !== bytes) {
      const damaged = aboutTrack(track, 'errVideoTrackDamaged', 'errAudioTrackDamaged', 'errAudioTrackDamagedNamed');
      throw new MediaFailure(note('twoSentences', damaged, note('errRetryDownloadVideoAgain')), {
        discardData: true,
      });
    }
    const name = `track-${position + 1}${EXTENSIONS[track.container]}`;
    // What FFmpeg reads, as for the merge: disguising picture headers dropped (track-data.ts), and the track
    // probed by its first run (a run is one valid stream; the whole track may hold further initialization
    // segments FFmpeg cannot read past, even with one run: a player capture ends with init segments the player
    // appended after its last media, which trackRuns leaves out).
    const ready = await prepareTrack(track, parts, signal);
    prepared.set(track.trackId, ready);
    const { bySegment } = ready;
    const runs = trackRuns(track);
    const firstRun = runs.length > 1 ? runs[0] : undefined;
    const positions = runs[0] ?? Array.from({ length: track.segments }, (_, index) => index);
    const probed = new Blob(positions.flatMap((index) => bySegment.get(index) ?? []));
    // The first command loads FFmpeg (fetching and compiling its WebAssembly).
    options.progress(loaded ? { stage: 'analysing', ...step, percent: done } : { stage: 'loading', step: 1, steps: 1, percent: done });
    const result = await options.ffmpeg.run(probeJob(name, probed), {
      signal,
      timeoutMs: options.timeoutMs ?? 120_000,
      onStarted: () => {
        loaded = true;
        options.progress({ stage: 'analysing', ...step, percent: done });
      },
    });
    const probe = parseProbeOutput(result.stdout);
    const playable = probe?.streams.filter((stream) => stream.kind === 'video' || stream.kind === 'audio') ?? [];
    if (!probe || playable.length === 0) {
      const reason = probeError(result.stderrTail) ?? note('errNoAudioVideoFound');
      const unreadable = aboutTrack(track, 'errVideoTrackNotMedia', 'errAudioTrackNotMedia', 'errAudioTrackNotMediaNamed', reason);
      throw new MediaFailure(note('twoSentences', unreadable, note('errNotMediaAction')), { discardData: true });
    }
    if (track.trackType === 'audio' && !playable.some((stream) => stream.kind === 'audio')) {
      const silent = track.name ? note('errAudioTrackSilentNamed', track.name) : note('errAudioTrackSilent');
      throw new MediaFailure(note('twoSentences', silent, note('errRetryDownloadAgain')), { discardData: true });
    }
    const analysis: TrackAnalysis = {
      trackId: track.trackId,
      trackType: track.trackType,
      format: probe.format,
      bytes,
      segments: track.segments,
      streams: probe.streams,
    };
    if (track.name !== undefined) analysis.name = track.name;
    // The probe saw the first run only: the manifest knows the whole track's length.
    if (firstRun && track.durationSec > 0) analysis.durationSec = track.durationSec;
    else if (probe.durationSec !== undefined) analysis.durationSec = probe.durationSec;
    if (probe.startSec !== undefined) analysis.startSec = probe.startSec;
    tracks.push(analysis);
  }

  const choice = chooseContainer(
    options.format,
    tracks.flatMap((track) => track.streams),
  );
  if ('error' in choice) throw new MediaFailure(choice.error, { reason: 'mp4-unsupported' });
  const media: MediaAnalysis = { analysedAt: (options.now ?? Date.now)(), tracks, container: choice.container };
  if (choice.reason !== undefined) media.containerReason = choice.reason;
  return { media, layout, prepared };
}

