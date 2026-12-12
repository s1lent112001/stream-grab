import { englishOf, type MessageKey } from '@/shared/i18n/i18n';
import { errorText, note, type Note, type Text } from '@/shared/i18n/text';
import type { SegmentStorage } from '@/core/download/download-storage';
import { isAbortError } from '@/core/download/retry-policy';
import { DEFAULT_RESERVE_BYTES, freeBytesOf, type EstimateStorage } from '@/core/download/storage-space';
import type { MediaAnalysis } from '@/core/models/media-info';
import { formatBytes } from '@/shared/utils/bytes';
import type { MediaProgress, MediaReport, MediaStage, MediaTaskSpec, SaveRequest, SubtitleFileRequest } from '@/core/models/download-task';
import { errorMessage } from '@/shared/utils/errors';
import type { Logger } from '@/shared/utils/logger';
import { FfmpegError, type FfmpegRunner } from './ffmpeg-job';
import { analyseTask, MediaFailure } from './media-analysis';
import { mergeTask, type EmbeddedSubtitle, type MergedFile } from './media-merge';
import { mergeFileName, type OutputFileStore } from './output-files';
import { buildSubtitleCues, subtitleFileData } from './subtitle-files';

export interface MediaManagerDeps {
  storage: SegmentStorage;
  ffmpeg: FfmpegRunner;
  report(report: MediaReport): void;
  /**
   * Hands the merged file to the service worker, which has Chrome save it.
   * Resolves to whether it took it (false: the task is no longer processing).
   */
  save(request: SaveRequest): Promise<boolean>;
  /** URL.createObjectURL / revokeObjectURL (injectable for tests). */
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
  now?: () => number;
  /** Progress is reported at most this often (stage changes and the outcome always). */
  reportIntervalMs?: number;
  /** How long cancel()/syncSettled() wait for stopped jobs to clean up. */
  settleTimeoutMs?: number;
  /** Per ffprobe command. */
  commandTimeoutMs?: number;
  /** A merge is stopped when FFmpeg makes no progress for this long. */
  stallTimeoutMs?: number;
  /** `navigator.storage.estimate`; without it free disk space is not checked before merging. */
  estimateStorage?: EstimateStorage;
  /** Merging stops short of leaving less than this free. */
  reserveBytes?: number;
  /**
   * The files on disk merges write to (OPFS; the media worker opens them):
   * deleted here once Chrome has saved its copy, or when the merge failed or
   * was cancelled. Without it merged files stream into Blob parts.
   */
  files?: Pick<OutputFileStore, 'remove'>;
  /** A file still open when it is deleted (its worker was just terminated) is retried this long. */
  fileLockWaitMs?: number;
  logger?: Logger;
}

/**
 * Disk space a merge needs on top of the stored segments: the merged file
 * (about their size; on disk in OPFS, or Blob parts Chrome keeps on disk) and
 * the copy Chrome saves in the Downloads folder (the same size, and most
 * often on the same disk).
 */
export function mergeSpaceNeeded(media: MediaAnalysis): number {
  return 2 * media.tracks.reduce((sum, track) => sum + track.bytes, 0);
}

interface Job {
  spec: MediaTaskSpec;
  controller: AbortController;
  progress: MediaProgress;
  lastReport: number;
  finished: Promise<void>;
  /** The failure report, when the job failed. */
  failed?: MediaReport;
}

/** FFmpeg's own failures in the user's words. */
export function describeFfmpegFailure(error: FfmpegError): Note {
  return note('twoSentences', error.text, note(FFMPEG_ACTIONS[error.kind]));
}

const FFMPEG_ACTIONS: Record<FfmpegError['kind'], MessageKey> = {
  load: 'errLoadAction',
  memory: 'errMemoryAction',
  disk: 'errDiskAction',
  timeout: 'errMergeKept',
  crashed: 'errMergeKept',
  'invalid-job': 'errMergeKept',
};

/**
 * What a recording says instead of each next step a media failure gives (a recording cannot be
 * downloaded again, and its data is always kept); a step not listed becomes "press Retry to merge
 * it again".
 */
const RECORDING_ACTIONS: Partial<Record<string, MessageKey>> = {
  errMergeKept: 'errRecordingRetryKept',
  errLoadAction: 'errRecordingRetryKept',
  errMemoryAction: 'errRecordingMemoryAction',
  errDiskAction: 'errRecordingDiskAction',
  errMergeRetryFails: 'errRecordingRetryFails',
};

/**
 * A failure of a recording from the player (1.3.0) in words that fit it: it cannot be downloaded
 * again, and its data is always kept, so Retry merges it again. Media failures are a problem and a
 * next step (`twoSentences`): the step is swapped; any other text gets "The recording is kept…".
 */
export function recordingFailureMessage(text: Text): Note {
  // Already says what Retry does: only that the recording is kept.
  if (typeof text === 'object' && text.key === 'errOldLayout') return note('twoSentences', text, note('errRecordingKept'));
  if (typeof text === 'object' && text.key === 'twoSentences' && text.args?.length === 2) {
    const [problem, step] = text.args;
    if (problem !== undefined && typeof step === 'object') {
      return note('twoSentences', problem, note(RECORDING_ACTIONS[step.key] ?? 'errRecordingKeptRetry'));
    }
  }
  return note('twoSentences', text, note('errRecordingKeptRetry'));
}

/** Overall percentage of a job: analysis 0–10, merge 10–95, check 95, saving 97. */
function percentAt(stage: MediaStage, fraction = 0): number {
  switch (stage) {
    case 'waiting':
    case 'preparing':
    case 'loading':
      return 0;
    case 'analysing':
      return 10 * fraction;
    case 'merging':
      return 10 + 85 * fraction;
    case 'verifying':
      return 95;
    case 'saving':
      return 97;
  }
}

/**
 * Runs media jobs inside the offscreen document, next to the download
 * manager, with the same convergence contract: `sync()` runs exactly the
 * listed jobs, cancelled jobs delete their task's data and say so once.
 *
 * A job analyses the stored data (analyseTask), merges it (mergeTask) into a
 * file on disk of its own (`files`, one name per attempt), and hands the file
 * to the service worker as a blob: URL (`save`). From then on the job only
 * holds that URL and file alive, because Chrome reads the file from it while
 * saving; the service worker follows the save and drops the task from its
 * work list when it is over, which releases the URL and deletes the file (not
 * sooner: a download Chrome has not started yet fails when its file is gone).
 * A task with subtitle tracks (0.7.0) has their cues timed on the merged
 * file (subtitle-files.ts) before the merge: as Settings asks, they go into
 * the file (when that fails, the video is merged again without them and they
 * become files) and/or become files, as blob: URLs held the same way: the
 * service worker saves them after the video, named after it.
 * Stored segments are the service worker's to delete after a save; the engine
 * deletes them only on cancel, or when they turned out to be unusable.
 *
 * FFmpeg commands run through one FfmpegRunner, which serialises them; the
 * service worker hands over one task at a time anyway (FFmpeg's heap is large).
 */
/**
 * Whether a merge with embedded subtitles may have failed because of them:
 * FFmpeg refused the command or the result missed a stream, or FFmpeg itself
 * failed (crashed, ran out of memory, stalled). Not a full disk or FFmpeg
 * that cannot load: those fail the same way without subtitles.
 */
function subtitlesMayHaveFailed(error: unknown): boolean {
  if (error instanceof MediaFailure) return error.withSubtitles;
  return error instanceof FfmpegError && error.kind !== 'disk' && error.kind !== 'load';
}

export class MediaManager {
  readonly #deps: MediaManagerDeps;
  readonly #now: () => number;
  readonly #createUrl: (blob: Blob) => string;
  readonly #revokeUrl: (url: string) => void;
  readonly #jobs = new Map<string, Job>();
  /** Merged files Chrome is saving: task → blob: URLs (the video's, then its subtitle files'), file on disk and its size. */
  readonly #held = new Map<string, { urls: string[]; file: string | undefined; bytes: number }>();
  /**
   * Failure reports of jobs, until a sync no longer lists their task. A sync the service worker built
   * before the failure reached it still lists the task: running the job again would fail or merge for
   * nothing, and the next sync would cancel it, deleting the segments Retry needs. The failure is sent
   * again instead (the service worker ignores it for a task no longer processing).
   */
  readonly #failed = new Map<string, MediaReport>();
  /** Makes each merge's file name unique, also within one millisecond. */
  #attempts = 0;

  constructor(deps: MediaManagerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#createUrl = deps.createUrl ?? ((blob) => URL.createObjectURL(blob));
    this.#revokeUrl = deps.revokeUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  /** Tasks with a running job or a file being saved. */
  get running(): string[] {
    return [...this.#jobs.keys(), ...this.#held.keys()];
  }

  sync(specs: readonly MediaTaskSpec[]): string[] {
    const wanted = new Set(specs.map((spec) => spec.taskId));
    for (const [taskId, job] of this.#jobs) {
      if (!wanted.has(taskId)) job.controller.abort();
    }
    // Saved (or given up): the URL is no longer needed. The segments are the service worker's business.
    for (const taskId of [...this.#held.keys()]) {
      if (!wanted.has(taskId)) this.#release(taskId);
    }
    for (const taskId of [...this.#failed.keys()]) {
      if (!wanted.has(taskId)) this.#failed.delete(taskId);
    }
    for (const spec of specs) {
      if (this.#jobs.has(spec.taskId) || this.#held.has(spec.taskId)) continue;
      const failed = this.#failed.get(spec.taskId);
      if (failed) this.#deps.report(failed);
      else this.#start(spec);
    }
    return specs.map((spec) => spec.taskId).filter((id) => this.#jobs.has(id) || this.#held.has(id));
  }

  /** Like sync(), resolving once the jobs it stopped have cleaned up (the document may be closed next). */
  async syncSettled(specs: readonly MediaTaskSpec[]): Promise<string[]> {
    const wanted = new Set(specs.map((spec) => spec.taskId));
    const stopping = [...this.#jobs.keys()].filter((taskId) => !wanted.has(taskId));
    const running = this.sync(specs);
    await this.#settle(stopping);
    return running;
  }

  /** Stops these tasks' jobs (FFmpeg included) and deletes their data, also while Chrome saves the file. */
  async cancel(taskIds: readonly string[]): Promise<void> {
    for (const taskId of taskIds) this.#jobs.get(taskId)?.controller.abort();
    for (const taskId of taskIds) {
      if (!this.#held.has(taskId)) continue;
      this.#release(taskId);
      await this.#deps.storage.deleteTask(taskId).catch(() => undefined);
      this.#deps.report({ taskId, progress: this.#progress('saving'), outcome: { status: 'cancelled' } });
    }
    await this.#settle(taskIds);
  }

  async idle(): Promise<void> {
    while (this.#jobs.size > 0) await Promise.allSettled([...this.#jobs.values()].map((job) => job.finished));
  }

  #release(taskId: string): void {
    const held = this.#held.get(taskId);
    this.#held.delete(taskId);
    if (!held) return;
    for (const url of held.urls) this.#revokeUrl(url);
    void this.#removeFile(held.file);
  }

  /** Deletes a merged file on disk; one that cannot be deleted now is left to the service worker's cleanup. */
  async #removeFile(file: string | undefined): Promise<void> {
    const files = this.#deps.files;
    if (file === undefined || !files) return;
    try {
      const outcome = await files.remove(file, { waitLockedMs: this.#deps.fileLockWaitMs ?? 3_000 });
      if (outcome === 'locked') this.#deps.logger?.warn('A merged file is still open and was left for cleanup', { file });
    } catch (error) {
      this.#deps.logger?.warn('Could not delete a merged file', { file, error: errorMessage(error) });
    }
  }

  /** The name of a merge's file on disk, new for every attempt; undefined without `files`. */
  #fileFor(taskId: string, media: MediaAnalysis): string | undefined {
    if (!this.#deps.files) return undefined;
    const attempt = `${Math.max(0, Math.floor(this.#now())).toString(36)}${(this.#attempts++ % 1296).toString(36)}`;
    return mergeFileName(taskId, media.container, attempt.slice(-13));
  }

  async #settle(taskIds: readonly string[]): Promise<void> {
    const pending = taskIds.flatMap((taskId) => {
      const job = this.#jobs.get(taskId);
      return job ? [job.finished] : [];
    });
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#deps.settleTimeoutMs ?? 15_000);
    });
    await Promise.race([Promise.allSettled(pending), timeout]);
    clearTimeout(timer);
  }

  #progress(stage: MediaStage, fraction = 0, extra: Partial<MediaProgress> = {}): MediaProgress {
    return { stage, step: 1, steps: 1, percent: Math.floor(percentAt(stage, fraction)), startedAt: this.#now(), ...extra };
  }

  /** Fails before merging when the merged file and its saved copy would not fit. */
  async #checkSpace(media: MediaAnalysis): Promise<void> {
    const estimate = await this.#deps.estimateStorage?.().catch(() => undefined);
    const free = estimate ? freeBytesOf(estimate) : undefined;
    if (free === undefined) return;
    // A file Chrome is still saving (1.4.0: the next merge may start meanwhile) has its copy to come.
    const saving = [...this.#held.values()].reduce((sum, held) => sum + held.bytes, 0);
    const needed = mergeSpaceNeeded(media) + saving + (this.#deps.reserveBytes ?? DEFAULT_RESERVE_BYTES);
    if (free >= needed) return;
    const space = note(saving > 0 ? 'errMergeNoSpaceSaving' : 'errMergeNoSpace', formatBytes(needed), formatBytes(free));
    throw new MediaFailure(note('twoSentences', space, note('errDiskAction')));
  }

  #start(spec: MediaTaskSpec): void {
    const job: Job = {
      spec,
      controller: new AbortController(),
      progress: this.#progress('preparing'),
      lastReport: 0,
      finished: Promise.resolve(),
    };
    this.#jobs.set(spec.taskId, job);
    job.finished = this.#run(job).finally(() => {
      if (this.#jobs.get(spec.taskId) !== job) return;
      this.#jobs.delete(spec.taskId);
      if (job.failed) this.#failed.set(spec.taskId, job.failed);
    });
  }

  /** Records progress; a new stage or step is always reported, finer updates at most every reportIntervalMs. */
  #update(job: Job, stage: MediaStage, fraction: number, extra: { step?: number; steps?: number; detail?: string } = {}): void {
    const previous = job.progress;
    const { detail, ...counts } = extra;
    job.progress = {
      stage,
      step: counts.step ?? 1,
      steps: counts.steps ?? 1,
      percent: Math.floor(percentAt(stage, fraction)),
      startedAt: previous.startedAt,
      ...(detail !== undefined ? { detail } : {}),
    };
    const changed = previous.stage !== stage || previous.step !== job.progress.step;
    const now = this.#now();
    if (!changed && now - job.lastReport < (this.#deps.reportIntervalMs ?? 250)) return;
    job.lastReport = now;
    this.#deps.report({ taskId: job.spec.taskId, progress: job.progress });
  }

  async #run(job: Job): Promise<void> {
    const { spec, controller } = job;
    const { storage, ffmpeg } = this.#deps;
    const signal = controller.signal;
    const urls: string[] = [];
    let file: string | undefined;
    try {
      const { media, layout, prepared } = await analyseTask(spec.taskId, {
        storage,
        ffmpeg,
        format: spec.format,
        signal,
        now: this.#now,
        ...(this.#deps.commandTimeoutMs !== undefined ? { timeoutMs: this.#deps.commandTimeoutMs } : {}),
        progress: (update) => {
          const steps = update.steps;
          const fraction = update.stage === 'analysing' ? (update.step - 1) / Math.max(1, steps) : 0;
          this.#update(job, update.stage, fraction, { step: update.step, steps, ...(update.detail !== undefined ? { detail: update.detail } : {}) });
        },
      });
      await this.#checkSpace(media);
      // Subtitles (0.7.0) on the merged file's timeline, read before the merge so they can go into it.
      const timed = spec.subtitles
        ? await buildSubtitleCues(spec.taskId, {
            storage,
            ffmpeg,
            signal,
            media,
            layout,
            prepared,
            protocol: spec.subtitles.protocol,
            ...(this.#deps.commandTimeoutMs !== undefined ? { timeoutMs: this.#deps.commandTimeoutMs } : {}),
          })
        : [];
      const toEmbed =
        spec.subtitles && spec.subtitles.mode !== 'file'
          ? timed.flatMap((track): EmbeddedSubtitle[] => {
              if ('error' in track) return [];
              const info = layout.find((candidate) => candidate.trackId === track.trackId);
              return [{ trackId: track.trackId, cues: track.cues, ...(info?.language !== undefined ? { language: info.language } : {}), ...(info?.name !== undefined ? { name: info.name } : {}) }];
            })
          : [];
      const merge = (subtitles: readonly EmbeddedSubtitle[]) =>
        mergeTask(spec.taskId, {
          storage,
          ffmpeg,
          signal,
          media,
          layout,
          prepared,
          ...(spec.title !== '' ? { title: spec.title } : {}),
          ...(this.#deps.stallTimeoutMs !== undefined ? { stallTimeoutMs: this.#deps.stallTimeoutMs } : {}),
          ...(file !== undefined ? { outputFile: file } : {}),
          ...(subtitles.length > 0 ? { subtitles } : {}),
          progress: (update) => {
            if (update.stage === 'merging') this.#update(job, 'merging', update.fraction);
            else this.#update(job, 'verifying', 1);
          },
        });
      file = this.#fileFor(spec.taskId, media);
      let merged: MergedFile;
      try {
        merged = await merge(toEmbed);
      } catch (error) {
        if (toEmbed.length === 0 || signal.aborted || isAbortError(error) || !subtitlesMayHaveFailed(error)) throw error;
        // Subtitles never cost the video: merge without them, and save them as files instead.
        this.#deps.logger?.warn('The video could not be merged with its subtitles, so they are saved as files', { error: errorMessage(error) });
        await this.#removeFile(file);
        // A file that could not be deleted yet still takes its space.
        await this.#checkSpace(media);
        file = this.#fileFor(spec.taskId, media);
        merged = await merge([]);
      }
      if (merged.fileError !== undefined) {
        this.#deps.logger?.warn('The merged file could not be written to disk, so it was kept in memory', { error: merged.fileError });
      }
      signal.throwIfAborted();
      // Subtitle files next to the video, cut at its real end; one that cannot be made does not stop the video.
      const subtitles: SubtitleFileRequest[] = [];
      for (const track of timed) {
        const embedded = merged.embeddedSubtitles.includes(track.trackId);
        if ('error' in track) {
          this.#deps.logger?.warn('A subtitle track could not be read', { trackId: track.trackId, error: englishOf(track.error) });
          subtitles.push(track);
          continue;
        }
        // Embedded only, as Settings asks; a track that could not be embedded gets its file instead.
        if (embedded && spec.subtitles?.mode === 'embed') {
          subtitles.push({ trackId: track.trackId, embedded: true });
          continue;
        }
        let data: Blob;
        try {
          data = subtitleFileData(track.cues, spec.subtitles?.format ?? 'srt', merged.durationSec);
        } catch (error) {
          subtitles.push(embedded ? { trackId: track.trackId, embedded: true } : { trackId: track.trackId, error: errorText(error) });
          continue;
        }
        const subtitleUrl = this.#createUrl(data);
        urls.push(subtitleUrl);
        subtitles.push({ trackId: track.trackId, ...(embedded ? { embedded: true as const } : {}), url: subtitleUrl, size: data.size });
      }
      const url = this.#createUrl(merged.data);
      urls.unshift(url);
      this.#update(job, 'saving', 1);
      const accepted = await this.#deps.save({
        taskId: spec.taskId,
        url,
        container: merged.container,
        size: merged.data.size,
        media,
        ...(subtitles.length > 0 ? { subtitles } : {}),
      });
      signal.throwIfAborted();
      if (!accepted) {
        // Cancelled or removed while merging: the service worker no longer wants it.
        for (const held of urls) this.#revokeUrl(held);
        await this.#removeFile(file);
        this.#deps.report({ taskId: spec.taskId, progress: job.progress, outcome: { status: 'cancelled' } });
        return;
      }
      this.#held.set(spec.taskId, { urls, file, bytes: merged.data.size });
    } catch (error) {
      for (const url of urls) this.#revokeUrl(url);
      // Whatever went wrong, the file (complete or not) is of no use: Retry merges into a new one.
      await this.#removeFile(file);
      if (signal.aborted || isAbortError(error)) {
        // Cancelled or removed: nobody wants this data any more.
        await storage.deleteTask(spec.taskId).catch(() => undefined);
        this.#deps.report({ taskId: spec.taskId, progress: job.progress, outcome: { status: 'cancelled' } });
        return;
      }
      // A recording from the player (1.3.0) cannot be made again: whatever failed, its data stays.
      const discard = error instanceof MediaFailure && error.discardData && spec.recording !== true;
      if (discard) await storage.deleteTask(spec.taskId).catch(() => undefined);
      const failure =
        error instanceof MediaFailure
          ? error.text
          : error instanceof FfmpegError
            ? describeFfmpegFailure(error)
            : note('errMediaFailedReason', errorText(error));
      const message = spec.recording === true ? recordingFailureMessage(failure) : failure;
      const reason = error instanceof MediaFailure ? error.reason : undefined;
      job.failed = {
        taskId: spec.taskId,
        progress: job.progress,
        outcome: { status: 'failed', message, ...(discard ? { discardedData: true } : {}), ...(reason ? { reason } : {}) },
      };
      this.#deps.report(job.failed);
    }
  }
}
