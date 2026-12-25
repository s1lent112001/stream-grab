import { lengthOf } from '@/core/detection/player-match';
import { postTitle } from '@/core/detection/post-title';
import { pickWatched } from '@/core/detection/watched-video';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { FrameMetadata, VideoElementInfo } from '@/shared/types/page-metadata';
import { namedByPost, postNames, type StreamName } from './post-names';
import { fitsElement, fitsElementExactly, playedStreams, type TabVideos } from './preview-sources';

/**
 * The listed video of a tab being watched (1.6.0): the popup puts it first. The page says which
 * `<video>` it is, and the rule of the previews which stream that element plays. Nothing sure, no
 * answer: the list then keeps its order. The posts the page shows name their videos on the way.
 */
export interface WatchedStreamDeps {
  videos(tabId: number): Promise<TabVideos<DetectedStream>>;
  /** Frames other than the top frame that showed a video in the tab. */
  frames(tabId: number): Promise<readonly number[]>;
  metadata(tabId: number, frameId: number): Promise<FrameMetadata | null>;
  /** The page names listed videos after their posts. */
  named?(tabId: number, names: readonly StreamName[]): Promise<void>;
}

/** Lengths this close are of one video, loaded in two encodings (measured: equal to the millisecond). */
const SAME_LENGTH_SEC = 0.01;

type Player = VideoElementInfo & { frameId: number };

/**
 * A feed may load one video as two files, in two encodings, and nothing in their links says so: each has
 * a row. When all that fit the player are of one length, the first of them is as good as the others.
 * For the order only: a picture is kept, and is made from the file instead.
 */
function sameLength(watched: Player, players: readonly Player[], { listed, hidden = [] }: TabVideos<DetectedStream>): DetectedStream | undefined {
  const fitting = (streams: readonly DetectedStream[]) => streams.filter((stream) => stream.frameId === watched.frameId && fitsElementExactly(stream, watched));
  const [first, ...others] = fitting(listed);
  if (!first || watched.src !== undefined) return undefined;
  const lengths = [...others, ...fitting(hidden)].map((stream) => Math.abs((lengthOf(stream) ?? 0) - (lengthOf(first) ?? 0)));
  // Another player it fits as well may be the one that shows it.
  const alone = players.every((player) => player === watched || player.frameId !== watched.frameId || !fitsElementExactly(first, player));
  return alone && lengths.every((apart) => apart <= SAME_LENGTH_SEC) ? first : undefined;
}

export async function findWatchedStream(tabId: number, deps: WatchedStreamDeps): Promise<string | undefined> {
  const frameIds = [...new Set([0, ...(await deps.frames(tabId))])];
  const [found, frames] = await Promise.all([
    deps.videos(tabId),
    Promise.all(frameIds.map(async (frameId) => ({ frameId, metadata: await deps.metadata(tabId, frameId) }))),
  ]);
  const players = frames.flatMap(({ frameId, metadata }) => (metadata?.videos ?? []).map((video, index) => ({ ...video, frameId, metadata, index })));
  // For the order a file still being checked is no reason to wait; a name stays, so it does wait for them.
  const videos = { ...found, checking: false };
  const names = frames.flatMap(({ frameId, metadata }) => (metadata ? postNames(frameId, metadata, found) : []));
  if (names.length > 0) await deps.named?.(tabId, names);
  const watched = pickWatched(players);
  if (!watched?.metadata) return undefined;
  // A frame does not know whether it is on the screen itself: an embed further down is no match for what plays here.
  if (watched.frameId !== 0 && !(watched.playing === true && watched.audible === true)) {
    const top = pickWatched(players.filter(({ frameId }) => frameId === 0));
    if (top?.playing === true || top?.played === true) return undefined;
  }
  const streams = playedStreams(watched.frameId, watched.metadata, watched.index, videos);
  // One video listed twice, with lengths of its own: the one of the player's length.
  const sure = streams.length > 1 ? streams.filter((stream) => fitsElement(stream, watched)) : streams;
  if (sure.length === 1) return sure[0]?.id;
  const first = sameLength(watched, players, videos);
  // The rule of the names knows no two rows of one video.
  if (first && watched.post && found.checking !== true && namedByPost(first, watched.metadata)) await deps.named?.(tabId, [{ streamId: first.id, title: postTitle(watched.post) }]);
  return first?.id;
}
