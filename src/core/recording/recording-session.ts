import type { SegmentStorage, StoredPlan } from '@/core/download/download-storage';
import type { RecordingOptions, RecordingProgress, RecordingState } from '@/core/models/download-task';
import { recordingLayout } from './recording-layout';
import { recordingSignature, type RecordingEndReason, type RecordingPlanInfo, type RecordingTrackInfo } from './recording-journal';
import {
  fromBase64,
  parseBridgeMessage,
  type AppendMessage,
  type EndMessage,
  type EngineMessage,
  type StoppedMessage,
} from './recording-protocol';
import { DRM_REFUSED_MESSAGE, RecordingRefusedError, RecordingWriter, type RecordingCommit } from './recording-writer';

/**
 * The engine's side of a recording from the player (1.3.0, ARCHITECTURE
 * "Recording engine"): takes the bridge's runtime port for the task, stores
 * each append it announces (recording-writer.ts) in order, acknowledges it,
 * and ends on Stop, the page's `endOfStream()` or the chosen end time, the
 * page going away (the port closes), a limit, or a failure. Every end
 * finalises what was committed: interrupted writes deleted, the layout
 * (recording-layout.ts) saved with the plan and why it ended, so media
 * processing merges it like any download. Nothing committed is ever
 * discarded here.
 *
 * A run that finds the task's recording plan in storage (the engine or the
 * browser restarted: the page's port is gone with it) only finalises it, as
 * `interrupted` unless it had already ended.
 */

/** The bridge's runtime port as the session uses it (chrome.runtime.Port in the offscreen document). */
export interface RecordingPort {
  postMessage(message: EngineMessage): void;
  /** Messages are delivered in order, also those that arrived before the listener was set. */
  onMessage(listener: (raw: unknown) => void): void;
  onDisconnect(listener: () => void): void;
  disconnect(): void;
  /** The bridge frame's origin (`blob:` URLs it sends must be of this origin); undefined when unknown. */
  origin?: string;
  /**
   * The bridge frame's ID now (1.3.1, the recording's picture is asked of it): starting a recording
   * reloads the page, so an iframe's ID is no longer the one the task was created with.
   */
  frameId?: number;
  /** That frame's document (1.3.1): a picture is asked of it only while it still shows that page. */
  documentId?: string;
}

export interface RecordingSessionOptions {
  taskId: string;
  storage: SegmentStorage;
  /** The bridge's port for this task once it connects; undefined when it does not within the host's wait. */
  connect: (signal: AbortSignal) => Promise<RecordingPort | undefined>;
  /** Chosen start and end, limits. */
  options?: RecordingOptions;
  /** Reads a bridge's `blob:` URL (`fetch` by default). */
  fetchBlob?: (url: string) => Promise<Blob>;
  now?: () => number;
  /** An append was committed (`bytes` stored). */
  onCommitted?: (bytes: number) => void | Promise<void>;
  /** The player paused or plays again, or changed quality. */
  onChange?: () => void;
  /** How long Stop waits for the page to confirm it sent everything. */
  stopTimeoutMs?: number;
}

export interface RecordingResult {
  reason: RecordingEndReason;
  /** Segments the layout keeps; 0: nothing to merge. */
  segments: number;
  recordedSec: number;
  /** Refused (DRM, a player in a worker) before anything was stored: nothing is kept. */
  refused?: string;
  error?: unknown;
}

interface Span {
  first: number;
  last: number;
  count: number;
}

const STOP_TIMEOUT_MS = 5000;
/** First bytes of an append read for its initialization segment and its time. */
const HEAD_BYTES = 4 * 1024 * 1024;

export const WORKER_REFUSED_MESSAGE = "This page's player cannot be recorded (it runs in a worker).";

const defaultFetchBlob = async (url: string): Promise<Blob> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.blob();
};

export class RecordingSession {
  readonly #options: RecordingSessionOptions;
  readonly #now: () => number;
  readonly #writer: RecordingWriter;
  readonly #fetchBlob: (url: string) => Promise<Blob>;
  readonly #stopCut = new AbortController();
  #plan: StoredPlan | undefined;
  #port: RecordingPort | undefined;
  #reason: RecordingEndReason | undefined;
  #state: RecordingState = 'recording';
  #finish: ((reason: RecordingEndReason) => void) | undefined;
  /** The end was decided: messages arriving from now on are not written. */
  #ended = false;
  #queue: Promise<void> = Promise.resolve();
  #refused: string | undefined;
  #error: unknown;
  #bytes = 0;
  #firstCommitAt: number | undefined;
  /** The next append to store (`seq`): earlier ones are stored, later ones come again after a resend. */
  #expected = 0;
  /** A `blob:` fetch failed: appends now come as base64 parts. */
  #resending = false;
  /** Next part of the append in progress (base64). */
  #nextPart = 0;
  /** `end` or `stopped` that came while appends were being sent again: handled once they are stored. */
  #heldEnd: EndMessage | StoppedMessage | undefined;
  /** Timeline spans of the main track's timed appends, per MediaSource. */
  readonly #spans = new Map<number, Span>();
  /** The MediaSource of the first stored append: the chosen start and end apply to it. */
  #firstSource: number | undefined;
  /** The main track's appends carry times. */
  #timed = false;
  #recordedSec = 0;
  #paused = false;
  #rate = 1;
  #qualityChanges = 0;

  constructor(options: RecordingSessionOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#fetchBlob = options.fetchBlob ?? defaultFetchBlob;
    this.#writer = new RecordingWriter({ taskId: options.taskId, storage: options.storage, onTrack: (track) => this.#addTrack(track) });
  }

  get progress(): RecordingProgress {
    const progress: RecordingProgress = { recordedSec: Math.round(this.#recordedSec * 1000) / 1000, state: this.#state };
    if (this.#reason !== undefined && this.#state === 'finished') progress.reason = this.#reason;
    if (this.#paused && this.#state !== 'finished') progress.paused = true;
    if (this.#qualityChanges > 0) progress.qualityChanges = this.#qualityChanges;
    if (this.#rate !== 1 && this.#state !== 'finished') progress.rate = this.#rate;
    const frameId = this.#port?.frameId;
    if (frameId !== undefined) progress.frameId = frameId;
    const documentId = this.#port?.documentId;
    if (documentId !== undefined) progress.documentId = documentId;
    return progress;
  }

  /** Ends the recording and keeps it: the page is asked to send what is left and confirm, within `stopTimeoutMs`. */
  stop(reason: RecordingEndReason = 'stopped'): void {
    if (this.#state !== 'recording') return;
    this.#state = 'stopping';
    this.#reason ??= reason;
    this.#stopCut.abort();
    const port = this.#port;
    if (!port) return;
    try {
      port.postMessage({ t: 'stop' });
    } catch {
      this.#finish?.(this.#reason);
      return;
    }
    setTimeout(() => this.#finish?.(this.#reason ?? reason), this.#options.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  }

  async record(signal: AbortSignal): Promise<RecordingResult> {
    const { storage, taskId, options } = this.#options;
    const stored = await storage.getPlan(taskId);
    if (stored?.recording) {
      this.#plan = stored;
      return this.#finalise(stored.recording.endReason ?? 'interrupted');
    }
    const now = this.#now();
    const recording: RecordingPlanInfo = { startedAt: now, tracks: [] };
    if (options?.startSec !== undefined) recording.startSec = options.startSec;
    if (options?.endSec !== undefined) recording.endSec = options.endSec;
    this.#plan = { taskId, signature: recordingSignature(taskId), segmentsTotal: 0, updatedAt: now, recording };
    await storage.resetTask(this.#plan);

    const cut = AbortSignal.any([signal, this.#stopCut.signal]);
    const port = this.#state === 'recording' ? await this.#options.connect(cut) : undefined;
    signal.throwIfAborted();
    if (!port) {
      if (this.#state === 'recording') {
        this.#reason = 'error';
        this.#error = new Error("The page's player did not start sending the video. Keep the page open and in front while it reloads.");
      }
      return this.#finalise(this.#reason ?? 'stopped');
    }
    this.#port = port;
    const reason = await new Promise<RecordingEndReason>((resolve) => {
      let done = false;
      this.#finish = (why) => {
        if (done) return;
        done = true;
        this.#ended = true;
        resolve(why);
      };
      port.onMessage((raw) => this.#enqueue(raw));
      port.onDisconnect(() => this.#finish?.(this.#reason ?? 'gone'));
      signal.addEventListener('abort', () => this.#finish?.('stopped'), { once: true });
      // Stop came while the port was connecting.
      if (this.#state === 'stopping') this.#finishAfterStop(port);
    });
    this.#reason ??= reason;
    // What arrived before the end is still written (also when the page went away meanwhile).
    await this.#queue;
    try {
      port.disconnect();
    } catch {
      // already gone
    }
    signal.throwIfAborted();
    if (this.#refused !== undefined) {
      this.#state = 'finished';
      return { reason: 'error', segments: 0, recordedSec: 0, refused: this.#refused };
    }
    return this.#finalise(this.#reason);
  }

  #finishAfterStop(port: RecordingPort): void {
    try {
      port.postMessage({ t: 'stop' });
    } catch {
      this.#finish?.(this.#reason ?? 'stopped');
      return;
    }
    setTimeout(() => this.#finish?.(this.#reason ?? 'stopped'), this.#options.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  }

  #enqueue(raw: unknown): void {
    if (this.#ended) return;
    this.#queue = this.#queue
      .then(() => this.#handle(raw))
      .catch((error: unknown) => {
        // Refused before anything was kept: nothing to keep. Later (a DRM title after a clear one): end, keep it.
        if (error instanceof RecordingRefusedError && this.#bytes === 0) this.#refused ??= error.message;
        else this.#error ??= error;
        this.#reason ??= 'error';
        this.#finish?.('error');
      });
  }

  async #handle(raw: unknown): Promise<void> {
    // Messages queued before the end are still written; after a failure nothing more is.
    if (this.#refused !== undefined || this.#error !== undefined) return;
    const message = parseBridgeMessage(raw);
    if (!message) return;
    switch (message.t) {
      case 'track':
        await this.#writer.track(message);
        return;
      case 'blob':
      case 'part':
        await this.#append(message);
        return;
      case 'end':
      case 'stopped':
        // Appends sent before it are coming again as base64: it waits for them (the port closing still ends it).
        if (this.#resending) {
          this.#heldEnd ??= message;
          return;
        }
        if (message.t === 'stopped') {
          this.#finish?.(this.#reason ?? 'stopped');
          return;
        }
        if (message.cause === 'drm') throw new RecordingRefusedError(DRM_REFUSED_MESSAGE);
        if (message.cause === 'worker') throw new RecordingRefusedError(WORKER_REFUSED_MESSAGE);
        if (message.cause === 'endOfStream' || message.cause === 'endTime') this.#reason ??= 'ended';
        else {
          this.#reason ??= 'error';
          this.#error ??= new Error('The page stopped sending the video.');
        }
        this.#finish?.(this.#reason);
        return;
      case 'player': {
        const rate = message.rate ?? this.#rate;
        if (this.#paused !== message.paused || this.#rate !== rate) {
          this.#paused = message.paused;
          this.#rate = rate;
          this.#options.onChange?.();
        }
        return;
      }
    }
  }

  /** Stores the append the bridge announced, if it is the next one; asks for it again as base64 when its URL cannot be read. */
  async #append(message: AppendMessage): Promise<void> {
    // An earlier one (sent twice), or a later one while the engine waits for a resend: not now.
    if (message.seq !== this.#expected) return;
    const meta = { sb: message.sb, offset: message.offset, sequence: message.sequence };
    const commits: RecordingCommit[] = [];
    if (message.t === 'blob') {
      if (this.#resending) return;
      const blob = this.#ownUrl(message.url) ? await this.#fetchBlob(message.url).catch(() => undefined) : undefined;
      if (!blob) {
        this.#resending = true;
        this.#post({ t: 'resend', seq: message.seq });
        return;
      }
      const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
      if (this.#writer.begin(meta, head, blob.size)) commits.push(...(await this.#writer.write(blob)));
      commits.push(...(await this.#writer.end()));
    } else {
      const bytes = fromBase64(message.b64);
      if (!bytes || message.part !== (message.part === 0 ? 0 : this.#nextPart)) {
        // A part damaged or out of order: never stored in part, never skipped silently. The recording ends (kept).
        await this.#writer.abandon();
        throw new Error('The page sent damaged video data.');
      }
      if (message.part === 0) this.#writer.begin(meta, bytes, message.last ? bytes.length : undefined);
      commits.push(...(await this.#writer.write(new Blob([bytes as Uint8Array<ArrayBuffer>]))));
      this.#nextPart = message.part + 1;
      if (!message.last) {
        // The init half of a split append is stored already.
        for (const commit of commits) await this.#committed(commit);
        return;
      }
      commits.push(...(await this.#writer.end()));
      this.#resending = false;
    }
    this.#expected += 1;
    this.#post({ t: 'ack', seq: message.seq });
    for (const commit of commits) await this.#committed(commit);
    // The page ended (or answered Stop) while an append was being sent again: that end comes now.
    const held = this.#resending ? undefined : this.#heldEnd;
    if (held) {
      this.#heldEnd = undefined;
      await this.#handle(held);
    }
  }

  /** A `blob:` URL of the bridge's own origin (any origin when the port does not tell it). */
  #ownUrl(url: string): boolean {
    const origin = this.#port?.origin;
    if (origin === undefined || origin === 'null') return true;
    return url.startsWith(`blob:${origin}/`);
  }

  #post(message: EngineMessage): void {
    try {
      this.#port?.postMessage(message);
    } catch {
      // The page went away: what it sent before is still written.
    }
  }

  async #addTrack(track: RecordingTrackInfo): Promise<void> {
    const plan = this.#plan;
    if (!plan?.recording) return;
    const recording: RecordingPlanInfo = { ...plan.recording, tracks: [...plan.recording.tracks, track] };
    this.#plan = { ...plan, recording, updatedAt: this.#now() };
    await this.#options.storage.savePlan(this.#plan);
  }

  async #committed(commit: RecordingCommit): Promise<void> {
    this.#bytes += commit.bytes;
    this.#firstCommitAt ??= this.#now();
    if (commit.qualityChange) {
      this.#qualityChanges += 1;
      this.#options.onChange?.();
    }
    const main = commit.trackType === 'main' || !this.#writer.tracks.some((track) => track.trackType === 'main');
    const time = commit.entry.time;
    this.#firstSource ??= commit.entry.source;
    // Media of the player's first MediaSource outside the chosen start and end is not kept (the layout's window).
    const chosen = commit.entry.source === this.#firstSource ? this.#options.options : undefined;
    const outside = time !== undefined && ((chosen?.startSec !== undefined && time < chosen.startSec) || (chosen?.endSec !== undefined && time >= chosen.endSec));
    if (main && time !== undefined) this.#timed = true;
    if (main && time !== undefined && !outside) {
      const span = this.#spans.get(commit.entry.source) ?? { first: time, last: time, count: 0 };
      span.first = Math.min(span.first, time);
      span.last = Math.max(span.last, time);
      span.count += 1;
      this.#spans.set(commit.entry.source, span);
    }
    // Untimed media (no times in its bytes): the wall clock instead.
    this.#recordedSec = this.#timed ? (this.#timelineSeconds() ?? 0) : (this.#now() - this.#firstCommitAt) / 1000;
    await this.#options.onCommitted?.(commit.bytes);
    const limits = this.#options.options;
    if (limits?.maxBytes !== undefined && this.#bytes >= limits.maxBytes) this.stop('limit');
    else if (limits?.maxSeconds !== undefined && this.#recordedSec >= limits.maxSeconds) this.stop('limit');
  }

  /** Seconds the main track's appends cover (each span plus one typical append); undefined without times. */
  #timelineSeconds(): number | undefined {
    if (this.#spans.size === 0) return undefined;
    let total = 0;
    for (const span of this.#spans.values()) total += span.count > 1 ? ((span.last - span.first) * span.count) / (span.count - 1) : 0;
    return total;
  }

  async #finalise(reason: RecordingEndReason): Promise<RecordingResult> {
    const { storage, taskId } = this.#options;
    const plan = (await storage.getPlan(taskId)) ?? this.#plan;
    this.#reason = reason;
    this.#state = 'finished';
    const result = (segments: number): RecordingResult => ({
      reason,
      segments,
      recordedSec: Math.round(this.#recordedSec * 1000) / 1000,
      ...(this.#error !== undefined ? { error: this.#error } : {}),
    });
    if (!plan?.recording) return result(0);
    const { complete, incomplete } = await storage.inspectTask(taskId);
    await storage.deleteSegments(taskId, incomplete);
    const layout = recordingLayout(plan.recording, complete);
    const segments = layout.reduce((sum, track) => sum + track.segments, 0);
    await storage.savePlan({ ...plan, segmentsTotal: segments, updatedAt: this.#now(), layout, recording: { ...plan.recording, endReason: reason } });
    // A recording finalised by a later run knows its length from the layout only.
    if (segments === 0) this.#recordedSec = 0;
    else if (this.#recordedSec === 0) this.#recordedSec = layout[0]?.durationSec ?? 0;
    return result(segments);
  }
}
