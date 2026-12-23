import type { DetectedStream } from '@/core/models/detected-stream';
import type { FrameMetadata, PlayedFrameReport, VideoElementInfo } from '@/shared/types/page-metadata';
import { errorMessage } from '@/shared/utils/errors';
import type { Logger } from '@/shared/utils/logger';
import type { PreviewCache } from './preview-cache';
import { parsePreviewDataUrl, type PreviewImage } from './preview-image';
import { postNames, type StreamName } from './post-names';
import { readyPreview } from './preview-runner';
import { isProtected, playedStreams, type TabVideos } from './preview-sources';

/**
 * Frames of videos as they played (1.2.4), sent by the content scripts: each is
 * matched to the listed stream its `<video>` plays, by the same rules the popup
 * uses for the player frame (`playedStreams`), and cached as that stream's
 * preview unless it has one. A frame whose stream is not listed yet (still
 * being found or inspected) is held in memory for its tab until it is, at most
 * HOLD_PER_TAB a tab for HOLD_MS. A frame of a page older than the tab's list
 * (sent by a page being left, or held from it) is dropped. A frame that
 * would fit several listed streams (two in one frame, nothing to tell them
 * apart) is dropped, and so is one of a protected stream (its picture is black).
 */

/** Frames held per tab (the oldest go first). */
export const PLAYED_HOLD_PER_TAB = 5;
/** How long a frame is held for a stream not listed yet (ms). */
export const PLAYED_HOLD_MS = 5 * 60_000;

export interface PlayedFramesDeps {
  cache: PreviewCache;
  /** The tab's videos now, and when the page of its list started. */
  videos(tabId: number): Promise<TabVideos<DetectedStream> & { listStartedAt?: number | undefined }>;
  /** Resolves once the files loaded by script that are being checked now are known. */
  filesChecked(tabId: number): Promise<void>;
  /** The page names listed videos after their posts (1.6.0). */
  named?(tabId: number, names: readonly StreamName[]): Promise<void>;
  now(): number;
  logger?: Logger;
}

interface Held {
  frameId: number;
  index: number;
  videos: VideoElementInfo[];
  image: PreviewImage;
  /** When its page started (the content script's clock: the same as the list's start). */
  pageStart: number;
  /** When the service worker got it. */
  at: number;
}

/** Placed (cached, or a picture was there already), dropped, or kept for a later list. */
type Placement = 'placed' | 'dropped' | 'hold';

export class PlayedFrames {
  readonly #deps: PlayedFramesDeps;
  readonly #held = new Map<number, Held[]>();
  /** Tabs closed: a frame placed while its tab closed is not held. */
  readonly #closed = new Set<number>();
  /** Tabs whose running file checks are waited for. */
  readonly #checking = new Set<number>();
  /** Work per tab, chained: a frame and a list change never interleave. */
  readonly #chains = new Map<number, Promise<void>>();

  constructor(deps: PlayedFramesDeps) {
    this.#deps = deps;
  }

  /** A content script sent a frame of `frameId` in `tabId`. */
  offer(tabId: number, frameId: number, report: PlayedFrameReport): void {
    const image = parsePreviewDataUrl(report.dataUrl);
    if (!image) return;
    if (this.#closed.has(tabId)) return;
    const frame: Held = { frameId, index: report.index, videos: report.videos, image, pageStart: report.pageStart, at: this.#deps.now() };
    this.#chain(tabId, async () => {
      const videos = await this.#deps.videos(tabId);
      const { listStartedAt } = videos;
      // Sent by a page being left (a navigation started, a single-page site moved on).
      if (!this.#current(frame, listStartedAt)) return;
      if ((await this.#place(tabId, frame, videos)) !== 'hold' || this.#closed.has(tabId)) return;
      const held = [...(this.#held.get(tabId) ?? []).filter((kept) => this.#current(kept, listStartedAt)), frame];
      this.#held.set(tabId, held.slice(-PLAYED_HOLD_PER_TAB));
      if (videos.checking === true) this.#lookAgain(tabId);
    });
  }

  /** The tab's list changed: frames held may have their stream now. Those of the page before are dropped. */
  listChanged(tabId: number): void {
    // A frame being placed now may still be held.
    if (!this.#held.has(tabId) && !this.#chains.has(tabId)) return;
    this.#chain(tabId, async () => {
      if (!this.#held.has(tabId)) return;
      const videos = await this.#deps.videos(tabId);
      const { listStartedAt } = videos;
      const now = this.#deps.now();
      const keep: Held[] = [];
      for (const frame of this.#held.get(tabId) ?? []) {
        if (!this.#current(frame, listStartedAt, now)) continue;
        if ((await this.#place(tabId, frame, videos)) === 'hold') keep.push(frame);
      }
      if (this.#closed.has(tabId)) return;
      if (keep.length > 0 && videos.checking === true) this.#lookAgain(tabId);
      if (keep.length > 0) this.#held.set(tabId, keep);
      else this.#held.delete(tabId);
    });
  }

  /** The tab closed. */
  dropTab(tabId: number): void {
    this.#held.delete(tabId);
    this.#closed.add(tabId);
  }

  /** Frames held for a tab (tests). */
  heldCount(tabId: number): number {
    return this.#held.get(tabId)?.length ?? 0;
  }

  /** Resolves once every tab's work is done (tests). */
  async idle(): Promise<void> {
    while (this.#chains.size > 0) await Promise.all([...this.#chains.values()]);
  }

  /** The files being checked may be what the frames held show, or prove that they are not: a check that lists nothing changes no list. */
  #lookAgain(tabId: number): void {
    if (this.#checking.has(tabId)) return;
    this.#checking.add(tabId);
    void this.#deps
      .filesChecked(tabId)
      .catch(() => undefined)
      .then(() => {
        this.#checking.delete(tabId);
        this.listChanged(tabId);
      });
  }

  /** Of the tab's current page, and not held too long. */
  #current(frame: Held, listStartedAt: number | undefined, now = this.#deps.now()): boolean {
    return now - frame.at < PLAYED_HOLD_MS && (listStartedAt === undefined || frame.pageStart >= listStartedAt);
  }

  #chain(tabId: number, work: () => Promise<void>): void {
    const next = (this.#chains.get(tabId) ?? Promise.resolve())
      .then(work)
      .catch((error: unknown) => {
        this.#deps.logger?.warn('Could not keep a played frame', { error: errorMessage(error) });
      })
      .finally(() => {
        if (this.#chains.get(tabId) === next) this.#chains.delete(tabId);
      });
    this.#chains.set(tabId, next);
  }

  async #place(tabId: number, frame: Held, videos: TabVideos<DetectedStream>): Promise<Placement> {
    const metadata: FrameMetadata = { url: '', isTopFrame: frame.frameId === 0, videos: frame.videos };
    const names = postNames(frame.frameId, metadata, videos);
    if (names.length > 0) await this.#deps.named?.(tabId, names);
    const matches = playedStreams(frame.frameId, metadata, frame.index, videos);
    if (matches.length === 0) return 'hold';
    if (matches.length > 1) return 'dropped';
    const stream = matches[0]!;
    // Not inspected yet: it may turn out protected, whose frames are black.
    if (stream.status === 'pending') return 'hold';
    if (isProtected(stream)) return 'dropped';
    const cached = await this.#deps.cache.get(stream.id).catch(() => undefined);
    if (cached?.status === 'ready') return 'placed';
    await this.#deps.cache.put(readyPreview(stream.id, frame.image, 'player', this.#deps.now()));
    return 'placed';
  }
}
