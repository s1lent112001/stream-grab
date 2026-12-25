import { parseNamedLink } from '@/core/network/named-link';
import { parseText } from '@/shared/i18n/text';
import { parseOffsetSec } from '@/core/subtitles/cue-offset';
import {
  DETECTION_EVIDENCE,
  DETECTION_STATUSES,
  DRM_SYSTEMS,
  ENCRYPTION_KINDS,
  HIDDEN_REASONS,
  TITLE_ORIGINS,
  MANIFEST_ROLES,
  MEDIA_PROTOCOLS,
  PROGRESSIVE_CONTAINERS,
  type AudioTrackSummary,
  type SubtitleTrackSummary,
  type DetectedStream,
  type ManifestSummary,
  type MediaSummary,
  type ProgressiveInfo,
  type RequestContext,
  type TrackFile,
  type VariantSummary,
} from '@/core/models/detected-stream';
import { parseStoredPageFiles, type PageFiles } from '@/core/models/page-files';
import type { SessionArea } from '@/shared/storage/storage-area';
import { isOneOf, isRecord } from '@/shared/utils/guards';
import { parseHttpUrl } from '@/shared/utils/url';
import { MAX_VIDEO_FILES } from './video-files';

/**
 * Detections of one tab as persisted in chrome.storage.session: in memory only,
 * survives service-worker restarts, cleared when the browser closes, readable
 * by extension pages (popup) but not by content scripts.
 */
export interface StoredTabDetections {
  version: 1;
  tabId: number;
  /** Incremented on every navigation; results of work started for an older page are discarded. */
  generation: number;
  pageUrl?: string;
  streams: DetectedStream[];
  /** WebVTT files the page loaded on its own (0.7.2), ids `page-N`; also listed in the streams' media summaries. */
  subtitleFiles?: SubtitleTrackSummary[];
  /** Files loaded by script (1.6.0) that belong to no listed video. */
  trackFiles?: TrackFile[];
  /** The page `streams` belong to (1.2.1): its URL without the `#fragment`. */
  listKey?: string;
  /** Epoch ms when that page's list started (1.2.1): a document that started later was not seen loading. */
  listStartedAt?: number;
  /** Epoch ms when the tab's document started (1.6.0): the pages it opened without a new one share its videos. */
  documentStart?: number;
  /**
   * Lists of the pages the tab showed before (1.2.1), oldest first: shown again on Back/Forward.
   * Stored under `detectionPagesKey` (1.4.0), not in the record.
   */
  pages?: StoredPage[];
  /**
   * What the page's own data says about the videos its players show (1.6.1), checked. Stored under
   * `detectionPageFilesKey`, not in the record: the popup does not read it, and it is large.
   */
  pageFiles?: PageFiles[];
  updatedAt: number;
}

/** The list of a page the tab left (1.2.1). */
export interface StoredPage {
  /** The page's URL without the `#fragment`. */
  key: string;
  streams: DetectedStream[];
  subtitleFiles?: SubtitleTrackSummary[];
}

/** Files of no listed video kept per tab, the newest (1.6.0): a feed loads several of each video. */
export const MAX_TRACK_FILES = 60;
/** Shapes of a stream's own media files kept with it. */
export const MAX_MEDIA_SHAPES = 60;

/** Pages remembered per tab; Chrome keeps about as many in its back/forward cache. */
export const MAX_REMEMBERED_PAGES = 8;

export const DETECTION_KEY_PREFIX = 'detections:';

export function detectionStorageKey(tabId: number): string {
  return `${DETECTION_KEY_PREFIX}${tabId}`;
}

/**
 * The remembered pages of a tab (1.4.0) live under their own key: the tab's record is written on
 * every change of its list, while its remembered pages change only when the tab moves to another
 * page. The popup reads and parses only the record.
 */
export const DETECTION_PAGES_KEY_PREFIX = 'detectionPages:';

export function detectionPagesKey(tabId: number): string {
  return `${DETECTION_PAGES_KEY_PREFIX}${tabId}`;
}

/** What the page's own data says about its videos (1.6.1): a key of its own, like the remembered pages. */
export const DETECTION_PAGE_FILES_KEY_PREFIX = 'detectionPageFiles:';

export function detectionPageFilesKey(tabId: number): string {
  return `${DETECTION_PAGE_FILES_KEY_PREFIX}${tabId}`;
}

export interface DetectionStore {
  /** The tab's record with its remembered pages and its page's data. */
  load(tabId: number): Promise<StoredTabDetections | null>;
  /** The records of several tabs in one read, without their remembered pages (1.4.0). */
  loadMany(tabIds: readonly number[]): Promise<StoredTabDetections[]>;
  /** Writes the record; its remembered pages and its page's data (none when absent) only when `pages` or `pageFiles` is true. */
  save(data: StoredTabDetections, options?: { pages?: boolean; pageFiles?: boolean }): Promise<void>;
  remove(tabId: number): Promise<void>;
  /** How much of the storage is used (1.6.1); undefined when it does not tell. */
  usage(): Promise<{ used: number; quota: number } | undefined>;
  /** The tabs that have a record (1.6.1). */
  tabIds(): Promise<number[]>;
  /** Removes the remembered pages and the page's data of every tab (1.6.1). */
  removeAllPages(): Promise<void>;
}

export class SessionDetectionStore implements DetectionStore {
  readonly #area: SessionArea;

  constructor(area: SessionArea) {
    this.#area = area;
  }

  async load(tabId: number): Promise<StoredTabDetections | null> {
    const key = detectionStorageKey(tabId);
    const pagesKey = detectionPagesKey(tabId);
    const filesKey = detectionPageFilesKey(tabId);
    const items = await this.#area.get([key, pagesKey, filesKey]);
    const data = parseStoredTabDetections(items[key]);
    if (data === null) return null;
    const pages = parseStoredPages(isRecord(items[pagesKey]) ? items[pagesKey]['pages'] : undefined);
    if (pages.length > 0) data.pages = pages;
    const pageFiles = parseStoredPageFiles(isRecord(items[filesKey]) ? items[filesKey]['pageFiles'] : undefined);
    if (pageFiles.length > 0) data.pageFiles = pageFiles;
    return data;
  }

  async loadMany(tabIds: readonly number[]): Promise<StoredTabDetections[]> {
    if (tabIds.length === 0) return [];
    const items = await this.#area.get(tabIds.map(detectionStorageKey));
    return Object.values(items)
      .map(parseStoredTabDetections)
      .filter((data) => data !== null);
  }

  save(data: StoredTabDetections, options: { pages?: boolean; pageFiles?: boolean } = {}): Promise<void> {
    const { pages, pageFiles, ...record } = data;
    const items: Record<string, unknown> = { [detectionStorageKey(data.tabId)]: record };
    if (options.pages === true) items[detectionPagesKey(data.tabId)] = { version: 1, pages: pages ?? [] };
    if (options.pageFiles === true) items[detectionPageFilesKey(data.tabId)] = { version: 1, pageFiles: pageFiles ?? [] };
    return this.#area.set(items);
  }

  remove(tabId: number): Promise<void> {
    return this.#area.remove([detectionStorageKey(tabId), detectionPagesKey(tabId), detectionPageFilesKey(tabId)]);
  }

  async usage(): Promise<{ used: number; quota: number } | undefined> {
    const quota = this.#area.QUOTA_BYTES;
    if (quota === undefined || !this.#area.getBytesInUse) return undefined;
    return { used: await this.#area.getBytesInUse(null), quota };
  }

  async tabIds(): Promise<number[]> {
    return (await this.#keys(DETECTION_KEY_PREFIX)).map((key) => Number(key.slice(DETECTION_KEY_PREFIX.length))).filter((tabId) => Number.isInteger(tabId));
  }

  async removeAllPages(): Promise<void> {
    const keys = [...(await this.#keys(DETECTION_PAGES_KEY_PREFIX)), ...(await this.#keys(DETECTION_PAGE_FILES_KEY_PREFIX))];
    if (keys.length > 0) await this.#area.remove(keys);
  }

  /** Chrome 116 has no call that lists the keys alone. */
  async #keys(prefix: string): Promise<string[]> {
    return Object.keys(await this.#area.get(null)).filter((key) => key.startsWith(prefix));
  }
}

// ------------------------------------------------------------- validation

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function parseRequestContext(raw: unknown): RequestContext {
  const context: RequestContext = {};
  if (!isRecord(raw)) return context;
  const referer = optionalString(raw['referer']);
  const origin = optionalString(raw['origin']);
  if (referer !== undefined) context.referer = referer;
  if (origin !== undefined) context.origin = origin;
  return context;
}

function parseManifestSummary(raw: unknown): ManifestSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const role = raw['role'];
  const encryption = raw['encryption'];
  const drmSystems = raw['drmSystems'];
  if (!isOneOf(role, MANIFEST_ROLES) || !isOneOf(encryption, ENCRYPTION_KINDS) || !Array.isArray(drmSystems)) {
    return undefined;
  }
  return {
    role,
    encryption,
    live: raw['live'] === true,
    drmSystems: drmSystems.filter((system) => isOneOf(system, DRM_SYSTEMS)),
  };
}

const MAX_SUMMARY_ITEMS = 20;

function stringList(raw: unknown, max = MAX_SUMMARY_ITEMS): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(0, max) : [];
}

function parseVariantSummary(raw: unknown): VariantSummary | null {
  if (!isRecord(raw)) return null;
  const id = optionalString(raw['id']);
  if (id === undefined) return null;
  const summary: VariantSummary = {
    id,
    audioOnly: raw['audioOnly'] === true,
    audioTrackIds: stringList(raw['audioTrackIds']),
  };
  const subtitleTrackIds = stringList(raw['subtitleTrackIds']);
  if (subtitleTrackIds.length > 0) summary.subtitleTrackIds = subtitleTrackIds;
  for (const key of ['width', 'height', 'bandwidth', 'frameRate'] as const) {
    const value = finiteNumber(raw[key]);
    if (value !== undefined && value > 0) summary[key] = value;
  }
  const videoCodec = optionalString(raw['videoCodec']);
  const audioCodec = optionalString(raw['audioCodec']);
  if (raw['silent'] === true) summary.silent = true;
  if (videoCodec !== undefined) summary.videoCodec = videoCodec;
  if (audioCodec !== undefined) summary.audioCodec = audioCodec;
  return summary;
}

function parseAudioTrackSummary(raw: unknown): AudioTrackSummary | null {
  if (!isRecord(raw)) return null;
  const id = optionalString(raw['id']);
  const name = optionalString(raw['name']);
  if (id === undefined || name === undefined) return null;
  const summary: AudioTrackSummary = { id, name, isDefault: raw['isDefault'] === true };
  const language = optionalString(raw['language']);
  if (language !== undefined) summary.language = language;
  const codec = optionalString(raw['codec']);
  if (codec !== undefined) summary.codec = codec;
  return summary;
}

export function parseSubtitleTrackSummary(raw: unknown): SubtitleTrackSummary | null {
  if (!isRecord(raw)) return null;
  const id = optionalString(raw['id']);
  const name = optionalString(raw['name']);
  if (id === undefined || id.length > 64 || name === undefined || name.length > 200) return null;
  const summary: SubtitleTrackSummary = { id, name, isDefault: raw['isDefault'] === true };
  const language = optionalString(raw['language']);
  if (language !== undefined && language.length <= 35) summary.language = language;
  if (raw['forced'] === true) summary.forced = true;
  if (raw['url'] !== undefined) {
    const url = typeof raw['url'] === 'string' ? parseHttpUrl(raw['url']) : null;
    if (url === null) return null;
    summary.url = url.href;
    const offsetSec = parseOffsetSec(raw['offsetSec']);
    if (offsetSec !== undefined) summary.offsetSec = offsetSec;
  }
  return summary;
}

export function parseProgressiveInfo(raw: unknown): ProgressiveInfo | undefined {
  if (!isRecord(raw) || !isOneOf(raw['container'], PROGRESSIVE_CONTAINERS)) return undefined;
  const info: ProgressiveInfo = { container: raw['container'] };
  const mimeType = optionalString(raw['mimeType']);
  if (mimeType !== undefined && mimeType.length <= 255) info.mimeType = mimeType;
  const bytes = finiteNumber(raw['bytes']);
  if (bytes !== undefined && bytes > 0 && Number.isInteger(bytes)) info.bytes = bytes;
  if (typeof raw['acceptsRanges'] === 'boolean') info.acceptsRanges = raw['acceptsRanges'];
  if (raw['needsContext'] === true) info.needsContext = true;
  if (raw['redirects'] === true) info.redirects = true;
  const fileName = optionalString(raw['fileName']);
  if (fileName !== undefined && fileName.length <= 255) info.fileName = fileName;
  const durationSec = finiteNumber(raw['durationSec']);
  if (durationSec !== undefined && durationSec > 0) info.durationSec = durationSec;
  for (const key of ['width', 'height'] as const) {
    const value = finiteNumber(raw[key]);
    if (value !== undefined && value > 0 && Number.isInteger(value)) info[key] = value;
  }
  if (isRecord(raw['tracks'])) {
    const { video, audio } = raw['tracks'];
    info.tracks = {
      ...(typeof video === 'string' && video.length <= 32 ? { video } : {}),
      ...(typeof audio === 'string' && audio.length <= 32 ? { audio } : {}),
    };
  }
  const print = optionalString(raw['print']);
  if (print !== undefined && print.length <= 64) info.print = print;
  return info;
}

function parseTrackFile(raw: unknown): TrackFile | null {
  if (!isRecord(raw)) return null;
  const key = optionalString(raw['key']);
  const url = typeof raw['url'] === 'string' ? parseHttpUrl(raw['url']) : null;
  const info = parseProgressiveInfo(raw['info']);
  const frameId = finiteNumber(raw['frameId']);
  const firstSeen = finiteNumber(raw['firstSeen']);
  const lastSeen = finiteNumber(raw['lastSeen']);
  if (key === undefined || url === null || !info?.tracks || frameId === undefined || firstSeen === undefined || lastSeen === undefined) return null;
  const requestedAt = finiteNumber(raw['requestedAt']) ?? firstSeen;
  const file: TrackFile = { key, frameId, url: url.href, info, requestContext: parseRequestContext(raw['requestContext']), requestedAt, firstSeen, lastSeen };
  const otherKeys = stringList(raw['otherKeys']);
  if (otherKeys.length > 0) file.otherKeys = otherKeys;
  const named = parseNamedLink(raw['named']);
  if (named) file.named = named;
  const group = optionalString(raw['group']);
  if (group !== undefined && group.length <= 64) file.group = group;
  return file;
}

function parseMediaSummary(raw: unknown): MediaSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const list = <T>(value: unknown, parse: (item: unknown) => T | null): T[] =>
    Array.isArray(value)
      ? value
          .slice(0, MAX_SUMMARY_ITEMS)
          .map(parse)
          .filter((item): item is T => item !== null)
      : [];
  const media: MediaSummary = {
    variants: list(raw['variants'], parseVariantSummary),
    audioTracks: list(raw['audioTracks'], parseAudioTrackSummary),
  };
  const subtitleTracks = list(raw['subtitleTracks'], parseSubtitleTrackSummary);
  if (subtitleTracks.length > 0) media.subtitleTracks = subtitleTracks;
  const durationSec = finiteNumber(raw['durationSec']);
  if (durationSec !== undefined && durationSec >= 0) media.durationSec = durationSec;
  return media;
}

export function parseDetectedStream(raw: unknown): DetectedStream | null {
  if (!isRecord(raw)) return null;
  const { id, tabId, frameId, protocol, url, dedupeKey, status } = raw;
  const firstSeen = finiteNumber(raw['firstSeen']);
  const lastSeen = finiteNumber(raw['lastSeen']);
  if (
    typeof id !== 'string' ||
    typeof tabId !== 'number' ||
    typeof frameId !== 'number' ||
    !isOneOf(protocol, MEDIA_PROTOCOLS) ||
    typeof url !== 'string' ||
    typeof dedupeKey !== 'string' ||
    !isOneOf(status, DETECTION_STATUSES) ||
    firstSeen === undefined ||
    lastSeen === undefined
  ) {
    return null;
  }
  const evidence = Array.isArray(raw['evidence'])
    ? raw['evidence'].filter((item) => isOneOf(item, DETECTION_EVIDENCE))
    : [];
  const stream: DetectedStream = {
    id,
    tabId,
    frameId,
    protocol,
    url,
    dedupeKey,
    evidence,
    status,
    requestContext: parseRequestContext(raw['requestContext']),
    firstSeen,
    lastSeen,
  };
  const statusMessage = parseText(raw['statusMessage']);
  if (statusMessage !== undefined) stream.statusMessage = statusMessage;
  const optional = {
    pageUrl: optionalString(raw['pageUrl']),
    pageTitle: optionalString(raw['pageTitle']),
    title: optionalString(raw['title']),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) stream[key as keyof typeof optional] = value;
  }
  if (stream.title !== undefined && isOneOf(raw['titleFrom'], TITLE_ORIGINS)) stream.titleFrom = raw['titleFrom'];
  const durationHint = finiteNumber(raw['durationHint']);
  if (durationHint !== undefined && durationHint > 0) stream.durationHint = durationHint;
  const inspectedAt = finiteNumber(raw['inspectedAt']);
  if (inspectedAt !== undefined) stream.inspectedAt = inspectedAt;
  if (raw['soundPending'] === true) stream.soundPending = true;
  if (isOneOf(raw['hidden'], HIDDEN_REASONS)) stream.hidden = raw['hidden'];
  const manifest = parseManifestSummary(raw['manifest']);
  if (manifest) stream.manifest = manifest;
  const media = parseMediaSummary(raw['media']);
  if (media) stream.media = media;
  if (Array.isArray(raw['childKeys'])) {
    stream.childKeys = raw['childKeys'].filter((key): key is string => typeof key === 'string');
  }
  const mediaShapes = stringList(raw['mediaShapes'], MAX_MEDIA_SHAPES);
  if (mediaShapes.length > 0) stream.mediaShapes = mediaShapes;
  if (protocol === 'progressive') {
    // A progressive file is always listed with at least its container.
    const progressive = parseProgressiveInfo(raw['progressive']);
    if (!progressive) return null;
    stream.progressive = progressive;
    if (Array.isArray(raw['files'])) {
      const files = raw['files'].slice(0, MAX_VIDEO_FILES).map(parseTrackFile).filter((file) => file !== null);
      if (files.length > 0) stream.files = files;
    }
    if (Array.isArray(raw['domSubtitles'])) {
      const subtitles = raw['domSubtitles']
        .slice(0, MAX_SUMMARY_ITEMS)
        .map(parseSubtitleTrackSummary)
        .filter((track): track is SubtitleTrackSummary => track !== null);
      if (subtitles.length > 0) stream.domSubtitles = subtitles;
    }
  }
  return stream;
}

/** Validates data read back from storage; returns null for anything unusable. */
export function parseStoredTabDetections(raw: unknown): StoredTabDetections | null {
  if (!isRecord(raw) || raw['version'] !== 1) return null;
  const tabId = finiteNumber(raw['tabId']);
  const generation = finiteNumber(raw['generation']);
  if (tabId === undefined || generation === undefined || !Array.isArray(raw['streams'])) return null;
  const streams = raw['streams'].map(parseDetectedStream).filter((stream) => stream !== null);
  const data: StoredTabDetections = {
    version: 1,
    tabId,
    generation,
    streams,
    updatedAt: finiteNumber(raw['updatedAt']) ?? 0,
  };
  const pageUrl = optionalString(raw['pageUrl']);
  if (pageUrl !== undefined) data.pageUrl = pageUrl;
  const subtitleFiles = parseSubtitleFiles(raw['subtitleFiles']);
  if (subtitleFiles.length > 0) data.subtitleFiles = subtitleFiles;
  if (Array.isArray(raw['trackFiles'])) {
    const trackFiles = raw['trackFiles'].slice(-MAX_TRACK_FILES).map(parseTrackFile).filter((file) => file !== null);
    if (trackFiles.length > 0) data.trackFiles = trackFiles;
  }
  const listKey = optionalString(raw['listKey']);
  if (listKey !== undefined) data.listKey = listKey;
  const listStartedAt = finiteNumber(raw['listStartedAt']);
  if (listStartedAt !== undefined) data.listStartedAt = listStartedAt;
  const documentStart = finiteNumber(raw['documentStart']);
  if (documentStart !== undefined) data.documentStart = documentStart;
  return data;
}

/** Remembered pages as stored under `detectionPagesKey`, oldest first. */
function parseStoredPages(raw: unknown): StoredPage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(-MAX_REMEMBERED_PAGES)
    .map(parseStoredPage)
    .filter((page) => page !== null);
}

function parseSubtitleFiles(raw: unknown): SubtitleTrackSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_SUMMARY_ITEMS)
    .map(parseSubtitleTrackSummary)
    .filter((track): track is SubtitleTrackSummary => track !== null && track.url !== undefined);
}

function parseStoredPage(raw: unknown): StoredPage | null {
  if (!isRecord(raw) || !Array.isArray(raw['streams'])) return null;
  const key = optionalString(raw['key']);
  if (key === undefined) return null;
  const page: StoredPage = { key, streams: raw['streams'].map(parseDetectedStream).filter((stream) => stream !== null) };
  const subtitleFiles = parseSubtitleFiles(raw['subtitleFiles']);
  if (subtitleFiles.length > 0) page.subtitleFiles = subtitleFiles;
  return page;
}
