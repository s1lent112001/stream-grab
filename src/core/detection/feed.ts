import type { DetectedStream } from '@/core/models/detected-stream';

/**
 * Long feeds (1.6.1). A feed is a list whose videos kept arriving, as they do while the user scrolls.
 * The popup shows the one being watched and the newest, and folds the others. No list of sites: only
 * when each video was first asked for. A page that loads its videos at once is no feed.
 */

/** Videos of a feed in the open list, besides the one being watched. */
export const FEED_NEWEST = 10;
/** Videos arrived at this many moments make a feed... */
const FEED_MOMENTS = 4;
/** ...each at least this long after the one before (ms). */
const FEED_GAP_MS = 3_000;

type Listed = Pick<DetectedStream, 'id' | 'firstSeen'>;

export function isFeed(streams: readonly Listed[]): boolean {
  let moments = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const time of streams.map((stream) => stream.firstSeen).sort((a, b) => a - b)) {
    if (time - last < FEED_GAP_MS) continue;
    moments += 1;
    last = time;
  }
  return moments >= FEED_MOMENTS;
}

/** The rows as shown when the user came to the list. */
export interface Shown {
  open: readonly string[];
  older: readonly string[];
}

/**
 * The popup's list: the video being watched first. A feed then lists its `FEED_NEWEST` newest, newest
 * first, and `older` has the rest; any other page keeps its order. `shown`: the user is at the list,
 * so no row moves; videos found since go after the open ones.
 */
export function splitList<T extends Listed>(streams: readonly T[], watchedId: string | undefined, shown?: Shown): { open: T[]; older: T[] } {
  if (shown) {
    const byId = new Map(streams.map((stream) => [stream.id, stream]));
    const at = (ids: readonly string[]) => ids.flatMap((id) => byId.get(id) ?? []);
    const known = new Set([...shown.open, ...shown.older]);
    return { open: [...at(shown.open), ...streams.filter((stream) => !known.has(stream.id))], older: at(shown.older) };
  }
  const watched = streams.find((stream) => stream.id === watchedId);
  const rest = streams.filter((stream) => stream !== watched);
  const feed = isFeed(streams);
  if (feed) rest.sort((a, b) => b.firstSeen - a.firstSeen);
  const open = feed ? rest.slice(0, FEED_NEWEST) : rest;
  return { open: watched ? [watched, ...open] : open, older: feed ? rest.slice(FEED_NEWEST) : [] };
}
