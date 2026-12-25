import { codecKind } from '@/core/protocols/codecs';
import { PAGE_FILES_LIMITS, parseHints, type PageLinks } from '@/shared/types/page-files';
import { parseHttpUrl } from '@/shared/utils/url';

/**
 * The files of a DASH manifest a page keeps as text (1.6.1), when each of its tracks is one file. The
 * text is a page's, read before anything vouches for it, so it never reaches the DASH parser: a few
 * hundred characters of `SegmentTimeline` or nested `BaseURL`s make that one build millions of
 * entries. One pass over the tags is enough here, and its cost is the length of the text: of each tag
 * only the attributes used are kept, so a representation copies a fixed number of its set's.
 */

/** Manifests with any of these are not of single files, or are not read: comments hide tags, a DTD defines entities. */
const REFUSED = /<!|<(?:\w+:)?(?:SegmentTemplate|SegmentTimeline|SegmentList|ContentProtection)\b/i;
const MAX_TRACKS = 60;
/** The only attributes read. A set may carry thousands, and each of its representations takes them over. */
const READ = new Set(['type', 'contentType', 'mimeType', 'width', 'height', 'bandwidth', 'codecs']);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text: string): string => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name] ?? '');

function attributesOf(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [, name = '', double, single] of text.matchAll(/([\w:-]{1,64})=(?:"([^"<>]*)"|'([^'<>]*)')/g)) {
    if (READ.has(name)) found[name] = decode(double ?? single ?? '');
  }
  return found;
}

export function filesOfManifest(text: string): PageLinks[] {
  if (text.length > PAGE_FILES_LIMITS.manifestLength || REFUSED.test(text)) return [];
  const files: PageLinks[] = [];
  let periods = 0;
  let set: Record<string, string> = {};
  let track: { attributes: Record<string, string>; urls: string[] } | undefined;
  // A tag and the text after it.
  for (const [, close = '', tag = '', rest = '', content = ''] of text.matchAll(/<(\/?)(?:\w{1,16}:)?(\w{1,32})([^<>]*)>([^<]*)/g)) {
    const opens = close === '';
    if (tag === 'MPD' && opens && attributesOf(rest)['type'] === 'dynamic') return [];
    // Several periods: a track is a file in each, not one file.
    if (tag === 'Period' && opens && ++periods > 1) return [];
    if (tag === 'AdaptationSet') set = opens ? attributesOf(rest) : {};
    if (tag === 'BaseURL' && opens) {
      const url = decode(content.trim());
      // A relative link has no address: the text of a page has none itself.
      if (track && track.urls.length < PAGE_FILES_LIMITS.urls && url.length <= PAGE_FILES_LIMITS.urlLength && parseHttpUrl(url)) track.urls.push(url);
    }
    if (tag !== 'Representation') continue;
    if (opens) {
      track = rest.endsWith('/') ? undefined : { attributes: { ...set, ...attributesOf(rest) }, urls: [] };
      continue;
    }
    if (track && track.urls.length > 0) {
      const { contentType = '', mimeType = '', width, height, bandwidth, codecs } = track.attributes;
      const kind = /^(video|audio)\b/.exec(contentType || mimeType)?.[1] ?? codecKind(codecs ?? '');
      if (kind === 'video' || kind === 'audio') files.push({ urls: track.urls, ...parseHints({ width: Number(width), height: Number(height), bitrate: Number(bandwidth), codec: codecs }), kind });
      if (files.length >= MAX_TRACKS) return files;
    }
    track = undefined;
  }
  return files;
}
