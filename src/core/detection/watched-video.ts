import type { VideoElementInfo } from '@/shared/types/page-metadata';

/**
 * Which `<video>` of a page is being watched (1.6.0), from how each is on the screen. A feed holds
 * several players, a page may show previews beside the player: none is named when two are alike.
 */

/** Smaller on the screen (CSS pixels, squared), it is a thumbnail. */
export const MIN_WATCHED_AREA = 10_000;
/** A video this much of the largest one's area may be the one meant as well. */
const NEARLY_AS_LARGE = 0.5;

type ShownVideo = Pick<VideoElementInfo, 'shownArea' | 'playing' | 'audible' | 'played'>;

export function pickWatched<T extends ShownVideo>(videos: readonly T[]): T | undefined {
  const shown = videos.filter((video) => (video.shownArea ?? 0) >= MIN_WATCHED_AREA);
  // The one that is heard, whatever its size.
  const heard = shown.filter((video) => video.playing === true && video.audible === true);
  if (heard.length === 1) return heard[0];
  const largest = Math.max(...shown.map((video) => video.shownArea ?? 0));
  // Also one that has not started: what is left of the video before it at the edge of a feed is not watched.
  let alike = shown.filter((video) => (video.shownArea ?? 0) >= largest * NEARLY_AS_LARGE);
  // Paused is no reason against a video: many players pause when the popup takes the focus.
  for (const sign of ['playing', 'played', 'audible'] as const) {
    if (alike.length > 1 && alike.some((video) => video[sign] === true)) alike = alike.filter((video) => video[sign] === true);
  }
  const watched = alike.length === 1 ? alike[0] : undefined;
  // A large player nobody started, beside one that plays: either may be meant.
  const idle = watched?.playing !== true && watched?.played !== true;
  return idle && shown.some((video) => video.playing === true) ? undefined : watched;
}
