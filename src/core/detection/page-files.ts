import { shorterSide } from '@/core/download/labels';
import type { DetectedStream, ProgressiveInfo, TrackFile } from '@/core/models/detected-stream';
import { isSameSite, siteOf } from '@/core/network/site';
import { codecFamily, codecKind } from '@/core/protocols/codecs';
import { MAX_PAGE_FILES, MAX_TAB_ANSWERS, type PageFile, type PageFiles } from '@/core/models/page-files';
import type { PageGroup, PageLinks, PageVideo } from '@/shared/types/page-files';
import { stableHash } from '@/shared/utils/hash';
import { dedupeKey, parseHttpUrl, withoutByteRange } from '@/shared/utils/url';
import { isBlockedUrl } from './blocked-sites';
import { filesOfManifest } from './page-manifest';
import { lengthApart, type PlayedVideo } from './player-match';
import { NamedLinks } from './same-link';
import { lacksSound } from './video-files';

/**
 * Which files are one video, by the page's own data beside its player (1.6.1). The data is not
 * trusted: a page could name any address to have the extension ask for it with the browser's cookies.
 *
 * 1. An answer counts only when one of its links is a file the tab really loaded, and the extension
 *    found to be media, of the length (and picture size) the `<video>` shows. The player may have added
 *    parameters of its own to the link (`NamedLinks`).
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

/** Links kept of one file, and one more when the page names one of them also with something added: a server may want that. */
const MAX_LINKS = 2;
/** Links of one file looked at: a real one has a few servers in a few lists. */
const MAX_NAMED_LINKS = 40;
/** Links not kept that an answer still knows its video's files by, as marks only. */
const MAX_OTHER_MARKS = 200;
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

/** `keys`: of its links, in their order (`NamedLinks.keyOf`). */
interface NamedFile {
  file: PageLinks;
  keys: string[];
}

interface Group {
  files: NamedFile[];
  own: string[];
  /** Of its files; of its other links when it lists none. */
  keys: Set<string>;
}

/** The groups of an answer, the files of their manifests with them. */
function readGroups(groups: readonly PageGroup[]): { groups: Group[]; links: NamedLinks } {
  const manifests = new Map<string, PageLinks[]>();
  const raw = groups.map(({ own, files, manifest }) => {
    if (manifest !== undefined && !manifests.has(manifest) && manifests.size < MAX_MANIFESTS) manifests.set(manifest, filesOfManifest(manifest));
    const all = [...files, ...(manifests.get(manifest ?? '') ?? [])].map((file) => ({ file, keys: file.urls.map(keyOf) }));
    return { files: all, own, ownKeys: all.length > 0 ? [] : own.map(keyOf) };
  });
  const links = new NamedLinks(raw.flatMap(({ files, ownKeys }) => [...files.flatMap(({ file, keys }) => keys.map((key) => ({ key, bytes: file.bytes }))), ...ownKeys.map((key) => ({ key }))]));
  const read = raw.map(({ files, own, ownKeys }): Group => {
    const all = files.map(({ file, keys }) => ({ file, keys: keys.map((key) => links.keyOf(key)) }));
    return { files: all, own, keys: new Set(all.length > 0 ? all.flatMap(({ keys }) => keys) : ownKeys.map((key) => links.keyOf(key))) };
  });
  // Links outside a list say little (an author's page is one too): only when the page has no list.
  const lists = read.filter(({ files }) => files.length > 0);
  return { groups: [...lists, ...read.filter(({ files }) => files.length === 0)], links };
}

/** A loaded file, known by the page's links to it as well. */
function asNamed(file: LoadedFile, links: NamedLinks): LoadedFile {
  const named = [file.key, ...(file.otherKeys ?? [])].flatMap((key) => links.loadedAs(key, file.info.bytes) ?? []);
  return named.length === 0 ? file : { ...file, otherKeys: [...new Set([...(file.otherKeys ?? []), ...named])] };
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
  // Without a loaded file of this length nothing can vouch: the page's text is not read at all.
  if (!loaded.some((file) => file.frameId === page.frameId && isOfLength(video, file))) return undefined;
  // What another frame loaded says nothing about this one: an embed may name the page's video.
  const read = readGroups(video.groups);
  const own = loaded.filter((file) => file.frameId === page.frameId).map((file) => asNamed(file, read.links));
  const groups = groupsOfVideo(read.groups, video, own);
  if (groups.length === 0) return undefined;
  const keys = new Set(groups.flatMap((group) => [...group.keys]));
  const vouching = own.filter((file) => holds(file, keys) && isOfLength(video, file));
  const links = vouching.map((file) => file.url);
  const isUsable = linkRule(links, page.origin);
  const vouched = new Set(vouching.flatMap((file) => [file.key, ...(file.otherKeys ?? [])]));

  const listed = groups.flatMap((group) => group.files);
  const named = listed.length > 0 ? listed : groups.flatMap((group) => group.own.filter((url) => looksLikeMedia(url, links)).map((url): NamedFile => ({ file: { urls: [url] }, keys: [read.links.keyOf(keyOf(url))] })));
  // Each file by its links' keys: one link of each, of two signatures the nearest to the player.
  const found: { file: PageLinks; links: { key: string; own: string; url: string }[] }[] = [];
  const byKey = new Map<string, (typeof found)[number]>();
  /** The links as the page gives them, `own` above: two of them may have one key. */
  const marked = new Set<string>();
  for (const { file, keys: names } of named) {
    let known = names.map((key) => byKey.get(key)).find((other) => other !== undefined);
    // One file in two lists: what either says about it.
    if (known) known.file = { ...file, ...known.file };
    else found.push((known = { file, links: [] }));
    for (const [n, key] of names.entries()) {
      const url = file.urls[n] ?? '';
      const own = keyOf(url);
      // A page may name links in a chain, which would make one file of thousands.
      if (marked.has(own) || (byKey.get(key) ?? known) !== known || known.links.length >= MAX_NAMED_LINKS) continue;
      byKey.set(key, known);
      known.links.push({ key, own, url });
      marked.add(own);
    }
  }

  const loadedFiles = new Set<PageFile>();
  const files: PageFile[] = [];
  for (const { file, links: named } of found) {
    const { urls: _, ...hints } = file;
    // The link the page used first, then the other servers in the page's order, then other links to the same ones.
    const all = named.filter(({ url }) => isUsable(url));
    const isLoaded = all.some(({ key }) => vouched.has(key));
    const second = new Set(all.filter(({ key }, n) => all.findIndex((other) => other.key === key) < n));
    const rank = (link: (typeof all)[number]): number => (vouched.has(link.own) ? 0 : second.has(link) ? 3 : vouched.has(link.key) ? 1 : 2);
    const sorted = all.toSorted((a, b) => rank(a) - rank(b));
    const [best] = sorted;
    if (!best) continue;
    // With or without cookies: one rule for all links of a file.
    const cookies = isSameSite(page.origin, best.url);
    const usable = sorted.filter(({ url }) => isSameSite(page.origin, url) === cookies);
    const few = usable.slice(0, MAX_LINKS);
    const other = few.some((link) => second.has(link)) ? undefined : usable.find((link) => second.has(link));
    const kept = [...few, ...(other ? [other] : [])].map(({ url }) => withoutByteRange(url));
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
  const sorted = files.toSorted((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  // Too long: rather all the files than a third link to some.
  if (JSON.stringify(sorted.slice(0, MAX_PAGE_FILES)).length > MAX_ANSWER_LENGTH) for (const file of sorted) file.urls.length = Math.min(file.urls.length, MAX_LINKS);
  for (const file of sorted) {
    length += JSON.stringify(file).length;
    if (kept.length >= MAX_PAGE_FILES || length > MAX_ANSWER_LENGTH) break;
    kept.push(file);
  }
  // One file says nothing the network did not.
  if (kept.length < 2) return undefined;
  return { loaded: [...new Set(vouching.map((file) => stableHash(file.key)))], frameId: page.frameId, at: page.at, durationSec: video.durationSec, files: kept, ...othersOf(kept, [...byKey.keys(), ...marked]) };
}

/** The links the page names besides those kept (other servers, other sites): the player may load one of them later. */
function othersOf(kept: readonly PageFile[], keys: Iterable<string>): Pick<PageFiles, 'others'> {
  const known = new Set(kept.flatMap(({ urls }) => urls.map(keyOf)));
  const others = [...new Set(keys)].filter((key) => !known.has(key)).slice(0, MAX_OTHER_MARKS).map(stableHash);
  return others.length > 0 ? { others } : {};
}

const linkMarks = new WeakMap<PageFiles, ReadonlySet<string>>();

/** The marks (`stableHash` of the key) of every link of an answer; kept, for the list asks for them at each change. */
function marksOf(answer: PageFiles): ReadonlySet<string> {
  let marks = linkMarks.get(answer);
  if (!marks) linkMarks.set(answer, (marks = new Set([...answer.files.flatMap(({ urls }) => urls.map((url) => stableHash(keyOf(url)))), ...(answer.others ?? [])])));
  return marks;
}

const namedLinks = new WeakMap<PageFiles, NamedLinks>();

/** The links of an answer that are kept as links, to know a file by that the player asked for with something added. */
function linksOf(answer: PageFiles): NamedLinks {
  let links = namedLinks.get(answer);
  if (!links) namedLinks.set(answer, (links = new NamedLinks(answer.files.flatMap(({ urls, bytes }) => urls.map((url) => ({ key: keyOf(url), bytes }))))));
  return links;
}

/** Whether a loaded file is this file of the answer, under a link with something added. */
export function isLoadedAs(answer: PageFiles, { urls }: PageFile, file: Pick<TrackFile, 'key' | 'otherKeys' | 'info'>): boolean {
  const links = linksOf(answer);
  const own = new Set(urls.map((url) => links.keyOf(keyOf(url))));
  return allKeys(file).some((key) => own.has(links.loadedAs(key, file.info.bytes) ?? ''));
}

const allKeys = ({ key, otherKeys }: Pick<TrackFile, 'key' | 'otherKeys'>): string[] => [key, ...(otherKeys ?? [])];

/** Whether two pictures have one shape; also when a size is not known. */
function sameShape(a: ProgressiveInfo, b: ProgressiveInfo): boolean {
  if (a.width === undefined || a.height === undefined || b.width === undefined || b.height === undefined) return true;
  return Math.abs(a.width / a.height / (b.width / b.height) - 1) <= SAME_SHAPE;
}

/**
 * The newest answer about the video a loaded file belongs to: one the file vouched for, or that names
 * it and was read of a video of its length (a quality the player loaded after the page was read).
 */
export function answerOf(answers: readonly PageFiles[], file: Pick<TrackFile, 'key' | 'otherKeys' | 'frameId' | 'info'>): PageFiles | undefined {
  const keys = allKeys(file);
  const marks = keys.map(stableHash);
  const { durationSec, bytes } = file.info;
  return answers.findLast(
    (answer) =>
      answer.frameId === file.frameId &&
      (answer.loaded.some((mark) => marks.includes(mark)) ||
        (durationSec !== undefined && Math.abs(durationSec - answer.durationSec) <= SAME_VIDEO_SEC && (marks.some((mark) => marksOf(answer).has(mark)) || keys.some((key) => linksOf(answer).loadedAs(key, bytes) !== undefined)))),
  );
}

/**
 * Tags the loaded files that one answer names as one video (`TrackFile.group`); true when a tag
 * changed. A tag outlives its answer, of which only the newest are kept. An answer that names two
 * pictures of different shapes says nothing about the second one.
 */
export function tagGroups(files: readonly TrackFile[], answers: readonly PageFiles[]): boolean {
  if (answers.length === 0) return false;
  const members = new Map<PageFiles, TrackFile[]>();
  for (const file of files) {
    const answer = file.named === undefined ? answerOf(answers, file) : undefined;
    if (!answer) continue;
    const known = members.get(answer) ?? [];
    if (known.every((other) => sameShape(other.info, file.info))) members.set(answer, [...known, file]);
  }
  const used = new Set<string>();
  let changed = false;
  for (const answer of answers.toReversed()) {
    const own = members.get(answer);
    if (!own) continue;
    let tag = own.find((file) => file.group !== undefined && !used.has(file.group))?.group ?? stableHash(own[0]?.key ?? '');
    if (used.has(tag)) tag = stableHash(`${tag} ${answer.at}`);
    used.add(tag);
    for (const file of own) {
      if (file.group === tag) continue;
      file.group = tag;
      changed = true;
    }
  }
  return changed;
}

/** Seconds a file only the page names may differ from the picture the player loaded (measured: up to 0.11). */
const SAME_FILE_SEC = 0.25;
/** Pictures that can be merged and that players show. */
const USABLE_CODECS: ReadonlySet<string> = new Set(['h264', 'h265', 'vp8', 'vp9', 'av1']);

/** Whether a checked file only the page names may be offered with a video: of its length, its shape and a known codec. */
export function isOfVideo(info: ProgressiveInfo, own: readonly TrackFile[]): boolean {
  const { durationSec, tracks } = info;
  if (durationSec === undefined || (tracks?.video === undefined && tracks?.audio === undefined)) return false;
  if (tracks.video !== undefined && (info.width === undefined || info.height === undefined || !USABLE_CODECS.has(codecFamily(tracks.video)))) return false;
  const pictures = own.filter((file) => file.named === undefined && file.info.tracks?.video !== undefined);
  return pictures.some((file) => file.info.durationSec !== undefined && Math.abs(file.info.durationSec - durationSec) <= SAME_FILE_SEC && (tracks.video === undefined || sameShape(file.info, info)));
}

/** Sound files looked at for one video: the best one, and another when it is not what the page says. */
const MAX_SOUNDS = 2;

/**
 * What to look at of an answer, the most useful first: a sound file while a picture lacks one, then the
 * best encoding of each height and codec the video's files do not have, the largest first. `isKnown`
 * says of a file that it needs no look (one of the video's, or refused before). The page's word only
 * chooses what is read; the file's header says what it is.
 */
export function filesToRead(answer: PageFiles, own: readonly TrackFile[], isKnown: (file: PageFile) => boolean): PageFile[] {
  const byBitrate = answer.files.toSorted((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  const open = byBitrate.filter((file) => !isKnown(file));
  const silent = lacksSound(own);
  const sounds = !silent ? [] : open.filter((file) => file.kind === 'audio').slice(0, MAX_SOUNDS);
  const quality = (size: { width?: number; height?: number }, codec: string | undefined): string => `${shorterSide(size) ?? '?'} ${codecFamily(codec)}`;
  const bitrates = new Map<string, number>();
  for (const { info } of own) {
    if (info.tracks?.video === undefined) continue;
    const like = quality(info, info.tracks.video);
    const bitrate = info.bytes !== undefined && info.durationSec !== undefined ? (info.bytes * 8) / info.durationSec : 0;
    bitrates.set(like, Math.max(bitrates.get(like) ?? 0, bitrate));
  }
  const seen = new Set<string>();
  const pictures = open.filter((file) => {
    if (file.kind === 'audio' || codecFamily(file.codec) === 'h266') return false;
    // Nothing says what it is: each is looked at.
    if (file.height === undefined) return true;
    const like = quality(file, file.codec);
    const has = bitrates.get(like);
    if (seen.has(like) || (has !== undefined && (file.bitrate ?? 0) <= has * BETTER)) return false;
    seen.add(like);
    return true;
  });
  // Without a size it may be the sound that is missing.
  const rank = (file: PageFile): number => shorterSide(file) ?? (silent ? Number.POSITIVE_INFINITY : 0);
  return [...sounds, ...pictures.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a)))];
}

/** A better encoding of a quality the video has is looked at when the page gives it this much more bitrate. */
const BETTER = 1.1;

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
