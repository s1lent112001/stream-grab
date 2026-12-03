import type { RecordingEndCause } from '@/core/recording/recording-protocol';
import { CHILD_REALM_KEY, HELLO_KEY, type HookMessage } from './page-channel';
import type { RecordMark } from './record-mark';

/**
 * The armed player hook (1.3.0, ARCHITECTURE "Recording from the page"),
 * in the page's main world, installed at `document_start` of the reload a
 * recording asked for, before any page script:
 *
 * - wraps `MediaSource.addSourceBuffer` and `SourceBuffer.appendBuffer`
 *   (in this realm and in same-origin child realms the page reaches) and
 *   sends every append of the chosen `<video>`'s SourceBuffers to the
 *   bridge, original bytes, in append order;
 * - holds back the page's forward seeks of that video beyond start + 3 s
 *   (a player's resume position), so it is recorded from its start, then
 *   seeks to the chosen start itself;
 * - ends at the chosen end time or the page's `endOfStream()`; refuses DRM
 *   and a player in a worker;
 * - plays faster when asked (not live), one step slower at each stall or
 *   quality change;
 * - plays again when Chrome, not the page, paused the muted video of a
 *   hidden page. No visibility tricks.
 *
 * The page can see the wrapped methods while armed (accepted in the plan).
 */

export type MediaWindow = Window & typeof globalThis;

/** Seeks forward of the start by more than this are held back. */
const HOLD_MARGIN_SEC = 3;
/** Holding ends after this long anyway. */
const HOLD_LIMIT_MS = 20_000;
/** A held seek asked again after this long gets its way (a live player behind its window). */
const ASK_AGAIN_MS = 1000;
/** A stall this soon after a seek or a rate change is not the network's fault. */
const STALL_GRACE_MS = 1500;
const PLAY_RETRY_MS = 1000;
const PLAY_RETRIES = 600;
const MAX_HELD = 50;
const MAX_MIME = 200;

/** What a test or the entry can read of a running hook. */
export interface PlayerHook {
  readonly target: HTMLMediaElement | undefined;
  readonly recording: boolean;
  readonly holding: boolean;
  /** The playback rate the recording wants now. */
  readonly rate: number;
}

interface BufferInfo {
  sb: number;
  source: object;
  sourceSerial: number;
  mime: string;
  video: boolean;
  /** Decided at its first append once its element is known. */
  recorded?: boolean;
  announced: boolean;
  /** Fingerprint of its last initialization segment. */
  init?: string;
  /** Its last initialization segment while undecided (the chosen `<video>` not known yet). */
  early?: { bytes: Uint8Array<ArrayBuffer>; offset: number; sequence: boolean };
}

const kind = (value: unknown): string => Object.prototype.toString.call(value);

/** The appended bytes, not copied. */
function viewOf(data: unknown): Uint8Array | undefined {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (kind(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer);
  return undefined;
}

function bytesOf(data: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  if (kind(data) === '[object ArrayBuffer]') return new Uint8Array(data as ArrayBuffer).slice();
  return undefined;
}

/** An fMP4 initialization segment (`ftyp` / `moov` first) or a WebM header (EBML). */
export function isInitSegment(bytes: Uint8Array): boolean {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  if (bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4] ?? 0, bytes[5] ?? 0, bytes[6] ?? 0, bytes[7] ?? 0);
  return type === 'ftyp' || type === 'moov';
}

/** A cheap fingerprint of an initialization segment (FNV-1a over its first 64 KiB and its length). */
function fingerprint(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  const end = Math.min(bytes.length, 65_536);
  for (let at = 0; at < end; at++) hash = Math.imul(hash ^ (bytes[at] ?? 0), 0x01000193);
  return `${bytes.length}:${hash >>> 0}`;
}

function accessor(prototype: object, name: string): PropertyDescriptor | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
  return descriptor?.get && descriptor.set ? descriptor : undefined;
}

export function armPlayerHook(win: MediaWindow, mark: RecordMark, now: () => number = Date.now): PlayerHook {
  const doc = win.document;
  const start = mark.start ?? 0;
  const setTimer = win.setTimeout.bind(win);
  const timeDescriptor = accessor(win.HTMLMediaElement.prototype, 'currentTime');
  // eslint-disable-next-line @typescript-eslint/unbound-method -- a native method kept to call with .call() on its element
  const nativePlay = win.HTMLMediaElement.prototype.play;
  const timeOf = (el: HTMLMediaElement): number => (timeDescriptor?.get ? (timeDescriptor.get.call(el) as number) : el.currentTime);

  // ---- transport to the bridge ------------------------------------------------------------------------
  const channel = new win.MessageChannel();
  const port = channel.port1;
  let recording = true;
  const post = (message: HookMessage, transfer?: Transferable[]): void => {
    if (transfer) port.postMessage(message, transfer);
    else port.postMessage(message);
  };
  port.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data;
    const type = typeof data === 'object' && data !== null ? (data as { t?: unknown }).t : undefined;
    if (type === 'stop') {
      stopRecording();
      post({ t: 'stopped' });
    } else if (type === 'close') stopRecording();
  };
  // Before any page script: the bridge takes the first hello.
  win.postMessage({ [HELLO_KEY]: mark.taskId }, '*', [channel.port2]);

  // ---- which element plays a MediaSource ---------------------------------------------------------------
  const sourceUrls = new Map<string, object>();
  const elementOf = new WeakMap<object, HTMLMediaElement>();
  const sourceSerials = new WeakMap<object, number>();
  const buffers = new WeakMap<object, BufferInfo>();
  const keyed = new WeakSet<object>();
  const workers = new WeakSet<object>();
  const pausedByPage = new WeakSet<object>();
  let sources = 0;
  let bufferCount = 0;
  let target: HTMLMediaElement | undefined;

  const videoIndex = (el: Element): number => Array.from(doc.getElementsByTagName('video')).indexOf(el as HTMLVideoElement);
  const isLive = (el: HTMLMediaElement): boolean => mark.live === true || el.duration === Infinity;

  function elementOfSource(source: object): HTMLMediaElement | undefined {
    const known = elementOf.get(source);
    if (known) return known;
    for (const [url, candidate] of sourceUrls) {
      if (candidate !== source) continue;
      for (const el of Array.from(doc.querySelectorAll<HTMLMediaElement>('video, audio'))) {
        if (el.src === url || el.currentSrc === url) {
          elementOf.set(source, el);
          sourceUrls.delete(url);
          return el;
        }
      }
    }
    return undefined;
  }

  /** Whether a SourceBuffer's appends are recorded: its MediaSource plays the chosen `<video>`. */
  function isRecorded(info: BufferInfo): boolean {
    if (info.recorded !== undefined) return info.recorded;
    const el = elementOfSource(info.source);
    // Not attached yet: asked again at its next append.
    if (!el) return false;
    if (!target && el.tagName === 'VIDEO' && videoIndex(el) === mark.index) setTarget(el);
    // Decided once the chosen <video> is known: before, another element may hold its index for a while.
    if (!target) return false;
    info.recorded = el === target;
    return info.recorded;
  }

  // ---- holding back the page's seeks -------------------------------------------------------------------
  let holding = mark.live !== true;
  const held: { value: number; at: number }[] = [];

  function holds(el: HTMLMediaElement, value: number): boolean {
    if (!holding || !recording || !Number.isFinite(value)) return false;
    if (target ? el !== target : !(el.tagName === 'VIDEO' && el.src.startsWith('blob:') && videoIndex(el) === mark.index)) return false;
    if (isLive(el)) {
      holding = false;
      return false;
    }
    if (value - start <= HOLD_MARGIN_SEC) return false;
    const at = now();
    const earlier = held.find((seek) => Math.abs(seek.value - value) < 4 || value > seek.value);
    if (earlier && at - earlier.at > ASK_AGAIN_MS) {
      holding = false;
      return false;
    }
    if (held.length < MAX_HELD) held.push({ value, at });
    return true;
  }

  // ---- playback rate -----------------------------------------------------------------------------------
  let wanted = mark.live === true ? 1 : (mark.rate ?? 1);
  /** The rate this hook set last (1: none). */
  let ours = 1;
  let rateSetAt = 0;
  let seekedAt = 0;
  let played = false;

  const report = (el: HTMLMediaElement, paused = el.paused): void => {
    if (recording) post({ t: 'player', paused, rate: el.playbackRate });
  };

  function restoreRate(): void {
    if (target && ours > 1 && target.playbackRate === ours) target.playbackRate = 1;
    ours = 1;
    wanted = 1;
  }

  function applyRate(el: HTMLMediaElement): void {
    if (!recording) return;
    if (isLive(el)) {
      if (ours > 1) restoreRate();
      return;
    }
    // A rate the page or the viewer chose is left alone.
    if (wanted > 1 && el.playbackRate !== wanted && (el.playbackRate === 1 || el.playbackRate === ours)) {
      el.playbackRate = wanted;
      ours = wanted;
      rateSetAt = now();
    }
  }

  function stepDown(el: HTMLMediaElement): void {
    if (wanted <= 1) return;
    wanted = wanted > 2 ? 2 : 1;
    if (el.playbackRate === ours) el.playbackRate = wanted;
    ours = wanted;
    rateSetAt = now();
    report(el);
  }

  // ---- the chosen <video> ------------------------------------------------------------------------------
  let startSought = false;

  function setTarget(el: HTMLMediaElement): void {
    target = el;
    if (keyed.has(el)) {
      end('drm');
      return;
    }
    const seekToStart = (): void => {
      if (startSought || !recording || start <= 0 || isLive(el)) return;
      startSought = true;
      if (timeDescriptor?.set) timeDescriptor.set.call(el, start);
      else el.currentTime = start;
    };
    el.addEventListener('loadedmetadata', seekToStart);
    if (el.readyState >= 1) seekToStart();
    el.addEventListener('encrypted', () => {
      end('drm');
    });
    el.addEventListener('playing', () => {
      // Holding ends 20 s after the video first plays (a click-to-play player seeks to its resume position then).
      if (!played)
        setTimer(() => {
          holding = false;
        }, HOLD_LIMIT_MS);
      played = true;
      applyRate(el);
      report(el, false);
    });
    el.addEventListener('seeked', () => {
      seekedAt = now();
    });
    el.addEventListener('waiting', () => {
      if (!recording || !played || el.seeking) return;
      const at = now();
      if (at - seekedAt < STALL_GRACE_MS || at - rateSetAt < STALL_GRACE_MS) return;
      stepDown(el);
    });
    el.addEventListener('timeupdate', () => {
      const time = timeOf(el);
      if (holding && (isLive(el) || time >= start + HOLD_MARGIN_SEC)) holding = false;
      if (recording && mark.end !== undefined && time >= mark.end) end('endTime');
    });
    el.addEventListener('pause', () => {
      report(el, true);
      if (pausedByPage.has(el)) {
        pausedByPage.delete(el);
        return;
      }
      // Chrome paused the muted video of a hidden page: play it again.
      if (!recording || el.ended || !doc.hidden || !(el.muted || el.volume === 0)) return;
      playAgain(el, 0);
    });
    if (!el.paused) applyRate(el);
  }

  function playAgain(el: HTMLMediaElement, tries: number): void {
    nativePlay.call(el).catch(() => {
      if (recording && el.paused && tries < PLAY_RETRIES) setTimer(() => playAgain(el, tries + 1), PLAY_RETRY_MS);
    });
  }

  // A worker player's element shows up only as a handle in `srcObject`.
  doc.addEventListener(
    'loadedmetadata',
    (event) => {
      const el = event.target;
      if (!target && el instanceof win.HTMLVideoElement && workers.has(el) && videoIndex(el) === mark.index) end('worker');
    },
    true,
  );

  function end(cause: RecordingEndCause): void {
    if (!recording) return;
    post({ t: 'end', cause });
    stopRecording();
  }

  function stopRecording(): void {
    recording = false;
    holding = false;
    restoreRate();
  }

  // ---- capture -----------------------------------------------------------------------------------------
  function captured(sb: object, data: unknown, offset: number, sequence: boolean): void {
    const info = buffers.get(sb);
    if (!recording || !info) return;
    if (!isRecorded(info)) {
      // Undecided (its element not in the page yet, or the chosen <video> not known yet): keep its last
      // initialization segment, sent first if it turns out to be recorded.
      const view = info.recorded === undefined ? viewOf(data) : undefined;
      if (view && isInitSegment(view)) {
        const bytes = bytesOf(data);
        if (bytes) info.early = { bytes, offset, sequence };
      }
      return;
    }
    // Choosing the target may have ended the recording (DRM).
    if (!recording) return;
    const bytes = bytesOf(data);
    if (!bytes) return;
    if (!info.announced) {
      info.announced = true;
      post({ t: 'track', sb: info.sb, source: info.sourceSerial, mime: info.mime });
      const early = info.early;
      delete info.early;
      if (early && !isInitSegment(bytes)) sendAppend(info, early.bytes, early.offset, early.sequence);
    }
    sendAppend(info, bytes, offset, sequence);
  }

  function sendAppend(info: BufferInfo, bytes: Uint8Array<ArrayBuffer>, offset: number, sequence: boolean): void {
    if (info.video && isInitSegment(bytes)) {
      const key = fingerprint(bytes);
      // Another quality: faster playback may be what lowered it.
      if (info.init !== undefined && info.init !== key && target) stepDown(target);
      info.init = key;
    }
    post({ t: 'append', sb: info.sb, offset, sequence, data: bytes.buffer }, [bytes.buffer]);
  }

  const patched = new WeakSet<object>();

  function installCapture(realm: MediaWindow): void {
    try {
      if (patched.has(realm) || typeof realm.MediaSource !== 'function' || typeof realm.SourceBuffer !== 'function') return;
    } catch {
      // Another origin's window.
      return;
    }
    patched.add(realm);
    const sourceProto = realm.MediaSource.prototype;
    const bufferProto = realm.SourceBuffer.prototype;
    const mediaProto = realm.HTMLMediaElement.prototype;
    /* eslint-disable @typescript-eslint/unbound-method -- native methods, called with .call() on their objects */
    const native = {
      createObjectURL: realm.URL.createObjectURL.bind(realm.URL),
      addSourceBuffer: sourceProto.addSourceBuffer,
      appendBuffer: bufferProto.appendBuffer,
      endOfStream: sourceProto.endOfStream,
      setMediaKeys: mediaProto.setMediaKeys,
      pause: mediaProto.pause,
    };
    /* eslint-enable @typescript-eslint/unbound-method */

    realm.URL.createObjectURL = function createObjectURL(object: Blob | MediaSource): string {
      const url = native.createObjectURL(object);
      if (kind(object) === '[object MediaSource]') sourceUrls.set(url, object);
      return url;
    };

    sourceProto.addSourceBuffer = function addSourceBuffer(this: MediaSource, type: string): SourceBuffer {
      const sb = native.addSourceBuffer.call(this, type);
      let serial = sourceSerials.get(this);
      if (serial === undefined) {
        serial = sources++;
        sourceSerials.set(this, serial);
      }
      const mime = String(type).slice(0, MAX_MIME) || 'application/octet-stream';
      buffers.set(sb, { sb: bufferCount++, source: this, sourceSerial: serial, mime, video: /^video\//i.test(mime), announced: false });
      return sb;
    };

    bufferProto.appendBuffer = function appendBuffer(this: SourceBuffer, data: BufferSource): void {
      // Read before the append: `sequence` mode moves the offset as it parses.
      const offset = this.timestampOffset;
      const sequence = this.mode === 'sequence';
      native.appendBuffer.call(this, data);
      // Appended (it did not throw): record what the player gave, before it can touch its buffer again.
      if (recording) captured(this, data, Number.isFinite(offset) ? offset : 0, sequence);
    };

    sourceProto.endOfStream = function endOfStream(this: MediaSource, error?: EndOfStreamError): void {
      native.endOfStream.call(this, error);
      if (recording && target && elementOfSource(this) === target) end(error === undefined ? 'endOfStream' : 'error');
    };

    mediaProto.setMediaKeys = function setMediaKeys(this: HTMLMediaElement, keys: MediaKeys | null): Promise<void> {
      if (keys) {
        keyed.add(this);
        if (this === target) end('drm');
      }
      return native.setMediaKeys.call(this, keys);
    };

    mediaProto.pause = function pause(this: HTMLMediaElement): void {
      if (!this.paused) pausedByPage.add(this);
      native.pause.call(this);
    };

    const srcObject = accessor(mediaProto, 'srcObject');
    if (srcObject?.set) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- a native accessor, called with .call()
      const set = srcObject.set;
      Object.defineProperty(mediaProto, 'srcObject', {
        ...srcObject,
        set(this: HTMLMediaElement, value: unknown) {
          if (kind(value) === '[object MediaSourceHandle]') {
            workers.add(this);
            if (recording && !target && this.tagName === 'VIDEO' && videoIndex(this) === mark.index) end('worker');
          }
          set.call(this, value);
        },
      });
    }

    // A player may attach its MediaSource to a <video> not in the page yet: known from the `src` it sets.
    const src = accessor(mediaProto, 'src');
    if (src?.set) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- a native accessor, called with .call()
      const set = src.set;
      Object.defineProperty(mediaProto, 'src', {
        ...src,
        set(this: HTMLMediaElement, value: unknown) {
          set.call(this, value);
          const source = sourceUrls.get(String(value));
          if (source) elementOf.set(source, this);
        },
      });
    }

    const time = accessor(mediaProto, 'currentTime');
    if (time?.set) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- a native accessor, called with .call()
      const set = time.set;
      Object.defineProperty(mediaProto, 'currentTime', {
        ...time,
        set(this: HTMLMediaElement, value: unknown) {
          if (holds(this, Number(value))) return;
          set.call(this, value);
        },
      });
    }

    // A player may take MediaSource from a clean same-origin frame.
    for (const name of ['contentWindow', 'contentDocument'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(realm.HTMLIFrameElement.prototype, name);
      // eslint-disable-next-line @typescript-eslint/unbound-method -- a native accessor, called with .call()
      const get = descriptor?.get;
      if (!descriptor || !get) continue;
      Object.defineProperty(realm.HTMLIFrameElement.prototype, name, {
        ...descriptor,
        get(this: HTMLIFrameElement) {
          const value: unknown = get.call(this);
          if (value) {
            try {
              const child = name === 'contentWindow' ? (value as MediaWindow) : (value as Document).defaultView;
              if (child) installCapture(child);
            } catch {
              // another origin
            }
          }
          return value;
        },
      });
    }
  }

  installCapture(win);
  // A same-origin about:blank child's own hook (match_about_blank) asks for its realm too.
  Object.defineProperty(win, Symbol.for(CHILD_REALM_KEY), {
    value: (child: MediaWindow) => {
      installCapture(child);
    },
    configurable: true,
  });

  return {
    get target() {
      return target;
    },
    get recording() {
      return recording;
    },
    get holding() {
      return holding;
    },
    get rate() {
      return wanted;
    },
  };
}
