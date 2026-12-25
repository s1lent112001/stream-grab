import { isNearSize, lengthOf, loadedByScript, maybeSameVideo, mayPlay, playsAnother, sizesKnown, type PlayedVideo } from '@/core/detection/player-match';
import { isLinkOfRow } from '@/core/detection/video-files';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { FrameMetadata, VideoElementInfo } from '@/shared/types/page-metadata';
import { cleanText } from '@/shared/types/page-metadata';
import { dedupeKey } from '@/shared/utils/url';

/**
 * Where a stream's preview picture comes from (1.2.0), cheapest first:
 *
 * 1. `poster`:        the `poster` of the `<video>` that plays the stream;
 * 2. `player`:        the frame that `<video>` shows now, drawn by the frame's content script
 *                     (no request, no decoding); tried before the poster once the video has
 *                     played (1.2.4): the poster no longer shows, and the frame costs no request;
 * 3. `file-frame`:    a frame at about 10% of an MP4 / WebM file, made in the offscreen document
 *                     (only when the server takes byte ranges, else Chrome reads the whole file);
 *    `segment-frame`: a frame from the init segment and one fMP4 / CMAF segment of an HLS / DASH
 *                     stream, made in the offscreen document with MSE (the maker gives up on
 *                     MPEG-TS segments, which MSE cannot read);
 * 4. `page-picture`:  a picture the page declares for the video itself: the `thumbnailUrl` of a
 *                     schema.org VideoObject, or `og:image` of a video page (never a plain `og:image`,
 *                     which usually pictures the page);
 * 5. the static icon, when every source fails (not listed).
 *
 * Steps 1 and 2 use a `<video>` only when it is known to play the stream (`playingVideo`).
 */
export type PreviewSource =
  | { kind: 'poster'; url: string }
  | { kind: 'player'; frameId: number; index: number; src?: string; durationSec?: number }
  | { kind: 'file-frame'; url: string }
  | { kind: 'segment-frame' }
  | { kind: 'page-picture'; url: string };

export type PreviewSourceKind = PreviewSource['kind'];

/** Every kind once: a Record must name each, so the list cannot drift from the type. */
const KINDS: Record<PreviewSourceKind, true> = {
  poster: true,
  player: true,
  'file-frame': true,
  'segment-frame': true,
  'page-picture': true,
};
export const PREVIEW_SOURCE_KINDS = Object.keys(KINDS) as readonly PreviewSourceKind[];

export type PreviewStream = Pick<
  DetectedStream,
  'url' | 'dedupeKey' | 'childKeys' | 'protocol' | 'status' | 'frameId' | 'manifest' | 'progressive' | 'media' | 'evidence'
>;

/** A tab's videos: those its list shows, and those the junk filter hides from it (a player may be showing one: an ad before the film). */
export interface TabVideos<T extends PreviewStream = PreviewStream> {
  listed: readonly T[];
  hidden?: readonly T[];
  /** Files loaded by script are still being checked: a player may show one that is in neither list yet. */
  checking?: boolean;
}

export interface PreviewFacts extends TabVideos {
  stream: PreviewStream;
  /** Fresh metadata of the frame that loaded the stream (null when its content script did not answer). */
  frame: FrameMetadata | null;
  /** Fresh metadata of the top frame (the same as `frame` for a stream of the top frame). */
  top: FrameMetadata | null;
}

export interface PlayingVideo {
  /** Position among the frame's `<video>` elements (document order). */
  index: number;
  video: VideoElementInfo;
}

/**
 * The `<video>`s that point at the stream: at its own link, else at another link of its file, which
 * may be the key of another video's too (1.6.2: a key leaves out tokens).
 */
function elementsOf(stream: PreviewStream, { videos }: FrameMetadata): VideoElementInfo[] {
  const at = (test: (url: string) => boolean): VideoElementInfo[] => videos.filter(({ src, sources = [] }) => [src, ...sources].some((url) => url !== undefined && test(url)));
  const own = at((url) => url === stream.url || dedupeKey(url) === stream.dedupeKey);
  return own.length > 0 ? own : at((url) => isLinkOfRow(stream, dedupeKey(url)));
}

/** It plays no http(s) file or manifest of its own: an MSE player (`blob:` src), or an empty element. */
const playsNoUrl = (video: VideoElementInfo): boolean => video.src === undefined && (video.sources ?? []).length === 0;

/** What the element says about the video it plays; undefined before it knows its length, or for a live stream. */
function playedOf({ duration, width, height }: VideoElementInfo): PlayedVideo | undefined {
  if (duration === undefined) return undefined;
  return { durationSec: duration, ...(width !== undefined && height !== undefined ? { width, height } : {}) };
}

/** The player has the stream's length and one of its picture sizes; a file only media elements load never plays in one. */
const fits = (stream: PreviewStream, played: PlayedVideo): boolean => lengthOf(stream) !== undefined && mayPlay(stream, played) && (stream.protocol !== 'progressive' || loadedByScript(stream));

/**
 * The `<video>` of the frame known to play the stream, if any.
 *
 * 1. It points at the stream (`src` or a `<source>`).
 * 2. By length and picture size (1.6.0): the only MSE player that fits the stream, when no other
 *    video of the tab fits that player. This tells the players of a feed apart.
 * 3. The frame's only `<video>`, or (when the tab lists one video) the only one showing a picture: an
 *    MSE player next to a player's empty ad slot. Not one whose length says it plays another video.
 */
export function playingVideo(stream: PreviewStream, frame: FrameMetadata | null, { listed, hidden = [], checking = false }: TabVideos = { listed: [] }): PlayingVideo | undefined {
  if (!frame) return undefined;
  const [own] = elementsOf(stream, frame);
  if (own) return { index: frame.videos.indexOf(own), video: own };

  // The file of the player's own video may be the one not known yet.
  if (checking && loadedByScript(stream)) return undefined;

  const isOther = (other: PreviewStream): boolean =>
    other.dedupeKey !== stream.dedupeKey && other.frameId === stream.frameId && elementsOf(other, frame).length === 0;
  const others = listed.filter(isOther);
  const rivals = [...others, ...hidden.filter(isOther)];
  // An MSE player has no http src; an element playing another file or manifest (an ad) is never taken.
  const players = frame.videos.flatMap((video, at) => (playsNoUrl(video) ? [{ index: at, video, played: playedOf(video) }] : []));
  const fitting = players.filter(({ played }) => played !== undefined && fits(stream, played));
  // One of the very same size wins over one of nearly that size (1.6.1).
  const exact = fitting.filter(({ played }) => played !== undefined && !isNearSize(stream, played));
  const [player, ...more] = exact.length > 0 ? exact : fitting;
  const isRival = (other: PreviewStream, played: PlayedVideo): boolean => fits(other, played) && (isNearSize(stream, played) || !isNearSize(other, played));
  if (player?.played && more.length === 0) {
    const { played } = player;
    // Without a picture size to agree on, a video whose length is not known yet could be the one, too.
    const sized = sizesKnown(stream, played);
    if (!rivals.some((other) => isRival(other, played) || (!sized && lengthOf(other) === undefined && mayPlay(other, played)))) return player;
  }

  const only = frame.videos.length === 1 ? players[0] : undefined;
  // Nothing is taken when two show a picture.
  const showing = listed.length === 1 ? players.filter(({ video }) => video.hasPicture === true) : [];
  const likely = only ?? (showing.length === 1 ? showing[0] : undefined);
  if (!likely) return undefined;
  // The one player of a feed, before it knows its length: any of the listed files could be its next video.
  if (!likely.played) return loadedByScript(stream) && others.length > 0 ? undefined : likely;
  const { played } = likely;
  // A page's one HLS or DASH video is taken whatever its player says (a manifest may name another length);
  // a file's header does not lie.
  const unread = rivals.some((other) => lengthOf(other) === undefined && mayPlay(other, played));
  if ((loadedByScript(stream) || others.length > 0 || unread) && playsAnother(stream, played)) return undefined;
  // One video listed twice, or as a stream and as a file: both are what plays.
  return rivals.some((other) => isRival(other, played) && !maybeSameVideo(other, stream)) ? undefined : likely;
}

/** The listed streams of a frame that its `<video>` at `index` may be said to play: several when one video is listed twice. */
export function playedStreams<T extends PreviewStream>(frameId: number, frame: FrameMetadata, index: number, videos: TabVideos<T>): T[] {
  const video = frame.videos[index];
  if (!video) return [];
  // An element pointing at the stream counts also when it is the second one: `playingVideo` gives the first.
  return videos.listed.filter((stream) => stream.frameId === frameId && (elementsOf(stream, frame).includes(video) || playingVideo(stream, frame, videos)?.index === index));
}

/** Whether the element has the stream's length (within 0.25 s) and one of its picture sizes. */
export function fitsElement(stream: PreviewStream, video: VideoElementInfo): boolean {
  const played = playedOf(video);
  return played !== undefined && fits(stream, played);
}

/** `fitsElement`, and not only by a nearly equal picture size (1.6.1). */
export function fitsElementExactly(stream: PreviewStream, video: VideoElementInfo): boolean {
  const played = playedOf(video);
  return played !== undefined && fits(stream, played) && !isNearSize(stream, played);
}

/** Protected by DRM: the player's canvas shows black, and no frame can be made. */
export function isProtected(stream: PreviewStream): boolean {
  return (
    stream.status === 'drm' ||
    (stream.manifest?.drmSystems.length ?? 0) > 0 ||
    stream.manifest?.encryption === 'cenc'
  );
}

/** Step 3: a frame the offscreen document can make, if any. */
function madeFrame(stream: PreviewStream): PreviewSource | undefined {
  if (stream.status !== 'ready') return undefined;
  if (stream.protocol === 'progressive') {
    return stream.progressive?.acceptsRanges === true ? { kind: 'file-frame', url: stream.url } : undefined;
  }
  const manifest = stream.manifest;
  if (!manifest || manifest.live || isProtected(stream)) return undefined;
  // AES-128 segments are decrypted as for downloads; SAMPLE-AES needs a decrypting player.
  return manifest.encryption === 'none' || manifest.encryption === 'aes-128' ? { kind: 'segment-frame' } : undefined;
}

const sameTitle = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && cleanText(a)?.toLowerCase() === cleanText(b)?.toLowerCase();

/**
 * Step 4: the picture one document declares for the video. With several VideoObjects, the one named
 * like the `<video>` element's own title (title, aria-label, figcaption): not the stream's title,
 * which often is the first VideoObject's name and would match it for every video of the page.
 */
function declaredPicture(meta: FrameMetadata, title: string | undefined, { stream, listed }: PreviewFacts): string | undefined {
  const objects = meta.videoObjects ?? [];
  // In a feed the one VideoObject is about the video the page was opened with, not about each of them.
  const feed = loadedByScript(stream) && listed.length > 1;
  const object = objects.length === 1 && !feed ? objects[0] : objects.find((candidate) => sameTitle(candidate.name, title));
  if (object?.thumbnailUrl !== undefined) return object.thumbnailUrl;
  if (meta.ogType?.startsWith('video.') === true && meta.ogImage !== undefined && listed.length === 1) {
    return meta.ogImage;
  }
  return undefined;
}

/** The sources to try for a stream's preview, in order; empty means the static icon. */
export function previewSources(facts: PreviewFacts): PreviewSource[] {
  const { stream, frame, top } = facts;
  const sources: PreviewSource[] = [];
  const playing = playingVideo(stream, frame, facts);
  const poster: PreviewSource | undefined = playing?.video.poster === undefined ? undefined : { kind: 'poster', url: playing.video.poster };
  let player: PreviewSource | undefined;
  if (playing?.video.hasPicture === true && !isProtected(stream)) {
    player = { kind: 'player', frameId: stream.frameId, index: playing.index };
    if (playing.video.src !== undefined) player.src = playing.video.src;
    // The players of a feed have no URL to know them by, and move or go on to the next video.
    else if (playing.video.duration !== undefined) player.durationSec = playing.video.duration;
  }
  const firstPlayer = playing?.video.played === true;
  for (const source of firstPlayer ? [player, poster] : [poster, player]) if (source) sources.push(source);
  const made = madeFrame(stream);
  if (made) sources.push(made);
  // The embedded player's own document first: it is about this video; then the page around it.
  for (const meta of frame === top ? [frame] : [frame, top]) {
    const url = meta ? declaredPicture(meta, playing?.video.title, facts) : undefined;
    if (url === undefined) continue;
    // A page often declares its poster again as its picture: fetched once, as the poster.
    if (url !== playing?.video.poster) sources.push({ kind: 'page-picture', url });
    break;
  }
  return sources;
}
