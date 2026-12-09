import { RECORDING_PORT_PREFIX, type EngineMessage } from './recording-protocol';
import type { RecordingPort } from './recording-session';
import { isDocumentId } from './recording-values';

/**
 * Offscreen document: hands each bridge's runtime port ("sg-record:<taskId>")
 * to the recording session of that task. A bridge may connect before its
 * session asks (the page reloads and its player starts while the engine is
 * still starting the task): such a port waits here a short while, its
 * messages buffered.
 */

/** The parts of chrome.runtime.Port used here. */
export interface RuntimePort {
  name: string;
  sender?:
    | {
        tab?: { id?: number | undefined } | undefined;
        frameId?: number | undefined;
        documentId?: string | undefined;
        id?: string | undefined;
        origin?: string | undefined;
      }
    | undefined;
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

const EARLY_PORT_MS = 30_000;
/** How long a session waits for its page: the reload, the player's start. */
const CONNECT_TIMEOUT_MS = 30_000;

/** A runtime port that buffers what arrives before its listeners are set. */
function wrap(port: RuntimePort): RecordingPort {
  const buffered: unknown[] = [];
  let listener: ((raw: unknown) => void) | undefined;
  let closed = false;
  let onClose: (() => void) | undefined;
  port.onMessage.addListener((message) => {
    if (listener) listener(message);
    else buffered.push(message);
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    onClose?.();
  });
  const origin = port.sender?.origin;
  const frameId = port.sender?.frameId;
  const documentId = port.sender?.documentId;
  return {
    postMessage: (message: EngineMessage) => {
      if (!closed) port.postMessage(message);
    },
    onMessage: (next) => {
      listener = next;
      for (const message of buffered.splice(0)) next(message);
    },
    onDisconnect: (next) => {
      onClose = next;
      if (closed) next();
    },
    disconnect: () => {
      port.disconnect();
    },
    ...(origin !== undefined ? { origin } : {}),
    ...(frameId !== undefined && Number.isSafeInteger(frameId) && frameId >= 0 ? { frameId } : {}),
    ...(isDocumentId(documentId) ? { documentId } : {}),
  };
}

export class RecordingPorts {
  readonly #extensionId: string | undefined;
  readonly #waiting = new Map<string, { tabId: number | undefined; take: (port: RecordingPort) => void }>();
  readonly #early = new Map<string, { port: RecordingPort; tabId: number; timer: ReturnType<typeof setTimeout> }>();
  /** Tasks whose session stopped waiting (Stop came first): a port of theirs is closed at once, not buffered. */
  readonly #gone = new Set<string>();
  /** The number of each task's newest run (`run`), unique across tasks and runs. */
  readonly #runs = new Map<string, number>();
  #lastRun = 0;

  /** `extensionId`: only content scripts of this extension may connect (a port's `sender.id`). */
  constructor(extensionId?: string) {
    this.#extensionId = extensionId;
  }

  /** chrome.runtime.onConnect: takes recording ports, ignores others. Returns whether the port was taken. */
  accept(port: RuntimePort): boolean {
    if (!port.name.startsWith(RECORDING_PORT_PREFIX)) return false;
    const taskId = port.name.slice(RECORDING_PORT_PREFIX.length);
    // A bridge is a content script in a tab; anything else has no business here.
    if (taskId.length === 0 || taskId.length > 64 || port.sender?.tab?.id === undefined || (this.#extensionId !== undefined && port.sender.id !== this.#extensionId)) {
      port.disconnect();
      return true;
    }
    const tabId = port.sender.tab.id;
    const waiting = this.#waiting.get(taskId);
    // Another tab's bridge (only the task's own tab records it), or a task no longer waiting.
    if (this.#gone.has(taskId) || (waiting?.tabId !== undefined && waiting.tabId !== tabId)) {
      port.disconnect();
      return true;
    }
    const wrapped = wrap(port);
    if (waiting) {
      this.#waiting.delete(taskId);
      waiting.take(wrapped);
      return true;
    }
    const previous = this.#early.get(taskId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.port.disconnect();
    }
    const timer = setTimeout(() => {
      if (this.#early.get(taskId)?.port !== wrapped) return;
      this.#early.delete(taskId);
      wrapped.disconnect();
    }, EARLY_PORT_MS);
    this.#early.set(taskId, { port: wrapped, tabId, timer });
    return true;
  }

  /**
   * A run of the task starts (1.4.0): its page's ports are taken (buffered until it asks) again. The
   * returned function ends the run, also one that never asked for its port (Stop first, or a
   * failure): a port of its page is closed at once, so the page's player is let go (its speed, its
   * seeks) instead of waiting for a session that never comes. Only the newest run of a task ends it.
   */
  run(taskId: string): () => void {
    const run = ++this.#lastRun;
    this.#runs.set(taskId, run);
    this.#gone.delete(taskId);
    return () => {
      if (this.#runs.get(taskId) !== run) return;
      this.#runs.delete(taskId);
      this.#gone.add(taskId);
      const early = this.#early.get(taskId);
      if (!early) return;
      this.#early.delete(taskId);
      clearTimeout(early.timer);
      early.port.disconnect();
    };
  }

  /**
   * The task's port from its tab (`tabId`; any tab when undefined): one that already connected, or the
   * next one within `timeoutMs`; undefined otherwise.
   */
  connect(taskId: string, signal: AbortSignal, tabId?: number, timeoutMs = CONNECT_TIMEOUT_MS): Promise<RecordingPort | undefined> {
    // A new run of the task (Retry) takes ports again.
    this.#gone.delete(taskId);
    const early = this.#early.get(taskId);
    if (early) {
      this.#early.delete(taskId);
      clearTimeout(early.timer);
      if (tabId === undefined || early.tabId === tabId) return Promise.resolve(early.port);
      early.port.disconnect();
    }
    return new Promise((resolve) => {
      const done = (port: RecordingPort | undefined) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        if (this.#waiting.get(taskId)?.take === take) this.#waiting.delete(taskId);
        resolve(port);
      };
      const take = (port: RecordingPort) => {
        done(port);
      };
      const aborted = () => {
        if (signal.aborted) this.#gone.add(taskId);
        done(undefined);
      };
      const timer = setTimeout(aborted, timeoutMs);
      if (signal.aborted) {
        aborted();
        return;
      }
      signal.addEventListener('abort', aborted, { once: true });
      this.#waiting.set(taskId, { tabId, take });
    });
  }
}
