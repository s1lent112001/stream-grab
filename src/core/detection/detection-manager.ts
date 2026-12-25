import { englishOf } from '@/shared/i18n/i18n';
import { errorText } from '@/shared/i18n/text';
import {
  isEmptyRequestContext,
  isPageSubtitleId,
  PAGE_SUBTITLE_PREFIX,
  PROGRESSIVE_VARIANT_ID,
  requestContextKey,
  type DetectedStream,
  type DetectionEvidence,
  type MediaProtocol,
  type MediaSummary,
  type ProgressiveInfo,
  type RequestContext,
  type SubtitleTrackSummary,
  type TitleOrigin,
  type TrackFile,
} from '@/core/models/detected-stream';
import { languageKey } from '@/core/media/languages';
import { describeDrm } from '@/core/protocols/drm';
import { createLimiter, type Limiter } from '@/shared/utils/concurrency';
import { errorMessage } from '@/shared/utils/errors';
import type { Logger } from '@/shared/utils/logger';
import { dedupeKey, fileNameOf, hostnameOf, parseHttpUrl, urlShape, withoutByteRange } from '@/shared/utils/url';
import { involvesBlockedSite, isBlockedUrl } from './blocked-sites';
import { removable } from './eviction';
import { FEED_NEWEST } from './feed';
import { junkMarks } from './junk-filter';
import type { PageFile, PageFiles } from '@/core/models/page-files';
import type { NamedLink } from '@/core/network/named-link';
import { answerOf, checkPageFiles, filesToRead, isLoadedAs, isOfVideo, pageFilesOf, tagGroups, withPageFiles, type LoadedFile } from './page-files';
import { MAX_REMEMBERED_PAGES, MAX_TRACK_FILES, type DetectionStore, type StoredPage, type StoredTabDetections } from './detection-store';
import type { ManifestInfo } from './manifest-inspector';
import { lengthApart, mayPlay } from './player-match';
import { isPartOf, mediaShapesOf, onlyLoadedByScript, ScriptFileChecks, withGoneStreams, withOtherKey, type StreamParts } from './script-files';
import type { InspectionKind, InspectionOutcome } from './stream-inspector';
import { isSiteTitle } from './stream-title';
import { bestFirst, fileOfVariant, groupVideoFiles, isFile, streamIdFor, hasPicture, hasSound, isLikelyHalfOf, isLinkOf, isLinkOfRow, isSoundOnly, isVideoOf, lacksSound, mediaOfFiles, samePrint, videoIdsOf, type FileRef, type VideoGroup } from './video-files';
import type { SubtitleFileInspection } from './subtitle-inspector';
import { cueOffsetSec } from '@/core/subtitles/cue-offset';
import { pageKey, type PageChange, type PlayerStart } from '@/shared/types/page-change';
import type { PageFilesReport } from '@/shared/types/page-files';
import type { PageCue, PageTextTrack } from '@/shared/types/text-tracks';

/** A possible manifest or progressive file observed in a tab (network request or DOM element). */
export interface DetectionCandidate {
  tabId: number;
  frameId: number;
  url: string;
  /** Known protocol and the evidence for it; absent when the body must be sniffed before listing. */
  match?: { protocol: MediaProtocol; evidence: DetectionEvidence };
  /** Progressive files: what the request revealed (container from Content-Type or extension). Required with that protocol. */
  progressive?: ProgressiveInfo;
  requestContext: RequestContext;
  timestamp: number;
  /** When the page sent the request (`timestamp`: when its response started). */
  requestedAt?: number;
  /** Title known exactly for this URL (its own <video> element); wins over frame-level titles. */
  title?: string;
  /** Progressive files (0.7.0): WebVTT `<track>` elements of the referencing <video>. */
  subtitles?: SubtitleTrackSummary[];
}

/** A WebVTT file a page loaded on its own (0.7.2), offered with every video of the tab once checked. */
export interface SubtitleFileCandidate {
  tabId: number;
  /** Frame whose request loaded the file: its player is asked how it times the cues. */
  frameId: number;
  url: string;
  requestContext: RequestContext;
  timestamp: number;
}

/** A request by script that has no answer (1.6.1): still waiting for it, or cut off by the page. */
export interface UnansweredRequest {
  frameId: number;
  url: string;
  requestContext: RequestContext;
  /** When the page sent it. */
  at: number;
}

export interface PageInfo {
  pageUrl?: string;
  pageTitle?: string;
  title?: string;
  durationHint?: number;
}

export interface DetectionLimits {
  maxStreamsPerTab: number;
  /** Content probes (extensionless URLs with generic Content-Type) per page load. */
  maxProbesPerPage: number;
  /** A failed inspection is retried when the page requests the manifest again, at most this often. */
  retryFailedAfterMs: number;
  /** Page subtitle files offered per page (0.7.2). */
  maxSubtitleFilesPerTab: number;
  /** WebVTT files fetched per page to check them (segments of a rendition are rejected but still cost a request). */
  maxSubtitleChecksPerPage: number;
  /** How long a download waits for the check of a video's sound (1.6.2). */
  soundWaitMs: number;
}

export const DEFAULT_DETECTION_LIMITS: Readonly<DetectionLimits> = {
  maxStreamsPerTab: 50,
  maxProbesPerPage: 40,
  retryFailedAfterMs: 5_000,
  maxSubtitleFilesPerTab: 8,
  maxSubtitleChecksPerPage: 30,
  soundWaitMs: 10_000,
};

export interface DetectionManagerOptions {
  store: DetectionStore;
  /** `named` (1.6.1): only the page's data names the link; it is asked for by the rules of `NamedLink`. */
  inspect: (url: string, context: RequestContext, kind: InspectionKind, named?: NamedLink) => Promise<InspectionOutcome>;
  resolvePageInfo: (tabId: number, frameId: number) => Promise<PageInfo>;
  /** Fetches and checks a page subtitle file (0.7.2); without it such files are ignored. */
  inspectSubtitle?: (url: string, context: RequestContext) => Promise<SubtitleFileInspection>;
  /** The first cues of a frame's <video> text tracks (0.7.2): how its player times a page subtitle file. */
  readTextTracks?: (tabId: number, frameId: number) => Promise<PageTextTrack[]>;
  /**
   * The tab's current URL (0.8.0), asked before anything new is fetched: the URL kept from the last
   * navigation may be missing (worker restarted, extension updated) or stale (prerender, back/forward cache).
   */
  getTabUrl?: (tabId: number) => Promise<string | undefined>;
  /** The tab's requests by script without an answer (1.6.1): one may be the sound of a picture file. */
  unansweredRequests?: (tabId: number) => UnansweredRequest[];
  /**
   * Which videos of a tab may not leave its list to make room (1.6.1): the one being watched, those
   * with an unfinished download. Asked only when the list is full or session storage is.
   */
  keptStreams?: (tabId: number) => Promise<(stream: DetectedStream) => boolean>;
  /** The user removed a video: the ids it had in the list. Another video may get one of them (1.6.2: `dedupeKey` leaves out tokens). */
  onRemoved?: (streamIds: string[]) => void;
  /** When to ask the player for its cues after a page subtitle file was found (it adds them after loading it). */
  cueCheckDelaysMs?: readonly number[];
  /** Called after a tab's detections were persisted (badge updates); `listStartedAt`: when its page's list started. */
  onTabChanged?: (tabId: number, streams: readonly DetectedStream[], listStartedAt?: number) => void;
  now?: () => number;
  inspectionConcurrency?: number;
  flushDelayMs?: number;
  /**
   * Delay of a write when only the page's URL changed (1.4.0): sites replace it with the playback
   * position every second or two. Well under the 30 s Chrome keeps an idle service worker alive.
   */
  urlFlushDelayMs?: number;
  limits?: Partial<DetectionLimits>;
  logger?: Logger;
}

/** How often a download that waits for a video's sound looks at its row (1.6.2). */
const SOUND_LOOK_MS = 100;

/** Videos of the pages before that one start of a player can bring into the list: the closest in length. */
const MAX_BROUGHT_STREAMS = 3;

/** Files looked at for one video of the popup's list, and for the one being watched (1.6.1): it gets all its qualities. */
const MAX_READS = 4;
const MAX_WATCHED_READS = 14;
/** Files looked at for the videos of one page besides the watched ones. */
const MAX_PAGE_READS = 120;
/** Videos of a tab whose links are read again for one download. */
const MAX_RENEWED = 3;

/** Streams kept in a remembered page's list (the newest). */
const MAX_REMEMBERED_STREAMS = 30;

/**
 * Session storage (1.6.1): Chrome gives all tabs together `QUOTA_BYTES`. Fuller than this share of it,
 * room is made, until no more than the second share is used.
 */
const NEARLY_FULL = 0.8;
const ROOM_ENOUGH = 0.7;
/** Making room freed too little: tried again only when this much more is used. */
const ROOM_RETRY_BYTES = 256 * 1024;

/** A page of the same document the tab left (1.6.0). */
interface EarlierPage {
  /** Its checks; those still running when it was left add to `files`. */
  checks: ScriptFileChecks;
  /** Files that belonged to no listed video, or whose check ended after the page was left. */
  files: TrackFile[];
  /** Files of videos the user removed there. */
  removed: TrackFile[];
}

/** A video a page before loaded: its entry there, or files that were not listed there (all of them, with the entry's). */
interface EarlierVideo {
  row?: DetectedStream;
  files?: TrackFile[];
}

interface TabState {
  tabId: number;
  generation: number;
  pageUrl: string | undefined;
  /** The page `streams` belong to (1.2.1), without the `#fragment`; unknown before the first navigation seen. */
  listKey: string | undefined;
  /** Lists of pages the tab showed before (1.2.1), oldest first, at most MAX_REMEMBERED_PAGES. */
  pages: StoredPage[];
  /** Epoch ms when the list's page started (a navigation's response, a page change); unknown before the first. */
  listStartedAt: number | undefined;
  /**
   * The last page change without a new document (1.2.1): requests the page made from `at` on belong
   * to the list started then (`generation`), also when checking them began before the change.
   */
  pageStart: { generation: number; subtitleGeneration: number; at: number } | undefined;
  /** Epoch ms when the tab's document started, or came back from the back/forward cache (1.6.0). */
  documentStart: number | undefined;
  /** What the document's pages before loaded by script that is in no remembered list (1.6.0); not stored. */
  earlier: EarlierPage[];
  /** When the page requested each page subtitle file (by id), to tell which page it belongs to; not stored. */
  subtitleSeen: Map<string, number>;
  streams: Map<string, DetectedStream>;
  /** URL shapes whose content probe found no manifest (segments of one stream share a shape). */
  probedShapes: Set<string>;
  /** URL shapes of media-element requests that turned out to be segments, not files (native HLS playback). */
  segmentShapes: Set<string>;
  /** `liveKey`s of live manifests (and of a live master's playlists): never listed nor fetched again until the next page. */
  liveKeys: Set<string>;
  probes: number;
  /** MP4/WebM files loaded by script (1.6.0): what was checked on this page. */
  script: ScriptFileChecks;
  /** Those that belong to no listed video; the newest MAX_TRACK_FILES. */
  trackFiles: TrackFile[];
  /** Files of videos the user removed: never listed, but still rivals for the sound of a picture of the same moment (not stored). */
  removedFiles: TrackFile[];
  /** HLS and DASH streams that left the list since the document loaded: their files are still not videos. */
  goneStreams: StreamParts[];
  /** Inspections queued or running, by stream id (1.4.0: a child playlist waits for its master's, see `#scheduleInspection`). */
  inspecting: Map<string, { run: Promise<void>; waits: boolean }>;
  /** Dedupe keys the user removed, and other marks of what was removed; ignored until the next navigation. */
  dismissedKeys: Set<string>;
  /** Tells the row of each video whose sound a download waits for (1.6.2): it may not leave the list. */
  soundWaits: Set<() => DetectedStream | undefined>;
  /** Page subtitle files (0.7.2), ids `page-N` in the order found; offered with every video of the page. */
  subtitleFiles: SubtitleTrackSummary[];
  /** Dedupe keys of WebVTT files checked (or being checked) on this page. */
  subtitleKeys: Set<string>;
  /** Checks since the page loaded or the last new video (a single-page site moving to the next video). */
  subtitleChecks: number;
  /** URL shapes of numbered WebVTT files that are a rendition's segments. */
  subtitleRunShapes: Set<string>;
  /** Incremented on navigation only: checks started for an earlier page are discarded. */
  subtitleGeneration: number;
  /** Number of the next page file's id (`page-N`): ids are not reused within a page. */
  nextSubtitleId: number;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** Whether the pending write was scheduled for a URL change only, with the longer delay. */
  flushSlow: boolean;
  /** Whether `pages` changed since they were last written (they have their own storage key, 1.4.0). */
  pagesChanged: boolean;
  /** What the page's own data says about its videos (1.6.1), oldest first; its own storage key too. */
  pageFiles: PageFiles[];
  pageFilesChanged: boolean;
  /**
   * Looking at the files only the page names (1.6.1): links that were not what the page says, how many
   * were looked at for the page's videos, and the videos being looked at, by id. Not stored.
   */
  pageReads: { refused: Map<string, 'other' | 'failed'>; count: number; running: Map<string, Promise<void>>; soundFor: Set<string> };
  /** Whether a record for this tab exists in the store. */
  persisted: boolean;
  /** Whether videos beyond the limit are about to leave the list (1.6.1). */
  trimming: boolean;
  removed: boolean;
}

function languageName(tag: string): string | undefined {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' }).of(tag);
    return name === undefined || name === '' ? undefined : name;
  } catch {
    return undefined;
  }
}

/** "Chinese", else the file's name ("captions.zh"); a second file of the same name gets a number. */
export function pageSubtitleName(existing: readonly SubtitleTrackSummary[], url: string, language: string | undefined): string {
  const fromFile = fileNameOf(url)
    .replace(/\.(?:web)?vtt(?:\.[^.]*)?$/i, '')
    .trim()
    .slice(0, 60);
  const base = (language === undefined ? undefined : languageName(language)) ?? (fromFile || `Subtitles ${existing.length + 1}`);
  const taken = new Set(existing.map((track) => track.name));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
  }
}

/** N of a page subtitle file's id `page-N`; -1 for anything else. */
function subtitleNumber(id: string): number {
  const n = Number(id.slice(PAGE_SUBTITLE_PREFIX.length));
  return id.startsWith(PAGE_SUBTITLE_PREFIX) && Number.isInteger(n) && n >= 0 ? n : -1;
}

/** How a removed file is remembered in `dismissedKeys`, whatever its link. */
const printMark = (print: string): string => `print:${print}`;

/**
 * How the links of a removed file with a print are remembered (`#dismissLinks`): its key, and each
 * address known to lead to it.
 */
const linkMark = (key: string): string => `link:${key}`;
const addressMark = (url: string): string => `address:${url}`;

/** Whether the key of a link says all of it. One that leaves out a token may be the key of several files. */
function isWholeLink(url: string, key: string): boolean {
  const params = (link: string): number => [...(parseHttpUrl(link)?.searchParams ?? [])].length;
  return params(url) === params(key);
}

/** Whether the row of a media element's file is this file of a video: by the prints, else by one of its links. */
const isFileOfRow = (file: TrackFile, { dedupeKey: key, childKeys = [], progressive }: DetectedStream): boolean =>
  samePrint(file.info.print, progressive?.print) ?? [key, ...childKeys].some((link) => isLinkOf(file, link));

/** A loaded file with several links (1.6.2), once for each host: each says where the video's files may be. */
function onEachHost(file: LoadedFile): LoadedFile[] {
  const links = new Map([file.url, file.key, ...(file.otherKeys ?? [])].toReversed().map((url) => [parseHttpUrl(url)?.host, url]));
  return [...links.values()].map((url) => ({ ...file, url }));
}

/** A title of the video itself says more than its page's; one of its element most (`DetectedStream.titleFrom`). */
const TITLE_RANK: Record<TitleOrigin, number> = { element: 3, post: 2, guess: 1 };
const titleRank = ({ title, titleFrom }: DetectedStream): number => (title === undefined ? -1 : titleFrom === undefined ? 0 : TITLE_RANK[titleFrom]);

/**
 * How a removed video loaded by script is remembered whatever its links and qualities (`dismissedKeys`):
 * by the file's print, and by the id in its link together with its length (an id may name something else
 * than the video). `around`: also the seconds next to its length, which its other files may round to.
 */
function dismissedMarks(url: string, info: ProgressiveInfo, around = false): string[] {
  const marks = info.print === undefined ? [] : [printMark(info.print)];
  if (info.durationSec === undefined) return marks;
  const seconds = Math.round(info.durationSec);
  const lengths = around ? [seconds - 1, seconds, seconds + 1] : [seconds];
  return [...marks, ...videoIdsOf(url).flatMap((id) => lengths.map((length) => `video:${id}:${length}`))];
}

/** Whether two lists of qualities would show the same entries. */
const sameQualities = (a: MediaSummary | undefined, b: MediaSummary): boolean =>
  a?.variants.length === b.variants.length && a.variants.every(({ id, bandwidth, silent }, n) => id === b.variants[n]?.id && bandwidth === b.variants[n].bandwidth && silent === b.variants[n].silent);

/** A file the player itself loaded, not one that only the page's data names (1.6.1). */
const isLoaded = (file: TrackFile): boolean => file.named === undefined;

const noPageReads = (): TabState['pageReads'] => ({ refused: new Map(), count: 0, running: new Map(), soundFor: new Set() });

/** A checked file loaded by script; `candidate.timestamp`: when it was first requested, `moment`: when the page sent that request. */
function trackFileOf(candidate: DetectionCandidate, lastSeen: number, key: string, info: ProgressiveInfo, finalUrl: string, moment: number | undefined): TrackFile {
  const target = dedupeKey(finalUrl);
  return {
    key,
    ...(target !== key ? { otherKeys: [target] } : {}),
    frameId: candidate.frameId,
    url: candidate.url,
    info,
    requestContext: candidate.requestContext,
    requestedAt: moment ?? candidate.requestedAt ?? candidate.timestamp,
    firstSeen: candidate.timestamp,
    lastSeen,
  };
}

export { streamIdFor };

/**
 * Host and exact path, without the query: a live player reloads its playlist
 * with a changing query (LL-HLS `_HLS_msn`, `t=`, tokens) that `dedupeKey`
 * keeps. Not `urlShape`, whose collapsed digits would also match a VOD such
 * as `/hls/456/index.m3u8` next to a live `/hls/123/index.m3u8`.
 */
export function liveKey(input: string): string {
  const url = parseHttpUrl(input);
  return url ? `${url.host}${url.pathname}` : input;
}

/**
 * Owns the per-tab list of detected streams.
 *
 * - Deduplicates by `dedupeKey` (URL without tokens/cache busters) and keeps
 *   the freshest URL and request context of each manifest.
 * - Inspects every new manifest once (bounded concurrency) to confirm the
 *   protocol and fold HLS variant/rendition playlists under their master, so
 *   one video is listed once even though the player loads several playlists.
 * - Live manifests are not listed (they cannot be downloaded yet) and their
 *   reloads are not fetched again until the next page (`#forgetLive`).
 * - MP4/WebM files loaded by script (1.6.0) are checked before anything is
 *   listed (`#handleScriptFile`), then grouped into videos: a picture file with
 *   its sound file, the qualities of one video (`#regroup`, video-files.ts).
 * - Generation counter per tab: results of work started before a navigation
 *   are discarded.
 * - State is written through to the DetectionStore (debounced), so it survives
 *   service-worker restarts; streams still `pending` after a restart are
 *   re-inspected when the tab is next touched.
 */
export class DetectionManager {
  readonly #store: DetectionStore;
  readonly #inspect: DetectionManagerOptions['inspect'];
  readonly #resolvePageInfo: DetectionManagerOptions['resolvePageInfo'];
  readonly #getTabUrl: DetectionManagerOptions['getTabUrl'];
  readonly #unansweredRequests: DetectionManagerOptions['unansweredRequests'];
  readonly #keptStreams: DetectionManagerOptions['keptStreams'];
  readonly #onRemoved: DetectionManagerOptions['onRemoved'];
  readonly #inspectSubtitle: DetectionManagerOptions['inspectSubtitle'];
  readonly #readTextTracks: DetectionManagerOptions['readTextTracks'];
  readonly #cueCheckDelaysMs: readonly number[];
  readonly #onTabChanged: DetectionManagerOptions['onTabChanged'];
  readonly #now: () => number;
  readonly #limit: Limiter;
  /** Files loaded by script have slots of their own: many small checks never hold back a manifest's. */
  readonly #scriptLimit: Limiter = createLimiter(2);
  /** So have those only the page names (1.6.1): the popup waits for them, the page's own files do not. */
  readonly #pageLimit: Limiter = createLimiter(4);
  readonly #flushDelayMs: number;
  readonly #urlFlushDelayMs: number;
  readonly #limits: DetectionLimits;
  readonly #logger: Logger | undefined;

  readonly #tabs = new Map<number, Promise<TabState>>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #saveChains = new Map<number, Promise<void>>();
  /** Storage used below which room is not made again (1.6.1). */
  #roomFloor = 0;
  #makingRoom = false;
  /** Tabs whose last write failed, with the size of their record (1.6.1). */
  readonly #unsaved = new Map<TabState, number>();

  constructor(options: DetectionManagerOptions) {
    this.#store = options.store;
    this.#inspect = options.inspect;
    this.#resolvePageInfo = options.resolvePageInfo;
    this.#getTabUrl = options.getTabUrl;
    this.#unansweredRequests = options.unansweredRequests;
    this.#keptStreams = options.keptStreams;
    this.#onRemoved = options.onRemoved;
    this.#inspectSubtitle = options.inspectSubtitle;
    this.#readTextTracks = options.readTextTracks;
    this.#cueCheckDelaysMs = options.cueCheckDelaysMs ?? [1_000, 3_000, 8_000, 20_000, 60_000];
    this.#onTabChanged = options.onTabChanged;
    this.#now = options.now ?? Date.now;
    this.#limit = createLimiter(options.inspectionConcurrency ?? 3);
    this.#flushDelayMs = options.flushDelayMs ?? 100;
    this.#urlFlushDelayMs = options.urlFlushDelayMs ?? 10_000;
    this.#limits = { ...DEFAULT_DETECTION_LIMITS, ...options.limits };
    this.#logger = options.logger;
  }

  // ------------------------------------------------------------ public API

  handleCandidate(candidate: DetectionCandidate): Promise<void> {
    return this.#track(this.#handleCandidate(candidate));
  }

  /** A WebVTT file the page loaded on its own (0.7.2): checked once, then offered with the tab's videos. */
  handleSubtitleFile(file: SubtitleFileCandidate): Promise<void> {
    return this.#track(this.#handleSubtitleFile(file));
  }

  /**
   * The tab navigated to a new document: its list starts empty. The list of the page it left is
   * remembered, for when Back or Forward brings that page back from the back/forward cache.
   */
  resetTab(tabId: number, pageUrl?: string, at?: number): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        this.#remember(tab, Number.POSITIVE_INFINITY);
        this.#startPage(tab, pageUrl);
        tab.goneStreams = [];
        tab.listStartedAt = at ?? this.#now();
        tab.documentStart = tab.listStartedAt;
        tab.earlier = [];
        await this.#flushNow(tab);
      })(),
    );
  }

  /**
   * The tab moved to another page without loading a new document (1.2.1): a single-page site, or a
   * page back from the back/forward cache. The list becomes that page's: the one remembered from
   * when the tab last showed it, else an empty one, plus what the page requested since the change
   * started (`change.at`). The list it leaves is remembered under the URL it had then. A `replace`
   * only renames the page the list belongs to. A `load` starts a new list, like a navigation, when
   * the document started after the list did (its page load was not seen on the network); else it
   * only renames the list's page to the URL the document has now.
   */
  changePage(tabId: number, change: PageChange): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        // Everything below runs without yielding: a candidate cannot land in between.
        if (tab.removed) return;
        const key = pageKey(change.url);
        if (change.kind === 'replace') {
          const from = change.from === undefined ? this.#listKey(tab) : pageKey(change.from);
          if (from === this.#listKey(tab)) {
            if (key === from) return;
            tab.listKey = key;
            tab.pageUrl = change.url;
            this.#markDirty(tab, true);
            return;
          }
          // Told as the page was being left for another document (pagehide): rename its remembered list.
          const left = tab.pages.findLast((page) => page.key === from);
          if (!left) return;
          tab.pages = tab.pages.filter((page) => page === left || page.key !== key);
          left.key = key;
          tab.pagesChanged = true;
          this.#markDirty(tab);
          return;
        }
        if (change.kind === 'load' && change.at <= (tab.listStartedAt ?? Number.NEGATIVE_INFINITY)) {
          // The navigation was seen; the page may have replaced its URL while it loaded.
          if (key !== this.#listKey(tab)) {
            tab.listKey = key;
            tab.pageUrl = change.url;
            this.#markDirty(tab, true);
          }
          return;
        }
        // The page left may have replaced its URL since the service worker last heard of it.
        if (change.from !== undefined) tab.listKey = pageKey(change.from);
        // A new document is a new page even at the same URL (a reload).
        if (change.kind !== 'load' && key === this.#listKey(tab)) return;
        // Requested again since the change started (a video the next page plays too): in the new list as well.
        const carried = this.#visible(tab).filter((stream) => stream.lastSeen >= change.at);
        const carriedFiles = tab.subtitleFiles.filter((track) => (tab.subtitleSeen.get(track.id) ?? Number.NEGATIVE_INFINITY) >= change.at);
        this.#remember(tab, change.at);
        // A new document loads its videos again, as after a navigation: nothing remembered comes back.
        const restored = change.kind === 'load' ? undefined : tab.pages.find((page) => page.key === key);
        if (restored) {
          tab.pages = tab.pages.filter((page) => page !== restored);
          tab.pagesChanged = true;
        }
        // Read since the change started: a feed's next video plays a moment before its page is opened.
        const carriedAnswers = tab.pageFiles.filter((answer) => answer.at >= change.at);
        const carriedTracks = tab.trackFiles.filter((file) => file.lastSeen >= change.at);
        const left: EarlierPage = { checks: tab.script, files: tab.trackFiles.filter((file) => file.lastSeen < change.at), removed: tab.removedFiles };
        // Of this document only: a new one, or one back from the back/forward cache, loaded none of it.
        tab.earlier = change.kind === 'push' || change.kind === 'traverse' ? [...tab.earlier, left].slice(-MAX_REMEMBERED_PAGES) : [];
        const seen = new Map(carriedFiles.map((track) => [track.id, tab.subtitleSeen.get(track.id) ?? change.at]));
        this.#startPage(tab, change.url);
        tab.pageStart = { generation: tab.generation, subtitleGeneration: tab.subtitleGeneration, at: change.at };
        tab.listStartedAt = change.at;
        tab.subtitleSeen = seen;
        tab.trackFiles = carriedTracks;
        tab.pageFiles = carriedAnswers;
        if (change.kind === 'load') {
          tab.goneStreams = [];
          tab.documentStart = change.at;
        } else if (change.kind === 'restored') {
          // Another document of the site may have been shown in between: only what is found from now on counts.
          tab.documentStart = change.at;
        }
        if (restored) {
          for (const stream of restored.streams) tab.streams.set(stream.id, stream);
          tab.subtitleFiles = restored.subtitleFiles ?? [];
        }
        for (const track of carriedFiles) {
          if (!tab.subtitleFiles.some((known) => known.id === track.id)) tab.subtitleFiles.push(track);
        }
        while (tab.subtitleFiles.length > this.#limits.maxSubtitleFilesPerTab) tab.subtitleFiles.shift();
        for (const track of tab.subtitleFiles) if (track.url !== undefined) tab.subtitleKeys.add(dedupeKey(track.url));
        tab.nextSubtitleId = Math.max(tab.nextSubtitleId, ...tab.subtitleFiles.map((track) => subtitleNumber(track.id) + 1));
        for (const stream of carried) {
          stream.pageUrl = change.url;
          tab.streams.set(stream.id, stream);
        }
        // The page shown again may have the file under another link.
        for (const stream of carried) {
          if (stream.files) this.#foldRowsOfFiles(tab, stream);
          else if (stream.status === 'ready' && stream.protocol === 'progressive' && !this.#foldIntoVideo(tab, stream)) this.#foldSameFile(tab, stream);
        }
        for (const stream of tab.streams.values()) {
          this.#applySubtitles(tab, stream);
          // Checks started for the page before were dropped with it.
          if (stream.status === 'pending') this.#scheduleInspection(tab, stream.id);
        }
        this.#noteSoundChecks(tab);
        for (const stream of carried) this.#schedulePageInfo(tab, stream.id);
        this.#trim(tab);
        this.#logger?.debug('The tab moved to another page', { tabId, kind: change.kind, restored: restored !== undefined, carried: carried.length });
        await this.#flushNow(tab);
      })(),
    );
  }

  /**
   * A video started to play on a page the tab moved to without a new document (1.6.0). A feed may
   * have loaded it on a page before and not ask for it again: when no listed video can be the one
   * that plays, those of the site's pages before that can be (length and picture size) are listed
   * here too. They stay in the lists of their pages.
   */
  playerStarted(tabId: number, start: PlayerStart): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const left = (): boolean => tab.removed || start.pageStart < (tab.listStartedAt ?? Number.POSITIVE_INFINITY);
        if (left()) return;
        // What is still being checked, here or for a page before, may be what plays.
        const running = [...tab.inspecting.values()].map(({ run }) => run);
        await Promise.allSettled([...running, tab.script.settled(), ...tab.earlier.map((page) => page.checks.settled())]);
        // The tab may have moved on meanwhile.
        if (left()) return;
        this.#regroup(tab);
        if ([...tab.streams.values()].some((stream) => mayPlay(stream, start))) return;
        const found = this.#earlierVideos(tab, Math.max(start.documentStart, tab.documentStart ?? 0)).flatMap((video) => {
          const media = video.files && mediaOfFiles(video.files);
          // One file with picture and sound is a quality without a size: its header has it.
          const best = video.files && fileOfVariant(video.files, media?.variants[0]?.id ?? '');
          const apart = lengthApart(media ? { media, ...(best ? { progressive: best.info } : {}) } : (video.row ?? {}), start);
          return apart === undefined ? [] : [{ video, apart }];
        });
        const brought = found.sort((a, b) => a.apart - b.apart).slice(0, MAX_BROUGHT_STREAMS);
        for (const { video } of brought) this.#bring(tab, video);
        // This page may have loaded the sound of a picture the page before loaded.
        this.#regroup(tab);
        if (brought.length > 0) this.#logger?.debug('Listed what plays here from a page before', { tabId, count: brought.length });
      })(),
    );
  }

  /**
   * What a frame's page keeps in its own data beside its players (1.6.1), read at `report.at`. `origin`:
   * the frame's, from the browser. Kept once checked (page-files.ts), while the tab shows that page.
   */
  notePageFiles(tabId: number, frameId: number, origin: string | undefined, report: PageFilesReport): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const generation = tab.generation;
        const left = (): boolean => !this.#belongs(tab, generation, report.at);
        if (report.videos.length === 0 || left() || isBlockedUrl(origin) || (await this.#onBlockedPage(tab))) return;
        // The file a player plays may still be in its check.
        await Promise.allSettled([tab.script.settled(), ...tab.earlier.map((page) => page.checks.settled())]);
        if (left()) return;
        const loaded = this.#loadedFiles(tab);
        for (const video of report.videos) {
          const found = checkPageFiles(video, { frameId, at: report.at, origin }, loaded);
          if (!found) continue;
          tab.pageFiles = withPageFiles(tab.pageFiles, found);
          tab.pageFilesChanged = true;
          this.#markDirty(tab);
          this.#logger?.debug('The page names the files of a video', { tabId, files: found.files.length });
        }
        this.#regroup(tab);
      })(),
    );
  }

  /** What the page's own data says about a listed video (1.6.1): a copy, or undefined. Checked, but see `PageFile.cookies`. */
  async getPageFiles(tabId: number, streamId: string): Promise<PageFiles | undefined> {
    const tab = await this.#tab(tabId);
    const stream = this.#rowOf(tab, streamId);
    if (!stream) return undefined;
    const found = pageFilesOf(tab.pageFiles, [stream.dedupeKey, ...(stream.childKeys ?? [])], stream.frameId);
    return found && structuredClone(found);
  }

  /**
   * Looks at the files the page names for these videos (1.6.1), the first bytes of each, and lists those
   * that are what the page says: the other qualities, and a sound the player did not load. For the
   * videos the popup shows, in its order; `watchedId` gets all its qualities, the others a few.
   */
  readPageFiles(tabId: number, streamIds: readonly string[], watchedId?: string): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const ids = [...streamIds].sort((a, b) => Number(b === watchedId) - Number(a === watchedId));
        await Promise.allSettled(ids.map((id) => this.#readRow(tab, id, id === watchedId)));
      })(),
    );
  }

  /**
   * The same for a download whose links expired: the videos of the tab that may be its video, by the
   * file or the length, are looked at again under the links the page names now.
   */
  renewPageFiles(tabId: number, streamId: string, file: FileRef, durationSec: number | undefined): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const rank = (stream: DetectedStream): number => {
          if (stream.files?.some((own) => isFile(own, file)) === true) return 3;
          if (stream.id === streamId) return 2;
          const length = stream.media?.durationSec;
          return stream.protocol === 'progressive' && durationSec !== undefined && length !== undefined && Math.abs(length - durationSec) <= 1 ? 1 : 0;
        };
        const rows = [...tab.streams.values()].filter((stream) => rank(stream) > 0).sort((a, b) => rank(b) - rank(a));
        await Promise.allSettled(rows.slice(0, MAX_RENEWED).map((stream) => this.#readRow(tab, stream.id, true)));
      })(),
    );
  }

  /** One look at a time for each video: a second one goes on where the first ended. */
  #readRow(tab: TabState, id: string, all: boolean): Promise<void> {
    const { running } = tab.pageReads;
    const run = (running.get(id) ?? Promise.resolve()).then(() => this.#lookAtRow(tab, id, all));
    const settled = run.catch((error: unknown) => {
      this.#logger?.warn('Could not look at the files a page names', { tabId: tab.tabId, error: errorMessage(error) });
    });
    running.set(id, settled);
    return settled.finally(() => {
      if (running.get(id) === settled) running.delete(id);
    });
  }

  async #lookAtRow(tab: TabState, id: string, all: boolean): Promise<void> {
    const generation = tab.generation;
    const reads = tab.pageReads;
    let stream = tab.streams.get(id);
    if (!stream || !this.#isCurrent(tab, generation)) return;
    if (!stream.files && !(await this.#readTracks(tab, stream))) return;
    // Its row may be another one from here on: two rows of one video become the older one.
    const own = stream.files?.find((file) => hasPicture(file) && file.named === undefined);
    if (!own) return;
    const row = (): DetectedStream | undefined => (this.#isCurrent(tab, generation) ? this.#videoWith(tab, own.key) : undefined);
    if (own.group === undefined) this.#regroup(tab);
    if (own.group === undefined) return;
    // What could not be fetched may be there now.
    if (all) for (const url of answerOf(tab.pageFiles, own)?.files.flatMap(({ urls }) => urls) ?? []) if (reads.refused.get(url) === 'failed') reads.refused.delete(url);
    let left = all ? MAX_WATCHED_READS : MAX_READS;
    // A file that is not what the page says is replaced by the next one of its quality. A picture found
    // last may still need its sound, whatever is left.
    for (let last = false; left > 0 || !last; ) {
      last = left <= 0;
      stream = row();
      const files = stream?.files;
      const answer = files && answerOf(tab.pageFiles, own);
      if (!files || !answer) return;
      // A link of the page's that it has replaced meanwhile may have expired: its file is looked for again.
      const current = files.filter((file) => isLoaded(file) || answer.files.some(({ urls }) => urls.includes(file.url)));
      const wanted = filesToRead(answer, current, (file) => this.#isRead(reads.refused, answer, files, file)).filter(({ kind }) => !last || kind === 'audio').slice(0, last ? undefined : left);
      if (wanted.length === 0) return;
      left -= wanted.length;
      if (!files.some(isSoundOnly)) reads.soundFor.add(own.key);
      this.#noteSoundChecks(tab);
      try {
        await Promise.all(wanted.map((file) => this.#pageLimit(() => this.#readNamed(tab, row, own, file, all))));
      } finally {
        reads.soundFor.delete(own.key);
        if (this.#isCurrent(tab, generation)) this.#noteSoundChecks(tab);
      }
    }
  }

  /** Whether a file the page names needs no look: known under the link the page names now, or refused before. */
  #isRead(refused: ReadonlyMap<string, unknown>, answer: PageFiles, files: readonly TrackFile[], named: PageFile): boolean {
    const { urls } = named;
    if (urls.every((url) => refused.has(url))) return true;
    const known = urls.flatMap((url) => files.filter((file) => isLinkOf(file, dedupeKey(url))).map((file) => ({ url, file })));
    // The player's own file; or the page's, unless the page has signed its link anew.
    if (known.length > 0) return known.some(({ url, file }) => isLoaded(file) || refused.has(url) || urls.includes(file.url));
    // The player asked for it with parameters of its own.
    return files.some((file) => isLoaded(file) && isLoadedAs(answer, named, file));
  }

  /** A file a media element loaded has no tracks yet: they are read now, so that others can join it as qualities. */
  async #readTracks(tab: TabState, stream: DetectedStream): Promise<boolean> {
    const generation = tab.generation;
    const { dedupeKey: key, url, frameId, requestContext, firstSeen, lastSeen, progressive } = stream;
    const seen = stream.status === 'ready' && stream.evidence.some((evidence) => evidence !== 'dom');
    if (!progressive || !seen || !answerOf(tab.pageFiles, { key, ...(stream.childKeys ? { otherKeys: stream.childKeys } : {}), frameId, info: progressive })) return false;
    const outcome = await this.#pageLimit(() => this.#safeInspect(url, requestContext, 'script'));
    if (!this.#isCurrent(tab, generation) || tab.streams.get(stream.id) !== stream || stream.files) return stream.files !== undefined;
    if (outcome.kind !== 'progressive' || !outcome.info.tracks || isBlockedUrl(outcome.finalUrl)) return false;
    const target = dedupeKey(outcome.finalUrl);
    const otherKeys = [...new Set([...(stream.childKeys ?? []), ...(target === key ? [] : [target])])];
    // Its link may sign a new address each time (1.6.2), and is kept as before.
    const info: ProgressiveInfo = { ...outcome.info, ...(progressive.redirects === true || target !== dedupeKey(url) ? { redirects: true } : {}) };
    const file: TrackFile = { key, ...(otherKeys.length > 0 ? { otherKeys } : {}), frameId, url, info, requestContext, requestedAt: firstSeen, firstSeen, lastSeen };
    if (!hasPicture(file)) return false;
    this.#applyFiles(tab, stream, [file]);
    this.#regroup(tab);
    return true;
  }

  /** Looks at one file only the page names, and lists it when it is of the video: `own` is a picture the player loaded. */
  async #readNamed(tab: TabState, row: () => DetectedStream | undefined, own: TrackFile, { urls, cookies }: PageFile, all: boolean): Promise<void> {
    const reads = tab.pageReads;
    const named: NamedLink = cookies === true ? 'include' : 'omit';
    for (const url of urls) {
      if (reads.refused.has(url) || isBlockedUrl(url)) continue;
      if (!row() || (!all && reads.count >= MAX_PAGE_READS)) return;
      if (!all) reads.count += 1;
      const outcome = await this.#safeInspect(url, own.requestContext, 'script', named);
      const files = row()?.files;
      if (!files) return;
      // A second sound may be another language: the one the player loaded stays the video's.
      const spare = outcome.kind === 'progressive' && !outcome.info.tracks?.video && files.some((file) => isLoaded(file) && isSoundOnly(file));
      if (outcome.kind !== 'progressive' || spare || !isOfVideo(outcome.info, files)) {
        reads.refused.set(url, outcome.kind === 'failed' ? 'failed' : 'other');
        continue;
      }
      this.#addNamed(tab, own, url, named, outcome.info);
      return;
    }
  }

  /** A file only the page names, found to be of the video of `own`. */
  #addNamed(tab: TabState, own: TrackFile, url: string, named: NamedLink, info: ProgressiveInfo): void {
    const key = dedupeKey(url);
    const files = [...tab.trackFiles, ...[...tab.streams.values()].flatMap((stream) => stream.files ?? [])];
    const byKey = files.find((file) => isLinkOf(file, key));
    const same = byKey ?? (info.print === undefined ? undefined : files.find((file) => file.info.print === info.print));
    if (same) {
      // The same file under a new link; the player's own link stays. The page says which video it is of.
      if (!isLinkOf(same, key)) same.otherKeys = withOtherKey(same.otherKeys, key);
      if (same.named !== undefined) Object.assign(same, { url, named, info });
      if (own.group !== undefined) same.group = own.group;
    } else {
      const { frameId, group, requestContext, requestedAt, firstSeen, lastSeen } = own;
      // As old as the player's own file: the page's word moves no row, and proves no moment.
      tab.trackFiles.push({ key, frameId, url, named, ...(group !== undefined ? { group } : {}), info, requestContext, requestedAt, firstSeen, lastSeen });
    }
    this.#regroup(tab);
    for (const stream of tab.streams.values()) if (stream.files?.some((file) => isLinkOf(file, key))) this.#noteLinks(stream, stream.files);
    this.#markDirty(tab);
  }

  /** The media files this document really loaded, for this page or one before it: a feed loads the next videos ahead. */
  #loadedFiles(tab: TabState): LoadedFile[] {
    const since = tab.documentStart ?? Number.POSITIVE_INFINITY;
    const rows = [...tab.streams.values(), ...tab.pages.flatMap((page) => page.streams).filter((stream) => stream.firstSeen >= since)];
    // Never one only the page names: a page would vouch for itself.
    return [
      ...tab.trackFiles.filter(isLoaded),
      ...tab.earlier.flatMap((page) => page.files).filter(isLoaded),
      ...rows.flatMap((row): LoadedFile[] => {
        if (row.files) return row.files.filter(isLoaded).flatMap((file) => (file.info.redirects === true ? onEachHost(file) : [file]));
        // A file of a media element: seen on the network, not only named by the element.
        const seen = row.status === 'ready' && row.evidence.some((evidence) => evidence !== 'dom');
        const { progressive: info, dedupeKey: key, childKeys: otherKeys, frameId } = row;
        if (!info || !seen) return [];
        return onEachHost({ key, ...(otherKeys ? { otherKeys } : {}), url: row.url, frameId, info });
      }),
    ];
  }

  /** User action: clear the list (removed items may reappear if the page loads them again). */
  clearTab(tabId: number): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        this.#clear(tab);
        await this.#flushNow(tab);
      })(),
    );
  }

  /** User action: remove one stream; it stays hidden until the tab moves to another page. */
  removeStream(tabId: number, streamId: string): Promise<boolean> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const stream = this.#rowOf(tab, streamId, true);
        if (!stream) return false;
        tab.streams.delete(stream.id);
        tab.goneStreams = withGoneStreams(tab.goneStreams, [stream]);
        const print = stream.progressive?.print;
        const isElementFile = stream.protocol === 'progressive' && !stream.files;
        // Its other links too, also those to come (1.6.2): each request may sign a new one.
        this.#dismissLinks(tab, [stream.dedupeKey, ...(isElementFile ? (stream.childKeys ?? []) : [])], print, stream.url);
        if (isElementFile && print !== undefined) tab.dismissedKeys.add(printMark(print));
        // Loaded by script (1.6.0): its other files and links are the same video. So is the same file, loaded
        // by script as well, that is not listed yet (1.6.2).
        const twins = isElementFile ? tab.trackFiles.filter((file) => isFileOfRow(file, stream)) : [];
        const files = [...(stream.files ?? []), ...twins];
        tab.trackFiles = tab.trackFiles.filter((file) => !twins.includes(file));
        tab.removedFiles = [...tab.removedFiles, ...files].slice(-MAX_TRACK_FILES);
        // A mark other files of the page have too names no video.
        const others = new Set([...tab.streams.values()].flatMap((other) => other.files ?? []).flatMap((file) => dismissedMarks(file.url, file.info)));
        for (const file of files) {
          this.#dismissLinks(tab, [file.key, ...(file.otherKeys ?? [])], file.info.print, file.url);
          for (const mark of dismissedMarks(file.url, file.info, true)) if (!others.has(mark)) tab.dismissedKeys.add(mark);
        }
        this.#onRemoved?.([stream.id, ...(stream.protocol === 'progressive' ? (stream.childKeys ?? []).map(streamIdFor) : [])]);
        await this.#flushNow(tab);
        return true;
      })(),
    );
  }

  /**
   * The links of a removed file never list it again. `address`: the one it was last found at. The key of
   * a link leaves out its token, so another file may share it (1.6.2): with a `print` to know the file
   * by, an address not seen yet is checked, and only then stays away (`#isDismissed`).
   */
  #dismissLinks(tab: TabState, keys: readonly string[], print: string | undefined, address: string): void {
    for (const key of keys) tab.dismissedKeys.add(print === undefined ? key : linkMark(key));
    if (print !== undefined) tab.dismissedKeys.add(addressMark(address));
  }

  /** Whether a file found at a link is one the user removed: by its print, else (no print, or one of fewer bytes) by the link. */
  #isRemovedFile({ dismissedKeys }: TabState, key: string, print: string | undefined): boolean {
    const known = [...dismissedKeys].flatMap((mark) => (mark.startsWith(printMark('')) ? [samePrint(mark.slice(printMark('').length), print)] : []));
    return known.includes(true) || (dismissedKeys.has(linkMark(key)) && (print === undefined || known.includes(undefined)));
  }

  /** Whether a link (`key`: its `dedupeKey`) leads to something the user removed. */
  #isDismissed({ dismissedKeys }: TabState, url: string, key: string): boolean {
    return dismissedKeys.has(key) || (dismissedKeys.has(linkMark(key)) && (isWholeLink(url, key) || dismissedKeys.has(addressMark(url))));
  }

  /**
   * The page says which post a listed video belongs to (1.6.0): its title is then the post's, instead
   * of the page's, which every video of a feed has. A title of the video's own element stays, and so
   * does the first post's: a feed moving on may show the next one's text beside the player for a
   * moment. Only the same author's caption, loaded later, is added. A `guess` (1.6.1) takes the place
   * of a title that only names the site, and gives way to a sure name, a title that says more, and a
   * guess that adds to it.
   */
  nameStream(tabId: number, streamId: string, title: string, guess = false): Promise<void> {
    return this.#track(
      (async () => {
        const tab = await this.#tab(tabId);
        const stream = this.#rowOf(tab, streamId, true);
        if (!stream || stream.titleFrom === 'element') return;
        if (guess && stream.titleFrom === undefined && stream.title !== undefined && !isSiteTitle(stream.title, hostnameOf(stream.pageUrl))) return;
        const old = stream.title ?? '';
        if (stream.titleFrom === 'post' && (guess || !title.startsWith(`${old} - `))) return;
        if (stream.titleFrom === 'guess' && guess && !title.startsWith(`${old} - `) && !title.endsWith(` - ${old}`)) return;
        stream.title = title;
        stream.titleFrom = guess ? 'guess' : 'post';
        this.#markDirty(tab);
      })(),
    );
  }

  /** The tab was closed. */
  dropTab(tabId: number): Promise<void> {
    return this.#track(
      (async () => {
        const state = this.#tabs.get(tabId);
        this.#tabs.delete(tabId);
        if (state) {
          const tab = await state;
          tab.removed = true;
          clearTimeout(tab.flushTimer);
          this.#unsaved.delete(tab);
        }
        await this.#store.remove(tabId).catch((error: unknown) => {
          this.#logger?.warn('Could not remove tab detections', { tabId, error: errorMessage(error) });
        });
      })(),
    );
  }

  async getStreams(tabId: number): Promise<DetectedStream[]> {
    const tab = await this.#tab(tabId);
    this.#markJunk(tab);
    return this.#visible(tab);
  }

  /** Whether files loaded by script are being checked (1.6.0), also those a page before asked for: one may be what a player shows. */
  async isCheckingFiles(tabId: number): Promise<boolean> {
    const tab = await this.#tab(tabId);
    return [tab.script, ...tab.earlier.map((page) => page.checks)].some((checks) => checks.busy);
  }

  /** Resolves once the files being checked now are known. */
  async filesChecked(tabId: number): Promise<void> {
    const tab = await this.#tab(tabId);
    await Promise.allSettled([tab.script.settled(), ...tab.earlier.map((page) => page.checks.settled())]);
  }

  /**
   * Resolves once it is known whether a listed video has sound (1.6.2: `soundPending` is gone), after
   * `soundWaitMs` at the latest. The id the video is listed under then: two rows of one video become the
   * older one. Undefined when it is not listed any more. Looks at the row again and again, for a check
   * ends in many ways: with its page, its row or its tab. Until then the row is not evicted.
   */
  async soundChecked(tabId: number, streamId: string): Promise<string | undefined> {
    const tab = await this.#tab(tabId);
    const keys = (tab.streams.get(streamId)?.files ?? []).map((file) => file.key);
    const row = (): DetectedStream | undefined => {
      if (tab.removed) return undefined;
      return tab.streams.get(streamId) ?? keys.map((key) => this.#videoWith(tab, key)).find((stream) => stream !== undefined);
    };
    tab.soundWaits.add(row);
    try {
      for (let waited = 0; row()?.soundPending === true && waited < this.#limits.soundWaitMs; waited += SOUND_LOOK_MS) {
        await new Promise((done) => setTimeout(done, SOUND_LOOK_MS));
      }
      return row()?.id;
    } finally {
      tab.soundWaits.delete(row);
    }
  }

  /** When the list of the tab's current page started (1.2.4: frames of an earlier page are dropped). */
  async listStartedAt(tabId: number): Promise<number | undefined> {
    return (await this.#tab(tabId)).listStartedAt;
  }

  /** A copy of one stream (also by the id of a row folded into it, 1.6.2), or undefined when it is not (or no longer) listed. */
  async getStream(tabId: number, streamId: string): Promise<DetectedStream | undefined> {
    const tab = await this.#tab(tabId);
    const stream = this.#rowOf(tab, streamId);
    return stream ? structuredClone(stream) : undefined;
  }

  /**
   * Copies of one stream in any of `tabIds` (1.4.0), or of the video that has `file` among its files
   * (1.6.0: its id is that of the quality the page loaded first, another one after a reload). Tabs this worker has loaded answer from memory;
   * the others from one read of their stored lists, which loads no tab state and starts no
   * inspection (it used to load every open tab, checking again what each left pending).
   */
  async findStreams(streamId: string, tabIds: readonly number[], file?: FileRef): Promise<DetectedStream[]> {
    const find = (streams: Iterable<DetectedStream>): DetectedStream | undefined => {
      const list = [...streams];
      return (file && list.find((stream) => isVideoOf(stream, file))) ?? list.find((stream) => stream.id === streamId);
    };
    const inMemory = async (tabId: number): Promise<DetectedStream | undefined> => {
      const tab = await this.#tabs.get(tabId);
      const stream = tab && !tab.removed ? find(tab.streams.values()) : undefined;
      return stream ? structuredClone(stream) : undefined;
    };
    const found: DetectedStream[] = [];
    const unloaded: number[] = [];
    for (const tabId of tabIds) {
      if (!this.#tabs.has(tabId)) unloaded.push(tabId);
      else {
        const stream = await inMemory(tabId);
        if (stream) found.push(stream);
      }
    }
    let stored: StoredTabDetections[] = [];
    try {
      stored = await this.#store.loadMany(unloaded);
    } catch (error) {
      this.#logger?.warn('Could not read stored detections', { error: errorMessage(error) });
    }
    for (const tabId of unloaded) {
      // Loaded while the store answered: its list in memory may be newer than the one written.
      const stream = this.#tabs.has(tabId)
        ? await inMemory(tabId)
        : find(stored.find((data) => data.tabId === tabId)?.streams ?? []);
      if (stream) found.push(stream);
    }
    return found;
  }

  /** Resolves when no inspection, page-info lookup or write is outstanding (tests, shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      for (const state of this.#tabs.values()) {
        const tab = await state;
        if (tab.flushTimer !== undefined) void this.#track(this.#flushNow(tab));
      }
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  // -------------------------------------------------------------- handling

  async #handleCandidate(candidate: DetectionCandidate): Promise<void> {
    if (!parseHttpUrl(candidate.url)) return;
    const tab = await this.#tab(candidate.tabId);
    if (tab.removed || this.#isBlocked(candidate.url, candidate.requestContext)) return;
    const key = dedupeKey(candidate.url);
    const id = streamIdFor(key);
    if (candidate.match?.evidence === 'script') {
      await this.#handleScriptFile(tab, candidate, key, id);
      return;
    }
    // 1.4.0: the cheap checks first, so most candidates (segments, reloads) never wait for Chrome.
    if (!this.#belongs(tab, tab.generation, candidate.timestamp) || this.#settled(tab, candidate, key, id)) return;
    if (await this.#onBlockedPage(tab)) return;
    // Everything below runs without yielding: a duplicate candidate cannot slip in between. The tab
    // may have changed while Chrome answered, so the checks run again.
    if (!this.#belongs(tab, tab.generation, candidate.timestamp) || this.#settled(tab, candidate, key, id)) return;
    if (!candidate.match) {
      await this.#probe(tab, candidate, key, id);
      return;
    }
    this.#addStream(tab, candidate, key, id, candidate.match.protocol, candidate.match.evidence);
  }

  /** Whether the candidate needs nothing more: skipped, or a listed stream that was refreshed. */
  #settled(tab: TabState, candidate: DetectionCandidate, key: string, id: string): boolean {
    if (this.#isDismissed(tab, candidate.url, key)) return true;
    // A file of a listed video, whichever it is (1.6.0), or another link to one (1.6.2): its element may name the video.
    const video = this.#videoWith(tab, key) ?? this.#foldedInto(tab, key);
    if (video) {
      this.#refresh(tab, video, candidate);
      return true;
    }
    if (this.#isChildKey(tab, key)) return true;
    // Segments of one stream share a URL shape: once one was found to be a segment, skip the rest.
    if (candidate.match?.protocol === 'progressive' && (!candidate.progressive || tab.segmentShapes.has(urlShape(candidate.url)))) return true;
    const existing = tab.streams.get(id);
    if (existing) {
      this.#refresh(tab, existing, candidate);
      return true;
    }
    // Reloads of a live manifest: not listed, not fetched again.
    return tab.liveKeys.has(liveKey(candidate.url));
  }

  /**
   * An MP4/WebM file a player loaded by script (1.6.0). Nothing is listed until its first bytes say
   * what it is, and that waits for the manifests still being inspected: the file may be a track of
   * one of them.
   */
  async #handleScriptFile(tab: TabState, candidate: DetectionCandidate, key: string, id: string): Promise<void> {
    if (!this.#belongs(tab, tab.generation, candidate.timestamp) || this.#scriptSettled(tab, candidate, key, id)) return;
    if (await this.#onBlockedPage(tab)) return;
    if (!this.#belongs(tab, tab.generation, candidate.timestamp) || this.#scriptSettled(tab, candidate, key, id)) return;
    if (tab.script.noteRunning(key, candidate)) return;
    await this.#checkScriptFile(tab, candidate, key, id);
  }

  /** Checks a file loaded by script; it counts as being checked from the call on. */
  async #checkScriptFile(tab: TabState, candidate: DetectionCandidate, key: string, id: string): Promise<void> {
    const generation = tab.generation;
    const checks = tab.script;
    /** The page that asked for the file, once the tab moved on from it inside the same document. */
    const left = (): EarlierPage | undefined => (tab.removed ? undefined : tab.earlier.find((page) => page.checks === checks));
    const check = checks.run(key, candidate, async (newest) => {
      const manifests = [...tab.inspecting].flatMap(([other, { run }]) => (tab.streams.get(other)?.protocol === 'progressive' ? [] : [run]));
      await Promise.allSettled(manifests);
      // Looked at again when its turn comes: the page may be gone, or the file known, by then.
      const outcome = await this.#scriptLimit(async () => {
        const known = this.#belongs(tab, generation, newest().timestamp)
          ? this.#scriptSettled(tab, newest(), key, id)
          : !left() || checks.skips(candidate.url, key, this.#now(), this.#limits.retryFailedAfterMs) || this.#isPart(tab, candidate.url);
        return known ? undefined : this.#safeInspect(candidate.url, candidate.requestContext, 'script');
      });
      if (!outcome) return;
      // Requested again meanwhile, maybe by the next page of a single-page site: the newest request counts.
      const latest = newest();
      if (!this.#belongs(tab, generation, latest.timestamp)) {
        // The page was left meanwhile; a later one may play the file without asking for it again.
        const page = left();
        if (page) this.#applyLateFile(page, candidate, latest.timestamp, key, outcome);
        return;
      }
      const first = this.#belongs(tab, generation, candidate.timestamp) ? candidate : latest;
      const requestedAt = first.requestedAt ?? first.timestamp;
      this.#applyScriptFile(tab, { ...latest, timestamp: first.timestamp, requestedAt }, latest.timestamp, key, id, outcome, candidate.url);
    });
    this.#noteSoundChecks(tab);
    await check;
    // Files may have waited for this check: it could have found the other half of a video.
    if (!tab.removed) this.#regroup(tab);
  }

  /** Whether a file loaded by script needs no check: known (then it is refreshed), ruled out, or a part of a listed stream. */
  #scriptSettled(tab: TabState, candidate: DetectionCandidate, key: string, id: string): boolean {
    if (this.#isDismissed(tab, candidate.url, key)) return true;
    // Any link to a file of a listed video: its newest signature counts, like the first link's.
    const entry = tab.streams.get(id);
    const known = this.#videoWith(tab, key) ?? (entry?.files ? undefined : entry) ?? this.#foldedInto(tab, key) ?? this.#bringFileOf(tab, key);
    if (known) {
      this.#refresh(tab, known, candidate);
      return true;
    }
    if (this.#isChildKey(tab, key)) return true;
    const track = tab.trackFiles.find((file) => isLinkOf(file, key));
    if (track) {
      track.lastSeen = Math.max(track.lastSeen, candidate.timestamp);
      if (track.url !== candidate.url) {
        track.url = candidate.url;
        if (!isEmptyRequestContext(candidate.requestContext)) track.requestContext = candidate.requestContext;
        this.#markDirty(tab);
      }
      return true;
    }
    if (tab.script.skips(candidate.url, key, this.#now(), this.#limits.retryFailedAfterMs)) return true;
    return this.#isPart(tab, candidate.url);
  }

  /** Whether a file is a part of an HLS or DASH stream of the document. */
  #isPart(tab: TabState, url: string): boolean {
    return [...tab.streams.values(), ...tab.goneStreams].some((stream) => isPartOf(stream, url));
  }

  /** What the check of a file found after its page was left (1.6.0). */
  #applyLateFile({ checks, files }: EarlierPage, candidate: DetectionCandidate, lastSeen: number, key: string, outcome: InspectionOutcome): void {
    if (outcome.kind !== 'progressive' || !outcome.info.tracks || isBlockedUrl(outcome.finalUrl)) {
      if (outcome.kind === 'not-manifest' && outcome.segment === true) checks.addSegmentShape(candidate.url);
      checks.refuse(key, this.#now(), outcome.kind === 'failed');
      return;
    }
    const file = trackFileOf(candidate, lastSeen, key, outcome.info, outcome.finalUrl, checks.found(key));
    const same = file.info.print === undefined ? undefined : files.find((other) => other.info.print === file.info.print);
    if (same) same.otherKeys = withOtherKey(same.otherKeys, key);
    else if (files.length < MAX_TRACK_FILES) files.push(file);
  }

  /**
   * The videos that pages before loaded since `since` (the document's start) and that may be listed on
   * this page too: not removed here, nor in its list under another entry. The newest entry of each.
   */
  #earlierVideos(tab: TabState, since: number): EarlierVideo[] {
    const site = parseHttpUrl(this.#listKey(tab) ?? '')?.origin;
    const rows = new Map<string, DetectedStream>();
    for (const page of tab.pages.toReversed()) {
      // Pages opened without a new document are of one site.
      if (site === undefined || parseHttpUrl(page.key)?.origin !== site) continue;
      for (const stream of page.streams) if (stream.firstSeen >= since && !rows.has(stream.id)) rows.set(stream.id, stream);
    }
    const files: TrackFile[] = [];
    for (const file of [...[...rows.values()].flatMap((row) => row.files ?? []), ...tab.earlier.flatMap((page) => page.files)]) {
      if (!files.some((known) => isFile(known, { key: file.key, print: file.info.print }))) files.push(file);
    }
    // Removed on one page, and still in the list of another: a removal lasts until the tab moves on.
    const removed = new Set(tab.earlier.flatMap((page) => page.removed).filter((file) => !files.some((known) => isFile(known, { key: file.key, print: file.info.print }))));
    const unknown = tab.earlier.flatMap((page) => page.checks.unknownFiles());
    // One file may be on several pages under several links (1.6.2): the newest row of it.
    const prints = new Set(files.map((file) => file.info.print));
    const isNew = ({ progressive }: DetectedStream): boolean => progressive?.print === undefined || (!prints.has(progressive.print) && prints.add(progressive.print).size > 0);
    const videos: EarlierVideo[] = [...rows.values()].filter((row) => row.files === undefined && isNew(row)).map((row) => ({ row }));
    for (const group of groupVideoFiles([...files, ...removed], unknown).videos) {
      if (!group.listed || group.files.some((file) => removed.has(file))) continue;
      const row = [...rows.values()].find((other) => other.files?.some((file) => hasPicture(file) && group.files.includes(file)) === true);
      videos.push({ ...(row ? { row } : {}), files: group.files });
    }
    return videos.filter(({ row, files: own }) => {
      const print = own === undefined ? row?.progressive?.print : undefined;
      if (print !== undefined && this.#withPrint(tab, print) !== undefined) return false;
      if ([print, ...(own ?? []).map((file) => file.info.print)].some((known) => known !== undefined && tab.dismissedKeys.has(printMark(known)))) return false;
      // Another file may share a link of a row whose print is known.
      const keys = [...(row ? [row.dedupeKey, ...(own === undefined && print === undefined ? (row.childKeys ?? []) : [])] : []), ...(own ?? []).flatMap((file) => [file.key, ...(file.otherKeys ?? [])])];
      return !keys.some((key) => tab.dismissedKeys.has(key) || tab.streams.has(streamIdFor(key)) || this.#isChildKey(tab, key));
    });
  }

  /**
   * The video of a page before this file belongs to, listed here too: a player may go on with the
   * picture of a video whose sound it loaded on the page before. Only a video with sound: a picture
   * alone is checked again, for the page may ask for its sound at the same moment. Not after a new
   * document: it loads everything again, and the links kept may have expired.
   */
  #bringFileOf(tab: TabState, key: string): DetectedStream | undefined {
    const since = tab.documentStart;
    const holds = (files: readonly TrackFile[] | undefined): boolean => files?.some((file) => isLinkOf(file, key)) === true;
    if (since === undefined || !(tab.earlier.some((page) => holds(page.files)) || tab.pages.some((page) => page.streams.some((stream) => holds(stream.files))))) return undefined;
    const video = this.#earlierVideos(tab, since).find(({ files }) => holds(files) && files?.some(hasSound) === true);
    return video && this.#bring(tab, video);
  }

  /** Lists a video of a page before (1.2.1) on this page too; it stays in the list of its own. */
  #bring(tab: TabState, video: EarlierVideo): DetectedStream | undefined {
    const files = video.files && structuredClone(video.files);
    let stream: DetectedStream | undefined;
    if (video.row) {
      stream = structuredClone(video.row);
      // The page before gave these, but for the title of the element that plays it, or of its post.
      if (stream.titleFrom === undefined) delete stream.title;
      delete stream.pageTitle;
      delete stream.durationHint;
      if (tab.pageUrl !== undefined) stream.pageUrl = tab.pageUrl;
      tab.streams.set(stream.id, stream);
      this.#trim(tab);
      this.#applySubtitles(tab, stream);
      this.#schedulePageInfo(tab, stream.id, true);
    } else if (files) {
      stream = this.#addVideo(tab, { files, listed: true });
    }
    if (stream && files) this.#applyFiles(tab, stream, files);
    this.#noteSoundChecks(tab);
    // What this page asked for of it is no file of its own.
    tab.trackFiles = tab.trackFiles.filter((file) => files?.some((own) => isLinkOf(own, file.key)) !== true);
    this.#markDirty(tab);
    return stream;
  }

  /** The listed video one of whose files (loaded by script, 1.6.0) has this link. */
  #videoWith(tab: TabState, key: string): DetectedStream | undefined {
    for (const stream of tab.streams.values()) if (stream.files?.some((file) => isLinkOf(file, key))) return stream;
    return undefined;
  }

  /** The row of a file under one of its other links (1.6.2); one listed under the link itself comes first. */
  #foldedInto(tab: TabState, key: string): DetectedStream | undefined {
    const own = tab.streams.get(streamIdFor(key));
    if (own?.protocol === 'progressive' && !own.files) return own;
    for (const stream of tab.streams.values()) if (stream.protocol === 'progressive' && !stream.files && stream.childKeys?.includes(key)) return stream;
    return undefined;
  }

  /**
   * A row by its id, or by that of a row folded into it (1.6.2): the popup's list may be a moment old.
   * `withFiles`: also into a video with several files, where the quality asked for has another id.
   */
  #rowOf(tab: TabState, id: string, withFiles = false): DetectedStream | undefined {
    return tab.streams.get(id) ?? [...tab.streams.values()].find((stream) => stream.protocol === 'progressive' && (withFiles || !stream.files) && stream.childKeys?.some((key) => streamIdFor(key) === id));
  }

  /** The listed video that has a file with this print. */
  #withPrint(tab: TabState, print: string): DetectedStream | undefined {
    return [...tab.streams.values()].find((stream) => (stream.files ? stream.files.some((file) => file.info.print === print) : stream.progressive?.print === print));
  }

  /** What the check of a file loaded by script found at `checked`; `candidate.timestamp`: when it was first requested. */
  #applyScriptFile(tab: TabState, candidate: DetectionCandidate, lastSeen: number, key: string, id: string, outcome: InspectionOutcome, checked: string): void {
    if (outcome.kind !== 'progressive' || !outcome.info.tracks || isBlockedUrl(outcome.finalUrl)) {
      if (outcome.kind === 'not-manifest' && outcome.segment === true) tab.script.addSegmentShape(candidate.url);
      tab.script.refuse(key, this.#now(), outcome.kind === 'failed');
      if (outcome.kind === 'not-manifest' || outcome.kind === 'failed') {
        this.#logger?.debug('Ignoring a file loaded by script', { url: candidate.url, reason: englishOf(outcome.reason) });
      }
      return;
    }
    const moment = tab.script.found(key);
    // Listed, folded or found to be a stream's part while it was checked.
    if (this.#scriptSettled(tab, candidate, key, id)) return;
    const { info, finalUrl } = outcome;
    const marks = dismissedMarks(candidate.url, info);
    if (marks.some((mark) => tab.dismissedKeys.has(mark))) {
      this.#dismissLinks(tab, [key], info.print, checked);
      return;
    }
    if (this.#isRemovedFile(tab, key, info.print)) {
      tab.dismissedKeys.add(addressMark(checked));
      return;
    }
    // The same file under another link: one entry, with the newest link.
    const files = [...tab.trackFiles, ...[...tab.streams.values()].flatMap((stream) => stream.files ?? [])];
    const same = info.print === undefined ? undefined : files.find((file) => file.info.print === info.print);
    if (same) {
      same.otherKeys = withOtherKey(same.otherKeys, key);
      for (const stream of tab.streams.values()) if (stream.files?.includes(same)) this.#noteLinks(stream, stream.files);
      this.#scriptSettled(tab, { ...candidate, timestamp: lastSeen }, key, id);
      this.#markDirty(tab);
      return;
    }
    tab.trackFiles.push(trackFileOf(candidate, lastSeen, key, info, finalUrl, moment));
    this.#regroup(tab);
    if (tab.trackFiles.length > MAX_TRACK_FILES) {
      const oldest = tab.trackFiles.reduce((a, b) => (b.lastSeen < a.lastSeen ? b : a));
      tab.trackFiles = tab.trackFiles.filter((file) => file !== oldest);
    }
    this.#markDirty(tab);
  }

  /**
   * Checks what the page asked for together with a picture file and has no answer to (1.6.1). A feed
   * scrolled fast cuts off the requests of the video it leaves; when the picture was answered and the
   * sound was not, nothing else says that the video has sound.
   */
  #askForSounds(tab: TabState): void {
    const silent = [...tab.streams.values()].filter((stream) => stream.files !== undefined && !stream.files.some(hasSound));
    const pictures = [...tab.trackFiles, ...silent.flatMap((stream) => stream.files ?? [])].filter((file) => isLoaded(file) && hasPicture(file) && !hasSound(file));
    if (pictures.length === 0) return;
    for (const request of this.#unansweredRequests?.(tab.tabId) ?? []) {
      const fitting = pictures.filter((file) => isLikelyHalfOf(file, request) && this.#belongs(tab, tab.generation, file.firstSeen));
      const url = withoutByteRange(request.url);
      const key = dedupeKey(url);
      if (fitting.length === 0 || this.#isBlocked(url, request.requestContext)) continue;
      const known =
        this.#isDismissed(tab, url, key) || this.#videoWith(tab, key) !== undefined || tab.trackFiles.some((file) => isLinkOf(file, key)) || this.#isChildKey(tab, key);
      if (known || tab.script.isRunning(key) || tab.script.skips(url, key, this.#now(), this.#limits.retryFailedAfterMs) || this.#isPart(tab, url)) continue;
      const picture = fitting.find((file) => tab.script.askOnce(key, file.key));
      if (!picture) continue;
      const candidate: DetectionCandidate = {
        tabId: tab.tabId,
        frameId: request.frameId,
        url,
        match: { protocol: 'progressive', evidence: 'script' },
        requestContext: request.requestContext,
        // Of the list its picture is in.
        timestamp: picture.firstSeen,
        requestedAt: request.at,
      };
      void this.#track(this.#checkScriptFile(tab, candidate, key, streamIdFor(key)));
    }
  }

  /**
   * Marks the videos whose sound may be among the files being checked (1.6.1), also those that have a
   * whole file beside a picture without sound (1.6.2), and puts their qualities in the order of that.
   */
  #noteSoundChecks(tab: TabState): void {
    for (const stream of tab.streams.values()) {
      const files = stream.files ?? [];
      const pending =
        lacksSound(files) && files.some((file) => tab.pageReads.soundFor.has(file.key) || (hasPicture(file) && !hasSound(file) && tab.script.mayComplete(file)));
      if (pending === (stream.soundPending === true)) continue;
      if (pending) stream.soundPending = true;
      else delete stream.soundPending;
      if (stream.media) stream.media.variants = bestFirst(stream.media.variants, pending);
      this.#markDirty(tab);
    }
  }

  /**
   * Makes the listed videos follow the files loaded by script (1.6.0): which files are one video is
   * decided again from all of them. A video keeps its entry (its id, title and picture) while a picture
   * file of it stays with it; entries that turn out to be one video become the older one.
   */
  #regroup(tab: TabState): void {
    this.#askForSounds(tab);
    const files = [...[...tab.streams.values()].flatMap((stream) => stream.files ?? []), ...tab.trackFiles, ...tab.removedFiles];
    if (tagGroups(files, tab.pageFiles)) this.#markDirty(tab);
    this.#groupFiles(tab);
    this.#noteSoundChecks(tab);
  }

  #groupFiles(tab: TabState): void {
    const rows = [...tab.streams.values()].filter((stream) => stream.files !== undefined).sort((a, b) => a.firstSeen - b.firstSeen);
    if (rows.length === 0 && tab.trackFiles.length === 0) return;
    const removed = new Set(tab.removedFiles);
    const { videos, rest } = groupVideoFiles([...rows.flatMap((row) => row.files ?? []), ...tab.trackFiles, ...removed], tab.script.unknownFiles());
    const left = new Set(rows);
    const waiting: TrackFile[] = [];
    // By picture, never by sound alone: a sound moves to another video when a pair is corrected.
    const holds = (video: VideoGroup, row: DetectedStream, own: boolean): boolean =>
      video.files.some((file) => hasPicture(file) && (own ? file.key === row.dedupeKey : row.files?.includes(file) === true));
    const rowOf = (video: VideoGroup): DetectedStream | undefined =>
      rows.find((row) => left.has(row) && holds(video, row, true)) ??
      rows.find((row) => left.has(row) && holds(video, row, false) && !videos.some((other) => other !== video && holds(other, row, true)));
    const listed: { video: VideoGroup; row: DetectedStream | undefined }[] = [];
    for (const video of videos) {
      if (video.files.some((file) => removed.has(file))) {
        waiting.push(...video.files);
        continue;
      }
      // The page's word alone makes no video (1.6.1).
      if (!video.files.some((file) => isLoaded(file) && hasPicture(file))) {
        waiting.push(...video.files);
        continue;
      }
      const row = rowOf(video);
      // Not listed as a video without sound while its sound file may still be waiting for its check.
      const unsure = !video.listed || (tab.script.busy && mediaOfFiles(video.files).variants.every((variant) => variant.silent === true));
      if (!row && unsure) {
        waiting.push(...video.files);
        continue;
      }
      if (row) left.delete(row);
      listed.push({ video, row });
    }
    tab.trackFiles = [...rest, ...waiting].filter((file) => !removed.has(file) && isLoaded(file));
    for (const row of left) {
      tab.streams.delete(row.id);
      this.#markDirty(tab);
    }
    for (const { video, row } of listed) {
      const stream = row ?? this.#addVideo(tab, video);
      if (!stream) {
        tab.trackFiles.push(...video.files.filter(isLoaded));
        continue;
      }
      this.#applyFiles(tab, stream, video.files);
      // Rows that turned out to be this video: what they say of it stays (1.6.2).
      for (const merged of left) {
        const owner = listed.find((other) => holds(other.video, merged, true)) ?? listed.find((other) => holds(other.video, merged, false));
        if (owner?.video === video) this.#adoptRow(tab, stream, merged);
      }
    }
  }

  /** A new entry for files loaded by script that are one video. */
  #addVideo(tab: TabState, { files }: VideoGroup): DetectedStream | undefined {
    const first = files.find((file) => isLoaded(file) && hasPicture(file) && !tab.streams.has(streamIdFor(file.key)));
    if (!first) return undefined;
    const { frameId, url, requestContext, firstSeen } = first;
    const candidate: DetectionCandidate = { tabId: tab.tabId, frameId, url, requestContext, timestamp: firstSeen };
    return this.#addStream(tab, candidate, first.key, streamIdFor(first.key), 'progressive', 'script', false);
  }

  /** Lists a video's files as its qualities; the entry's own link is the best quality's. */
  #applyFiles(tab: TabState, stream: DetectedStream, files: TrackFile[]): void {
    const media = mediaOfFiles(files, stream.soundPending);
    const loaded = files.filter(isLoaded);
    // Of what the player loaded: the entry's own link is asked for with cookies (previews).
    const best = fileOfVariant(loaded, mediaOfFiles(loaded).variants[0]?.id ?? '');
    if (!best) return;
    const known = stream.files;
    // The same files may still make other qualities, once the page's data says that they are one video (1.6.1).
    if (known?.length === files.length && files.every((file) => known.includes(file)) && sameQualities(stream.media, media)) return;
    stream.files = files;
    stream.url = best.url;
    stream.requestContext = best.requestContext;
    stream.progressive = best.info;
    stream.media = media;
    this.#applySubtitles(tab, stream);
    this.#noteLinks(stream, files);
    stream.firstSeen = Math.min(...files.map((file) => file.firstSeen));
    stream.lastSeen = Math.max(stream.lastSeen, ...files.map((file) => file.lastSeen));
    stream.status = 'ready';
    delete stream.statusMessage;
    stream.inspectedAt = this.#now();
    // A media element may have loaded one of them before the player's script did, also under another link (1.6.2).
    this.#foldRowsOfFiles(tab, stream);
    this.#markDirty(tab);
  }

  /** Rows of media elements' files that are among this video's files become part of it. */
  #foldRowsOfFiles(tab: TabState, video: DetectedStream): void {
    for (const row of [...tab.streams.values()]) {
      const file = row === video || row.files || row.protocol !== 'progressive' ? undefined : video.files?.find((own) => isFileOfRow(own, row));
      if (file) this.#foldIntoFile(tab, video, file, row);
    }
  }

  /**
   * The row of a media element's file that is one of a video's files: its links are that file's too. One
   * that signs a new address each time outlives the player's own (`#useBetterLink`).
   */
  #foldIntoFile(tab: TabState, video: DetectedStream, file: TrackFile, row: DetectedStream): void {
    if (row.progressive?.redirects === true && file.info.redirects !== true && isLoaded(file)) {
      const isListed = file.url === video.url;
      // What the server allows depends on the link; the tracks were read for the file only.
      const info: ProgressiveInfo = { ...file.info, ...row.progressive };
      if (row.progressive.needsContext !== true) delete info.needsContext;
      Object.assign(file, { url: row.url, requestContext: row.requestContext, info });
      if (isListed) Object.assign(video, { url: file.url, requestContext: file.requestContext, progressive: info });
    }
    for (const key of [row.dedupeKey, ...(row.childKeys ?? [])]) if (!isLinkOf(file, key)) file.otherKeys = withOtherKey(file.otherKeys, key);
    this.#noteLinks(video, video.files ?? []);
    this.#adoptRow(tab, video, row);
  }

  /** `row` is the video of `kept` under another link: it leaves the list, and what it says of the video stays. */
  #adoptRow(tab: TabState, kept: DetectedStream, row: DetectedStream): void {
    tab.streams.delete(row.id);
    kept.lastSeen = Math.max(kept.lastSeen, row.lastSeen);
    kept.evidence = [...new Set([...kept.evidence, ...row.evidence])];
    if (row.title !== undefined && titleRank(row) > titleRank(kept)) {
      kept.title = row.title;
      if (row.titleFrom === undefined) delete kept.titleFrom;
      else kept.titleFrom = row.titleFrom;
    }
    if (kept.pageTitle === undefined && row.pageTitle !== undefined) kept.pageTitle = row.pageTitle;
    if (kept.durationHint === undefined && row.durationHint !== undefined) kept.durationHint = row.durationHint;
    // The `<track>`s of its element.
    if (kept.domSubtitles === undefined && row.domSubtitles) this.#setDomSubtitles(tab, kept, row.domSubtitles);
    this.#markDirty(tab);
  }

  /** Folds every link of the video's files under its entry, so none is listed on its own. */
  #noteLinks(stream: DetectedStream, files: readonly TrackFile[]): void {
    const childKeys = [...new Set(files.flatMap((file) => [file.key, ...(file.otherKeys ?? [])]))].filter((key) => key !== stream.dedupeKey);
    if (childKeys.length > 0) stream.childKeys = childKeys;
    else delete stream.childKeys;
  }

  /** Files loaded by script that turn out to be parts of a stream (its manifest was read after them). */
  #dropParts(tab: TabState, stream: StreamParts): void {
    for (const other of [...tab.streams.values()]) {
      if (other.files === undefined || !onlyLoadedByScript(other) || !other.files.some((file) => isPartOf(stream, file.url))) continue;
      // What is left of it, if anything, is grouped again.
      tab.trackFiles.push(...other.files);
      tab.streams.delete(other.id);
    }
    tab.trackFiles = tab.trackFiles.filter((file) => !isPartOf(stream, file.url));
    this.#regroup(tab);
  }

  async #handleSubtitleFile(file: SubtitleFileCandidate): Promise<void> {
    const inspect = this.#inspectSubtitle;
    if (!inspect || !parseHttpUrl(file.url)) return;
    const tab = await this.#tab(file.tabId);
    if (tab.removed || this.#isBlocked(file.url, file.requestContext)) return;
    if ((await this.#onBlockedPage(tab)) || !this.#belongsSubtitle(tab, tab.subtitleGeneration, file.timestamp)) return;
    const key = dedupeKey(file.url);
    if (tab.subtitleKeys.has(key)) {
      // The same file again, maybe with a fresh token: keep the newest link.
      const known = tab.subtitleFiles.find((track) => track.url !== undefined && dedupeKey(track.url) === key);
      if (known && known.url !== file.url) {
        known.url = file.url;
        for (const stream of tab.streams.values()) this.#applySubtitles(tab, stream);
        this.#markDirty(tab);
      }
      return;
    }
    // Numbered files of one shape on a page whose video has subtitle renditions: that rendition's
    // segments (those without X-TIMESTAMP-MAP pass the content check), not files of their own.
    const shape = urlShape(file.url);
    if (tab.subtitleRunShapes.has(shape)) return;
    const hasRenditions = [...tab.streams.values()].some((stream) => stream.media?.subtitleTracks?.some((track) => track.url === undefined));
    if (hasRenditions && [...tab.subtitleKeys].some((known) => urlShape(known) === shape)) {
      tab.subtitleRunShapes.add(shape);
      const before = tab.subtitleFiles.length;
      tab.subtitleFiles = tab.subtitleFiles.filter((track) => track.url === undefined || urlShape(track.url) !== shape);
      if (tab.subtitleFiles.length !== before) {
        for (const stream of tab.streams.values()) this.#applySubtitles(tab, stream);
        this.#markDirty(tab);
      }
      return;
    }
    if (tab.subtitleChecks >= this.#limits.maxSubtitleChecksPerPage) return;
    tab.subtitleKeys.add(key);
    tab.subtitleChecks += 1;
    // Only a navigation drops page files: clearing the list (which also starts a new generation) keeps them.
    const generation = tab.subtitleGeneration;
    let result: SubtitleFileInspection;
    try {
      result = await this.#limit(() => inspect(file.url, file.requestContext));
    } catch (error) {
      result = { ok: false, reason: errorMessage(error), transient: true };
    }
    if (!this.#belongsSubtitle(tab, generation, file.timestamp)) return;
    // Checked across a page change: the new page's list started without it.
    tab.subtitleKeys.add(key);
    if (!result.ok) {
      // A file that could not be fetched is checked again when the page loads it again.
      if (result.transient) tab.subtitleKeys.delete(key);
      this.#logger?.debug('Ignoring a WebVTT file', { url: file.url, reason: englishOf(result.reason) });
      return;
    }
    if (tab.subtitleRunShapes.has(shape)) return;
    // Full: the oldest file goes (a single-page site's earlier videos); ids are never reused.
    while (tab.subtitleFiles.length >= this.#limits.maxSubtitleFilesPerTab) tab.subtitleFiles.shift();
    const track: SubtitleTrackSummary = {
      id: `${PAGE_SUBTITLE_PREFIX}${tab.nextSubtitleId}`,
      name: pageSubtitleName(tab.subtitleFiles, file.url, result.language),
      isDefault: false,
      url: file.url,
    };
    tab.nextSubtitleId += 1;
    tab.subtitleSeen.set(track.id, file.timestamp);
    if (result.language !== undefined) track.language = result.language;
    tab.subtitleFiles.push(track);
    for (const stream of tab.streams.values()) this.#applySubtitles(tab, stream);
    this.#markDirty(tab);
    if (result.cues && result.cues.length > 0) this.#checkCues(tab, track.id, file.frameId, result.cues, 0);
  }

  /**
   * Asks the player that loaded a page subtitle file (its frame, then the top
   * frame) which cues it shows, and records how far it moved the file's
   * times. Players add the cues some time after loading the file, so this is
   * tried a few times; once the cues are found (shifted or not) it stops.
   */
  #checkCues(tab: TabState, id: string, frameId: number, cues: readonly PageCue[], attempt: number): void {
    const read = this.#readTextTracks;
    const delay = this.#cueCheckDelaysMs[attempt];
    if (!read || delay === undefined) return;
    const generation = tab.subtitleGeneration;
    setTimeout(() => {
      void this.#track(
        (async () => {
          const current = () => tab.subtitleGeneration === generation && !tab.removed && tab.subtitleFiles.some((track) => track.id === id);
          if (!current()) return;
          let offsetSec: number | undefined;
          for (const frame of frameId === 0 ? [0] : [frameId, 0]) {
            const tracks = await read(tab.tabId, frame).catch(() => []);
            offsetSec = cueOffsetSec(cues, tracks);
            if (offsetSec !== undefined) break;
          }
          if (!current()) return;
          if (offsetSec === undefined) {
            this.#checkCues(tab, id, frameId, cues, attempt + 1);
            return;
          }
          const track = tab.subtitleFiles.find((candidate) => candidate.id === id);
          if (!track || offsetSec === 0 || track.offsetSec === offsetSec) return;
          track.offsetSec = offsetSec;
          this.#logger?.debug('A page subtitle file is shifted by its player', { id, offsetSec });
          for (const stream of tab.streams.values()) this.#applySubtitles(tab, stream);
          this.#markDirty(tab);
        })(),
      );
    }, delay);
  }

  #refresh(tab: TabState, stream: DetectedStream, candidate: DetectionCandidate): void {
    stream.lastSeen = Math.max(stream.lastSeen, candidate.timestamp);
    let changed = false;
    const key = dedupeKey(candidate.url);
    // A file with several links (1.6.2) is asked for with the one the server answered last, unless its link signs a new one each time.
    const file = stream.files?.find((other) => isLinkOf(other, key));
    const asked = stream.files ? file && { url: file.url, info: file.info } : { url: stream.url, info: stream.progressive };
    const isLasting = asked?.info?.redirects === true && dedupeKey(asked.url) !== key;
    const isOwnLink = !isLasting && (stream.files !== undefined || dedupeKey(stream.url) === key || candidate.match?.evidence !== 'dom');
    if (stream.files) {
      // One of the video's files (1.6.0): its own link is renewed, and the entry's when it is the listed one.
      if (file?.named !== undefined) {
        // An element naming it is the page's word too; a request for it makes it the player's own (1.6.1).
        if (candidate.match?.evidence !== 'dom') {
          delete file.named;
          file.url = candidate.url;
          file.lastSeen = Math.max(file.lastSeen, candidate.timestamp);
          if (!isEmptyRequestContext(candidate.requestContext)) file.requestContext = candidate.requestContext;
          // The entry's own link may be this one now.
          const files = stream.files;
          delete stream.files;
          this.#applyFiles(tab, stream, files);
          stream.files ??= files;
          changed = true;
        }
      } else if (file) {
        file.lastSeen = Math.max(file.lastSeen, candidate.timestamp);
        // Another link of the file may be the page's word alone (`#addNamed`): an element that names it proves nothing.
        if (!isLasting && (candidate.match?.evidence !== 'dom' || key === file.key)) {
          const isListed = file.url === stream.url;
          changed = file.url !== candidate.url;
          file.url = candidate.url;
          if (!isEmptyRequestContext(candidate.requestContext) && candidate.match?.evidence !== 'dom') file.requestContext = candidate.requestContext;
          if (isListed) stream.url = candidate.url;
        }
      }
    } else if (isOwnLink && stream.url !== candidate.url) {
      stream.url = candidate.url;
      changed = true;
    }
    // A DOM report only guesses the Referer; it never replaces a context seen on the network.
    const guessed = candidate.match?.evidence === 'dom' && stream.evidence.some((evidence) => evidence !== 'dom');
    if (
      !guessed &&
      isOwnLink &&
      !isEmptyRequestContext(candidate.requestContext) &&
      requestContextKey(stream.requestContext) !== requestContextKey(candidate.requestContext)
    ) {
      stream.requestContext = candidate.requestContext;
      changed = true;
    }
    const evidence = candidate.match?.evidence;
    if (evidence !== undefined && !stream.evidence.includes(evidence)) {
      stream.evidence = [...stream.evidence, evidence];
      changed = true;
    }
    // An element at a key that leaves out its token, and that is only one of the row's other links, may play another video.
    const isUnsure =
      candidate.match?.evidence === 'dom' && key !== stream.dedupeKey && key !== file?.key && candidate.url !== (file ?? stream).url && !isWholeLink(candidate.url, key);
    // The element's own title wins over frame-level titles, also when the element's request was seen first
    // (a media element loads its file before the content script's debounced DOM scan reports it).
    if (!isUnsure && candidate.title !== undefined && (stream.title !== candidate.title || stream.titleFrom !== 'element')) {
      stream.title = candidate.title;
      stream.titleFrom = 'element';
      changed = true;
    }
    // An element with another of its links that has no `<track>` says nothing about the one that has.
    if (!isUnsure && candidate.subtitles && (isOwnLink || candidate.subtitles.length > 0) && this.#setDomSubtitles(tab, stream, candidate.subtitles)) changed = true;
    if (!changed) return;
    this.#markDirty(tab);
    // A fresh URL or context (e.g. a re-signed link after expiry) is worth another inspection.
    const sinceLastTry = this.#now() - (stream.inspectedAt ?? 0);
    if (stream.status === 'error' && sinceLastTry >= this.#limits.retryFailedAfterMs) {
      stream.status = 'pending';
      delete stream.statusMessage;
      this.#scheduleInspection(tab, stream.id);
    }
  }

  async #probe(tab: TabState, candidate: DetectionCandidate, key: string, id: string): Promise<void> {
    const shape = urlShape(candidate.url);
    if (tab.probedShapes.has(shape) || tab.probes >= this.#limits.maxProbesPerPage) return;
    tab.probedShapes.add(shape);
    tab.probes += 1;
    const generation = tab.generation;
    const outcome = await this.#limit(() => this.#safeInspect(candidate.url, candidate.requestContext, 'manifest'));
    if (!this.#belongs(tab, generation, candidate.timestamp) || outcome.kind !== 'manifest') return;
    // Only negative results are cached by shape; another manifest may share this one's shape.
    tab.probedShapes.delete(shape);
    if (outcome.info.live) {
      this.#forgetLive(tab, candidate.url, outcome.info);
      return;
    }
    if (tab.streams.has(id) || this.#isChildKey(tab, key) || this.#isDismissed(tab, candidate.url, key)) return;
    const stream = this.#addStream(tab, candidate, key, id, outcome.info.protocol, 'content', false);
    this.#applyManifest(tab, stream, outcome.info);
  }

  #addStream(
    tab: TabState,
    candidate: DetectionCandidate,
    key: string,
    id: string,
    protocol: MediaProtocol,
    evidence: DetectionEvidence,
    inspect = true,
  ): DetectedStream {
    const stream: DetectedStream = {
      id,
      tabId: tab.tabId,
      frameId: candidate.frameId,
      protocol,
      url: candidate.url,
      dedupeKey: key,
      evidence: [evidence],
      status: 'pending',
      requestContext: candidate.requestContext,
      firstSeen: candidate.timestamp,
      lastSeen: candidate.timestamp,
    };
    if (tab.pageUrl !== undefined) stream.pageUrl = tab.pageUrl;
    if (candidate.title !== undefined) {
      stream.title = candidate.title;
      stream.titleFrom = 'element';
    }
    if (protocol === 'progressive' && candidate.progressive) stream.progressive = { ...candidate.progressive };
    if (candidate.subtitles) this.#setDomSubtitles(tab, stream, candidate.subtitles);
    tab.streams.set(id, stream);
    this.#trim(tab);
    // A new video (on a single-page site, maybe the next one) may bring its own subtitle files.
    tab.subtitleChecks = 0;
    this.#markDirty(tab);
    if (inspect) this.#scheduleInspection(tab, id);
    this.#schedulePageInfo(tab, id);
    return stream;
  }

  /**
   * At most `maxStreamsPerTab` videos (1.6.1: 50): the least recently asked for leave first, never one
   * `keptStreams` names, nor the newest found. A moment later, as which video is watched is asked of
   * the page.
   */
  #trim(tab: TabState): void {
    if (tab.trimming || tab.removed || tab.streams.size <= this.#limits.maxStreamsPerTab) return;
    tab.trimming = true;
    const generation = tab.generation;
    void this.#track(
      (async () => {
        const kept = await this.#kept(tab);
        if (!this.#isCurrent(tab, generation)) return;
        this.#markJunk(tab);
        const rows = [...tab.streams.values()];
        const excess = rows.length - this.#limits.maxStreamsPerTab;
        if (excess > 0) this.#evict(tab, removable(rows, kept, new Set(rows.slice(-1))).slice(0, excess));
      })().finally(() => {
        tab.trimming = false;
        // The tab moved on meanwhile: its new list is looked at on its own.
        if (!this.#isCurrent(tab, generation)) this.#trim(tab);
      }),
    );
  }

  async #kept(tab: TabState): Promise<(stream: DetectedStream) => boolean> {
    const { tabId } = tab;
    try {
      const kept = await this.#keptStreams?.(tabId);
      // Also one a download waits for (1.6.2): it has no task yet.
      return (stream) => kept?.(stream) === true || [...tab.soundWaits].some((row) => row() === stream);
    } catch (error) {
      // Which have an unfinished download is not known: nothing leaves this time.
      this.#logger?.debug('Could not tell which videos to keep', { tabId, error: errorMessage(error) });
      return () => true;
    }
  }

  /** Videos leave the list to make room; their files are still recognised as theirs. */
  #evict(tab: TabState, streams: readonly DetectedStream[]): void {
    if (streams.length === 0) return;
    for (const stream of streams) tab.streams.delete(stream.id);
    tab.goneStreams = withGoneStreams(tab.goneStreams, streams);
    this.#noteSoundChecks(tab);
    this.#markDirty(tab);
  }

  #scheduleInspection(tab: TabState, id: string): void {
    const inspecting = tab.inspecting;
    if (inspecting.has(id)) return;
    const generation = tab.generation;
    const masters = this.#possibleMasters(tab, id);
    const run = this.#track(
      (async () => {
        try {
          // 1.4.0: a player requests its variant and rendition playlists while the master is still being
          // checked. Once the master is in, they are folded under it and never fetched (the master's own
          // check reads its first variant through the adapter's cache). Waited for outside the limiter:
          // a slot held while waiting could be the one the master needs.
          if (masters.length > 0) await Promise.allSettled(masters);
          // Looked up when its turn comes, and applied before the slot is freed: an entry dropped while
          // it waited (a live reload, a playlist folded under its master, a navigation) is not fetched.
          await this.#limit(async () => {
            const stream = tab.streams.get(id);
            if (!stream || !this.#isCurrent(tab, generation)) return;
            const kind: InspectionKind = stream.protocol === 'progressive' ? 'progressive' : 'manifest';
            const { url } = stream;
            const outcome = await this.#safeInspect(url, stream.requestContext, kind);
            if (!this.#isCurrent(tab, generation)) return;
            const latest = tab.streams.get(id);
            if (latest) this.#applyOutcome(tab, latest, outcome, url);
          });
        } finally {
          inspecting.delete(id);
        }
        // Asked for meanwhile at an address that may lead to another file (`#applyProgressive`).
        if (this.#isCurrent(tab, generation) && tab.streams.get(id)?.status === 'pending') this.#scheduleInspection(tab, id);
      })(),
    );
    inspecting.set(id, { run, waits: masters.length > 0 });
  }

  /**
   * Inspections already running or queued that may be the HLS master of the stream's playlist: HLS
   * playlists on the same origin whose directory holds it (variants sit beside or below their
   * master), at another path (`playlist.m3u8?id=1`, `?id=2` are separate videos), and not waiting
   * themselves (no chain: playlists of one directory wait for the first one only). Independent
   * masters in other directories (a grid of previews) are not held back.
   */
  #possibleMasters(tab: TabState, id: string): Promise<void>[] {
    const stream = tab.streams.get(id);
    const child = stream?.protocol === 'hls' ? parseHttpUrl(stream.url) : null;
    if (!child) return [];
    const masters: Promise<void>[] = [];
    for (const [otherId, { run, waits }] of tab.inspecting) {
      const other = tab.streams.get(otherId);
      const master = !waits && other?.protocol === 'hls' ? parseHttpUrl(other.url) : null;
      if (!master || master.origin !== child.origin || master.pathname === child.pathname) continue;
      if (child.pathname.startsWith(master.pathname.slice(0, master.pathname.lastIndexOf('/') + 1))) masters.push(run);
    }
    return masters;
  }

  async #safeInspect(url: string, context: RequestContext, kind: InspectionKind, named?: NamedLink): Promise<InspectionOutcome> {
    try {
      return await (named === undefined ? this.#inspect(url, context, kind) : this.#inspect(url, context, kind, named));
    } catch (error) {
      return { kind: 'failed', reason: errorText(error) };
    }
  }

  /** `checked`: the address that was inspected; the row may have a newer one. */
  #applyOutcome(tab: TabState, stream: DetectedStream, outcome: InspectionOutcome, checked: string): void {
    if ((outcome.kind === 'manifest' || outcome.kind === 'progressive') && isBlockedUrl(outcome.finalUrl)) {
      // Redirected onto a blocked site (a front end for YouTube): never listed, not inspected again.
      tab.streams.delete(stream.id);
      tab.dismissedKeys.add(stream.dedupeKey);
      this.#markDirty(tab);
      return;
    }
    switch (outcome.kind) {
      case 'manifest':
        this.#applyManifest(tab, stream, outcome.info);
        return;
      case 'progressive':
        this.#applyProgressive(tab, stream, outcome.info, outcome.finalUrl, checked);
        return;
      case 'not-manifest':
        // The URL looked like a manifest but the body is not one (error page, plain M3U…),
        // or a media-element request was a segment of a stream rather than a whole file.
        if (stream.protocol === 'progressive') tab.segmentShapes.add(urlShape(stream.url));
        tab.streams.delete(stream.id);
        this.#logger?.debug('Dropped candidate that is not a manifest', { url: stream.url, reason: englishOf(outcome.reason) });
        this.#markDirty(tab);
        return;
      case 'failed':
        if (tab.dismissedKeys.has(linkMark(stream.dedupeKey))) {
          // An address of a file the user removed, for all that is known.
          tab.streams.delete(stream.id);
          tab.dismissedKeys.add(addressMark(checked));
          this.#markDirty(tab);
          return;
        }
        stream.status = 'error';
        stream.statusMessage = outcome.reason;
        stream.inspectedAt = this.#now();
        this.#markDirty(tab);
        return;
    }
  }

  #applyManifest(tab: TabState, stream: DetectedStream, info: ManifestInfo): void {
    if (info.live) {
      tab.streams.delete(stream.id);
      this.#forgetLive(tab, stream.url, info);
      return;
    }
    stream.protocol = info.protocol;
    stream.inspectedAt = this.#now();
    stream.manifest = {
      role: info.role,
      live: info.live,
      drmSystems: info.drmSystems,
      encryption: info.encryption,
    };
    if (info.media) stream.media = info.media;
    else delete stream.media;
    this.#applySubtitles(tab, stream);
    if (info.drmSystems.length > 0) {
      stream.status = 'drm';
      stream.statusMessage = describeDrm(info.drmSystems);
    } else {
      stream.status = 'ready';
      delete stream.statusMessage;
    }

    if (info.role === 'master') {
      const childKeys = [...new Set(info.childUrls.map(dedupeKey))].filter(
        (key) => key !== stream.dedupeKey,
      );
      stream.childKeys = childKeys;
      for (const other of [...tab.streams.values()]) {
        if (other.id !== stream.id && childKeys.includes(other.dedupeKey)) tab.streams.delete(other.id);
      }
    } else if (this.#isChildKey(tab, stream.dedupeKey)) {
      tab.streams.delete(stream.id);
    }
    const shapes = mediaShapesOf(info.mediaUrls ?? []);
    if (shapes.length > 0) stream.mediaShapes = shapes;
    else delete stream.mediaShapes;
    this.#dropParts(tab, stream);
    this.#markDirty(tab);
  }

  /**
   * Live streams cannot be downloaded, so they are not listed at all: their
   * player reloads the playlist every few seconds, often with a new query, and
   * each reload would otherwise be a new entry and a new inspection (the list
   * and the badge grew to 99+ and evicted real videos). The manifest's path and
   * those of a live master's playlists are remembered until the next page;
   * entries of those paths still waiting for (or failing) an inspection go too.
   * Ready entries never do: they are videos that can be downloaded.
   */
  #forgetLive(tab: TabState, url: string, info: ManifestInfo): void {
    const keys = [url, ...info.childUrls].map(liveKey);
    for (const key of keys) tab.liveKeys.add(key);
    // Its segments, also those served as MP4 (1.6.0).
    for (const media of info.mediaUrls ?? []) tab.script.addSegmentShape(media);
    // And, as of a stream that left the list, those of the master's other variants (1.6.0).
    const parts: StreamParts = {
      protocol: info.protocol,
      manifest: { role: info.role, live: true, drmSystems: info.drmSystems, encryption: info.encryption },
      mediaShapes: mediaShapesOf(info.mediaUrls ?? []),
      childKeys: info.childUrls.map(dedupeKey),
    };
    tab.goneStreams = withGoneStreams(tab.goneStreams, [parts]);
    this.#dropParts(tab, parts);
    for (const other of [...tab.streams.values()]) {
      if ((other.status === 'pending' || other.status === 'error') && tab.liveKeys.has(liveKey(other.url))) tab.streams.delete(other.id);
    }
    this.#logger?.debug('Ignoring a live stream', { url });
    this.#markDirty(tab);
  }

  /**
   * A whole MP4/WebM file. It is listed with one "quality", the file itself,
   * so the Detected tab's selection works as for manifests. A link that
   * redirected (CDN, signed URL) is the same video as its target: the target
   * is folded under it like an HLS master's playlists, whichever was seen first.
   * A server may sign a new target on every request (1.6.2): the one the player got is then known by
   * its print, and the older of the two rows stays.
   */
  #applyProgressive(tab: TabState, stream: DetectedStream, info: ProgressiveInfo, finalUrl: string, checked: string): void {
    const target = dedupeKey(finalUrl);
    const { print } = info;
    if (this.#isRemovedFile(tab, stream.dedupeKey, print)) {
      // Removed by the user, maybe under another link.
      if (print === undefined) tab.dismissedKeys.add(addressMark(checked));
      else this.#dismissLinks(tab, [stream.dedupeKey, target], print, checked);
      // Asked for meanwhile with another token: that may be another file, and is checked next.
      if (this.#isDismissed(tab, stream.url, stream.dedupeKey)) tab.streams.delete(stream.id);
      this.#markDirty(tab);
      return;
    }
    stream.inspectedAt = this.#now();
    stream.progressive = info;
    stream.media = { variants: [{ id: PROGRESSIVE_VARIANT_ID, audioOnly: false, audioTrackIds: [] }], audioTracks: [] };
    // The file header's length (1.1.0): the popup shows it, and it is the file's own, not its frame's.
    if (info.durationSec !== undefined) stream.media.durationSec = info.durationSec;
    this.#applySubtitles(tab, stream);
    stream.status = 'ready';
    delete stream.statusMessage;
    this.#markDirty(tab);
    if (target !== stream.dedupeKey) {
      stream.progressive = { ...info, redirects: true };
      if (!this.#isOfOtherFile(tab, stream, target)) stream.childKeys = this.#linksOf(stream, [target]);
    }
    if (this.#foldIntoVideo(tab, stream)) return;
    // One with files was looked at above, file by file.
    for (const other of [...tab.streams.values()]) {
      if (other === stream || other.protocol !== 'progressive' || other.files || other.dedupeKey !== target) continue;
      if (samePrint(other.progressive?.print, print) !== false) this.#foldRow(tab, stream, other);
    }
    this.#foldSameFile(tab, stream);
  }

  /** Whether a link is already that of a row with another print: the key of several files, it says nothing about `stream`. */
  #isOfOtherFile(tab: TabState, stream: DetectedStream, key: string): boolean {
    const isOther = (info: ProgressiveInfo | undefined): boolean => samePrint(info?.print, stream.progressive?.print) === false;
    return [...tab.streams.values()].some((row) => (row.files ? row.files.some((file) => isLinkOf(file, key) && isOther(file.info)) : isLinkOfRow(row, key) && isOther(row.progressive)));
  }

  /** The row of a media element's file becomes part of the video that has it among its files, if any. */
  #foldIntoVideo(tab: TabState, row: DetectedStream): boolean {
    for (const video of tab.streams.values()) {
      const file = video.files?.find((own) => isFileOfRow(own, row));
      if (!file) continue;
      this.#foldIntoFile(tab, video, file, row);
      return true;
    }
    return false;
  }

  /** Two rows of media elements' files with one print are one file (1.6.2): the older stays. */
  #foldSameFile(tab: TabState, stream: DetectedStream): void {
    const print = stream.files ? undefined : stream.progressive?.print;
    if (print === undefined || !tab.streams.has(stream.id)) return;
    let row = stream;
    for (const other of [...tab.streams.values()]) {
      if (other === row || other.files || other.progressive?.print !== print) continue;
      const [older, newer] = other.firstSeen <= row.firstSeen ? [other, row] : [row, other];
      this.#useBetterLink(older, newer);
      this.#foldRow(tab, older, newer);
      row = older;
    }
  }

  /** Two rows of one file: `kept` takes the other's links. */
  #foldRow(tab: TabState, kept: DetectedStream, row: DetectedStream): void {
    kept.childKeys = this.#linksOf(kept, [row.dedupeKey, ...(row.childKeys ?? [])]);
    this.#adoptRow(tab, kept, row);
  }

  /** The other links of a file with some more, the newest; always the one it is asked for with. */
  #linksOf(row: DetectedStream, added: readonly string[]): string[] {
    const own = dedupeKey(row.url);
    const others = [...new Set([...(row.childKeys ?? []), ...added])].filter((key) => key !== row.dedupeKey && key !== own);
    return [...(own === row.dedupeKey ? [] : [own]), ...others.reduce<string[]>(withOtherKey, [])];
  }

  /**
   * Which of two links to one file it is asked for with from now on: one that leads to a new address
   * on every request outlives each of those; else the newest.
   */
  #useBetterLink(kept: DetectedStream, row: DetectedStream): void {
    const leads = kept.progressive?.redirects === true;
    if (leads === (row.progressive?.redirects === true) ? row.lastSeen < kept.lastSeen : leads) return;
    kept.url = row.url;
    kept.requestContext = row.requestContext;
    if (row.progressive) kept.progressive = row.progressive;
  }

  /** Records a progressive file's current `<track>` list (an empty one clears it); true when it changed. */
  #setDomSubtitles(tab: TabState, stream: DetectedStream, tracks: SubtitleTrackSummary[]): boolean {
    if (stream.protocol !== 'progressive') return false;
    if (JSON.stringify(stream.domSubtitles ?? []) === JSON.stringify(tracks)) return false;
    if (tracks.length > 0) stream.domSubtitles = tracks;
    else delete stream.domSubtitles;
    this.#applySubtitles(tab, stream);
    return true;
  }

  /**
   * Lists a stream's subtitles in its media summary, once it was inspected:
   * its own (manifest renditions; a progressive file's `<track>`s), then the
   * page's subtitle files (0.7.2) offered with every quality. A page file that
   * is also one of the video's `<track>`s is listed once, as the track.
   */
  #applySubtitles(tab: TabState, stream: DetectedStream): void {
    const media = stream.media;
    if (!media) return;
    const progressive = stream.protocol === 'progressive';
    const own = progressive ? (stream.domSubtitles ?? []) : (media.subtitleTracks ?? []).filter((track) => !isPageSubtitleId(track.id));
    const ownUrls = new Set(own.flatMap((track) => (track.url === undefined ? [] : [track.url])));
    // A manifest's own subtitle file is often fetched whole by the player too (DASH text, a one-file
    // HLS rendition): a page file in a language the manifest already has is that file again.
    const ownLanguages = new Set(progressive ? [] : own.flatMap((track) => languageKey(track.language) ?? []));
    const page = tab.subtitleFiles
      .filter((track) => track.url === undefined || !ownUrls.has(track.url))
      .filter((track) => { const language = languageKey(track.language); return language === undefined || !ownLanguages.has(language); })
      .map((track) => ({ ...track }));
    const tracks = [...own, ...page];
    if (tracks.length > 0) media.subtitleTracks = tracks;
    else delete media.subtitleTracks;
    const pageIds = page.map((track) => track.id);
    for (const variant of media.variants) {
      const ownIds = progressive ? own.map((track) => track.id) : (variant.subtitleTrackIds ?? []).filter((id) => !isPageSubtitleId(id));
      const ids = [...ownIds, ...pageIds];
      if (ids.length > 0) variant.subtitleTrackIds = ids;
      else delete variant.subtitleTrackIds;
    }
  }

  /** `played`: the page plays this video, so a title of the page that says more than the site takes the place of a guess (1.6.1). */
  #schedulePageInfo(tab: TabState, id: string, played = false): void {
    const stream = tab.streams.get(id);
    if (!stream) return;
    const generation = tab.generation;
    void this.#track(
      this.#resolvePageInfo(tab.tabId, stream.frameId).then(
        (info) => {
          if (!this.#isCurrent(tab, generation)) return;
          const latest = tab.streams.get(id);
          if (!latest) return;
          const guessed = played && latest.titleFrom === 'guess' && info.title !== undefined && !isSiteTitle(info.title, hostnameOf(info.pageUrl ?? latest.pageUrl));
          if (guessed) delete latest.titleFrom;
          if ((latest.title === undefined || guessed) && info.title !== undefined) latest.title = info.title;
          if (info.pageTitle !== undefined) latest.pageTitle = info.pageTitle;
          if (info.durationHint !== undefined) latest.durationHint = info.durationHint;
          if (isBlockedUrl(info.pageUrl)) {
            // Played inside a page of a blocked site (an embedded player's frame told us late): never listed.
            tab.pageUrl = info.pageUrl;
            tab.streams.delete(id);
            this.#markDirty(tab);
            return;
          }
          if (info.pageUrl !== undefined) {
            latest.pageUrl = info.pageUrl;
            tab.pageUrl ??= info.pageUrl;
          }
          this.#markDirty(tab);
        },
        (error: unknown) => {
          this.#logger?.debug('Page info lookup failed', { tabId: tab.tabId, error: errorMessage(error) });
        },
      ),
    );
  }

  // ------------------------------------------------------------ tab state

  #tab(tabId: number): Promise<TabState> {
    let state = this.#tabs.get(tabId);
    if (!state) {
      state = this.#loadTab(tabId);
      this.#tabs.set(tabId, state);
    }
    return state;
  }

  async #loadTab(tabId: number): Promise<TabState> {
    let stored: StoredTabDetections | null = null;
    try {
      stored = await this.#store.load(tabId);
    } catch (error) {
      this.#logger?.warn('Could not load tab detections', { tabId, error: errorMessage(error) });
    }
    const tab: TabState = {
      tabId,
      generation: stored?.generation ?? 0,
      pageUrl: stored?.pageUrl,
      listKey: stored?.listKey,
      pages: stored?.pages ?? [],
      listStartedAt: stored?.listStartedAt,
      pageStart: undefined,
      documentStart: stored?.documentStart,
      earlier: [],
      subtitleSeen: new Map(),
      streams: new Map((stored?.streams ?? []).map((stream) => [stream.id, stream])),
      probedShapes: new Set(),
      segmentShapes: new Set(),
      liveKeys: new Set(),
      probes: 0,
      script: new ScriptFileChecks(),
      trackFiles: stored?.trackFiles ?? [],
      removedFiles: [],
      goneStreams: [],
      inspecting: new Map(),
      dismissedKeys: new Set(),
      soundWaits: new Set(),
      subtitleFiles: stored?.subtitleFiles ?? [],
      subtitleKeys: new Set((stored?.subtitleFiles ?? []).flatMap((track) => (track.url === undefined ? [] : [dedupeKey(track.url)]))),
      subtitleChecks: 0,
      subtitleRunShapes: new Set(),
      subtitleGeneration: 0,
      // Ids stay unique in the tab: a remembered page's files come back next to the current ones.
      nextSubtitleId: Math.max(
        0,
        ...[...(stored?.subtitleFiles ?? []), ...(stored?.pages ?? []).flatMap((page) => page.subtitleFiles ?? [])].map((track) => subtitleNumber(track.id) + 1),
      ),
      flushTimer: undefined,
      flushSlow: false,
      pagesChanged: false,
      pageFiles: stored?.pageFiles ?? [],
      pageFilesChanged: false,
      pageReads: noPageReads(),
      persisted: stored !== null,
      trimming: false,
      removed: false,
    };
    // Inspections interrupted by a service-worker restart.
    for (const stream of tab.streams.values()) {
      if (stream.status === 'pending') this.#scheduleInspection(tab, stream.id);
    }
    // Picture files that waited for a check the restart ended.
    if (tab.trackFiles.length > 0) this.#regroup(tab);
    else this.#noteSoundChecks(tab);
    return tab;
  }

  #listKey(tab: TabState): string | undefined {
    return tab.listKey ?? (tab.pageUrl === undefined ? undefined : pageKey(tab.pageUrl));
  }

  /**
   * Keeps the tab's list as its page's, without what the page requested first at or after `until`
   * (the next page's). A stream requested before and again after is kept as a copy: the live one
   * goes on in the next page's list.
   */
  #remember(tab: TabState, until: number): void {
    const key = this.#listKey(tab);
    if (key === undefined) return;
    tab.pagesChanged = true;
    const streams = this.#visible(tab)
      .filter((stream) => stream.firstSeen < until)
      .map((stream) => (stream.lastSeen >= until ? structuredClone(stream) : stream))
      .slice(-MAX_REMEMBERED_STREAMS);
    const files = tab.subtitleFiles.filter((track) => (tab.subtitleSeen.get(track.id) ?? Number.NEGATIVE_INFINITY) < until);
    tab.pages = tab.pages.filter((page) => page.key !== key);
    if (streams.length === 0 && files.length === 0) return;
    const page: StoredPage = { key, streams };
    if (files.length > 0) page.subtitleFiles = files;
    tab.pages.push(page);
    if (tab.pages.length > MAX_REMEMBERED_PAGES) tab.pages.shift();
  }

  /**
   * Whether work for a request the page made at `timestamp`, begun in `generation`, belongs to the
   * tab's list now: the list it began for, unless a page change (1.2.1) started after the request;
   * or the list a page change started after it was begun, when the request came after the change.
   * Never a request made before the list started (1.4.0): the page before's, handled late.
   */
  #belongs(tab: TabState, generation: number, timestamp: number): boolean {
    if (tab.removed || this.#beforeList(tab, timestamp)) return false;
    const start = tab.pageStart?.generation === tab.generation ? tab.pageStart : undefined;
    if (start && timestamp < start.at) return false;
    return tab.generation === generation || start !== undefined;
  }

  /** `#belongs` for page subtitle files, which only a new page drops (clearing the list keeps them). */
  #belongsSubtitle(tab: TabState, generation: number, timestamp: number): boolean {
    if (tab.removed || this.#beforeList(tab, timestamp)) return false;
    const start = tab.pageStart?.subtitleGeneration === tab.subtitleGeneration ? tab.pageStart : undefined;
    if (start && timestamp < start.at) return false;
    return tab.subtitleGeneration === generation || start !== undefined;
  }

  /**
   * A request made before the tab's list started: the page before's. A navigation is handled as
   * soon as it is seen, so its page's late requests (and their work) can come after it.
   */
  #beforeList(tab: TabState, timestamp: number): boolean {
    return tab.listStartedAt !== undefined && timestamp < tab.listStartedAt;
  }

  /** An empty list for the page at `pageUrl`: nothing found, checked or removed there yet. */
  #startPage(tab: TabState, pageUrl: string | undefined): void {
    this.#clear(tab);
    tab.subtitleFiles = [];
    tab.subtitleKeys.clear();
    tab.subtitleChecks = 0;
    tab.subtitleRunShapes.clear();
    tab.subtitleGeneration += 1;
    tab.subtitleSeen = new Map();
    tab.pageStart = undefined;
    tab.pageUrl = pageUrl;
    tab.listKey = pageUrl === undefined ? undefined : pageKey(pageUrl);
    tab.dismissedKeys.clear();
  }

  #clear(tab: TabState): void {
    tab.generation += 1;
    tab.goneStreams = withGoneStreams(tab.goneStreams, tab.streams.values());
    tab.streams.clear();
    tab.probedShapes.clear();
    tab.segmentShapes.clear();
    tab.liveKeys.clear();
    tab.probes = 0;
    tab.script = new ScriptFileChecks();
    tab.trackFiles = [];
    tab.removedFiles = [];
    if (tab.pageFiles.length > 0) tab.pageFilesChanged = true;
    tab.pageFiles = [];
    tab.pageReads = noPageReads();
    tab.inspecting = new Map();
  }

  /** A request of or from a blocked site (0.8.0): ignored before anything is fetched. The tab's page: `#onBlockedPage`. */
  #isBlocked(url: string, context: RequestContext): boolean {
    return involvesBlockedSite(url, context.referer, context.origin);
  }

  /** The tab shows a blocked site now (asked fresh, see `getTabUrl`); its URL is kept for later candidates. */
  async #onBlockedPage(tab: TabState): Promise<boolean> {
    if (!this.#getTabUrl) return isBlockedUrl(tab.pageUrl);
    const generation = tab.generation;
    let url: string | undefined;
    try {
      url = await this.#getTabUrl(tab.tabId);
    } catch {
      return isBlockedUrl(tab.pageUrl);
    }
    if (url === undefined || parseHttpUrl(url) === null) return isBlockedUrl(tab.pageUrl);
    // The tab moved on while Chrome answered: its answer may be the page before.
    if (tab.generation !== generation) return isBlockedUrl(url) || isBlockedUrl(tab.pageUrl);
    tab.pageUrl = url;
    // No navigation seen yet (the extension was just installed or updated): the list started on this page.
    tab.listKey ??= pageKey(url);
    return isBlockedUrl(url);
  }

  #isCurrent(tab: TabState, generation: number): boolean {
    return !tab.removed && tab.generation === generation;
  }

  #isChildKey(tab: TabState, key: string): boolean {
    for (const stream of tab.streams.values()) {
      if (stream.childKeys?.includes(key)) return true;
    }
    return false;
  }

  #visible(tab: TabState): DetectedStream[] {
    return [...tab.streams.values()].sort((a, b) => a.firstSeen - b.firstSeen);
  }

  /**
   * Marks the tab's ads and previews (1.1.0, junk-filter.ts). Run before every save, so the mark
   * follows each change: an inspection result, a page-info length, another video of the page
   * (the filter never leaves a page with nothing listed, see junkMarks).
   */
  #markJunk(tab: TabState): void {
    const streams = [...tab.streams.values()];
    junkMarks(streams).forEach((reason, index) => {
      const stream = streams[index];
      if (!stream) return;
      if (reason === undefined) delete stream.hidden;
      else stream.hidden = reason;
    });
  }

  // ----------------------------------------------------------- persistence

  /** Schedules a write; `urlOnly`: only the page's URL changed, written later (1.4.0, see `urlFlushDelayMs`). */
  #markDirty(tab: TabState, urlOnly = false): void {
    if (tab.removed) return;
    if (tab.flushTimer !== undefined) {
      // A write already due soon carries the URL too; a URL-only one waiting is brought forward.
      if (urlOnly || !tab.flushSlow) return;
      clearTimeout(tab.flushTimer);
    }
    tab.flushSlow = urlOnly;
    tab.flushTimer = setTimeout(
      () => {
        tab.flushTimer = undefined;
        void this.#track(this.#persist(tab));
      },
      urlOnly ? this.#urlFlushDelayMs : this.#flushDelayMs,
    );
  }

  #flushNow(tab: TabState): Promise<void> {
    clearTimeout(tab.flushTimer);
    tab.flushTimer = undefined;
    return this.#persist(tab);
  }

  /** Writes are chained per tab so they land in order. Empty tabs are removed from storage. */
  #persist(tab: TabState): Promise<void> {
    const previous = this.#saveChains.get(tab.tabId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (tab.removed) return;
      // Taken before the write: a change made while it runs is written by the next one.
      const pagesChanged = tab.pagesChanged;
      tab.pagesChanged = false;
      const pageFilesChanged = tab.pageFilesChanged;
      tab.pageFilesChanged = false;
      const written = await this.#write(tab, pagesChanged, pageFilesChanged);
      if (written.failed) {
        if (pagesChanged) tab.pagesChanged = true;
        if (pageFilesChanged) tab.pageFilesChanged = true;
        // Not for a tab closed during the write: nothing would ever take it out again.
        if (!tab.removed) this.#unsaved.set(tab, written.size);
        this.#logger?.error('Could not save tab detections', { tabId: tab.tabId, error: errorMessage(written.error) });
      } else {
        this.#unsaved.delete(tab);
      }
      // Session storage full or nearly (1.6.1): room is made beside the saves, which never wait for it.
      this.#makeRoom();
      // Also when the write failed: the badge follows the list in memory.
      this.#onTabChanged?.(tab.tabId, this.#visible(tab), tab.listStartedAt);
    });
    this.#saveChains.set(tab.tabId, next);
    return next;
  }

  /**
   * Writes the tab's record as it is now. The record is built and handed to the store without a pause
   * between, so of two writes of one tab the later one has the newer list.
   */
  async #write(tab: TabState, pagesChanged: boolean, pageFilesChanged: boolean): Promise<{ failed: boolean; error?: unknown; size: number }> {
    this.#markJunk(tab);
    const streams = this.#visible(tab);
    let size = 0;
    try {
      // Closed while room was made: its record must not come back.
      if (tab.removed) return { failed: false, size };
      if (streams.length === 0 && tab.subtitleFiles.length === 0 && tab.trackFiles.length === 0 && tab.pages.length === 0) {
        if (tab.persisted) await this.#store.remove(tab.tabId);
        tab.persisted = false;
      } else {
        const record: StoredTabDetections = {
          version: 1,
          tabId: tab.tabId,
          generation: tab.generation,
          streams,
          updatedAt: this.#now(),
        };
        if (tab.pageUrl !== undefined) record.pageUrl = tab.pageUrl;
        // Kept also before any video is found: a player often loads its subtitles first.
        if (tab.subtitleFiles.length > 0) record.subtitleFiles = tab.subtitleFiles;
        if (tab.trackFiles.length > 0) record.trackFiles = tab.trackFiles;
        if (tab.listKey !== undefined) record.listKey = tab.listKey;
        if (tab.listStartedAt !== undefined) record.listStartedAt = tab.listStartedAt;
        if (tab.documentStart !== undefined) record.documentStart = tab.documentStart;
        if (tab.pages.length > 0) record.pages = tab.pages;
        if (tab.pageFiles.length > 0) record.pageFiles = tab.pageFiles;
        size = JSON.stringify(record).length;
        // A tab first written (or written again after it was emptied) writes its remembered pages too.
        // Also replaces pages a failed load left in storage (the tab then started without them).
        await this.#store.save(record, { pages: pagesChanged || !tab.persisted, pageFiles: pageFilesChanged || !tab.persisted });
        tab.persisted = true;
      }
      return { failed: false, size };
    } catch (error) {
      return { failed: true, error, size };
    }
  }

  // ---------------------------------------------------------- session storage

  /** One pass at a time (1.6.1): a tab that is slow to answer holds back no save. */
  #makeRoom(): void {
    if (this.#makingRoom) return;
    this.#makingRoom = true;
    void this.#track(
      this.#freeRoom()
        .catch((error: unknown) => {
          this.#logger?.warn('Could not make room in session storage', { error: errorMessage(error) });
        })
        .finally(() => {
          this.#makingRoom = false;
        }),
    );
  }

  /** Nearly full, or a write failed for want of room: the pages left give way first, then the oldest videos. */
  async #freeRoom(): Promise<void> {
    const usage = await this.#store.usage();
    if (!usage) return;
    const nearly = usage.used > usage.quota * NEARLY_FULL && usage.used >= this.#roomFloor;
    // A write that failed with room to spare failed for another reason: nothing is given up for it.
    const failed = this.#unsaved.size > 0 && usage.used + this.#unsavedBytes() > usage.quota * ROOM_ENOUGH;
    if (!nearly && !failed) return;
    await this.#dropRememberedPages();
    await this.#saveUnsaved();
    const after = await this.#store.usage();
    if (!after) return;
    if (this.#unsaved.size > 0 || after.used > after.quota * NEARLY_FULL) {
      await this.#dropOldVideos(after.used + this.#unsavedBytes() - after.quota * ROOM_ENOUGH);
      await this.#saveUnsaved();
    }
    const left = await this.#store.usage();
    // What may not leave fills it: not tried again at every write.
    this.#roomFloor = left && left.used > left.quota * NEARLY_FULL ? left.used + ROOM_RETRY_BYTES : 0;
  }

  #unsavedBytes(): number {
    return [...this.#unsaved.values()].reduce((sum, size) => sum + size, 0);
  }

  async #saveUnsaved(): Promise<void> {
    await Promise.all([...this.#unsaved.keys()].map((tab) => this.#flushNow(tab)));
  }

  /**
   * The remembered lists of the pages every tab left are forgotten (Back then finds nothing kept), and
   * what the pages say about their videos (asked again for the next video that plays, and for those on
   * the screen when the popup opens).
   */
  async #dropRememberedPages(): Promise<void> {
    for (const state of this.#tabs.values()) {
      const tab = await state;
      tab.pages = [];
      tab.pagesChanged = false;
      tab.pageFiles = [];
      tab.pageFilesChanged = false;
    }
    await this.#store.removeAllPages();
  }

  /**
   * The oldest videos of all tabs leave their lists, `need` bytes of them. Each list keeps the video
   * being watched, its `FEED_NEWEST` newest and those with an unfinished download.
   */
  async #dropOldVideos(need: number): Promise<void> {
    if (need <= 0) return;
    const tabIds = new Set([...(await this.#store.tabIds()), ...this.#tabs.keys()]);
    // What takes time first, all tabs at once; the lists are then read and cut without a pause.
    const asked = await Promise.all(
      [...tabIds].map(async (tabId) => {
        const tab = await this.#tab(tabId);
        const { generation } = tab;
        return { tab, generation, kept: await this.#kept(tab) };
      }),
    );
    const rows: { tab: TabState; stream: DetectedStream }[] = [];
    for (const { tab, generation, kept } of asked) {
      // A tab that moved on meanwhile has another list, not asked about.
      if (!this.#isCurrent(tab, generation)) continue;
      // The newest found, and the newest the list shows while ads and previews are hidden.
      const found = this.#visible(tab);
      const newest = new Set([...found.slice(-FEED_NEWEST), ...found.filter((stream) => stream.hidden === undefined).slice(-FEED_NEWEST)]);
      for (const stream of removable(found, kept, newest)) rows.push({ tab, stream });
    }
    rows.sort((a, b) => a.stream.lastSeen - b.stream.lastSeen);
    const leaving = new Map<TabState, DetectedStream[]>();
    let left = need;
    for (const { tab, stream } of rows) {
      if (left <= 0) break;
      left -= JSON.stringify(stream).length;
      const of = leaving.get(tab);
      if (of) of.push(stream);
      else leaving.set(tab, [stream]);
    }
    if (leaving.size === 0) return;
    for (const [tab, streams] of leaving) this.#evict(tab, streams);
    this.#logger?.warn('Session storage is nearly full: old videos left the lists', { count: [...leaving.values()].flat().length });
    await Promise.all([...leaving.keys()].map((tab) => this.#flushNow(tab)));
  }

  #track<T>(promise: Promise<T>): Promise<T> {
    this.#pending.add(promise);
    void promise.finally(() => this.#pending.delete(promise)).catch(() => undefined);
    return promise;
  }
}
