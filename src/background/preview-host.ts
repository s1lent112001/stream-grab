import type { DetectedStream, RequestContext } from '@/core/models/detected-stream';
import type { PreviewCache } from '@/core/preview/preview-cache';
import { PREVIEW_FRAME_TIMEOUT_MS, type PreviewJob, type PreviewMakeResult, parsePreviewMakeResult } from '@/core/preview/preview-job';
import { PreviewRunner, type PreviewRunnerDeps } from '@/core/preview/preview-runner';
import { PREVIEW_PORT, parsePreviewPortRequest, type PreviewPortRequest, type PreviewPortResponse } from '@/shared/messaging/protocol';
import { errorMessage } from '@/shared/utils/errors';
import type { Logger } from '@/shared/utils/logger';
import type { ReleaseContext } from './request-context';

/**
 * The service worker's side of previews (1.2.0): a port per open popup, its
 * previews made in the runner's lanes (1.2.4) and cancelled when the popup
 * closes; the offscreen document kept open while it makes them (and created
 * early when a preview will need it); and the short header-rule leases its
 * preview maker asks for.
 */

export interface PreviewHostDeps extends Omit<PreviewRunnerDeps, 'make' | 'warm'> {
  cache: PreviewCache;
  /** Installs the context's header rule for `url`'s host (may wait for another context's rule to go). */
  acquireContext(url: string, context: RequestContext): Promise<ReleaseContext>;
  /** Keeps the offscreen document open (once created) for a whole preview; the returned function lets it go. */
  holdOffscreen(): () => void;
  /** Makes sure the offscreen document exists (after the download coordinator's startup checks). */
  ensureOffscreen(): Promise<void>;
  sendMake(previewId: string, job: PreviewJob): Promise<unknown>;
  sendCancel(previewIds: string[]): Promise<void>;
  /** Stream ids that tasks in Queue and Completed show: their previews are kept when the cache is pruned. */
  keptStreamIds(): Promise<ReadonlySet<string>>;
  /** The picture the service worker is making for this stream before any popup asked (1.2.4): waited for, not fetched twice. */
  backgroundPending?(streamId: string): Promise<void> | undefined;
  /** Origin of extension pages (`chrome-extension://<id>/`): only the popup may connect. */
  extensionOrigin: string;
  logger?: Logger;
}

/** Resolves when `signal` aborts (never removed: the signal is the popup's, gone with it). */
function abortion(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => {
      resolve();
    }, { once: true });
  });
}

/** The offscreen document's answer may not come at all (it was closed): give up a little after its own timeout. */
const MAKE_GRACE_MS = 2000;

export class PreviewHost {
  readonly #deps: PreviewHostDeps;
  readonly #runner: PreviewRunner;
  /** Preview id → the context its requests carry (while the attempt runs). */
  readonly #contexts = new Map<string, RequestContext>();
  /** `tabId:frameId` → the metadata being asked of that frame: tiles of one page share one question. */
  readonly #asking = new Map<string, ReturnType<PreviewHostDeps['frameMetadata']>>();
  /** Lease id → its preview and release. */
  readonly #leases = new Map<string, { previewId: string; release: ReleaseContext }>();
  /** Stream id → runs making its preview for any popup now. */
  readonly #making = new Map<string, number>();
  #nextId = 1;

  constructor(deps: PreviewHostDeps) {
    this.#deps = deps;
    this.#runner = new PreviewRunner({
      ...deps,
      frameMetadata: (tabId, frameId) => this.#frameMetadata(tabId, frameId),
      make: (stream, job, signal) => this.#make(stream, job, signal),
      warm: () => {
        this.#warm();
      },
    });
  }

  /** Answers a popup's port (registered synchronously at startup with chrome.runtime.onConnect). */
  connect(port: chrome.runtime.Port): void {
    if (port.name !== PREVIEW_PORT || port.sender?.url?.startsWith(this.#deps.extensionOrigin) !== true) return;
    const controller = new AbortController();
    /** Streams being made for this popup. */
    const running = new Set<string>();
    /** Streams asked again while being made (a new revision: it may offer more sources now). */
    const again = new Set<string>();
    let asked = 0;
    port.onDisconnect.addListener(() => {
      controller.abort();
      this.#prune();
    });
    const make = async (request: PreviewPortRequest): Promise<'ready' | 'none'> => {
      for (;;) {
        again.delete(request.streamId);
        const outcome = await this.#run(request, controller.signal);
        if (outcome === 'ready' || !again.has(request.streamId) || controller.signal.aborted) return outcome;
      }
    };
    port.onMessage.addListener((message: unknown) => {
      const request = parsePreviewPortRequest(message);
      if (!request || asked >= 1000) return;
      asked += 1;
      if (running.has(request.streamId)) {
        again.add(request.streamId);
        return;
      }
      running.add(request.streamId);
      void make(request).then((outcome) => {
        running.delete(request.streamId);
        again.delete(request.streamId);
        if (controller.signal.aborted) return;
        const response: PreviewPortResponse = { streamId: request.streamId, outcome };
        try {
          port.postMessage(response);
        } catch {
          // The popup closed meanwhile.
        }
      });
    });
  }

  /**
   * A frame's metadata, asked once for every tile that needs it at the same time: a popup scrolled
   * through a long list would otherwise queue dozens of questions on the page's main thread.
   */
  #frameMetadata(tabId: number, frameId: number): ReturnType<PreviewHostDeps['frameMetadata']> {
    const key = `${tabId}:${frameId}`;
    let answer = this.#asking.get(key);
    if (!answer) {
      answer = this.#deps.frameMetadata(tabId, frameId).finally(() => {
        this.#asking.delete(key);
      });
      this.#asking.set(key, answer);
    }
    return answer;
  }

  /** Whether a popup is having this stream's preview made now (background pictures leave it alone). */
  isMaking(streamId: string): boolean {
    return this.#making.has(streamId);
  }

  /** One run of the runner, holding the offscreen document so it is not closed between two attempts. */
  async #run(request: PreviewPortRequest, signal: AbortSignal): Promise<'ready' | 'none'> {
    if (signal.aborted) return 'none';
    const { streamId } = request;
    this.#making.set(streamId, (this.#making.get(streamId) ?? 0) + 1);
    const release = this.#deps.holdOffscreen();
    try {
      // A picture being made in the background is waited for: the runner then finds it in the cache.
      const background = this.#deps.backgroundPending?.(streamId);
      if (background) await Promise.race([background, abortion(signal)]);
      return await this.#runner.run(streamId, request.tabId, signal);
    } catch (error) {
      this.#deps.logger?.warn('Could not make a preview', { error: errorMessage(error) });
      return 'none';
    } finally {
      release();
      const runs = (this.#making.get(streamId) ?? 1) - 1;
      if (runs > 0) this.#making.set(streamId, runs);
      else this.#making.delete(streamId);
    }
  }

  /** `preview/acquireContext` from the offscreen document. */
  async acquireContext(previewId: string, url: string): Promise<string | null> {
    const context = this.#contexts.get(previewId);
    if (!context || (context.referer === undefined && context.origin === undefined)) return null;
    const release = await this.#deps.acquireContext(url, context);
    if (!this.#contexts.has(previewId)) {
      // The attempt ended while this waited behind another rule: nobody would release it.
      await release();
      return null;
    }
    const leaseId = `preview-lease-${this.#nextId++}`;
    this.#leases.set(leaseId, { previewId, release });
    return leaseId;
  }

  /** `preview/releaseContext` from the offscreen document. */
  async releaseContext(leaseId: string): Promise<void> {
    const lease = this.#leases.get(leaseId);
    this.#leases.delete(leaseId);
    await lease?.release();
  }

  async #make(stream: DetectedStream, job: PreviewJob, signal: AbortSignal): Promise<PreviewMakeResult> {
    if (signal.aborted) return { failure: 'cancelled' };
    const previewId = `preview-${this.#nextId++}`;
    await this.#deps.ensureOffscreen();
    // The popup may have closed while the document was being created.
    if (signal.aborted) return { failure: 'cancelled' };
    this.#contexts.set(previewId, stream.requestContext);
    let onAbort: () => void = () => undefined;
    const cancelled = new Promise<PreviewMakeResult>((resolve) => {
      onAbort = () => {
        void this.#deps.sendCancel([previewId]).catch(() => undefined);
        resolve({ failure: 'cancelled' });
      };
    });
    signal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = this.#deps.sendMake(previewId, job).then(parsePreviewMakeResult);
      // A late rejection after the race is over must not surface as an unhandled error.
      answer.catch(() => undefined);
      const gaveUp = new Promise<PreviewMakeResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({ failure: 'timeout' });
        }, PREVIEW_FRAME_TIMEOUT_MS + MAKE_GRACE_MS);
      });
      return await Promise.race([answer, gaveUp, cancelled]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      this.#contexts.delete(previewId);
      // Leases the maker did not release (it was closed, or its answer was lost).
      for (const [leaseId, lease] of this.#leases) {
        if (lease.previewId !== previewId) continue;
        this.#leases.delete(leaseId);
        await lease.release().catch(() => undefined);
      }
    }
  }

  /**
   * Creates the offscreen document while the runner tries the player frame. Held until it exists,
   * so a preview that ended meanwhile still lets it be closed once idle.
   */
  #warm(): void {
    const release = this.#deps.holdOffscreen();
    void this.#deps
      .ensureOffscreen()
      .catch((error: unknown) => {
        this.#deps.logger?.warn('Could not create the offscreen document for previews', { error: errorMessage(error) });
      })
      .finally(release);
  }

  /**
   * Drops the pictures of a video the user removed (1.6.2): another one may be listed under its id. Not
   * one a task still shows.
   */
  forget(streamIds: readonly string[]): void {
    void this.#deps
      .keptStreamIds()
      .then((keep) => Promise.all(streamIds.filter((id) => !keep.has(id)).map((id) => this.#deps.cache.delete(id))))
      .catch((error: unknown) => {
        this.#deps.logger?.warn('Could not drop the preview of a removed video', { error: errorMessage(error) });
      });
  }

  #prune(): void {
    void this.#deps
      .keptStreamIds()
      .then((keep) => this.#deps.cache.prune(keep))
      .catch((error: unknown) => {
        this.#deps.logger?.warn('Could not prune the preview cache', { error: errorMessage(error) });
      });
  }
}
