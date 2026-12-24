import type { DetectedStream } from '@/core/models/detected-stream';
import { isSameSite, siteOf } from '@/core/network/site';
import { codecKind } from '@/core/protocols/codecs';
import { MAX_PAGE_FILES, MAX_TAB_ANSWERS, type PageFile, type PageFiles } from '@/core/models/page-files';
import type { PageGroup, PageLinks, PageVideo } from '@/shared/types/page-files';
import { stableHash } from '@/shared/utils/hash';
import { dedupeKey, parseHttpUrl, withoutByteRange } from '@/shared/utils/url';
import { isBlockedUrl } from './blocked-sites';
import { filesOfManifest } from './page-manifest';
import { lengthApart, type PlayedVideo } from './player-match';

/**
 * Which files are one video, by the page's own data beside its player (1.6.1). The data is not
 * trusted: a page could name any address to have the extension ask for it with the browser's cookies.
 *
 * 1. An answer counts only when one of its links is a file the tab really loaded, and the extension
 *    found to be media, of the length (and picture size) the `<video>` shows.
 * 2. Of everything beside the player, only what belongs to that file is used: the object that names
 *    it, and those that name one more file of that object. The rest are other videos.
 * 3. Other links count over HTTPS only, without a user name, on the host of such a loaded file or on
 *    another host of its site (`siteOf`). Where a host has no site for sure (an address, the local
 *    network), only the page's own origin.
 * 4. The page of a site may embed a file of another one, and then name any address there: a link that
 *    is not of the page's own site is marked by the absence of `cookies`. It must be asked for without
 *    cookies until its bytes were found to be this video.
 * 5. This says where a link leads, not where its server sends on: see `PageFile` for how to ask.
 */

/** A media file the tab loaded. */
export interface LoadedFile {
  key: string;
  otherKeys?: readonly string[];
  url: string;
  frameId: number;
  info: NonNullable<DetectedStream['progressive']>;
}

/** Links kept of one file. */
const MAX_LINKS = 2;
/** Links of one file looked at: a real one has a few servers in a few lists. */
const MAX_NAMED_LINKS = 40;
/** Characters of one stored answer (measured: 6,000 to 20,000), and of all answers of a tab. */
const MAX_ANSWER_LENGTH = 40_000;
export const MAX_TAB_ANSWERS_LENGTH = 200_000;
const MAX_MANIFESTS = 4;
/** How long a fuller answer about a video outlives a shorter one (ms): links are signed for hours. */
const FULLER_MS = 10 * 60_000;
/** Seconds the files of one video may differ. */
const SAME_VIDEO_SEC = 1;
/** How much the width : height of two qualities may differ (sizes are rounded to even numbers). */
const SAME_SHAPE = 0.03;

const keyOf = (url: string): string => dedupeKey(withoutByteRange(url));

/** A codec under one name, whatever the page calls it. */
function codecFamily(codec: string | undefined): string {
  const name = codec?.toLowerCase() ?? '';
  if (/^(?:h\.?264|avc)/.test(name)) return 'h264';
  if (/^(?:h\.?265|hevc|hvc|hev|bytevc1)/.test(name)) return 'h265';
  if (/^(?:h\.?266|vvc|bytevc2)/.test(name)) return 'h266';
  if (/^vp0?9/.test(name)) return 'vp9';
  if (/^av0?1/.test(name)) return 'av1';
  return name;
}

interface Group {
  files: { file: PageLinks; keys: string[] }[];
  own: string[];
  /** Of its files; of its other links when it lists none. */
  keys: Set<string>;
}

/** The groups of an answer, the files of their manifests with them. */
function readGroups(groups: readonly PageGroup[]): Group[] {
  const manifests = new Map<string, PageLinks[]>();
  const read = groups.map(({ own, files, manifest }): Group => {
    if (manifest !== undefined && !manifests.has(manifest) && manifests.size < MAX_MANIFESTS) manifests.set(manifest, filesOfManifest(manifest));
    const all = [...files, ...(manifests.get(manifest ?? '') ?? [])].map((file) => ({ file, keys: file.urls.map(keyOf) }));
    return { files: all, own, keys: new Set(all.length > 0 ? all.flatMap(({ keys }) => keys) : own.map(keyOf)) };
  });
  // Links outside a list say little (an author's page is one too): only when the page has no list.
  const lists = read.filter(({ files }) => files.length > 0);
  return [...lists, ...read.filter(({ files }) => files.length === 0)];
}

const holds = (file: LoadedFile, keys: ReadonlySet<string>): boolean => [file.key, ...(file.otherKeys ?? [])].some((key) => keys.has(key));

const isOfLength = (video: PageVideo, { info }: LoadedFile): boolean => info.durationSec !== undefined && Math.abs(info.durationSec - video.durationSec) <= SAME_VIDEO_SEC;

/** The object that names the file the `<video>` plays, and those that name one of its files too. */
function groupsOfVideo(groups: readonly Group[], video: PageVideo, loaded: readonly LoadedFile[]): Group[] {
  // A loaded file of another length: the files of another video, or of several.
  const usable = groups.filter(({ keys }) => loaded.every((file) => !holds(file, keys) || file.info.durationSec === undefined || isOfLength(video, file)));
  const played = loaded.filter((file) => lengthApart({ progressive: file.info }, playedAs(video, file)) !== undefined);
  const first = usable.find(({ keys }) => played.some((file) => holds(file, keys)));
  if (!first) return [];
  if (first.files.length === 0) return [first];
  const own = new Set([first]);
  const keys = new Set(first.keys);
  // A Set hands out what is added while it is walked; each group joins once.
  for (const _ of own) {
    for (const group of usable) {
      if (own.has(group) || group.files.length === 0 || ![...group.keys].some((key) => keys.has(key))) continue;
      own.add(group);
      for (const key of group.keys) keys.add(key);
    }
  }
  return [...own];
}

/** The player may show another quality than the file it loaded first: the shape has to fit, not the size. */
function playedAs({ width, height, durationSec }: PageVideo, { info }: LoadedFile): PlayedVideo {
  if (width === undefined || height === undefined || info.width === undefined || info.height === undefined) return { durationSec };
  const sameShape = Math.abs(width / height / (info.width / info.height) - 1) <= SAME_SHAPE;
  return { durationSec, ...(sameShape ? { width: info.width, height: info.height } : { width, height }) };
}

/** Says of a link the page names whether it may be used, given the links of the loaded files that vouch for it. */
export function linkRule(vouching: readonly string[], origin: string | undefined): (link: string) => boolean {
  const files = vouching.map((link) => parseHttpUrl(link)).filter((url) => url !== null);
  const hosts = new Set(files.map((url) => url.host));
  const origins = new Set(files.map((url) => url.origin));
  const sites = new Set(files.map((url) => siteOf(url.hostname)));
  return (link) => {
    const url = parseHttpUrl(link);
    if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '' || isBlockedUrl(link)) return false;
    const site = siteOf(url.hostname);
    if (site === undefined) return url.origin === origin && origins.has(url.origin);
    return hosts.has(url.host) || (url.port === '' && sites.has(site));
  };
}

const MEDIA_FILE = /\.(?:mp4|m4v|m4a|mov|webm)$/i;

/** A link outside a list is a file only when it looks like one: a page's own object names its other pages too. */
function looksLikeMedia(link: string, vouching: readonly string[]): boolean {
  const url = parseHttpUrl(link);
  if (!url) return false;
  const folder = (path: string): string => path.slice(0, path.replace(/\/$/, '').lastIndexOf('/') + 1);
  return MEDIA_FILE.test(url.pathname) || vouching.some((other) => {
    const file = parseHttpUrl(other);
    return file?.host === url.host && folder(file.pathname).length > 1 && folder(file.pathname) === folder(url.pathname);
  });
}

/**
 * The files of the video a `<video>` plays, from what stands beside it; undefined when nothing the tab
 * loaded vouches for it. `origin`: that of the page that was read, as the browser says it.
 */
export function checkPageFiles(video: PageVideo, page: { frameId: number; at: number; origin: string | undefined }, loaded: readonly LoadedFile[]): PageFiles | undefined {
  // What another frame loaded says nothing about this one: an embed may name the page's video.
  const own = loaded.filter((file) => file.frameId === page.frameId);
  const groups = groupsOfVideo(readGroups(video.groups), video, own);
  if (groups.length === 0) return undefined;
  const keys = new Set(groups.flatMap((group) => [...group.keys]));
  const vouching = own.filter((file) => holds(file, keys) && isOfLength(video, file));
  const links = vouching.map((file) => file.url);
  const isUsable = linkRule(links, page.origin);
  const vouched = new Set(vouching.flatMap((file) => [file.key, ...(file.otherKeys ?? [])]));

  const listed = groups.flatMap((group) => group.files);
  const named = listed.length > 0 ? listed : groups.flatMap((group) => group.own.filter((url) => looksLikeMedia(url, links)).map((url) => ({ file: { urls: [url] }, keys: [keyOf(url)] })));
  // Each file by its links' keys: one link of each, of two signatures the nearest to the player.
  const found: { file: PageLinks; links: Map<string, string> }[] = [];
  const byKey = new Map<string, (typeof found)[number]>();
  for (const { file, keys: names } of named) {
    let known = names.map((key) => byKey.get(key)).find((other) => other !== undefined);
    // One file in two lists: what either says about it.
    if (known) known.file = { ...file, ...known.file };
    else found.push((known = { file, links: new Map() }));
    for (const [n, key] of names.entries()) {
      // A page may name links in a chain, which would make one file of thousands.
      if (byKey.has(key) || known.links.size >= MAX_NAMED_LINKS) continue;
      byKey.set(key, known);
      known.links.set(key, file.urls[n] ?? '');
    }
  }

  const loadedFiles = new Set<PageFile>();
  const files: PageFile[] = [];
  for (const { file, links: named } of found) {
    const { urls: _, ...hints } = file;
    // The link the page used first, then the other servers in the page's order.
    const all = [...named].filter(([, url]) => isUsable(url));
    const isLoaded = all.some(([key]) => vouched.has(key));
    const usable = all.toSorted(([a], [b]) => Number(vouched.has(b)) - Number(vouched.has(a))).map(([, url]) => withoutByteRange(url));
    if (usable.length === 0) continue;
    // With or without cookies: one rule for all links of a file.
    const cookies = isSameSite(page.origin, usable[0] ?? '');
    const kept = usable.filter((url) => isSameSite(page.origin, url) === cookies).slice(0, MAX_LINKS);
    const checked: PageFile = { urls: kept, ...(cookies ? { cookies } : {}), ...hints, ...(hints.kind === undefined && codecKind(hints.codec ?? '') === 'audio' ? { kind: 'audio' as const } : {}) };
    files.push(checked);
    if (isLoaded) loadedFiles.add(checked);
  }

  // Too many encodings: first what the page loaded, then the best of each height and codec.
  const seen = new Set<string>();
  const rank = new Map<PageFile, number>();
  for (const file of files.toSorted((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))) {
    const like = `${file.kind ?? ''} ${file.height ?? '?'} ${codecFamily(file.codec)}`;
    rank.set(file, loadedFiles.has(file) ? 0 : file.height === undefined || !seen.has(like) ? 1 : 2);
    seen.add(like);
  }
  const kept: PageFile[] = [];
  let length = 0;
  for (const file of files.toSorted((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0))) {
    length += JSON.stringify(file).length;
    if (kept.length >= MAX_PAGE_FILES || length > MAX_ANSWER_LENGTH) break;
    kept.push(file);
  }
  // One file says nothing the network did not.
  if (kept.length < 2) return undefined;
  return { loaded: vouching.map((file) => stableHash(file.key)), frameId: page.frameId, at: page.at, durationSec: video.durationSec, files: kept };
}

/** The newest answer that one of a video's files vouches for; `keys`: the `dedupeKey`s of its files. */
export function pageFilesOf(answers: readonly PageFiles[], keys: readonly string[], frameId: number): PageFiles | undefined {
  const marks = new Set(keys.map(stableHash));
  return answers.findLast((answer) => answer.frameId === frameId && answer.loaded.some((mark) => marks.has(mark)));
}

/**
 * The answers of a tab with a new one, which takes the place of an older one about the same video. Not
 * of a fuller one read a short while ago: a busy page may be read in part only.
 */
export function withPageFiles(answers: readonly PageFiles[], added: PageFiles): PageFiles[] {
  const same = (answer: PageFiles): boolean => answer.frameId === added.frameId && answer.loaded.some((key) => added.loaded.includes(key));
  if (answers.some((answer) => same(answer) && answer.files.length > added.files.length && added.at - answer.at < FULLER_MS)) return [...answers];
  const next = [...answers.filter((answer) => !same(answer)), added].slice(-MAX_TAB_ANSWERS);
  while (next.length > 1 && JSON.stringify(next).length > MAX_TAB_ANSWERS_LENGTH) next.shift();
  return next;
}
