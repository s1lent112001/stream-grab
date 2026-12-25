import type { DetectedStream } from '@/core/models/detected-stream';

/**
 * Whether a `<video>` of the page plays a detected stream (1.6.0), for players that show only a
 * `blob:` URL (Media Source Extensions): by length and picture size. Two videos of a page can have
 * both in common, so this says "it may be", never "it is".
 */

/** What a `<video>` says about the video it plays. */
export interface PlayedVideo {
  /** Seconds. */
  durationSec: number;
  /** The decoded picture's size; absent before the first frame. */
  width?: number;
  height?: number;
}

/** Seconds the player's length may differ from the file's header (measured: up to 0.17, the player's being longer). */
export const PLAYER_LENGTH_SEC = 0.25;

/**
 * How much the picture's sides may differ (share): a file's header and its player round them each in
 * their own way (measured: 850 x 478 and 852 x 479). Less than between two qualities of one video.
 */
const SAME_SIDE_SHARE = 0.005;

/**
 * A manifest's length and its player's differ more when the player counts what it buffered: below this
 * (seconds, or share of the length) an HLS or DASH stream is not ruled out.
 */
const OTHER_VIDEO_SEC = 2;
const OTHER_VIDEO_SHARE = 0.05;
const SAME_VIDEO_SHARE = 0.01;

/** What matching a stream to a `<video>` needs of it. */
export type MatchedStream = Pick<DetectedStream, 'protocol' | 'evidence' | 'media' | 'progressive'>;

export const lengthOf = (stream: Pick<DetectedStream, 'media' | 'progressive'>): number | undefined => stream.media?.durationSec ?? stream.progressive?.durationSec;

/** An MP4/WebM file (or its picture and sound files) a player loaded by script: its header names the player's length. */
export const loadedByScript = (stream: Pick<DetectedStream, 'protocol' | 'evidence'>): boolean => stream.protocol === 'progressive' && stream.evidence.includes('script');

/**
 * Whether a listed stream may be what a `blob:` player plays: it fits, or its length is not known. A
 * file only media elements load is never played that way.
 */
export function mayPlay(stream: MatchedStream, played: PlayedVideo): boolean {
  if (lengthOf(stream) !== undefined) return lengthApart(stream, played) !== undefined;
  return stream.protocol !== 'progressive' || loadedByScript(stream);
}

/** Seconds between the player's length and the stream's, or its picture file's: a sound file is often a little longer (measured: up to 0.23), and players go by the picture. */
function lengthDifference(stream: Pick<DetectedStream, 'media' | 'progressive'>, played: PlayedVideo): number | undefined {
  const lengths = [stream.media?.durationSec, stream.progressive?.durationSec].filter((length) => length !== undefined);
  return lengths.length === 0 ? undefined : Math.min(...lengths.map((length) => Math.abs(length - played.durationSec)));
}

/** Whether the player's length says that it plays another video than the stream. */
export function playsAnother(stream: MatchedStream, played: PlayedVideo): boolean {
  const durationSec = lengthOf(stream);
  if (durationSec === undefined) return false;
  const allowed = loadedByScript(stream) ? PLAYER_LENGTH_SEC : Math.max(OTHER_VIDEO_SEC, durationSec * OTHER_VIDEO_SHARE);
  return (lengthDifference(stream, played) ?? 0) > allowed;
}

/**
 * Whether two streams may be one video listed twice (HLS and DASH, another CDN, another codec): their
 * lengths differ by 1% and 2 s at most. Also a stream and a file its player loaded by script, but
 * never two files: those of a feed are videos of their own.
 */
export function maybeSameVideo(a: MatchedStream, b: MatchedStream): boolean {
  const [x, y] = [lengthOf(a), lengthOf(b)];
  return (a.protocol !== 'progressive' || b.protocol !== 'progressive') && x !== undefined && y !== undefined && Math.abs(x - y) <= Math.min(OTHER_VIDEO_SEC, x * SAME_VIDEO_SHARE);
}

/** Whether both the stream and the player name a picture size: with `lengthApart`, two facts that agree. */
export function sizesKnown(stream: Pick<DetectedStream, 'media' | 'progressive'>, played: PlayedVideo): boolean {
  return played.width !== undefined && played.height !== undefined && pictureSizes(stream).length > 0;
}

/** The sizes fit only by `SAME_SIDE_SHARE`: a stream or a player of the very same size is the likelier one. */
export function isNearSize(stream: Pick<DetectedStream, 'media' | 'progressive'>, played: PlayedVideo): boolean {
  return sizesKnown(stream, played) && !pictureSizes(stream).some((size) => size.width === played.width && size.height === played.height);
}

const sameSide = (a = 0, b = 0): boolean => Math.abs(a - b) <= Math.max(a, b) * SAME_SIDE_SHARE;

const pictureSizes = (stream: Pick<DetectedStream, 'media' | 'progressive'>) =>
  [...(stream.media?.variants ?? []), ...(stream.progressive ? [stream.progressive] : [])].filter((size) => size.width !== undefined && size.height !== undefined);

/** Seconds between the player's length and the stream's; undefined when the player cannot be playing it. */
export function lengthApart(stream: Pick<DetectedStream, 'media' | 'progressive'>, played: PlayedVideo): number | undefined {
  const apart = lengthDifference(stream, played);
  if (apart === undefined || apart > PLAYER_LENGTH_SEC) return undefined;
  // Any of its qualities: the player may show another than the best one.
  return sizesKnown(stream, played) && !pictureSizes(stream).some((size) => sameSide(size.width, played.width) && sameSide(size.height, played.height)) ? undefined : apart;
}
