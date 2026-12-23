import { useEffect, useRef, useState } from 'react';
import type { DetectedStream } from '@/core/models/detected-stream';
import { sendToBackground } from '@/shared/messaging/client';

/** Longest the list waits for the page's answer before it is shown in its own order (ms). */
export const WATCHED_WAIT_MS = 300;

export interface Watched {
  /** The video being watched, once known. */
  streamId: string | undefined;
  /** The popup just opened and the page has not answered yet: showing the list now would make it jump. */
  waiting: boolean;
  /** The user is at the list: its rows no longer move under the pointer. */
  hold: () => void;
}

/**
 * Which video of the tab's list is being watched (1.6.0). Asked when the popup opens, and again when
 * the list changes until one is known; that one then stays first while it is listed. `listed`:
 * undefined while the list is being read.
 */
export function useWatched(tabId: number | undefined, listed: readonly DetectedStream[] | undefined): Watched {
  const [streamId, setStreamId] = useState<string>();
  const [settled, setSettled] = useState(false);
  const held = useRef(false);
  const ready = listed !== undefined;
  const several = ready && listed.length > 1;
  const known = streamId !== undefined && listed?.some((stream) => stream.id === streamId) === true;
  // A stream that became ready has a length to go by.
  const key = (listed ?? []).map((stream) => `${stream.id}:${stream.status}`).join('\n');

  /** One is first, or the user is at the list: an answer still to come changes nothing. */
  const closed = useRef(false);
  useEffect(() => {
    closed.current = known || held.current;
  });

  // One wait for the whole opening of the popup, however often the list changes meanwhile.
  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(
      () => {
        setSettled(true);
      },
      several ? WATCHED_WAIT_MS : 0,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [ready, several]);

  useEffect(() => {
    if (tabId === undefined || !several || known || held.current) return;
    sendToBackground('detections/watched', { tabId })
      .then(
        (answer) => {
          if (answer.streamId === undefined || closed.current || held.current) return;
          closed.current = true;
          setStreamId(answer.streamId);
        },
        // No answer: the list keeps its order.
        () => undefined,
      )
      .finally(() => {
        setSettled(true);
      });
  }, [tabId, several, known, key]);

  return {
    streamId,
    waiting: several && !settled,
    hold: () => {
      held.current = true;
    },
  };
}

/** The list with the video being watched first; the others keep their order. */
export function watchedFirst(streams: readonly DetectedStream[], streamId: string | undefined): DetectedStream[] {
  const watched = streams.find((stream) => stream.id === streamId);
  return watched ? [watched, ...streams.filter((stream) => stream !== watched)] : [...streams];
}
