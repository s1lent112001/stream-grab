import type { ProgressiveContainer, StreamingProtocol } from '@/core/models/detected-stream';
import { isJsonPlaylistUrl, parseHttpUrl, pathExtension, withAllCodecs, withoutByteRange } from '@/shared/utils/url';

/**
 * Classifies an observed network response as a streaming manifest, a candidate
 * worth sniffing, a progressive media file, or something to ignore. Pure: no I/O.
 *
 * Signals, strongest first:
 *  1. Content-Type (HLS / DASH MIME types) — works for extensionless URLs.
 *  2. Content-Type that rules a manifest out (segments, images, HTML, JSON…).
 *  3. The path extension (.m3u8 / .m3u / .mpd) when the Content-Type is generic or missing.
 *  4. Format hints elsewhere in the URL (Azure `format=m3u8-aapl`, proxied `?url=…/x.m3u8`).
 *  5. Manifest keywords (manifest, playlist, master…) with a generic Content-Type → sniff the body.
 * A `playlist.json` / `master.json` loaded by script (1.4.2) is sniffed whatever its type: it may be a DASH manifest as JSON.
 * Segment and asset extensions (.ts, .m4s, .mp4, .vtt, .key, …) are never manifests.
 *
 * Progressive files (since 0.3.0): an MP4/WebM response (Content-Type, or a
 * generic one with a .mp4/.m4v/.webm path) to a media element's request
 * (`media`). Whether a media-element response is a whole file or a segment
 * (native HLS playback) is decided by inspecting its first bytes.
 *
 * Files loaded by script (since 1.6.0, evidence `script`): players also fetch
 * MP4/WebM by XHR/fetch and feed it to Media Source Extensions. Most of those
 * are segments of a stream, some are whole files, or the picture or sound of a
 * video in a file of its own. The bytes decide too, but only after the cheap
 * signs of a segment (`scriptFile`), and nothing is listed before that.
 */

export interface ResponseObservation {
  url: string;
  method: string;
  /** chrome.webRequest resource type. */
  resourceType: string;
  statusCode: number;
  contentType?: string | undefined;
  contentLength?: number | undefined;
}

export type ManifestEvidence = 'content-type' | 'extension' | 'url-hint';

export type IgnoreReason =
  | 'method'
  | 'resource-type'
  | 'status'
  | 'not-http'
  | 'too-large'
  | 'segment'
  | 'content-type'
  | 'no-signal';

export type ManifestVerdict =
  | { kind: 'manifest'; protocol: StreamingProtocol; evidence: ManifestEvidence }
  /** `url`: the link to the whole file, when the observed one asks for a part of it (1.6.0). */
  | { kind: 'progressive'; container: ProgressiveContainer; evidence: ProgressiveEvidence; mimeType?: string; url?: string }
  /** Sniff the body; `url`: the URL to sniff and list instead of the observed one (a JSON playlist without `omit`, 1.4.2). */
  | { kind: 'probe'; url?: string }
  /** A whole WebVTT file a player loads on its own, next to the video (0.7.2). */
  | { kind: 'subtitle' }
  | { kind: 'ignore'; reason: IgnoreReason };

export type ProgressiveEvidence = 'content-type' | 'extension' | 'script';

/** Resource type of a media element's requests: how progressive files are played. */
export const PROGRESSIVE_RESOURCE_TYPE = 'media';

/** Resource types a page uses to load manifests: XHR/fetch (MSE players), media (native playback), other. */
export const OBSERVED_RESOURCE_TYPES = ['xmlhttprequest', 'media', 'other'] as const;
/** Only script-driven loads are sniffed; native media requests carry reliable types. */
const PROBE_RESOURCE_TYPES = new Set(['xmlhttprequest', 'other']);

/** Manifests are text; anything bigger than this is media. */
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

export type MimeClass = StreamingProtocol | 'generic' | 'other';

const HLS_MIME = /^(?:application|audio|video)\/(?:x-|vnd\.apple\.)?mpegurl$/;
const DASH_MIME = new Set(['application/dash+xml', 'video/vnd.mpeg.dash.mpd']);
/** Types servers use when they do not know better; the body may still be a manifest. */
const GENERIC_MIME = new Set([
  '',
  'text/plain',
  'application/octet-stream',
  'binary/octet-stream',
  'application/binary',
  'application/x-binary',
  'application/unknown',
  'application/x-unknown',
  'application/download',
  'application/force-download',
  'application/xml',
  'text/xml',
]);

export function mimeEssence(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

export function classifyMimeType(contentType: string | undefined): MimeClass {
  const essence = mimeEssence(contentType);
  if (HLS_MIME.test(essence)) return 'hls';
  if (DASH_MIME.has(essence)) return 'dash';
  if (GENERIC_MIME.has(essence)) return 'generic';
  return 'other';
}

const MANIFEST_EXTENSIONS: Record<string, StreamingProtocol> = { m3u8: 'hls', m3u: 'hls', mpd: 'dash' };

/** Media segments, subtitles, keys and page assets: never manifests. */
const NON_MANIFEST_EXTENSIONS = new Set([
  // media segments and progressive files
  'ts', 'm2ts', 'mts', 'm4s', 'm4f', 'mp4', 'm4v', 'm4a', 'mp3', 'aac', 'ac3', 'ec3', 'eac3', 'flac', 'opus', 'ogg',
  'webm', 'mkv', 'mov', 'cmfv', 'cmfa', 'cmft', 'fmp4', 'init', 'bin',
  // subtitles, keys
  'vtt', 'webvtt', 'srt', 'ttml', 'dfxp', 'key',
  // page assets
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'svg', 'ico', 'js', 'mjs', 'css', 'json', 'html', 'htm', 'wasm',
  'woff', 'woff2', 'ttf', 'otf', 'map',
]); // prettier-ignore

const MANIFEST_KEYWORDS = new Set(['m3u8', 'm3u', 'mpd', 'manifest', 'playlist', 'playlists', 'master', 'hls', 'dash', 'cmaf']);

function decodedTail(url: URL): string {
  const tail = `${url.pathname}${url.search}`;
  try {
    return decodeURIComponent(tail).toLowerCase();
  } catch {
    return tail.toLowerCase();
  }
}

/** Protocol named by the URL itself, if any. */
export function protocolFromUrl(url: URL): { protocol: StreamingProtocol; evidence: 'extension' | 'url-hint' } | null {
  const fromExtension = MANIFEST_EXTENSIONS[pathExtension(url)];
  if (fromExtension) return { protocol: fromExtension, evidence: 'extension' };
  const tail = decodedTail(url);
  if (/\.m3u8(?![a-z0-9])/.test(tail) || /[?&(,;]format=(?:m3u8|hls)/.test(tail)) {
    return { protocol: 'hls', evidence: 'url-hint' };
  }
  if (/\.mpd(?![a-z0-9])/.test(tail) || /[?&(,;]format=(?:mpd|dash)/.test(tail)) {
    return { protocol: 'dash', evidence: 'url-hint' };
  }
  return null;
}

export function isNonManifestUrl(url: URL): boolean {
  return NON_MANIFEST_EXTENSIONS.has(pathExtension(url));
}

const VTT_MIME = new Set(['text/vtt', 'text/webvtt']);
/** `sub.vtt`, also with a version or cache suffix after it (`captions.zh.vtt.r20240612`). */
const VTT_FILE_NAME = /\.(?:web)?vtt(?:\.([a-z0-9_-]{1,32}))?$/i;

/** A WebVTT file by its name (the last path segment); not when the suffix is a manifest or media extension (`x.vtt.m3u8`). */
export function isSubtitleFileUrl(url: URL): boolean {
  const match = VTT_FILE_NAME.exec(url.pathname);
  if (!match) return false;
  const suffix = match[1]?.toLowerCase();
  return suffix === undefined || (!(suffix in MANIFEST_EXTENSIONS) && !NON_MANIFEST_EXTENSIONS.has(suffix));
}

export function hasManifestKeyword(url: URL): boolean {
  return decodedTail(url)
    .split(/[^a-z0-9]+/)
    .some((token) => MANIFEST_KEYWORDS.has(token));
}

const PROGRESSIVE_MIME: Readonly<Record<string, ProgressiveContainer>> = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'mp4',
  'video/webm': 'webm',
};
const PROGRESSIVE_EXTENSIONS: Readonly<Record<string, ProgressiveContainer>> = { mp4: 'mp4', m4v: 'mp4', webm: 'webm' };

/**
 * The progressive container a Content-Type (or a `<source type>`) names, or,
 * when it is generic or missing, the URL's extension. Null for anything else
 * (manifests, other media types, pages).
 */
export function progressiveContainer(
  url: URL,
  contentType: string | undefined,
): { container: ProgressiveContainer; evidence: ProgressiveEvidence } | null {
  const essence = mimeEssence(contentType);
  const byType = PROGRESSIVE_MIME[essence];
  if (byType) return { container: byType, evidence: 'content-type' };
  if (!GENERIC_MIME.has(essence)) return null;
  const byExtension = PROGRESSIVE_EXTENSIONS[pathExtension(url)];
  return byExtension ? { container: byExtension, evidence: 'extension' } : null;
}

/** Sound files a player loads next to a picture file (1.6.0); a sound file alone is never listed. */
const SCRIPT_AUDIO_MIME: Readonly<Record<string, ProgressiveContainer>> = { 'audio/mp4': 'mp4', 'audio/x-m4a': 'mp4', 'audio/webm': 'webm' };
/** Extensions that name a segment, a subtitle or a key, whatever type the server declares. */
const SEGMENT_EXTENSIONS = new Set(['ts', 'm2ts', 'mts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'cmft', 'fmp4', 'init', 'vtt', 'webvtt', 'srt', 'ttml', 'dfxp', 'key']);

/**
 * The container of an MP4/WebM file loaded by script (1.6.0), or null for anything else and for what
 * its URL already shows to be a segment: its extension, or a `range=a-b` query (each segment of a
 * JSON playlist is asked for that way).
 */
export function scriptFile(url: URL, contentType: string | undefined): ProgressiveContainer | null {
  const extension = pathExtension(url);
  if (SEGMENT_EXTENSIONS.has(extension) || /^\d+-\d*$/.test(url.searchParams.get('range') ?? '')) return null;
  const essence = mimeEssence(contentType);
  if (extension === 'm4a' && GENERIC_MIME.has(essence)) return 'mp4';
  return progressiveContainer(url, contentType)?.container ?? SCRIPT_AUDIO_MIME[essence] ?? null;
}

function acceptableStatus(status: number): boolean {
  return (status >= 200 && status < 300 && status !== 204 && status !== 205) || status === 304;
}

export function classifyResponse(observation: ResponseObservation): ManifestVerdict {
  if (observation.method.toUpperCase() !== 'GET') return { kind: 'ignore', reason: 'method' };
  if (!(OBSERVED_RESOURCE_TYPES as readonly string[]).includes(observation.resourceType)) {
    return { kind: 'ignore', reason: 'resource-type' };
  }
  if (!acceptableStatus(observation.statusCode)) return { kind: 'ignore', reason: 'status' };
  const url = parseHttpUrl(observation.url);
  if (!url) return { kind: 'ignore', reason: 'not-http' };
  // Before the size cap: media files are big. A 304 carries no Content-Type; its URL decides.
  if (observation.resourceType === PROGRESSIVE_RESOURCE_TYPE) {
    const contentType = observation.statusCode === 304 ? undefined : observation.contentType;
    const file = progressiveContainer(url, contentType);
    if (file) {
      const mimeType = mimeEssence(contentType);
      return { kind: 'progressive', ...file, ...(mimeType !== '' ? { mimeType } : {}) };
    }
  } else {
    const contentType = observation.statusCode === 304 ? undefined : observation.contentType;
    const container = scriptFile(url, contentType);
    if (container) {
      const mimeType = mimeEssence(contentType);
      const whole = withoutByteRange(observation.url);
      return {
        kind: 'progressive',
        container,
        evidence: 'script',
        ...(mimeType !== '' ? { mimeType } : {}),
        ...(whole !== observation.url ? { url: whole } : {}),
      };
    }
  }
  if (observation.contentLength !== undefined && observation.contentLength > MAX_MANIFEST_BYTES) {
    return { kind: 'ignore', reason: 'too-large' };
  }
  // 1.4.2: some players load a DASH manifest as JSON, which the type and extension rules below drop.
  if (PROBE_RESOURCE_TYPES.has(observation.resourceType) && isJsonPlaylistUrl(url)) {
    return { kind: 'probe', url: withAllCodecs(observation.url) };
  }

  // A 304 carries no Content-Type; judge it by URL only.
  const mime = observation.statusCode === 304 ? 'generic' : classifyMimeType(observation.contentType);
  if (mime === 'hls' || mime === 'dash') return { kind: 'manifest', protocol: mime, evidence: 'content-type' };
  if (observation.statusCode !== 304 && VTT_MIME.has(mimeEssence(observation.contentType))) return { kind: 'subtitle' };
  if (mime === 'other') return { kind: 'ignore', reason: 'content-type' };

  if (isSubtitleFileUrl(url)) return { kind: 'subtitle' };
  if (isNonManifestUrl(url)) return { kind: 'ignore', reason: 'segment' };
  const fromUrl = protocolFromUrl(url);
  if (fromUrl) return { kind: 'manifest', protocol: fromUrl.protocol, evidence: fromUrl.evidence };
  if (PROBE_RESOURCE_TYPES.has(observation.resourceType) && hasManifestKeyword(url)) return { kind: 'probe' };
  return { kind: 'ignore', reason: 'no-signal' };
}
