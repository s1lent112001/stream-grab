import { parseHints } from '@/shared/types/page-files';
import { isRecord } from '@/shared/utils/guards';
import { parseHttpUrl } from '@/shared/utils/url';

/**
 * The files of the videos a tab plays, as its page's own data lists them (1.6.1), once checked
 * (core/detection/page-files.ts) and as kept in session storage.
 */

export const MAX_PAGE_FILES = 24;
/** Answers kept per tab, the newest: the video being watched and those the popup shows first. */
export const MAX_TAB_ANSWERS = 10;

/**
 * One file of the video. Its links are the page's word, not yet a file: they are asked for by the
 * rules of `NamedLink` (core/network/named-link.ts) only, without cookies unless `cookies` is set and
 * following no redirect, and offered once their first bytes are media of this video's length.
 */
export interface PageFile {
  /** Links to the file, the best one first. */
  urls: string[];
  /** Of the page's own site: it may be asked for with cookies, as the page itself could. */
  cookies?: true;
  /** What the page says about it, not checked: the header of the file has the last word. */
  width?: number;
  height?: number;
  bitrate?: number;
  bytes?: number;
  kind?: 'video' | 'audio';
  codec?: string;
}

/** The files of one video a tab plays, as its page lists them. */
export interface PageFiles {
  /** The loaded files that vouch for the answer: `stableHash` of their `dedupeKey`s, which are as long as their links. */
  loaded: string[];
  frameId: number;
  /** Epoch ms when the page was read. */
  at: number;
  durationSec: number;
  files: PageFile[];
  /** Marks like `loaded` of the links it names besides those in `files`: to know a file by, never to ask for. */
  others?: string[];
}

/** Answers read back from storage. */
export function parseStoredPageFiles(raw: unknown): PageFiles[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-MAX_TAB_ANSWERS).flatMap((item): PageFiles[] => {
    if (!isRecord(item) || !Array.isArray(item['loaded']) || !Array.isArray(item['files'])) return [];
    const { frameId, at, durationSec } = item;
    if (typeof frameId !== 'number' || typeof at !== 'number' || typeof durationSec !== 'number') return [];
    const files = item['files'].slice(0, MAX_PAGE_FILES).flatMap((file): PageFile[] => {
      if (!isRecord(file) || !Array.isArray(file['urls'])) return [];
      const urls = file['urls'].filter((url): url is string => typeof url === 'string' && parseHttpUrl(url)?.protocol === 'https:');
      return urls.length === 0 ? [] : [{ urls, ...(file['cookies'] === true ? { cookies: true } : {}), ...parseHints(file) }];
    });
    const marks = (list: unknown): string[] => (Array.isArray(list) ? list.filter((key): key is string => typeof key === 'string') : []);
    const others = marks(item['others']);
    return [{ loaded: marks(item['loaded']), frameId, at, durationSec, files, ...(others.length > 0 ? { others } : {}) }];
  });
}
