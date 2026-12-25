import {
  boundedHttpUrl,
  cleanText,
  METADATA_LIMITS,
  type FrameMetadata,
  type VideoElementInfo,
  type VideoObjectInfo,
} from '@/shared/types/page-metadata';
import { pickWatched } from '@/core/detection/watched-video';
import { isRecord } from '@/shared/utils/guards';
import { guessPost, isSiteTitleOnly } from './post-guess';
import { describePost } from './post-text';

/**
 * Reads title information from the current frame. Only reads the DOM and
 * parses JSON-LD as data (JSON.parse); nothing from the page is executed.
 */

const MAX_JSON_LD_SCRIPTS = 10;
const MAX_JSON_LD_LENGTH = 200_000;

function metaContent(doc: Document, selector: string): string | undefined {
  return cleanText(doc.querySelector<HTMLMetaElement>(selector)?.content);
}

const socialTitleOf = (doc: Document): string | undefined => metaContent(doc, 'meta[property="og:title"]') ?? metaContent(doc, 'meta[name="twitter:title"]');

function isVideoObject(node: Record<string, unknown>): boolean {
  const type = node['@type'];
  return type === 'VideoObject' || (Array.isArray(type) && type.includes('VideoObject'));
}

/** First http(s) URL of a `thumbnailUrl` value: a URL or a list of them. */
function firstThumbnailUrl(value: unknown, base: string): string | undefined {
  const values: unknown[] = Array.isArray(value) ? value.slice(0, 5) : [value];
  for (const item of values) {
    const url = boundedHttpUrl(item, METADATA_LIMITS.maxPictureUrlLength, base);
    if (url !== undefined) return url;
  }
  return undefined;
}

/** Depth-first collection of schema.org VideoObjects with a name or thumbnailUrl in parsed JSON-LD, in document order. */
function collectVideoObjects(value: unknown, base: string, found: VideoObjectInfo[], depth = 0): void {
  if (depth > 6 || found.length >= METADATA_LIMITS.maxVideoObjects) return;
  if (Array.isArray(value)) {
    for (const item of value) collectVideoObjects(item, base, found, depth + 1);
    return;
  }
  if (!isRecord(value)) return;
  if (isVideoObject(value)) {
    const object: VideoObjectInfo = {};
    const name = cleanText(value['name']);
    const thumbnailUrl = firstThumbnailUrl(value['thumbnailUrl'], base);
    if (name !== undefined) object.name = name;
    if (thumbnailUrl !== undefined) object.thumbnailUrl = thumbnailUrl;
    // Only objects that tell something count against the limit.
    if (name !== undefined || thumbnailUrl !== undefined) found.push(object);
  }
  for (const key of ['@graph', 'video', 'mainEntity', 'itemListElement']) {
    collectVideoObjects(value[key], base, found, depth + 1);
  }
}

/** The JSON-LD VideoObjects of the document (at most `maxVideoObjects`). */
export function structuredVideoObjects(doc: Document): VideoObjectInfo[] {
  const found: VideoObjectInfo[] = [];
  const scripts = [...doc.querySelectorAll('script[type="application/ld+json"]')].slice(0, MAX_JSON_LD_SCRIPTS);
  for (const script of scripts) {
    const text = script.textContent;
    if (text.length === 0 || text.length > MAX_JSON_LD_LENGTH) continue;
    try {
      collectVideoObjects(JSON.parse(text), doc.baseURI, found);
    } catch {
      // Malformed JSON-LD is common; ignore it.
    }
  }
  return found;
}

export function structuredVideoTitle(doc: Document): string | undefined {
  return structuredVideoObjects(doc).find((object) => object.name !== undefined)?.name;
}

function labelledByText(doc: Document, element: Element): string | undefined {
  const ids = element.getAttribute('aria-labelledby')?.split(/\s+/) ?? [];
  const text = ids.map((id) => doc.getElementById(id)?.textContent ?? '').join(' ');
  return cleanText(text);
}

export function describeVideoElement(doc: Document, video: HTMLVideoElement): VideoElementInfo {
  const info: VideoElementInfo = {};
  const title =
    cleanText(video.getAttribute('title')) ??
    cleanText(video.getAttribute('aria-label')) ??
    labelledByText(doc, video) ??
    cleanText(video.closest('figure')?.querySelector('figcaption')?.textContent);
  if (title !== undefined) info.title = title;
  if (Number.isFinite(video.duration) && video.duration > 0) info.duration = video.duration;
  if (video.videoWidth > 0) info.width = video.videoWidth;
  if (video.videoHeight > 0) info.height = video.videoHeight;
  const base = doc.baseURI;
  const src = videoSrc(doc, video);
  if (src !== undefined) info.src = src;
  const sources = [...video.querySelectorAll('source[src]')]
    .slice(0, METADATA_LIMITS.maxVideoSources)
    .map((source) => boundedHttpUrl(source.getAttribute('src'), METADATA_LIMITS.maxUrlLength, base))
    .filter((url) => url !== undefined);
  if (sources.length > 0) info.sources = sources;
  const poster = boundedHttpUrl(video.getAttribute('poster'), METADATA_LIMITS.maxPictureUrlLength, base);
  if (poster !== undefined) info.poster = poster;
  if (hasPicture(video)) info.hasPicture = true;
  if (video.played.length > 0) info.played = true;
  if (!hasSource(video)) info.noSource = true;
  return info;
}

/** The element was given something to play: a `src` (also blob: for MSE), a `<source>` child or a `srcObject`. */
function hasSource(video: HTMLVideoElement): boolean {
  return video.hasAttribute('src') || video.currentSrc !== '' || video.srcObject != null || video.querySelector('source') !== null;
}

/**
 * The http(s) URL the element plays: currentSrc, else its src attribute (none for blob: and data:).
 * Never the page's own URL, which an empty `src=""` can resolve to.
 */
export function videoSrc(doc: Document, video: HTMLVideoElement): string | undefined {
  const src =
    boundedHttpUrl(video.currentSrc, METADATA_LIMITS.maxUrlLength) ??
    boundedHttpUrl(video.getAttribute('src'), METADATA_LIMITS.maxUrlLength, doc.baseURI);
  return src === undefined || src.split('#')[0] === doc.URL.split('#')[0] ? undefined : src;
}

/** The element shows a decoded frame now (HAVE_CURRENT_DATA or more, with a picture size). */
export function hasPicture(video: HTMLVideoElement): boolean {
  return video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
}

/** How the element is on the screen now (1.6.0). Reads the layout: not for every scan of the page. */
export function describeShown(video: HTMLVideoElement, win: Window): Pick<VideoElementInfo, 'shownArea' | 'playing' | 'audible'> {
  const { left, top, right, bottom } = video.getBoundingClientRect();
  const width = Math.min(right, win.innerWidth) - Math.max(left, 0);
  const height = Math.min(bottom, win.innerHeight) - Math.max(top, 0);
  const shownArea = width > 0 && height > 0 ? Math.round(width * height) : 0;
  // A spare player the page hides. Not one that is only transparent: some players draw the picture on a canvas over it.
  if (shownArea === 0 || !video.checkVisibility({ checkVisibilityCSS: true })) return {};
  return { shownArea, ...(!video.paused && !video.ended ? { playing: true } : {}), ...(!video.muted && video.volume > 0 ? { audible: true } : {}) };
}

/** The one of the page being watched, by the rule the popup's list uses. */
export function watchedVideo(doc: Document, win: Window): HTMLVideoElement | undefined {
  return pickWatched([...doc.querySelectorAll('video')].map((element) => ({ element, ...describeShown(element, win), played: element.played.length > 0 })))?.element;
}

/** Each video of the page (at most `maxVideos`), with the post it belongs to. */
export function describeVideos(doc: Document, win: Window): VideoElementInfo[] {
  const watched = watchedVideo(doc, win);
  let guessing: boolean | undefined;
  /** The title of an embedded page's video may be that of the page around it. */
  const mayGuess = (): boolean => (guessing ??= win.top === win && isSiteTitleOnly(doc, [socialTitleOf(doc), structuredVideoTitle(doc)]));
  return [...doc.querySelectorAll('video')].slice(0, METADATA_LIMITS.maxVideos).map((video) => {
    const info = describeVideoElement(doc, video);
    // Without a length it is matched to no video of the list.
    if (info.duration === undefined) return info;
    try {
      const post = describePost(doc, win, video, video === watched) ?? (info.title === undefined && mayGuess() ? guessPost(doc, win, video) : undefined);
      return post === undefined ? info : { ...info, post };
    } catch {
      // Whatever a page's text is made of, previews and recording need the rest.
      return info;
    }
  });
}

export function collectFrameMetadata(doc: Document, win: Window): FrameMetadata {
  const elements = [...doc.querySelectorAll('video')];
  const metadata: FrameMetadata = {
    url: win.location.href,
    isTopFrame: win.top === win,
    videos: describeVideos(doc, win).map((info, index) => ({ ...info, ...describeShown(elements[index]!, win) })),
  };
  const documentTitle = cleanText(doc.title);
  const socialTitle = socialTitleOf(doc);
  const videoObjects = structuredVideoObjects(doc);
  const structuredTitle = videoObjects.find((object) => object.name !== undefined)?.name;
  const ogType = metaContent(doc, 'meta[property="og:type"]')?.toLowerCase();
  const ogImage = boundedHttpUrl(
    doc.querySelector<HTMLMetaElement>('meta[property="og:image"], meta[property="og:image:url"]')?.content,
    METADATA_LIMITS.maxPictureUrlLength,
    doc.baseURI,
  );
  if (documentTitle !== undefined) metadata.documentTitle = documentTitle;
  if (socialTitle !== undefined) metadata.socialTitle = socialTitle;
  if (structuredTitle !== undefined) metadata.structuredTitle = structuredTitle;
  if (videoObjects.length > 0) metadata.videoObjects = videoObjects;
  if (ogType !== undefined) metadata.ogType = ogType;
  if (ogImage !== undefined) metadata.ogImage = ogImage;
  return metadata;
}
