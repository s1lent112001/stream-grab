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

const lengthOf = (stream: Pick<DetectedStream, 'media' | 'progressive'>): number | undefined => stream.media?.durationSec ?? stream.progressive?.durationSec;

/**
 * Whether a listed stream may be what a `blob:` player plays: it fits, or its length is not known. A
 * file only media elements load is never played that way.
 */
export function mayPlay(stream: DetectedStream, played: PlayedVideo): boolean {
  if (lengthOf(stream) !== undefined) return lengthApart(stream, played) !== undefined;
  return stream.protocol !== 'progressive' || stream.evidence.includes('script');
}

/** Seconds between the player's length and the stream's; undefined when the player cannot be playing it. */
export function lengthApart(stream: Pick<DetectedStream, 'media' | 'progressive'>, played: PlayedVideo): number | undefined {
  const durationSec = lengthOf(stream);
  if (durationSec === undefined) return undefined;
  const apart = Math.abs(durationSec - played.durationSec);
  if (apart > PLAYER_LENGTH_SEC) return undefined;
  // Any of its qualities: the player may show another than the best one.
  const sizes = [...(stream.media?.variants ?? []), ...(stream.progressive ? [stream.progressive] : [])].filter((size) => size.width !== undefined && size.height !== undefined);
  const known = played.width !== undefined && played.height !== undefined && sizes.length > 0;
  return known && !sizes.some((size) => size.width === played.width && size.height === played.height) ? undefined : apart;
}
