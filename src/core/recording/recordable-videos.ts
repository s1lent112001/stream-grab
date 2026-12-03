import type { FrameMetadata } from '@/shared/types/page-metadata';

/**
 * The `<video>` elements of a tab the popup offers under "Record from the page" (1.3.0).
 * Without the `webNavigation` permission the frames of a tab cannot be listed, so the
 * candidates are the top frame and the frames the extension has seen a video in (a detected
 * stream, a frame that played); each is asked for its `<video>` elements.
 */
export interface RecordableVideo {
  frameId: number;
  /** Position among the frame's `<video>` elements: what `downloads/record` takes as `videoIndex`. */
  videoIndex: number;
  isTopFrame: boolean;
  frameUrl: string;
  title: string;
  /** Seconds; absent for a live stream (the browser reports no finite length). */
  durationSec?: number;
  width?: number;
  height?: number;
  /** It has no finite length: a live stream (a player that keeps a finite window is marked by the user). */
  live: boolean;
  /** It has played or shows a picture: more likely the video the user means. */
  active: boolean;
}

export interface RecordableVideoDeps {
  /** Frames other than the top frame that showed a video in the tab. */
  frames(tabId: number): Promise<readonly number[]>;
  metadata(tabId: number, frameId: number): Promise<FrameMetadata | null>;
}

/** At most this many videos are offered (a page of many thumbnails is not a player). */
export const MAX_RECORDABLE_VIDEOS = 12;

/** A video this small is a preview thumbnail, not a player. */
const MIN_PICTURE_PX = 120;

export async function listRecordableVideos(tabId: number, deps: RecordableVideoDeps): Promise<RecordableVideo[]> {
  const frameIds = [...new Set([0, ...(await deps.frames(tabId))])];
  const found: RecordableVideo[] = [];
  for (const metadata of await Promise.all(frameIds.map(async (frameId) => ({ frameId, metadata: await deps.metadata(tabId, frameId) })))) {
    const { frameId, metadata: frame } = metadata;
    if (!frame) continue;
    frame.videos.forEach((video, videoIndex) => {
      // A spare element with nothing to play (Vimeo keeps an empty second one): not a video, and recording it fails.
      if (video.noSource) return;
      const wide = video.width ?? 0;
      const tall = video.height ?? 0;
      // Unknown size (not loaded yet) stays listed: an MSE player may not have a picture yet.
      if ((wide > 0 && wide < MIN_PICTURE_PX) || (tall > 0 && tall < MIN_PICTURE_PX)) return;
      const title = video.title ?? (frame.isTopFrame ? (frame.structuredTitle ?? frame.socialTitle ?? frame.documentTitle) : undefined) ?? frame.documentTitle ?? '';
      const entry: RecordableVideo = {
        frameId,
        videoIndex,
        isTopFrame: frame.isTopFrame,
        frameUrl: frame.url,
        title,
        live: video.duration === undefined,
        active: video.played === true || video.hasPicture === true,
      };
      if (video.duration !== undefined) entry.durationSec = video.duration;
      if (video.width !== undefined) entry.width = video.width;
      if (video.height !== undefined) entry.height = video.height;
      found.push(entry);
    });
  }
  // The video being watched first, then the page's order.
  return found.sort((a, b) => Number(b.active) - Number(a.active)).slice(0, MAX_RECORDABLE_VIDEOS);
}

/** Remembers, per tab, the frames that showed a video (chrome.storage.session in the extension). */
export interface FrameNoteStore {
  load(tabId: number): Promise<readonly number[]>;
  save(tabId: number, frames: readonly number[]): Promise<void>;
  remove(tabId: number): Promise<void>;
}

const MAX_NOTED_FRAMES = 12;

export class VideoFrames {
  readonly #store: FrameNoteStore;

  constructor(store: FrameNoteStore) {
    this.#store = store;
  }

  async note(tabId: number, frameId: number): Promise<void> {
    if (frameId === 0) return;
    const known = await this.#store.load(tabId);
    if (known.includes(frameId)) return;
    await this.#store.save(tabId, [...known, frameId].slice(-MAX_NOTED_FRAMES));
  }

  list(tabId: number): Promise<readonly number[]> {
    return this.#store.load(tabId);
  }

  drop(tabId: number): Promise<void> {
    return this.#store.remove(tabId);
  }
}
