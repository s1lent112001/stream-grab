import type { MediaSegment, TrackType } from '@/core/models/media-segment';
import type { AudioTrack } from '@/core/models/streaming-manifest';
import type { VideoVariant } from '@/core/models/video-variant';
import { codecDisplayName, codecKind, splitCodecs } from '@/core/protocols/codecs';
import { invalidManifest as invalid, nonEmptyString, nonNegativeInt, positiveNumber } from '@/core/protocols/manifest-values';
import { SegmentListBuilder } from '@/core/protocols/segment-builder';
import { JSON_PLAYLIST_START } from '@/core/protocols/sniff';
import { errorMessage } from '@/shared/utils/errors';
import { resolveHttpUrl } from '@/shared/utils/url';
import { DASH_LIMITS, type ParsedMpd } from './dash-mpd';

/**
 * A DASH manifest sent as JSON (1.4.2): a `playlist.json` some players load instead of an MPD
 * (facts: ARCHITECTURE "Version 1.4.2").
 *
 * Shape: `{ clip_id, base_url, video[], audio[] | null }`. Each stream has an `id`, `base_url`,
 * `codecs`, `bitrate`, `width`/`height`/`framerate` (video) or `channels` (audio), `init_segment`
 * (base64 `ftyp` + `moov`) and `segments[]` of `{ start, end, url }` in seconds. A segment's URL is
 * the manifest URL + top `base_url` + stream `base_url` + segment `url`, each resolved as a relative
 * URL. Every segment is a self-contained fMP4 fragment fetched with a plain GET (a `range=a-b`
 * query, or a `segment.m4s`), so no byte range is set.
 *
 * The result is the DASH adapter's parse: quality choice, separate audio, merging, previews and
 * resume are the DASH path's. One quality per height: H.264, else AV1, else HEVC; HDR (PQ) only
 * when nothing else has that height (user, 2026-12-12).
 */

/** A stream of the JSON, its segments resolved. */
export interface JsonPlaylistRepresentation {
  jsonPlaylist: true;
  /** The init segment: a `data:` URL of its bytes (or the stream's own init URL). */
  initUrl: string;
  segments: { url: string; duration: number }[];
}

const BOM = new RegExp('^\\uFEFF');
/** The init segment is about 1 KB; anything this large is not one. */
const MAX_INIT_BASE64 = 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Whether a body is a JSON playlist (its first key is `clip_id`). */
export function isJsonPlaylist(text: string): boolean {
  return JSON_PLAYLIST_START.test(text.replace(BOM, ''));
}

interface Stream {
  id: string;
  codec: string;
  bitrate: number;
  averageBitrate?: number;
  width?: number;
  height?: number;
  frameRate?: number;
  channels?: number;
  /** HDR (`transfer_range: PQ`). */
  pq: boolean;
  primary: boolean;
  durationSec?: number;
  representation: JsonPlaylistRepresentation;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `reference` resolved against `base`; an empty or missing one is the base itself. */
function baseOf(reference: unknown, base: string): string | null {
  if (reference === undefined || reference === null || (typeof reference === 'string' && reference.trim() === '')) return base;
  return typeof reference === 'string' ? resolveHttpUrl(reference, base) : null;
}

function initOf(raw: Record<string, unknown>, base: string, kind: 'video' | 'audio'): string | undefined {
  const inline = raw['init_segment'];
  if (typeof inline === 'string' && inline.length > 0) {
    if (inline.length > MAX_INIT_BASE64 || !BASE64.test(inline)) return undefined;
    return `data:${kind}/mp4;base64,${inline}`;
  }
  const own = raw['init_segment_url'];
  return typeof own === 'string' && own.trim() !== '' ? (resolveHttpUrl(own, base) ?? undefined) : undefined;
}

function segmentsOf(raw: unknown, base: string): JsonPlaylistRepresentation['segments'] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > DASH_LIMITS.maxSegmentsPerRepresentation) return undefined;
  const segments: JsonPlaylistRepresentation['segments'] = [];
  for (const item of raw as unknown[]) {
    if (!isRecord(item)) return undefined;
    const reference = item['url'];
    const url = typeof reference === 'string' ? resolveHttpUrl(reference, base) : null;
    const { start, end } = item;
    if (url === null || typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      return undefined;
    }
    segments.push({ url, duration: end - start });
  }
  return segments;
}

/** One stream of the JSON, or undefined when it is not usable (it is skipped, not the whole JSON). */
function readStream(raw: unknown, base: string, kind: 'video' | 'audio'): Stream | undefined {
  if (!isRecord(raw)) return undefined;
  const id = nonEmptyString(raw['id'], 256);
  const codec = splitCodecs(typeof raw['codecs'] === 'string' ? raw['codecs'] : undefined)[0];
  if (id === undefined || codec === undefined || codecKind(codec) !== kind) return undefined;
  const streamBase = baseOf(raw['base_url'], base);
  if (streamBase === null) return undefined;
  const initUrl = initOf(raw, streamBase, kind);
  const segments = segmentsOf(raw['segments'], streamBase);
  if (initUrl === undefined || segments === undefined) return undefined;

  const stream: Stream = {
    id,
    codec,
    bitrate: nonNegativeInt(raw['bitrate']) ?? 0,
    pq: raw['transfer_range'] === 'PQ',
    primary: raw['audio_primary'] === true,
    representation: { jsonPlaylist: true, initUrl, segments },
  };
  const optional = {
    averageBitrate: nonNegativeInt(raw['avg_bitrate']),
    width: kind === 'video' ? nonNegativeInt(raw['width']) : undefined,
    height: kind === 'video' ? nonNegativeInt(raw['height']) : undefined,
    frameRate: kind === 'video' ? positiveNumber(raw['framerate']) : undefined,
    channels: kind === 'audio' ? nonNegativeInt(raw['channels']) : undefined,
    durationSec: positiveNumber(raw['duration']),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) stream[key as keyof typeof optional] = value;
  }
  return stream;
}

function readStreams(raw: unknown, base: string, kind: 'video' | 'audio', limit: number): Stream[] {
  const streams: Stream[] = [];
  const ids = new Set<string>();
  for (const item of Array.isArray(raw) ? (raw as unknown[]) : []) {
    if (streams.length >= limit) break;
    const stream = readStream(item, base, kind);
    if (!stream || ids.has(stream.id)) continue;
    ids.add(stream.id);
    streams.push(stream);
  }
  return streams;
}

/** Lower is preferred within one height: H.264, AV1, then any other codec; HDR last. */
function codecRank(stream: Stream): number {
  if (stream.pq) return 3;
  const prefix = (stream.codec.split('.')[0] ?? '').toLowerCase();
  if (prefix === 'avc1' || prefix === 'avc3') return 0;
  if (prefix === 'av01') return 1;
  return 2;
}

/** One stream per height (`codecRank`, then the higher bitrate), tallest first. */
function oneVideoPerHeight(videos: readonly Stream[]): Stream[] {
  const best = new Map<number, Stream>();
  for (const stream of videos) {
    const height = stream.height ?? -1;
    const current = best.get(height);
    const better =
      !current ||
      codecRank(stream) < codecRank(current) ||
      (codecRank(stream) === codecRank(current) && stream.bitrate > current.bitrate);
    if (better) best.set(height, stream);
  }
  return [...best.values()].sort((a, b) => (b.height ?? -1) - (a.height ?? -1) || b.bitrate - a.bitrate);
}

/** Main audio in AAC first (it plays everywhere), then other main audio, then the rest; higher bitrate first. */
function audioOrder(a: Stream, b: Stream): number {
  const rank = (stream: Stream): number => (stream.primary ? (stream.codec.toLowerCase().startsWith('mp4a') ? 0 : 1) : 2);
  return rank(a) - rank(b) || b.bitrate - a.bitrate;
}

const CHANNEL_NAMES: Readonly<Record<number, string>> = { 1: 'mono', 6: '5.1', 8: '7.1' };

function audioName(stream: Stream): string {
  const channels = stream.channels === undefined ? undefined : CHANNEL_NAMES[stream.channels];
  const kbps = stream.bitrate > 0 ? `${Math.round(stream.bitrate / 1000)} kbps` : undefined;
  return [codecDisplayName(stream.codec), channels, kbps].filter((part) => part !== undefined).join(' ');
}

function toVariant(stream: Stream, index: number): VideoVariant {
  const variant: VideoVariant = {
    id: `video-${index}`,
    protocol: 'dash',
    codecs: [stream.codec],
    videoCodec: stream.codec,
    audioOnly: false,
    audioTrackIds: [],
    dash: { representationId: stream.id },
  };
  if (stream.bitrate > 0) variant.bandwidth = stream.bitrate;
  if (stream.averageBitrate !== undefined) variant.averageBandwidth = stream.averageBitrate;
  if (stream.width !== undefined) variant.width = stream.width;
  if (stream.height !== undefined) variant.height = stream.height;
  if (stream.frameRate !== undefined) variant.frameRate = stream.frameRate;
  return variant;
}

/**
 * Parses a JSON playlist fetched from `url`.
 * @throws StreamGrabError MANIFEST_INVALID when it is not one, or has no usable video.
 */
export function parseJsonPlaylist(text: string, url: string): ParsedMpd {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(BOM, ''));
  } catch (error) {
    throw invalid(`Malformed JSON playlist: ${errorMessage(error)}`);
  }
  if (!isRecord(json) || typeof json['clip_id'] !== 'string' || typeof json['base_url'] !== 'string' || !Array.isArray(json['video'])) {
    throw invalid('Not a DASH playlist in JSON');
  }
  const base = baseOf(json['base_url'], url);
  if (base === null) throw invalid('JSON playlist has an unsupported base URL');

  const videos = oneVideoPerHeight(readStreams(json['video'], base, 'video', DASH_LIMITS.maxRepresentations));
  if (videos.length === 0) throw invalid('JSON playlist contains no playable video');
  const audios = readStreams(json['audio'], base, 'audio', DASH_LIMITS.maxAudioTracks).sort(audioOrder);

  const audioTracks: AudioTrack[] = audios.map((stream, index) => ({
    id: `audio-${index}`,
    name: audioName(stream),
    isDefault: index === 0,
    codec: stream.codec,
    dash: { representationId: stream.id },
  }));
  const variants = videos.map((stream, index) => ({ ...toVariant(stream, index), audioTrackIds: audioTracks.map((track) => track.id) }));
  const durations = videos.map((stream) => stream.durationSec ?? stream.representation.segments.reduce((sum, segment) => sum + segment.duration, 0));

  const parsed: ParsedMpd = {
    url,
    isLive: false,
    scan: { live: false, drmSystems: [], encryption: 'none' },
    variants,
    audioTracks,
    subtitleTracks: [],
    mainRepresentations: new Map(videos.map((stream) => [stream.id, stream.representation])),
    audioRepresentations: new Map(audios.map((stream) => [stream.id, stream.representation])),
    subtitleRepresentations: new Map(),
  };
  const durationSec = Math.max(...durations);
  if (durationSec > 0) parsed.durationSec = durationSec;
  return parsed;
}

/** Ordered segments of one stream: its init segment, then its fragments. */
export function jsonPlaylistSegments(representation: JsonPlaylistRepresentation, track: { id: string; type: TrackType }): MediaSegment[] {
  const builder = new SegmentListBuilder(track);
  builder.setInit({ url: representation.initUrl, container: 'fmp4' }, 0);
  for (const segment of representation.segments) {
    builder.addMedia({ url: segment.url, duration: segment.duration, discontinuity: 0, container: 'fmp4' });
  }
  return builder.segments;
}
