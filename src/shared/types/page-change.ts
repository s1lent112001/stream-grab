import { isOneOf, isRecord } from '@/shared/utils/guards';
import { parseHttpUrl } from '@/shared/utils/url';

/**
 * A tab's top frame moved to another page without loading a new document
 * (1.2.1), which the service worker cannot see on the network:
 *
 * - `push`: a single-page site opened another page (`history.pushState`, a link it handles itself),
 * - `traverse`: Back or Forward inside such a site,
 * - `restored`: Back or Forward brought a whole page back from Chrome's back/forward cache,
 * - `replace`: the page replaced its URL (`history.replaceState`, often a playback position). Not
 *   another page: its list stays, under the new URL, so Back to that URL finds it.
 * - `load`: a new document's content script started. Usually the service worker saw that page load
 *   on the network already; not when the site's own service worker answered it (`webRequest` does
 *   not see requests a service worker answers), so the list would keep the page before.
 *
 * Moving to another `#fragment` is none of these.
 */
export const PAGE_CHANGE_KINDS = ['push', 'traverse', 'restored', 'replace', 'load'] as const;
export type PageChangeKind = (typeof PAGE_CHANGE_KINDS)[number];

export interface PageChange {
  kind: PageChangeKind;
  /** The page's URL after the change. */
  url: string;
  /**
   * `push`, `traverse`: the URL of the page left, as it was then (it may have been replaced since
   * the last report). `replace`: the URL the service worker knew the page by.
   */
  from?: string;
  /**
   * Epoch ms when the change started: what the tab found from then on belongs to the new page. For a
   * `push`, the click or key press that led to it when there was one shortly before; for a `load`,
   * when the document's navigation started (or a prerendered page was shown).
   */
  at: number;
}

/** A `<video>` of the top frame started to play after such a change (1.6.0, content/player-starts.ts). */
export interface PlayerStart {
  /** The length of what it plays, in seconds. */
  durationSec: number;
  /** The size of the picture shown; absent before the first frame. */
  width?: number;
  height?: number;
  /** `PageChange.at` of the change that opened the page it plays on. */
  pageStart: number;
  /** Epoch ms when the document started: a video found before that is of another document. */
  documentStart: number;
}

const MAX_URL_LENGTH = 8192;

/** The page a URL shows: the URL without its `#fragment`. */
export function pageKey(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/** Validates a content script's report (page-controlled); `now` bounds its time. */
export function parsePageChange(raw: unknown, now: number): PageChange | null {
  if (!isRecord(raw) || !isOneOf(raw['kind'], PAGE_CHANGE_KINDS)) return null;
  const url = typeof raw['url'] === 'string' && raw['url'].length <= MAX_URL_LENGTH ? parseHttpUrl(raw['url']) : null;
  if (!url) return null;
  const at = typeof raw['at'] === 'number' && Number.isFinite(raw['at']) ? Math.min(now, Math.max(now - 60_000, raw['at'])) : now;
  const change: PageChange = { kind: raw['kind'], url: url.href, at };
  const from = typeof raw['from'] === 'string' && raw['from'].length <= MAX_URL_LENGTH ? parseHttpUrl(raw['from']) : null;
  if (from && change.kind !== 'restored' && change.kind !== 'load') change.from = from.href;
  return change;
}

/** Validates a content script's report of a video that started to play (page-controlled). */
export function parsePlayerStart(raw: unknown): PlayerStart | null {
  if (!isRecord(raw)) return null;
  const positive = (value: unknown, max: number): number | undefined => (typeof value === 'number' && value > 0 && value <= max ? value : undefined);
  const durationSec = positive(raw['durationSec'], 7 * 24 * 3600);
  const pageStart = positive(raw['pageStart'], Number.MAX_SAFE_INTEGER);
  const documentStart = positive(raw['documentStart'], Number.MAX_SAFE_INTEGER);
  if (durationSec === undefined || pageStart === undefined || documentStart === undefined) return null;
  const width = positive(raw['width'], 16384);
  const height = positive(raw['height'], 16384);
  return { durationSec, ...(width !== undefined && height !== undefined ? { width, height } : {}), pageStart, documentStart };
}
