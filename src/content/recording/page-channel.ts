import type { RecordingEndCause } from '@/core/recording/recording-protocol';

/**
 * Messages between the armed player hook (main world, player-hook.ts) and
 * the bridge (isolated world, recording-bridge.ts) of one frame (1.3.0).
 *
 * The hook posts a hello on its window with the task ID and a
 * `MessagePort`; the bridge, listening since `document_start` (before any
 * page script), takes the first hello and relays the port's messages to the
 * engine. Appends cross with their buffer transferred, not copied.
 */

/** Key of the hello the hook posts on its window: `{ [HELLO_KEY]: taskId }` with the port transferred. */
export const HELLO_KEY = '__streamgrabRecordHello';

/** Symbol.for key of the armed hook's installer on its window: a same-origin about:blank child asks it to wrap its realm. */
export const CHILD_REALM_KEY = 'streamgrab.recordRealm';

export type HookMessage =
  | { t: 'track'; sb: number; source: number; mime: string }
  /** `data`: the appended bytes (transferred). */
  | { t: 'append'; sb: number; offset: number; sequence: boolean; data: ArrayBuffer }
  | { t: 'end'; cause: RecordingEndCause }
  | { t: 'stopped' }
  | { t: 'player'; paused: boolean; rate?: number };

/** `stop`: Stop from the engine, answer `stopped`. `close`: the engine is gone, stop recording. */
export type BridgeToHook = { t: 'stop' } | { t: 'close' };
