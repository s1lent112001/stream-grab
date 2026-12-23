import { loadedByScript } from '@/core/detection/player-match';
import { postTitle } from '@/core/detection/post-title';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { FrameMetadata } from '@/shared/types/page-metadata';
import { playedStreams, type TabVideos } from './preview-sources';

export interface StreamName {
  streamId: string;
  title: string;
}

/** Whether posts name this video: an HLS or DASH video only when the frame shows several posts. */
export const namedByPost = (stream: DetectedStream, frame: FrameMetadata): boolean =>
  loadedByScript(stream) || frame.videos.filter(({ post }) => post !== undefined).length > 1;

/**
 * The names a frame's posts give to listed videos (1.6.0), each matched to the `<video>` of its post as
 * the pictures are. Of an HLS or DASH video only when the frame shows several posts: a page about
 * one video has a better title of its own, as before.
 */
export function postNames(frameId: number, frame: FrameMetadata, videos: TabVideos<DetectedStream>): StreamName[] {
  return frame.videos.flatMap(({ post }, index) => {
    if (post === undefined) return [];
    const streams = playedStreams(frameId, frame, index, videos).filter((stream) => namedByPost(stream, frame));
    return streams.map(({ id }) => ({ streamId: id, title: postTitle(post) }));
  });
}
