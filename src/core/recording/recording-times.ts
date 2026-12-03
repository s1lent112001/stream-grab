import type { ContainerFormat } from '@/core/models/media-segment';
import { firstTimes } from '@/core/media/timestamps';

/**
 * Recording from the player (1.3.0): where each recorded append starts on
 * the media timeline, read from its own bytes, so appends can be put in play
 * order and each run gets its place in the merged file (anchored merge)
 * instead of being placed by probing.
 *
 * - fragmented MP4: the first `tfdt` of the append ÷ the track's timescale
 *   (`mdhd` of the initialization segment, per `tkhd` track ID);
 * - WebM: the Cluster Timecode × the Segment's TimecodeScale;
 * - MPEG-TS: the first PES time (90 kHz).
 *
 * The SourceBuffer's `timestampOffset` is added by the caller.
 */

/** What an initialization segment tells about the media appends after it. */
export interface InitInfo {
  /** fMP4: timescale per track ID. */
  timescales?: Map<number, number>;
  /** WebM: nanoseconds per Timecode unit (default 1 000 000). */
  timecodeScale?: number;
  /** fMP4 `encv`/`enca`/`pssh`, or a WebM ContentEncryption element: protected media. */
  encrypted: boolean;
}

/** The container a SourceBuffer's MIME type names. */
export function containerOfMime(mime: string): ContainerFormat {
  const type = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'video/mp4' || type === 'audio/mp4') return 'fmp4';
  if (type === 'video/webm' || type === 'audio/webm') return 'webm';
  if (type === 'video/mp2t') return 'mpeg-ts';
  if (type === 'audio/mpeg' || type === 'audio/aac') return 'packed-audio';
  return 'unknown';
}

/** An audio-only SourceBuffer (`audio/…`); anything else carries the video. */
export const isAudioMime = (mime: string): boolean => mime.trim().toLowerCase().startsWith('audio/');

/** The appended bytes start an initialization segment: `ftyp`/`moov` (fMP4) or an EBML header (WebM). */
export function isInitSegment(bytes: Uint8Array): boolean {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  if (bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4] ?? 0, bytes[5] ?? 0, bytes[6] ?? 0, bytes[7] ?? 0);
  return type === 'ftyp' || type === 'moov';
}

// ---- fragmented MP4 -------------------------------------------------------------------------------

interface Box {
  type: string;
  /** Where the box's header starts. */
  offset: number;
  start: number;
  end: number;
}

function* boxes(bytes: Uint8Array, view: DataView, from: number, to: number): Generator<Box> {
  let at = from;
  while (at + 8 <= to) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return;
      size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header) return;
    const type = String.fromCharCode(bytes[at + 4] ?? 0, bytes[at + 5] ?? 0, bytes[at + 6] ?? 0, bytes[at + 7] ?? 0);
    const end = Math.min(at + size, to);
    yield { type, offset: at, start: at + header, end };
    at = end;
  }
}

const child = (bytes: Uint8Array, view: DataView, parent: Box, type: string): Box | undefined => {
  for (const box of boxes(bytes, view, parent.start, parent.end)) if (box.type === type) return box;
  return undefined;
};

const ENCRYPTED_FOURCC = ['encv', 'enca', 'pssh'].map((name) => [...name].map((c) => c.charCodeAt(0)));

function containsFourcc(bytes: Uint8Array): boolean {
  for (let at = 0; at + 4 <= bytes.length; at++) {
    for (const code of ENCRYPTED_FOURCC) {
      if (bytes[at] === code[0] && bytes[at + 1] === code[1] && bytes[at + 2] === code[2] && bytes[at + 3] === code[3]) return true;
    }
  }
  return false;
}

function mp4Init(bytes: Uint8Array): InitInfo {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const timescales = new Map<number, number>();
  for (const box of boxes(bytes, view, 0, bytes.length)) {
    if (box.type !== 'moov') continue;
    for (const trak of boxes(bytes, view, box.start, box.end)) {
      if (trak.type !== 'trak') continue;
      const tkhd = child(bytes, view, trak, 'tkhd');
      const mdia = child(bytes, view, trak, 'mdia');
      const mdhd = mdia ? child(bytes, view, mdia, 'mdhd') : undefined;
      if (!tkhd || !mdhd) continue;
      // Version 1 boxes carry 64-bit creation/modification times before the field read here.
      const trackIdAt = tkhd.start + ((bytes[tkhd.start] ?? 0) === 1 ? 20 : 12);
      const scaleAt = mdhd.start + ((bytes[mdhd.start] ?? 0) === 1 ? 20 : 12);
      if (trackIdAt + 4 > tkhd.end || scaleAt + 4 > mdhd.end) continue;
      const scale = view.getUint32(scaleAt);
      if (scale > 0) timescales.set(view.getUint32(trackIdAt), scale);
    }
  }
  return { timescales, encrypted: containsFourcc(bytes) };
}

function mp4Time(bytes: Uint8Array, info: InitInfo | undefined): number | undefined {
  if (!info?.timescales || info.timescales.size === 0) return undefined;
  let earliest: number | undefined;
  for (const [trackId, time] of firstTimes(bytes, 'fmp4')) {
    const scale = info.timescales.get(trackId) ?? (info.timescales.size === 1 ? [...info.timescales.values()][0] : undefined);
    if (scale === undefined) continue;
    const seconds = time / scale;
    if (earliest === undefined || seconds < earliest) earliest = seconds;
  }
  return earliest;
}

// ---- WebM (EBML) ---------------------------------------------------------------------------------

const EBML_SEGMENT = 0x18538067;
const EBML_INFO = 0x1549a966;
const EBML_TIMECODE_SCALE = 0x2ad7b1;
const EBML_CLUSTER = 0x1f43b675;
const EBML_TIMECODE = 0xe7;
const EBML_TRACKS = 0x1654ae6b;
const EBML_CONTENT_ENCRYPTION = 0x5035;

/** An EBML variable-length integer at `at`: its value (marker kept for IDs) and length; undefined when cut off. */
function vint(bytes: Uint8Array, at: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined {
  const first = bytes[at];
  if (first === undefined || first === 0) return undefined;
  let length = 1;
  while (length <= 8 && (first & (0x80 >> (length - 1))) === 0) length++;
  if (length > 8 || at + length > bytes.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = bytes[at + i] ?? 0;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

interface Element {
  id: number;
  /** Where the element's ID starts. */
  offset: number;
  start: number;
  /** Data end; the parent's end when the size is unknown (live WebM). */
  end: number;
}

function* elements(bytes: Uint8Array, from: number, to: number): Generator<Element> {
  let at = from;
  while (at < to) {
    const id = vint(bytes, at, true);
    if (!id) return;
    const size = vint(bytes, at + id.length, false);
    if (!size) return;
    const start = at + id.length + size.length;
    const end = size.unknown ? to : Math.min(start + size.value, to);
    yield { id: id.value, offset: at, start, end };
    if (size.unknown) return; // the rest belongs to this element
    at = end;
  }
}

function uint(bytes: Uint8Array, element: Element): number {
  let value = 0;
  for (let at = element.start; at < element.end && at < element.start + 8; at++) value = value * 256 + (bytes[at] ?? 0);
  return value;
}

function webmInit(bytes: Uint8Array): InitInfo {
  let timecodeScale = 1_000_000;
  let encrypted = false;
  for (const top of elements(bytes, 0, bytes.length)) {
    if (top.id !== EBML_SEGMENT) continue;
    for (const element of elements(bytes, top.start, top.end)) {
      if (element.id === EBML_INFO) {
        for (const field of elements(bytes, element.start, element.end)) {
          if (field.id === EBML_TIMECODE_SCALE) timecodeScale = uint(bytes, field) || timecodeScale;
        }
      } else if (element.id === EBML_TRACKS) {
        encrypted = containsId(bytes, element, EBML_CONTENT_ENCRYPTION);
      } else if (element.id === EBML_CLUSTER) {
        break;
      }
    }
  }
  return { timecodeScale, encrypted };
}

/** A ContentEncryption element anywhere in the Tracks element (TrackEntry → ContentEncodings → ContentEncoding). */
function containsId(bytes: Uint8Array, parent: Element, id: number): boolean {
  for (const element of elements(bytes, parent.start, parent.end)) {
    if (element.id === id) return true;
    // Master elements of a TrackEntry that can hold ContentEncodings.
    if ((element.id === 0xae || element.id === 0x6d80 || element.id === 0x6240) && containsId(bytes, element, id)) return true;
  }
  return false;
}

function webmTime(bytes: Uint8Array, info: InitInfo | undefined): number | undefined {
  const scale = info?.timecodeScale ?? 1_000_000;
  for (const top of elements(bytes, 0, bytes.length)) {
    if (top.id !== EBML_CLUSTER) return undefined;
    for (const field of elements(bytes, top.start, top.end)) {
      if (field.id === EBML_TIMECODE) return (uint(bytes, field) * scale) / 1e9;
    }
    return undefined;
  }
  return undefined;
}

// ---- entry points --------------------------------------------------------------------------------

/** What an initialization segment of this container says; an MPEG-TS or unknown track has none. */
export function readInit(bytes: Uint8Array, container: ContainerFormat): InitInfo {
  if (container === 'fmp4') return mp4Init(bytes);
  if (container === 'webm') return webmInit(bytes);
  return { encrypted: false };
}

/** Top-level fMP4 boxes that start media after the initialization segment. */
const MP4_MEDIA_BOXES = new Set(['moof', 'styp', 'sidx', 'emsg', 'prft', 'mdat']);

/**
 * An append that holds an initialization segment and media after it (`ftyp`+`moov`+`moof`…: a
 * simple player reading a fragmented MP4 by ranges; a WebM Segment header with its first Cluster):
 * the length of the initialization part, where the media starts. Undefined when the bytes are not an
 * initialization segment or hold nothing after it (in the bytes given: the head of the append).
 */
export function initLength(bytes: Uint8Array, container: ContainerFormat): number | undefined {
  if (!isInitSegment(bytes)) return undefined;
  if (container === 'fmp4') {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let moov = false;
    for (const box of boxes(bytes, view, 0, bytes.length)) {
      if (box.type === 'moov') moov = true;
      else if (moov && MP4_MEDIA_BOXES.has(box.type)) return box.offset > 0 ? box.offset : undefined;
    }
    return undefined;
  }
  if (container === 'webm') {
    for (const top of elements(bytes, 0, bytes.length)) {
      if (top.id !== EBML_SEGMENT) continue;
      for (const element of elements(bytes, top.start, top.end)) {
        if (element.id === EBML_CLUSTER) return element.offset;
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Seconds at which a media append starts (before `timestampOffset`), from its first bytes; undefined
 * when the container is not read, the bytes do not start a fragment or cluster, or the timescale is
 * unknown.
 */
export function mediaStart(bytes: Uint8Array, container: ContainerFormat, info: InitInfo | undefined): number | undefined {
  if (container === 'fmp4') return mp4Time(bytes, info);
  if (container === 'webm') return webmTime(bytes, info);
  if (container === 'mpeg-ts') {
    const times = [...firstTimes(bytes, 'mpeg-ts').values()];
    return times.length > 0 ? Math.min(...times) / 90_000 : undefined;
  }
  return undefined;
}
