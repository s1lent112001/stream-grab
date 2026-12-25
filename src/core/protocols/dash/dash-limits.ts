import { inheritAttributes, stringToMpdXml, type MpdRepresentationInfo, type MpdXmlNode } from 'mpd-parser';
import { invalidManifest as invalid } from '@/core/protocols/manifest-values';

/**
 * What a manifest may make the parser build (1.6.1). mpd-parser writes out every segment a manifest
 * stands for before anything can look at the result, and a few hundred bytes can stand for billions of
 * them: the service worker then runs out of memory, or stays busy for minutes. So the segments are
 * counted first, from the attributes the parser would expand.
 */
export const DASH_EXPANSION = {
  /** Periods, sets and representations, each times its base URLs: 1,000 ad periods of 11 qualities are 13,000. */
  maxEntries: 50_000,
  /** Segments of all of them: a day in 2 s segments, 16 qualities on 3 CDNs, is 2,100,000. */
  maxSegments: 3_000_000,
  /** Characters of all segment URLs: a short manifest may name a very long one for each segment. */
  maxUrlCharacters: 1_000_000_000,
  /** Digits `$Number%0<width>d$` may pad to. */
  maxPadding: 20,
} as const;

/** Beyond this a segment number no longer counts up by one, and the parser would never stop. */
const MAX_NUMBER = 1e15;

const childrenOf = (node: MpdXmlNode, name: string): MpdXmlNode[] => Array.from(node.childNodes).filter((child) => child.tagName === name);

/** What the parser makes of periods, sets and representations: each base URL of a level multiplies them, with or without anything below. */
function entriesOf(mpd: MpdXmlNode): number {
  const bases = (node: MpdXmlNode): number => Math.max(1, childrenOf(node, 'BaseURL').length);
  let total = 0;
  for (const period of childrenOf(mpd, 'Period')) {
    const ofPeriod = bases(mpd) * bases(period);
    total += ofPeriod;
    for (const set of childrenOf(period, 'AdaptationSet')) {
      const ofSet = ofPeriod * bases(set);
      total += ofSet;
      for (const representation of childrenOf(set, 'Representation')) total += ofSet * bases(representation);
      if (total > DASH_EXPANSION.maxEntries) return total;
    }
    if (total > DASH_EXPANSION.maxEntries) return total;
  }
  return total;
}

const numberOf = (value: unknown, fallback: number): number => (typeof value === 'number' ? value : fallback);
/** As many times as a loop `while (n < count)` runs. */
const times = (count: number): number => (count > 0 ? Math.ceil(count) : 0);

type Attributes = Record<string, unknown>;

/** Segments of `@duration`: the whole period, or the window of a live manifest. */
function byDuration(a: Attributes, duration: number, timescale: number): number {
  const endNumber = typeof a.endNumber === 'number' ? a.endNumber : parseInt(typeof a.endNumber === 'string' ? a.endNumber : '', 10);
  if (a.type !== 'dynamic') {
    if (!Number.isNaN(endNumber)) return times(endNumber);
    return times(numberOf(a.periodDuration, numberOf(a.sourceDuration, 0)) / (duration / timescale));
  }
  const now = (numberOf(a.NOW, 0) + numberOf(a.clientOffset, 0)) / 1000;
  // Without a start the parser writes nothing out.
  const since = now - (numberOf(a.availabilityStartTime, NaN) + numberOf(a.periodStart, 0));
  const start = Math.max(0, Math.floor(((since - numberOf(a.timeShiftBufferDepth, Infinity)) * timescale) / duration));
  const end = Number.isNaN(endNumber)
    ? Math.min(Math.ceil(((since + numberOf(a.minimumUpdatePeriod, 0)) * timescale) / duration), Math.floor((since * timescale) / duration))
    : endNumber;
  if (start > MAX_NUMBER || end > MAX_NUMBER) return Infinity;
  return times(end - start);
}

/** Segments of a `SegmentTimeline`, counted the way the parser walks it. */
function byTimeline(a: Attributes, timeline: readonly Attributes[], timescale: number): number {
  let total = 0;
  let time = -1;
  for (const [index, s] of timeline.entries()) {
    const duration = numberOf(s.d, NaN);
    const repeat = numberOf(s.r, 0) || 0;
    const at = numberOf(s.t, 0) || 0;
    if (time < 0 || (at && at > time)) time = at;
    let count: number;
    if (repeat >= 0) count = repeat + 1;
    else if (index + 1 < timeline.length) count = (numberOf(timeline[index + 1]?.t, NaN) - time) / duration;
    else if (a.type === 'dynamic' && numberOf(a.minimumUpdatePeriod, 0) > 0 && typeof a.media === 'string' && a.media.indexOf('$Number$') > 0) {
      const now = (numberOf(a.NOW, 0) + numberOf(a.clientOffset, 0)) / 1000;
      const length = now + numberOf(a.minimumUpdatePeriod, 0) - (numberOf(a.availabilityStartTime, NaN) + numberOf(a.periodStart, 0));
      count = Math.ceil((length * timescale - time) / duration);
    } else count = (numberOf(a.sourceDuration, 0) * timescale - time) / duration;
    const segments = times(count);
    total += segments;
    if (!(total <= DASH_EXPANSION.maxSegments)) return Infinity;
    time += duration * segments;
  }
  // Each entry is walked for every representation, also one that stands for no segment.
  return Math.max(total, timeline.length);
}

/** Segments the parser would write out for one entry. */
function segmentsOf({ attributes, segmentInfo }: MpdRepresentationInfo): number {
  const { template, base, list, segmentTimeline } = segmentInfo;
  const own = template ?? (base ? undefined : list);
  if (!own) return 1;
  const a: Attributes = { ...attributes, ...own };
  if (Math.abs(numberOf(a.startNumber, 1)) > MAX_NUMBER) return Infinity;
  const duration = numberOf(a.duration, 0);
  const timescale = numberOf(a.timescale, 1) || 1;
  const listed = template ? 0 : (list?.segmentUrls?.length ?? 0);
  if (duration) return Math.max(listed, byDuration(a, duration, timescale));
  return Math.max(listed, segmentTimeline ? byTimeline(a, segmentTimeline, timescale) : 1);
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** About how long each segment's URL of an entry gets. A segment's address replaces the query of its base. */
function urlLength({ attributes, segmentInfo }: MpdRepresentationInfo): number {
  const base = textOf(attributes.baseUrl).split(/[?#]/, 1)[0] ?? '';
  const media = textOf(segmentInfo.template?.media);
  const ids = media.split('$RepresentationID').length - 1;
  return base.length + media.length + ids * textOf(attributes.id).length;
}

/** Whether a template pads a number further than any real one, read the way the parser reads it. */
function padsWithoutEnd({ segmentInfo }: MpdRepresentationInfo): boolean {
  const initialization = segmentInfo.template?.initialization as { sourceURL?: unknown } | undefined;
  return [segmentInfo.template?.media, initialization?.sourceURL].some((template) =>
    [...textOf(template).matchAll(/\$[A-z]*%0([0-9]+)d\$/g)].some(([, width]) => Number(width) > DASH_EXPANSION.maxPadding),
  );
}

/**
 * Refuses a manifest that would make the parser build more than `DASH_EXPANSION` allows. A manifest
 * the parser cannot read at all is left to it to report.
 * @throws StreamGrabError MANIFEST_INVALID
 */
export function assertExpandable(text: string, url: string, now: number): void {
  let representations: MpdRepresentationInfo[];
  let entries: number;
  try {
    const mpd = stringToMpdXml(text);
    entries = entriesOf(mpd);
    representations = entries > DASH_EXPANSION.maxEntries ? [] : inheritAttributes(mpd, { manifestUri: url, NOW: now, eventHandler: () => undefined }).representationInfo;
  } catch {
    return;
  }
  if (entries > DASH_EXPANSION.maxEntries) throw invalid('The MPD lists too many representations to be read');
  let segments = 0;
  let characters = 0;
  for (const representation of representations) {
    if (padsWithoutEnd(representation)) throw invalid('The MPD pads its segment numbers without end');
    const count = segmentsOf(representation);
    segments += count;
    if (!(segments <= DASH_EXPANSION.maxSegments)) throw invalid(`The MPD stands for more than ${DASH_EXPANSION.maxSegments} segments`);
    characters += count * urlLength(representation);
    if (characters > DASH_EXPANSION.maxUrlCharacters) throw invalid('The MPD stands for segment addresses too long to be written out');
  }
}
