import { isRecord } from '@/shared/utils/guards';

/**
 * The media links a page keeps in its own data beside a `<video>` (1.6.1): what the reader in the
 * page's world finds, and how it reaches the service worker. All of it is data of the page: the
 * service worker checks it (core/detection/page-files.ts) and trusts neither the reader's limits nor
 * the content script's.
 */

/** One file as the page describes it: its links, and what the page says about it. */
export interface PageLinks {
  /** Links to the same file (other servers), in the page's order. */
  urls: string[];
  width?: number;
  height?: number;
  /** Bits per second. */
  bitrate?: number;
  bytes?: number;
  kind?: 'video' | 'audio';
  /** The page's own word for the codec ("h264", "hvc1.1.6.L120"). */
  codec?: string;
}

/** What one object of the page's data holds. */
export interface PageGroup {
  /** Links the object names itself, outside a list of files. */
  own: string[];
  /** Its lists of files: the qualities of a video, its sound. */
  files: PageLinks[];
  /** A DASH manifest, as text. */
  manifest?: string;
}

/** What stands beside one `<video>`, nearest first. */
export interface PageVideo {
  /** The length and the picture size the element shows: they say which of the tab's files it plays. */
  durationSec: number;
  width?: number;
  height?: number;
  groups: PageGroup[];
}

export interface PageFilesReport {
  /** Epoch ms when the page was read. */
  at: number;
  videos: PageVideo[];
}

export const PAGE_FILES_LIMITS = {
  /** `<video>` elements read at once (when the popup opens). */
  videos: 6,
  groups: 24,
  /** Files of one group, and links of one file. */
  files: 60,
  urls: 4,
  urlLength: 4096,
  manifestLength: 200_000,
  /** Characters of one answer of the reader. */
  answerLength: 600_000,
} as const;

const inRange = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && value >= min && value <= max ? Math.round(value) : undefined;

const links = (raw: unknown, max: number): string[] =>
  Array.isArray(raw) ? raw.slice(0, max).filter((url): url is string => typeof url === 'string' && url.length <= PAGE_FILES_LIMITS.urlLength) : [];

/** Numbers of a file outside what a file can have are left out. */
export function parseHints(raw: Record<string, unknown>): Omit<PageLinks, 'urls'> {
  const hints: Omit<PageLinks, 'urls'> = {};
  const width = inRange(raw['width'], 16, 16_384);
  const height = inRange(raw['height'], 16, 16_384);
  const bitrate = inRange(raw['bitrate'], 1000, 1e9);
  const bytes = inRange(raw['bytes'], 1000, 1e12);
  if (width !== undefined) hints.width = width;
  if (height !== undefined) hints.height = height;
  if (bitrate !== undefined) hints.bitrate = bitrate;
  if (bytes !== undefined) hints.bytes = bytes;
  if (raw['kind'] === 'video' || raw['kind'] === 'audio') hints.kind = raw['kind'];
  if (typeof raw['codec'] === 'string' && /^[\w.,\- ]{2,64}$/.test(raw['codec'])) hints.codec = raw['codec'];
  return hints;
}

function parseGroup(raw: unknown): PageGroup | null {
  if (!isRecord(raw)) return null;
  const files = Array.isArray(raw['files']) ? raw['files'].slice(0, PAGE_FILES_LIMITS.files) : [];
  const group: PageGroup = {
    own: links(raw['own'], PAGE_FILES_LIMITS.files),
    files: files
      .filter(isRecord)
      .map((file) => ({ urls: links(file['urls'], PAGE_FILES_LIMITS.urls), ...parseHints(file) }))
      .filter((file) => file.urls.length > 0),
  };
  const { manifest } = raw;
  if (typeof manifest === 'string' && manifest.length <= PAGE_FILES_LIMITS.manifestLength) group.manifest = manifest;
  return group;
}

/** The groups in an answer of the reader; the text comes from the page's world. */
export function parsePageGroups(raw: unknown): PageGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, PAGE_FILES_LIMITS.groups)
    .map(parseGroup)
    .filter((group) => group !== null);
}

/** Validates a content script's report (page-controlled); `now` bounds its time. */
export function parsePageFilesReport(raw: unknown, now: number): PageFilesReport | null {
  if (!isRecord(raw) || !Array.isArray(raw['videos']) || typeof raw['at'] !== 'number' || !Number.isFinite(raw['at'])) return null;
  const videos: PageVideo[] = [];
  let length = 0;
  for (const item of raw['videos'].slice(0, PAGE_FILES_LIMITS.videos)) {
    if (!isRecord(item)) continue;
    const { durationSec } = item;
    if (typeof durationSec !== 'number' || !(durationSec > 0 && durationSec <= 7 * 24 * 3600)) continue;
    const groups = parsePageGroups(item['groups']);
    length += JSON.stringify(groups).length;
    // The reader keeps to it for each video: more is no answer of the reader.
    if (length > PAGE_FILES_LIMITS.answerLength * PAGE_FILES_LIMITS.videos) return null;
    const width = inRange(item['width'], 1, 16_384);
    const height = inRange(item['height'], 1, 16_384);
    if (groups.length > 0) videos.push({ durationSec, ...(width !== undefined && height !== undefined ? { width, height } : {}), groups });
  }
  // Never later than now; an answer from the past is judged by the list it would go into.
  return { at: Math.min(now, raw['at']), videos };
}
