import type { DownloadTask, EngineReport } from '@/core/models/download-task';
import { recordingStreamId } from '@/core/recording/recording-values';
import type { PlayerFrameRequest } from '@/shared/types/page-metadata';
import { errorMessage } from '@/shared/utils/errors';
import type { Logger } from '@/shared/utils/logger';
import type { PreviewCache } from './preview-cache';
import { parsePlayerFrame } from './preview-image';
import { readyPreview } from './preview-runner';

/**
 * Preview pictures of recordings (1.3.1): once a recording has stored its
 * first media, the service worker asks the page's player for what it shows
 * (`content/getPlayerFrame`, the 1.2.0 player frame) and stores it under the
 * task's own stream id, where the Queue and Completed tiles look for it.
 *
 * The frame asked is the one whose page sends the recording (its port's
 * sender): starting a recording reloads the page, so an iframe's ID changes.
 * It is asked of that frame's document only, so a page the tab went on to
 * (another video at the same position) never gives its picture.
 * The `<video>` is found by position only, as the page's hook chose it. A
 * nearly black picture (a fade-in, an ad slot) is asked again a little later,
 * a few times; DRM or a locked canvas, or a tab closed meanwhile, keeps the
 * icon. The task's `recording.previewAt` is set once the picture is stored:
 * the tile asks again under that new revision.
 */

/** When the picture is asked, counted from the first report of stored media (ms). */
export const RECORDING_PICTURE_TIMES_MS = [1000, 3000, 7000, 15_000] as const;

/** The frame whose page sends the recording, and its document when Chrome told it. */
export interface RecordingFrame {
  frameId: number;
  documentId?: string;
}

export interface RecordingPicturesDeps {
  cache: PreviewCache;
  task(taskId: string): Promise<DownloadTask | undefined>;
  /**
   * The raw answer of the frame's content script to `content/getPlayerFrame`: of that document when
   * `documentId` is given (rejected once the frame shows another one).
   */
  playerFrame(tabId: number, frame: RecordingFrame, request: PlayerFrameRequest): Promise<unknown>;
  /** Sets the task's `recording.previewAt`. */
  stored(taskId: string, at: number): Promise<void>;
  delay(ms: number): Promise<void>;
  now(): number;
  logger?: Logger;
}

export class RecordingPictures {
  readonly #deps: RecordingPicturesDeps;
  /** Runs of tasks (task ID and when the run started) whose picture this worker sought: once each, whatever came of it. */
  readonly #sought = new Set<string>();
  readonly #running = new Set<Promise<void>>();

  constructor(deps: RecordingPicturesDeps) {
    this.#deps = deps;
  }

  /** An engine report: the first one of a recording with stored media starts looking for its picture. */
  report(report: EngineReport): void {
    const recording = report.progress.recording;
    const frameId = recording?.frameId;
    // A new run (Retry of a recording that kept nothing) seeks again.
    const sought = `${report.taskId}:${report.progress.startedAt}`;
    if (frameId === undefined || report.progress.segmentsDone === 0 || this.#sought.has(sought)) return;
    this.#sought.add(sought);
    const frame: RecordingFrame = recording?.documentId === undefined ? { frameId } : { frameId, documentId: recording.documentId };
    const run = this.#seek(report.taskId, frame)
      .catch((error: unknown) => {
        this.#deps.logger?.warn('Could not keep a recording picture', { error: errorMessage(error) });
      })
      .finally(() => {
        this.#running.delete(run);
      });
    this.#running.add(run);
  }

  /** Resolves once every search has ended (tests). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.all([...this.#running]);
  }

  async #seek(taskId: string, frame: RecordingFrame): Promise<void> {
    const deps = this.#deps;
    const key = recordingStreamId(taskId);
    const first = await deps.task(taskId);
    // A task of 1.3.0 (its stream id is shared with other recordings), or one that has its picture.
    if (first?.recording === undefined || first.source.streamId !== key || first.recording.previewAt !== undefined) return;
    // Stored by an earlier worker that stopped before it marked the task.
    if ((await deps.cache.get(key).catch(() => undefined))?.status === 'ready') {
      await deps.stored(taskId, deps.now());
      return;
    }
    let waited = 0;
    for (const at of RECORDING_PICTURE_TIMES_MS) {
      await deps.delay(at - waited);
      waited = at;
      const task = await deps.task(taskId);
      // Removed meanwhile.
      if (task?.recording === undefined) return;
      const request: PlayerFrameRequest = { index: task.recording.videoIndex, byPosition: true, rejectBlank: true };
      let raw: unknown;
      try {
        raw = await deps.playerFrame(task.source.tabId, frame, request);
      } catch {
        continue; // the page did not answer (busy, reloading, closed, another page now)
      }
      const answer = parsePlayerFrame(raw);
      if ('image' in answer) {
        await deps.cache.put(readyPreview(key, answer.image, 'player', deps.now()));
        await deps.stored(taskId, deps.now());
        return;
      }
      // DRM, a picture from another site without CORS: it never gets one.
      if (answer.failure === 'locked' || answer.failure === 'invalid') return;
    }
  }
}
