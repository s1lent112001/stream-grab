import { PAGE_FILES_LIMITS, type PageGroup, type PageLinks } from '@/shared/types/page-files';

/**
 * Reads which media links a page keeps beside a `<video>` (1.6.1), in the page's own world: pages
 * built with a component library hang the data of their elements on the elements themselves. It
 * searches upwards from the `<video>` through what the page added to each element, and knows no site:
 * it looks for lists of files (objects with a link and a picture size, bitrate or type), and for a
 * DASH manifest as text.
 *
 * It only looks:
 * - properties are read through their descriptors, so no getter of the page runs. A Proxy cannot be
 *   told from an object, and its traps run; what they throw stays here;
 * - only plain objects and arrays are entered. Elements, windows, buffers, and the nodes component
 *   libraries link into one tree of the whole page are instances of a class;
 * - levels, objects, depth, items and time are limited; what was found by then is the answer.
 */

export const READER_LIMITS = {
  /** Elements, the `<video>` first. */
  levels: 9,
  /** Objects and arrays entered, over all levels (measured: 340 and 720 at most on two platforms, 3,300 on one). */
  objects: 5000,
  /** Properties between an element and an object. */
  depth: 10,
  /** Properties of one object, and items of one array. */
  properties: 400,
  items: 100,
  /** Objects looked at for one file of a list, and how deep a link to it may be; a link further down is another file's. */
  fileObjects: 150,
  fileDepth: 3,
  ms: 25,
} as const;

// Kept from before the page's scripts: they may replace the global ones.
const { getOwnPropertyDescriptor, getOwnPropertyNames, getPrototypeOf, keys } = Object;
const { isArray } = Array;
const { stringify } = JSON;
const ObjectPrototype = Object.prototype;

type Plain = Record<string, unknown>;

/** A property's value without running its getter. */
function valueOf(object: object, key: string | number): unknown {
  return getOwnPropertyDescriptor(object, key)?.value;
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

function isPlain(value: unknown): value is Plain {
  if (!isObject(value) || isArray(value)) return false;
  const prototype: unknown = getPrototypeOf(value);
  return prototype === ObjectPrototype || prototype === null;
}

/** Links to something else than a video or a sound: by the extension of their path. */
const OTHER_FILE = /^[^?#]*\.(?:jpe?g|png|gif|webp|avif|heic|svg|image|ico|js|mjs|css|json|html?|php|vtt|srt|ttml|woff2?|ttf|wasm|m3u8|mpd|zip|pdf)(?:[?#]|$)/i;

const isLink = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 10 && value.length <= PAGE_FILES_LIMITS.urlLength && /^https?:\/\//i.test(value) && !OTHER_FILE.test(value);

const isManifest = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 100 && value.length <= PAGE_FILES_LIMITS.manifestLength && /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^>]*-->\s*)?<MPD[\s>]/.test(value.slice(0, 1000));

const SUBTITLES = /^(?:web)?vtt$|^srt$|^ttml$|subtitle|caption/i;

/** What a property says about a file, by the end of its name: `Width`, `video_height`, `bitRate`, `DataSize`, `mimeType`. */
function hintOf(name: string, value: unknown): Omit<PageLinks, 'urls'> {
  if (typeof value === 'number') {
    if (/width$/i.test(name)) return { width: value };
    if (/height$/i.test(name)) return { height: value };
    if (/(?:bit_?rate|bandwidth)$/i.test(name)) return { bitrate: value };
    if (/size$/i.test(name)) return { bytes: value };
  } else if (typeof value === 'string' && value.length <= 64) {
    if (/codec(?:_?type|s|_?string)?$/i.test(name)) return { codec: value };
    const kind = /type$/i.test(name) ? /^(video|audio)(?:\/|$)/i.exec(value)?.[1]?.toLowerCase() : undefined;
    if (kind === 'video' || kind === 'audio') return { kind };
  }
  return {};
}

/** A name of a quality such as "720p" gives its height. */
const heightNamed = (value: unknown): number | undefined => {
  const height = typeof value === 'string' && value.length <= 64 ? /^(\d{3,4})p/i.exec(value)?.[1] : undefined;
  return height === undefined ? undefined : Number(height);
};

const saysFile = ({ width, height, bitrate, kind }: Omit<PageLinks, 'urls'>): boolean => (width ?? height ?? bitrate ?? kind) !== undefined;

interface ListedFile {
  file: PageLinks;
  /** As the page counts it: seconds or milliseconds. */
  duration?: number;
}

/**
 * One file of a list: an object with links to it, its own or a few levels down, and something a file
 * has. Undefined for anything else, also for an object that has such a list itself: a video in a list
 * of videos. The objects of a file are added to `seen`: they hold nothing else.
 */
function fileOf(item: unknown, seen: Set<unknown>): ListedFile | undefined {
  if (!isPlain(item)) return undefined;
  /** `sure`: an object that says what the file is names the link itself. */
  const urls: { url: string; sure: boolean }[] = [];
  let hints: Omit<PageLinks, 'urls'> = {};
  let named: number | undefined;
  let duration: number | undefined;
  const objects: object[] = [];
  /** False: no file. `inList`: an item of a list inside the file, which may only be one more link to it. */
  const look = (object: object, depth: number, inList: boolean): boolean => {
    if (objects.push(object) > READER_LIMITS.fileObjects) return false;
    const list = isArray(object);
    const names = list ? indices(object) : keys(object).slice(0, READER_LIMITS.properties);
    const inside: object[] = [];
    let own: Omit<PageLinks, 'urls'> = {};
    const before = urls.length;
    for (const name of names) {
      const value = valueOf(object, name);
      // A video of its own, with all its files.
      if (isManifest(value)) return false;
      if (isLink(value)) {
        if (depth > READER_LIMITS.fileDepth) return false;
        urls.push({ url: value, sure: false });
      } else if (isObject(value)) {
        if (depth < READER_LIMITS.fileDepth + 2 && (isArray(value) || isPlain(value))) inside.push(value);
      } else if (!list) {
        if (typeof value === 'string' && value.length <= 64 && /(?:type|format|variant|kind)$/i.test(String(name)) && SUBTITLES.test(value)) return false;
        own = { ...hintOf(String(name), value), ...own };
        named ??= heightNamed(value);
        if (typeof value === 'number' && value > 0 && /duration$/i.test(String(name))) duration ??= value;
      }
    }
    // What stands nearer to the top is about the file.
    if (depth <= READER_LIMITS.fileDepth) hints = { ...own, ...hints };
    const direct = urls.length;
    for (const value of inside) {
      const from = urls.length;
      if (!look(value, depth + 1, list)) return false;
      // Links in a list belong to the object that has the list.
      if (isArray(value) && saysFile(own)) for (const link of urls.slice(from)) link.sure = true;
    }
    if (saysFile(own)) for (const link of urls.slice(before, direct)) link.sure = true;
    return !(inList && urls.length > before && (own.width !== undefined || own.height !== undefined || own.bitrate !== undefined));
  };
  if (!look(item, 0, false) || urls.length === 0) return undefined;
  if (hints.height === undefined && hints.width === undefined && named !== undefined) hints.height = named;
  if (!saysFile(hints)) return undefined;
  for (const object of objects) seen.add(object);
  // The rest is something else beside the file: its author's page.
  const sure = urls.filter((link) => link.sure);
  const links = new Set((sure.length > 0 ? sure : urls).map(({ url }) => url));
  return { file: { urls: [...links].slice(0, PAGE_FILES_LIMITS.urls), ...hints }, ...(duration === undefined ? {} : { duration }) };
}

/** Whether the files of a list are one video: not of several lengths or shapes, and with something that tells them apart. */
function areOneVideo(files: readonly ListedFile[]): boolean {
  const spread = (values: readonly number[]): number => (values.length < 2 ? 1 : Math.max(...values) / Math.min(...values));
  if (spread(files.flatMap(({ duration }) => duration ?? [])) > 1.02) return false;
  if (spread(files.flatMap(({ file: { width, height } }) => (width !== undefined && height !== undefined && width > 0 && height > 0 ? width / height : []))) > 1.05) return false;
  return files.length < 2 || new Set(files.map(({ file: { height, width, bitrate, codec, kind } }) => stringify([height, width, bitrate, codec, kind]))).size > 1;
}

const indices = (list: readonly unknown[]): number[] => {
  const length = Number(valueOf(list, 'length'));
  return Array.from({ length: Math.min(length > 0 ? length : 0, READER_LIMITS.items) }, (_, index) => index);
};

/** The media links an object holds, in its properties and its lists; `late`: the time is up. */
function groupOf(object: Plain, names: readonly string[], seen: Set<unknown>, late: () => boolean): PageGroup {
  const group: PageGroup = { own: [], files: [] };
  for (const name of names) {
    if (late()) break;
    const value = valueOf(object, name);
    if (isLink(value)) group.own.push(value);
    else if (isManifest(value)) group.manifest ??= value;
    else if (isArray(value)) {
      const items = indices(value).map((index) => valueOf(value, index));
      group.own.push(...items.filter(isLink));
      const files = items.map((item) => (late() ? undefined : attempt(item, seen))).filter((file) => file !== undefined);
      if (areOneVideo(files)) group.files.push(...files.map(({ file }) => file));
    }
  }
  return group;
}

/** A page's object may throw on any look at it (a revoked Proxy): it is then no file. */
function attempt(item: unknown, seen: Set<unknown>): ListedFile | undefined {
  try {
    return fileOf(item, seen);
  } catch {
    return undefined;
  }
}

/** The groups of links beside `start`, nearest first. */
export function readBeside(start: Element, clock: () => number): PageGroup[] {
  const deadline = clock() + READER_LIMITS.ms;
  const late = (): boolean => clock() > deadline;
  const groups: PageGroup[] = [];
  const seen = new Set<unknown>();
  let entered = 0;
  let length = 0;

  /** Reads one object and says what to read next; false: enough was found. */
  const enter = (object: object, inside: object[]): boolean => {
    const names = isArray(object) ? indices(object) : keys(object).slice(0, READER_LIMITS.properties);
    for (const name of names) {
      const value = valueOf(object, name);
      if (isObject(value)) inside.push(value);
    }
    if (isArray(object)) return true;
    const group = groupOf(object as Plain, names as string[], seen, late);
    if (group.files.length === 0 && group.manifest === undefined && group.own.length < 2) return true;
    group.files = group.files.slice(0, PAGE_FILES_LIMITS.files);
    group.own = group.own.slice(0, PAGE_FILES_LIMITS.files);
    const size = stringify(group).length;
    if (length + size > PAGE_FILES_LIMITS.answerLength) return true;
    length += size;
    groups.push(group);
    return groups.length < PAGE_FILES_LIMITS.groups;
  };

  let element: Element | null = start;
  for (let level = 0; element && level < READER_LIMITS.levels; level++, element = element.parentElement) {
    const queue: { value: object; depth: number }[] = [];
    // What the page added to the element: an element has no own properties of its own.
    for (const name of getOwnPropertyNames(element)) {
      const value = valueOf(element, name);
      if (isObject(value)) queue.push({ value, depth: 0 });
    }
    for (let next = 0; next < queue.length; next++) {
      const { value, depth } = queue[next]!;
      if (seen.has(value)) continue;
      seen.add(value);
      if (++entered > READER_LIMITS.objects || late()) return groups;
      const inside: object[] = [];
      try {
        if (!isArray(value) && !isPlain(value)) continue;
        if (!enter(value, inside)) return groups;
      } catch {
        // An object of the page that throws when it is looked at.
        continue;
      }
      if (depth >= READER_LIMITS.depth) continue;
      // No more than can still be entered.
      for (const child of inside.slice(0, READER_LIMITS.objects)) if (queue.length - next <= READER_LIMITS.objects) queue.push({ value: child, depth: depth + 1 });
    }
  }
  return groups;
}
