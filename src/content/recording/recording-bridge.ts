import { PART_BYTES, RECORDING_PORT_PREFIX, parseEngineMessage, toBase64, type BridgeMessage } from '@/core/recording/recording-protocol';
import { HELLO_KEY, type BridgeToHook } from './page-channel';

/**
 * The bridge of a recording from the player (1.3.0), in the isolated world
 * of every frame from `document_start`: takes the armed hook's hello (the
 * first one; the hook posts it before any page script runs), opens the
 * runtime port `sg-record:<taskId>` to the engine and relays (the contract
 * is in recording-protocol.ts):
 *
 * - each append as a `blob:` URL of this frame's origin, numbered from 0,
 *   revoked on the engine's `ack`;
 * - after `resend`, that append and every later unacknowledged one as
 *   base64 parts, in order, and every append after them too;
 * - Stop to the hook, and its `stopped` back; the engine closing the port
 *   to the hook (it stops recording);
 * - an engine that stopped acknowledging for 2 minutes (its document gone
 *   without closing the port) as closed: nothing kept, the hook told.
 *
 * It holds a Web Lock while recording, which keeps Chrome from freezing the
 * page when it is hidden (measured in the private edition).
 */

/** The parts of chrome.runtime.Port the bridge uses. */
export interface BridgePort {
  postMessage(message: unknown): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
  disconnect(): void;
}

export interface BridgeDeps {
  win: Window;
  connect: (name: string) => BridgePort;
  createUrl?: (blob: Blob) => string;
  revokeUrl?: (url: string) => void;
  /** Takes a Web Lock until the returned release is called; undefined without Web Locks. */
  holdLock?: (name: string) => (() => void) | undefined;
  /** Runs `check` every few seconds until the returned stop is called (tests run it by hand). */
  watch?: (check: () => void) => () => void;
  now?: () => number;
}

/** An append sent this long ago and not acknowledged: the engine is gone. */
export const ACK_TIMEOUT_MS = 120_000;
const WATCH_MS = 10_000;

interface Pending {
  seq: number;
  sb: number;
  offset: number;
  sequence: boolean;
  blob: Blob;
  url?: string;
  /** Sent once (as a URL or as parts): a resend sends it again, its own turn does not. */
  sent?: true;
  /** When it was last sent. */
  sentAt?: number;
}

const TASK_ID = /^[\w-]{1,64}$/;

const serial = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Web Locks of the frame (secure contexts only). */
export function webLock(nav: Navigator): NonNullable<BridgeDeps['holdLock']> {
  return (name) => {
    if (!('locks' in nav) || typeof nav.locks.request !== 'function') return undefined;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    nav.locks.request(name, () => held).catch(() => undefined);
    return () => release?.();
  };
}

/** Listens for the hook's hello; relays one recording per page load. */
export function startRecordingBridge(deps: BridgeDeps): void {
  let taken = false;
  deps.win.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (taken || event.source !== deps.win) return;
    const data = event.data;
    const taskId = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[HELLO_KEY] : undefined;
    const page = event.ports[0];
    if (typeof taskId !== 'string' || !TASK_ID.test(taskId) || !page) return;
    taken = true;
    event.stopImmediatePropagation();
    relay(deps, taskId, page);
  });
}

function relay(deps: BridgeDeps, taskId: string, page: MessagePort): void {
  const createUrl = deps.createUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
  const revokeUrl = deps.revokeUrl ?? ((url: string) => URL.revokeObjectURL(url));
  const port = deps.connect(`${RECORDING_PORT_PREFIX}${taskId}`);
  const releaseLock = deps.holdLock?.(`streamgrab-record-${taskId}`);
  const now = deps.now ?? Date.now;
  const watch =
    deps.watch ??
    ((check: () => void) => {
      const timer = setInterval(check, WATCH_MS);
      return () => clearInterval(timer);
    });
  const pending = new Map<number, Pending>();
  let next = 0;
  /** After a `resend`: appends go as base64 parts from now on. */
  let parts = false;
  let closed = false;
  /** Everything to the engine goes through this chain, so it leaves in order. */
  let chain: Promise<void> = Promise.resolve();

  // The engine's document can go without closing its port (the service worker keeps its own end open).
  const stopWatching = watch(() => {
    const at = now();
    for (const append of pending.values()) {
      if (append.sentAt !== undefined && at - append.sentAt > ACK_TIMEOUT_MS) {
        close();
        return;
      }
    }
  });

  const toEngine = (message: BridgeMessage): void => {
    if (closed) return;
    try {
      port.postMessage(message);
    } catch {
      close();
    }
  };
  const toHook = (message: BridgeToHook): void => {
    page.postMessage(message);
  };
  const enqueue = (work: () => void | Promise<void>): void => {
    chain = chain.then(work).catch(() => {
      // A blob that cannot be read back: the port is closed below, the engine keeps what it stored.
      close();
    });
  };

  const sendParts = async (append: Pending): Promise<void> => {
    const bytes = new Uint8Array(await append.blob.arrayBuffer());
    const { seq, sb, offset, sequence } = append;
    let part = 0;
    for (let at = 0; at === 0 || at < bytes.length; at += PART_BYTES) {
      const last = at + PART_BYTES >= bytes.length;
      toEngine({ t: 'part', seq, sb, offset, sequence, part, last, b64: toBase64(bytes.subarray(at, at + PART_BYTES)) });
      part += 1;
      if (closed) return;
    }
  };

  function close(): void {
    if (closed) return;
    closed = true;
    stopWatching();
    for (const append of pending.values()) if (append.url !== undefined) revokeUrl(append.url);
    pending.clear();
    releaseLock?.();
    toHook({ t: 'close' });
    try {
      port.disconnect();
    } catch {
      // already gone
    }
  }

  function fromHook(data: unknown): void {
    if (closed || typeof data !== 'object' || data === null) return;
    const message = data as Record<string, unknown>;
    switch (message['t']) {
      case 'track': {
        const { sb, source, mime } = message;
        if (serial(sb) && serial(source) && typeof mime === 'string') enqueue(() => toEngine({ t: 'track', sb, source, mime }));
        return;
      }
      case 'append': {
        const { sb, offset, sequence, data: bytes } = message;
        if (!serial(sb) || typeof offset !== 'number' || typeof sequence !== 'boolean') return;
        if (Object.prototype.toString.call(bytes) !== '[object ArrayBuffer]') return;
        const append: Pending = { seq: next++, sb, offset, sequence, blob: new Blob([bytes as ArrayBuffer]) };
        pending.set(append.seq, append);
        enqueue(async () => {
          if (closed || !pending.has(append.seq) || append.sent) return;
          append.sent = true;
          append.sentAt = now();
          if (parts) {
            await sendParts(append);
            return;
          }
          append.url = createUrl(append.blob);
          toEngine({ t: 'blob', seq: append.seq, sb, offset, sequence, url: append.url, bytes: append.blob.size });
        });
        return;
      }
      case 'end': {
        const cause = message['cause'];
        if (cause === 'endOfStream' || cause === 'endTime' || cause === 'drm' || cause === 'worker' || cause === 'error') {
          enqueue(() => toEngine({ t: 'end', cause }));
        }
        return;
      }
      case 'stopped':
        enqueue(() => toEngine({ t: 'stopped' }));
        return;
      case 'player':
        if (typeof message['paused'] === 'boolean') {
          const rate = message['rate'];
          const paused = message['paused'];
          enqueue(() => toEngine({ t: 'player', paused, ...(typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? { rate } : {}) }));
        }
        return;
      default:
        return;
    }
  }

  page.onmessage = (event: MessageEvent<unknown>) => {
    fromHook(event.data);
  };

  port.onMessage.addListener((raw) => {
    const message = parseEngineMessage(raw);
    if (!message || closed) return;
    switch (message.t) {
      case 'ack': {
        const append = pending.get(message.seq);
        if (append?.url !== undefined) revokeUrl(append.url);
        pending.delete(message.seq);
        return;
      }
      case 'resend':
        // That append and every later one not yet stored, as base64 parts, in order.
        enqueue(async () => {
          parts = true;
          // One not sent yet goes as parts in its own turn.
          const again = [...pending.values()].filter((append) => append.sent && append.seq >= message.seq).sort((a, b) => a.seq - b.seq);
          for (const append of again) {
            if (append.url !== undefined) revokeUrl(append.url);
            delete append.url;
            append.sentAt = now();
            await sendParts(append);
            if (closed) return;
          }
        });
        return;
      case 'stop':
        toHook({ t: 'stop' });
        return;
    }
  });

  port.onDisconnect.addListener(() => {
    close();
  });
}
