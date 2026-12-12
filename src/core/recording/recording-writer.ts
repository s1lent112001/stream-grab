import { note } from '@/shared/i18n/text';
import { TextError } from '@/shared/i18n/text-error';
import type { Text } from '@/shared/i18n/text';
import type { SegmentStorage } from '@/core/download/download-storage';
import type { RecordingEntry, RecordingTrackInfo } from './recording-journal';
import type { TrackMessage } from './recording-protocol';
import { containerOfMime, initLength, isAudioMime, isInitSegment, mediaStart, readInit, type InitInfo } from './recording-times';

/**
 * Stores what a page's player appends as a task's segments
 * (recording-session.ts feeds it one append at a time, in append order):
 * one track per SourceBuffer kind, every append of it a segment at the next
 * index (parts as they come), its completion marker carrying the journal
 * entry (recording-journal.ts). Nothing is dropped here: re-appended times,
 * media before the chosen start and the like are left to the layout
 * (recording-layout.ts), which reads only the journal.
 *
 * - The first SourceBuffer of a kind in a MediaSource is recorded (one video
 *   or muxed → `main`, one audio-only → `audio`); another of the same kind
 *   next to it is not. A new MediaSource continues the same tracks.
 * - An append's place on the player's timeline is read from its bytes
 *   (recording-times.ts) plus the SourceBuffer's timestampOffset; none in
 *   `sequence` mode.
 * - An append holding an initialization segment and media after it (simple
 *   players reading a fragmented MP4 by ranges) is stored as two: the init,
 *   then the media.
 * - Encrypted media (an `encv`/`enca`/`pssh` or ContentEncryption init) is
 *   refused.
 */

export class RecordingRefusedError extends TextError {
  constructor(text: Text) {
    super(text);
    this.name = 'RecordingRefusedError';
  }
}

export const DRM_REFUSED_MESSAGE = note('errRecordingDrm');

export interface RecordingWriterOptions {
  taskId: string;
  storage: SegmentStorage;
  /** A new track: saved into the plan before any of its segments is committed. */
  onTrack: (track: RecordingTrackInfo) => Promise<void>;
}

/** How an append was made (from the bridge). */
export interface AppendMeta {
  sb: number;
  offset: number;
  sequence: boolean;
}

/** A stored append (or one half of an append holding init and media). */
export interface RecordingCommit {
  trackId: string;
  trackType: RecordingTrackInfo['trackType'];
  bytes: number;
  entry: RecordingEntry;
  /** The main track's initialization segment differs from its previous one: the player changed quality. */
  qualityChange?: true;
}

interface BufferState {
  /** Null: not recorded (a second SourceBuffer of the same kind in one MediaSource). */
  trackId: string | null;
  source: number;
}

interface TrackState {
  info: RecordingTrackInfo;
  next: number;
  init?: InitInfo;
  /** The main track's latest initialization segment (whole), to tell a quality change. */
  lastInit?: Uint8Array;
}

interface Pending {
  index: number;
  parts: number;
  bytes: number;
  /** Bytes it takes from the append (the init half of a split append); undefined: the rest. */
  length?: number;
  entry: RecordingEntry;
  qualityChange?: true;
}

interface Current {
  track: TrackState;
  segments: Pending[];
  /** Which of `segments` the next bytes go to. */
  at: number;
}

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

export class RecordingWriter {
  readonly #options: RecordingWriterOptions;
  readonly #buffers = new Map<number, BufferState>();
  readonly #tracks = new Map<string, TrackState>();
  /** The append in progress; null while one that is not recorded goes by. */
  #current: Current | null | undefined;

  constructor(options: RecordingWriterOptions) {
    this.#options = options;
  }

  get tracks(): RecordingTrackInfo[] {
    return [...this.#tracks.values()].map((track) => track.info);
  }

  async track(message: TrackMessage): Promise<void> {
    if (this.#buffers.has(message.sb)) return;
    const kind = isAudioMime(message.mime) ? 'audio' : 'main';
    const taken = [...this.#buffers.values()].some((buffer) => buffer.source === message.source && buffer.trackId === kind);
    this.#buffers.set(message.sb, { trackId: taken ? null : kind, source: message.source });
    if (taken || this.#tracks.has(kind)) return;
    const info: RecordingTrackInfo = { trackId: kind, trackType: kind, mime: message.mime, container: containerOfMime(message.mime) };
    await this.#options.onTrack(info);
    this.#tracks.set(kind, { info, next: 0 });
  }

  /**
   * Starts an append: `head` is its first bytes (enough for an initialization segment and the first
   * fragment's header), `size` its whole length when known. False when the append is not recorded (its
   * bytes are then ignored until end()). Throws RecordingRefusedError on encrypted media.
   */
  begin(meta: AppendMeta, head: Uint8Array, size?: number): boolean {
    if (this.#current) throw new Error('Internal error: an append is already in progress');
    const buffer = this.#buffers.get(meta.sb);
    const track = buffer?.trackId ? this.#tracks.get(buffer.trackId) : undefined;
    if (!buffer || !track) {
      this.#current = null;
      return false;
    }
    const container = track.info.container;
    const base = (): RecordingEntry => ({ source: buffer.source, ...(meta.offset !== 0 ? { offset: meta.offset } : {}) });
    const segments: Pending[] = [];
    let media = head;
    if (isInitSegment(head)) {
      const split = initLength(head, container);
      const initBytes = split !== undefined ? head.subarray(0, split) : head;
      const info = readInit(initBytes, container);
      if (info.encrypted) throw new RecordingRefusedError(DRM_REFUSED_MESSAGE);
      track.init = info;
      const pending: Pending = { index: track.next++, parts: 0, bytes: 0, entry: { ...base(), init: true } };
      if (split !== undefined) pending.length = split;
      // A quality change: the main track's init differs from its last one (compared only when whole).
      const whole = split !== undefined || (size !== undefined && size === head.length);
      if (track.info.trackType === 'main' && whole) {
        if (track.lastInit !== undefined && !sameBytes(track.lastInit, initBytes)) pending.qualityChange = true;
        track.lastInit = initBytes.slice();
      }
      segments.push(pending);
      if (split === undefined) {
        this.#current = { track, segments, at: 0 };
        return true;
      }
      media = head.subarray(split);
    }
    const entry = base();
    if (!meta.sequence) {
      const start = mediaStart(media, container, track.init);
      if (start !== undefined) entry.time = round6(start + meta.offset);
    }
    segments.push({ index: track.next++, parts: 0, bytes: 0, entry });
    this.#current = { track, segments, at: 0 };
    return true;
  }

  /** The append's next bytes, in order. Resolves with the init half of a split append once it is stored. */
  async write(data: Blob): Promise<RecordingCommit[]> {
    const current = this.#current;
    if (!current) return [];
    const commits: RecordingCommit[] = [];
    let at = 0;
    while (at < data.size) {
      const segment = current.segments[current.at];
      if (!segment) break;
      const room = segment.length !== undefined ? segment.length - segment.bytes : Number.POSITIVE_INFINITY;
      const take = Math.min(room, data.size - at);
      await this.#put(current.track, segment, data.slice(at, at + take));
      at += take;
      if (segment.length !== undefined && segment.bytes >= segment.length) {
        commits.push(await this.#complete(current.track, segment));
        current.at += 1;
      }
    }
    return commits;
  }

  /** The append is whole: its (remaining) segments are committed. */
  async end(): Promise<RecordingCommit[]> {
    const current = this.#current;
    this.#current = undefined;
    if (!current) return [];
    const commits: RecordingCommit[] = [];
    for (const segment of current.segments.slice(current.at)) commits.push(await this.#complete(current.track, segment));
    return commits;
  }

  /** The append will not be whole (a part missing): what it stored goes, its indexes are used again. */
  async abandon(): Promise<void> {
    const current = this.#current;
    this.#current = undefined;
    if (!current) return;
    const { taskId, storage } = this.#options;
    const open = current.segments.slice(current.at);
    for (const segment of open) {
      if (segment.parts > 0) await storage.deleteSegment(taskId, current.track.info.trackId, segment.index);
    }
    // The track's last indexes: no gap is left between stored segments.
    const first = open[0];
    if (first && current.track.next === (open[open.length - 1]?.index ?? -1) + 1) current.track.next = first.index;
  }

  async #put(track: TrackState, segment: Pending, data: Blob): Promise<void> {
    const { taskId, storage } = this.#options;
    await storage.put({ taskId, trackId: track.info.trackId, index: segment.index, part: segment.parts }, data);
    segment.parts += 1;
    segment.bytes += data.size;
  }

  async #complete(track: TrackState, segment: Pending): Promise<RecordingCommit> {
    const { taskId, storage } = this.#options;
    const trackId = track.info.trackId;
    await storage.completeSegment({ taskId, trackId, index: segment.index, bytes: segment.bytes, parts: segment.parts, recording: segment.entry });
    return {
      trackId,
      trackType: track.info.trackType,
      bytes: segment.bytes,
      entry: segment.entry,
      ...(segment.qualityChange ? { qualityChange: true as const } : {}),
    };
  }
}
