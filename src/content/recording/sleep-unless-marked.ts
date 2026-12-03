import { CHILD_REALM_KEY } from './page-channel';
import { armPlayerHook, type MediaWindow, type PlayerHook } from './player-hook';
import { markFrame, takeRecordMark, type RecordMark } from './record-mark';

/** The hook's start in a frame: armed by a mark for this frame, else asleep (nothing wrapped). */
export function sleepUnlessMarked(win: MediaWindow, now: number = Date.now()): PlayerHook | undefined {
  let mark: RecordMark | undefined;
  try {
    mark = takeRecordMark(win.sessionStorage, markFrame(win.location), now);
  } catch {
    // Storage blocked (a sandboxed frame, cookies off): stay asleep.
    return undefined;
  }
  if (mark) return armPlayerHook(win, mark);
  // An about:blank child of an armed frame: its realm is the parent's to wrap.
  if (win.location.protocol !== 'about:' || win.parent === win) return undefined;
  try {
    const install = (win.parent as unknown as Record<symbol, unknown>)[Symbol.for(CHILD_REALM_KEY)];
    if (typeof install === 'function') (install as (child: MediaWindow) => void)(win);
  } catch {
    // A parent of another origin.
  }
  return undefined;
}

