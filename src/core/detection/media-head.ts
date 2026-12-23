import type { FileTracks, ProgressiveContainer } from '@/core/models/detected-stream';

/**
 * What the first bytes of a progressive file say about its media (1.1.0):
 * its duration and picture size, for the junk filter (a hover preview is a
 * short, small MP4). Read from the bytes the file inspector already fetched;
 * no extra request.
 *
 * - MP4: the `moov` index: `mvhd` (duration; for a fragmented file, only
 *   `mvex/mehd`) and each `trak/tkhd` (picture size). Only when
 *   the index comes before the media data (faststart) or the whole file is
 *   short enough to be in the first bytes.
 * - WebM: Segment/Info (Duration × TimecodeScale) and Segment/Tracks/TrackEntry/Video
 *   (PixelWidth, PixelHeight), which come before the first Cluster.
 *
 * Anything unreadable is left out: the caller treats a missing value as unknown.
 *
 * For a file loaded by script (1.6.0, `readFileHead`) the header also says which tracks it has.
 */
export interface MediaHead {
  durationSec?: number;
  width?: number;
  height?: number;
}

/** A duration beyond this (about 3 years) is a broken header, not a video. */
const MAX_DURATION_SEC = 1e8;
/** A picture side beyond this is a broken header. */
const MAX_SIDE = 65_535;
/** Elements or boxes read per level, so a malformed file cannot loop for long. */
const MAX_ITEMS = 256;

export function readMediaHead(bytes: Uint8Array, container: ProgressiveContainer): MediaHead {
  const { durationSec, width, height } = container === 'mp4' ? readMp4Head(new FileParts([{ at: 0, bytes }])) : readWebmHead(bytes);
  return { ...(durationSec !== undefined ? { durationSec } : {}), ...(width !== undefined && height !== undefined ? { width, height } : {}) };
}

/** Bytes read from a file, and where they are in it. */
export interface FilePart {
  at: number;
  bytes: Uint8Array;
}

/** What the header says when the tracks matter too (files loaded by script, 1.6.0). */
export interface FileHead extends MediaHead {
  /** The kinds of track found so far. */
  tracks: FileTracks;
  /** A track is encrypted (Common Encryption): the file does not play without the site's keys. */
  encrypted?: true;
  /** MP4: the header goes on at this byte, which is not in the parts read. */
  missing?: number;
}

/**
 * Reads the tracks as well as the length and picture size. An MP4's index can be hundreds of
 * kilobytes (tables of every sample, one track after the other), while each track says what it is
 * in its first bytes: `missing` names the next place to read, so the tables between are skipped.
 */
export function readFileHead(parts: readonly FilePart[], container: ProgressiveContainer, size?: number): FileHead {
  const first = parts.find((part) => part.at === 0);
  return container === 'mp4' ? readMp4Head(new FileParts(parts, size)) : first ? readWebmHead(first.bytes) : { tracks: {} };
}

function finish(durationSec: number | undefined, width: number | undefined, height: number | undefined): MediaHead {
  const head: MediaHead = {};
  if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0 && durationSec < MAX_DURATION_SEC) {
    head.durationSec = Math.round(durationSec * 1000) / 1000;
  }
  if (width !== undefined && height !== undefined && width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE) {
    head.width = width;
    head.height = height;
  }
  return head;
}

// ---------------------------------------------------------------- MP4 (ISO BMFF)

interface Box {
  type: string;
  /** First byte after the header. */
  payload: number;
  /** End of the box; may lie beyond the bytes read. */
  end: number;
}

/** Random access to the parts of a file read so far; remembers the first place asked for that is in none. */
class FileParts {
  readonly #parts: { at: number; view: DataView }[];
  readonly #size: number;
  missing: number | undefined;

  constructor(parts: readonly FilePart[], size?: number) {
    this.#parts = parts.map(({ at, bytes }) => ({ at, view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) }));
    this.#size = size ?? Number.POSITIVE_INFINITY;
  }

  has(at: number, length: number): boolean {
    if (this.#find(at, length)) return true;
    if (at + length <= this.#size) this.missing ??= at;
    return false;
  }

  u8(at: number): number {
    const part = this.#find(at, 1);
    return part ? part.view.getUint8(at - part.at) : 0;
  }

  u32(at: number): number {
    const part = this.#find(at, 4);
    return part ? part.view.getUint32(at - part.at) : 0;
  }

  u64(at: number): number {
    return this.u32(at) * 2 ** 32 + this.u32(at + 4);
  }

  /** A four-character code. */
  code(at: number): string {
    return String.fromCharCode(this.u8(at), this.u8(at + 1), this.u8(at + 2), this.u8(at + 3));
  }

  #find(at: number, length: number): { at: number; view: DataView } | undefined {
    return this.#parts.find((part) => at >= part.at && at + length <= part.at + part.view.byteLength);
  }
}

function* children(file: FileParts, from: number, to: number): Generator<Box> {
  let at = from;
  for (let count = 0; count < MAX_ITEMS && at + 8 <= to && file.has(at, 8); count++) {
    let size = file.u32(at);
    let header = 8;
    if (size === 1) {
      if (!file.has(at, 16)) return;
      size = file.u64(at + 8);
      header = 16;
    } else if (size === 0) {
      size = to - at; // runs to the end of its parent
    }
    if (size < header) return; // malformed: stop rather than loop
    yield { type: file.code(at + 4), payload: at + header, end: at + size };
    at += size;
  }
}

function child(file: FileParts, parent: Box, type: string): Box | undefined {
  for (const box of children(file, parent.payload, parent.end)) if (box.type === type) return box;
  return undefined;
}

/** The index of the file; the media data of a fragmented one (`moof`) never comes before it. */
function findMoov(file: FileParts): Box | undefined {
  for (const box of children(file, 0, Number.POSITIVE_INFINITY)) {
    if (box.type === 'moov') return box;
    if (box.type === 'moof') return undefined;
  }
  return undefined;
}

/** Kind (`hdlr`) and codec (the first `stsd` entry) of a track, from its `mdia` box. */
function trackKind(file: FileParts, mdia: Box): { kind: 'video' | 'audio'; codec: string } | undefined {
  let kind: 'video' | 'audio' | undefined;
  let codec = '';
  for (const box of children(file, mdia.payload, mdia.end)) {
    if (box.type === 'hdlr' && file.has(box.payload, 12)) {
      const handler = file.code(box.payload + 8);
      if (handler === 'vide') kind = 'video';
      else if (handler === 'soun') kind = 'audio';
      else return undefined;
    } else if (box.type === 'minf') {
      const stbl = child(file, box, 'stbl');
      const stsd = stbl && child(file, stbl, 'stsd');
      if (stsd && file.has(stsd.payload, 16)) codec = file.code(stsd.payload + 12);
      break; // nothing after it is needed: do not ask for more bytes
    }
  }
  return kind && { kind, codec };
}

function readMp4Head(file: FileParts): FileHead {
  const tracks: FileTracks = {};
  let encrypted = false;
  let timescale: number | undefined;
  let duration: number | undefined;
  let fragmentDuration: number | undefined;
  let fragmented = false;
  let width: number | undefined;
  let height: number | undefined;
  const moov = findMoov(file);
  for (const box of moov ? children(file, moov.payload, moov.end) : []) {
    const p = box.payload;
    if (box.type === 'mvhd' && file.has(p, 1)) {
      const v1 = file.u8(p) === 1;
      if (!file.has(p, v1 ? 32 : 20)) continue;
      timescale = file.u32(p + (v1 ? 20 : 12));
      const raw = v1 ? file.u64(p + 24) : file.u32(p + 16);
      // All ones: "unknown"; 0: a fragmented file (the fragments carry the media).
      const unknown = v1 ? file.u32(p + 24) === 0xffffffff && file.u32(p + 28) === 0xffffffff : raw === 0xffffffff;
      if (!unknown && raw > 0) duration = raw;
    } else if (box.type === 'mvex') {
      fragmented = true;
      for (const inner of children(file, p, box.end)) {
        const q = inner.payload;
        if (inner.type !== 'mehd' || !file.has(q, 1)) continue;
        const v1 = file.u8(q) === 1;
        if (file.has(q, v1 ? 12 : 8)) fragmentDuration = v1 ? file.u64(q + 4) : file.u32(q + 4);
      }
    } else if (box.type === 'trak') {
      let sized = false;
      let known = false;
      for (const inner of children(file, p, box.end)) {
        const q = inner.payload;
        if (inner.type === 'tkhd' && file.has(q, 1)) {
          sized = true;
          // Width and height (16.16 fixed point) end the box: at 76 (version 0) or 88 (version 1).
          const at = q + (file.u8(q) === 1 ? 88 : 76);
          if (!file.has(at, 8)) continue;
          const w = Math.round(file.u32(at) / 65_536);
          const h = Math.round(file.u32(at + 4) / 65_536);
          // Sound tracks have no picture (0 × 0); the largest picture is the video's.
          if (w > 0 && h > 0 && (height === undefined || h > height)) {
            width = w;
            height = h;
          }
        } else if (inner.type === 'mdia') {
          known = true;
          const track = trackKind(file, inner);
          if (track) tracks[track.kind] ??= track.codec;
          if (track?.codec === 'encv' || track?.codec === 'enca') encrypted = true;
        }
        if (sized && known) break;
      }
    }
  }
  // In a fragmented file (mvex), mvhd counts only the samples inside moov: only mehd gives the whole length.
  const units = fragmented ? (fragmentDuration !== undefined && fragmentDuration > 0 ? fragmentDuration : undefined) : duration;
  const seconds = units !== undefined && timescale !== undefined && timescale > 0 ? units / timescale : undefined;
  const head: FileHead = { ...finish(seconds, width, height), tracks };
  if (encrypted) head.encrypted = true;
  if (file.missing !== undefined) head.missing = file.missing;
  return head;
}

// ---------------------------------------------------------------- WebM (EBML)

const ID = {
  ebml: 0x1a45dfa3,
  segment: 0x18538067,
  info: 0x1549a966,
  timecodeScale: 0x2ad7b1,
  duration: 0x4489,
  tracks: 0x1654ae6b,
  trackEntry: 0xae,
  trackType: 0x83,
  codecId: 0x86,
  contentEncodings: 0x6d80,
  contentEncoding: 0x6240,
  contentEncryption: 0x5035,
  video: 0xe0,
  pixelWidth: 0xb0,
  pixelHeight: 0xba,
  cluster: 0x1f43b675,
} as const;

interface Element {
  id: number;
  /** First byte of the data. */
  data: number;
  /** End of the data; the parent's end when the size is unknown (live WebM). May lie beyond the bytes read. */
  end: number;
}

/** An EBML variable-length integer: its length (1–8) and value. `marker`: keep the length bit (element IDs). */
function vint(bytes: Uint8Array, at: number, marker: boolean): { length: number; value: number; allOnes: boolean } | undefined {
  const first = bytes[at];
  if (first === undefined || first === 0) return undefined;
  let length = 1;
  while ((first & (0x80 >> (length - 1))) === 0) length++;
  if (at + length > bytes.length || (marker && length > 4)) return undefined;
  let value = marker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let index = 1; index < length; index++) {
    const byte = bytes[at + index] ?? 0;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { length, value, allOnes };
}

function* elements(bytes: Uint8Array, from: number, to: number): Generator<Element> {
  const limit = Math.min(to, bytes.length);
  let at = from;
  for (let count = 0; count < MAX_ITEMS && at < limit; count++) {
    const id = vint(bytes, at, true);
    if (!id) return;
    const size = vint(bytes, at + id.length, false);
    if (!size) return;
    const data = at + id.length + size.length;
    const end = size.allOnes ? to : data + size.value;
    yield { id: id.value, data, end };
    if (size.allOnes) return; // unknown size: its children follow, nothing after it can be found
    at = end;
  }
}

function unsigned(bytes: Uint8Array, element: Element): number | undefined {
  const length = element.end - element.data;
  if (length < 1 || length > 6 || element.end > bytes.length) return undefined;
  let value = 0;
  for (let at = element.data; at < element.end; at++) value = value * 256 + (bytes[at] ?? 0);
  return value;
}

function float(bytes: Uint8Array, element: Element): number | undefined {
  const length = element.end - element.data;
  if ((length !== 4 && length !== 8) || element.end > bytes.length) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset + element.data, length);
  return length === 4 ? view.getFloat32(0) : view.getFloat64(0);
}

/** Whether a track's data is encrypted (ContentEncodings / ContentEncoding / ContentEncryption). */
function encryptedTrack(bytes: Uint8Array, encodings: Element): boolean {
  for (const encoding of elements(bytes, encodings.data, encodings.end)) {
    if (encoding.id !== ID.contentEncoding) continue;
    for (const field of elements(bytes, encoding.data, encoding.end)) if (field.id === ID.contentEncryption) return true;
  }
  return false;
}

function readWebmHead(bytes: Uint8Array): FileHead {
  const tracks: FileTracks = {};
  let encrypted = false;
  const segment = [...elements(bytes, 0, Number.POSITIVE_INFINITY)].find((element) => element.id === ID.segment);
  if (!segment) return { tracks };
  let scale = 1_000_000; // nanoseconds per tick, the default
  let ticks: number | undefined;
  let width: number | undefined;
  let height: number | undefined;
  for (const element of elements(bytes, segment.data, segment.end)) {
    if (element.id === ID.cluster) break; // the media data: the header is over
    if (element.id === ID.info) {
      for (const inner of elements(bytes, element.data, element.end)) {
        if (inner.id === ID.timecodeScale) scale = unsigned(bytes, inner) ?? scale;
        else if (inner.id === ID.duration) ticks = float(bytes, inner);
      }
    } else if (element.id === ID.tracks) {
      for (const entry of elements(bytes, element.data, element.end)) {
        if (entry.id !== ID.trackEntry) continue;
        let type: number | undefined;
        let codec = '';
        for (const video of elements(bytes, entry.data, entry.end)) {
          if (video.id === ID.trackType) type = unsigned(bytes, video);
          else if (video.id === ID.codecId) codec = String.fromCharCode(...bytes.subarray(video.data, Math.min(video.end, video.data + 32))).replace(/\0+$/, '');
          else if (video.id === ID.contentEncodings && encryptedTrack(bytes, video)) encrypted = true;
          if (video.id !== ID.video) continue;
          let w: number | undefined;
          let h: number | undefined;
          for (const field of elements(bytes, video.data, video.end)) {
            if (field.id === ID.pixelWidth) w = unsigned(bytes, field);
            else if (field.id === ID.pixelHeight) h = unsigned(bytes, field);
          }
          if (w !== undefined && h !== undefined && w > 0 && h > 0 && (height === undefined || h > height)) {
            width = w;
            height = h;
          }
        }
        if (type === 1) tracks.video ??= codec;
        else if (type === 2) tracks.audio ??= codec;
      }
    }
  }
  const seconds = ticks !== undefined && scale > 0 ? (ticks * scale) / 1e9 : undefined;
  return { ...finish(seconds, width, height), tracks, ...(encrypted ? { encrypted: true as const } : {}) };
}
