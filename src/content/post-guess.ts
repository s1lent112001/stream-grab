import { isSiteTitle, isUsefulTitle } from '@/core/detection/stream-title';
import { cleanText, METADATA_LIMITS, type VideoPost } from '@/shared/types/page-metadata';
import {
  alikeNear,
  bare,
  captionAfter,
  COUNT,
  DATE,
  HEADING,
  isAmongPosts,
  isInCard,
  isLabel,
  isMemberLine,
  isMemberPage,
  isMention,
  isMixedUp,
  isShown,
  lineOf,
  MAX_LEVELS,
  MENU,
  MUCH_LONGER,
  PAGE,
  precedes,
  readText,
  sitePage,
  textOf,
  textsOf,
  UNREAD,
  widthOf,
  type Author,
} from './post-text';

/**
 * A name for a video whose post the strict rules (post-text.ts) do not know, where the page's title
 * says only which site it is (1.6.1). They know the links and headings of the posts they were measured
 * on; these need less: the video's own post is one of a list, and it has one name. More than one that
 * could be it, or only something that may be a label, a comment or a post beside: no answer, the title
 * stays. A guess is marked as one: a name by the strict rules takes its place.
 */

const HEADINGS = `${HEADING}, h5, h6, [role="heading"]`;
/** Beside the page's content or over it: no part of a post. */
const ASIDE = 'dialog, [role="dialog"], [aria-modal="true"], aside, footer';
/** Longer, a heading is what the post says, not who posted it; a name is never cut short. */
const MAX_NAME_LENGTH = METADATA_LIMITS.maxAuthorLength;
/** So many alike elements with text are a list, whatever is in them; two parts of one post may be alike, too. */
const MIN_ALIKE = 3;
/** Links and headings looked at for one video: this runs where it finds nothing, too. */
const MAX_LOOKED_AT = 60;
/** A line without a name beside it is taken for the caption from this width on; a shorter one is a label more often ("Suggested for you"). */
const MIN_ALONE_WIDTH = 20;
/** "12,345 likes 230 comments": nothing but numbers of something. */
const isCountOf = (text: string): boolean => /\p{N}/u.test(text) && !/\p{L}/u.test(text.replace(/\p{N}[\p{N}.,]*\s?\p{L}{0,2}\s+\p{L}+/gu, ''));

/** Every title of the page only says which site this is. */
export function isSiteTitleOnly(doc: Document, titles: readonly (string | undefined)[]): boolean {
  const { hostname } = new URL(doc.URL);
  return isSiteTitle(doc.title, hostname) && titles.every((title) => !isUsefulTitle(title) || isSiteTitle(title, hostname));
}

const some = (scope: Element, selector: string): Element[] => {
  const found = scope.querySelectorAll(selector);
  return Array.from({ length: Math.min(found.length, MAX_LOOKED_AT) }, (_, index) => found[index]!);
};

/** Hidden but for screen readers: it or an element close around it is a box of a pixel. */
function isTiny(element: Element): boolean {
  let box: Element | null = element;
  for (let level = 0; box && level < 4; level += 1, box = box.parentElement) {
    const { width, height } = box.getBoundingClientRect();
    if ((width === 1 && height <= 1) || (height === 1 && width <= 1)) return true;
  }
  return false;
}

const isRead = (element: Element): boolean => !element.closest(`${UNREAD}, ${MENU}, ${ASIDE}, [role="button"]`) && isShown(element) && !isTiny(element);

const headingCount = (_doc: Document, element: Element): number => some(element, HEADINGS).filter((heading) => textOf(heading) !== '').length;

/** One of several posts, whatever their links look like. */
function isOneOfAList(doc: Document, element: Element): boolean {
  if (isAmongPosts(doc, element) || isAmongPosts(doc, element, headingCount)) return true;
  const others = alikeNear(element);
  if (others.filter((other) => textOf(other) !== '').length >= MIN_ALIKE) return true;
  // Filled when their turn comes: a feed that shows one video at a time.
  if (others.length >= MIN_ALIKE && others.every((other) => textOf(other) === '' && !other.querySelector('img'))) return headingCount(doc, element) > 0;
  // Each may have a class of its own.
  return /^(?:ARTICLE|LI)$/.test(element.tagName) && [element.previousElementSibling, element.nextElementSibling].some((other) => other?.tagName === element.tagName && headingCount(doc, other) > 0);
}

/** The video's own post: the smallest element around it that is one of a list. */
function ownPost(doc: Document, video: HTMLVideoElement): Element | undefined {
  let scope = video.parentElement;
  for (let level = 0; scope && scope !== doc.body && level < MAX_LEVELS; level += 1, scope = scope.parentElement) {
    if (scope.matches(PAGE) || scope.querySelector(PAGE) || scope.querySelectorAll('video').length > 1) return undefined;
    // A shelf of the page, or one of a row of videos on it: its heading names the shelf.
    if (scope.tagName === 'SECTION') return undefined;
    if (isOneOfAList(doc, scope)) return scope;
    if (alikeNear(scope).length >= MIN_ALIKE) return undefined;
  }
  return undefined;
}

const isName = (text: string): boolean => text !== '' && !text.startsWith('#') && !COUNT.test(text) && !DATE.test(text);

const authorAt = (doc: Document, link: Element): Author | undefined => {
  const key = sitePage(doc, link)?.key;
  const name = bare(textOf(link));
  return key !== undefined && isName(name) && isRead(link) ? { element: link, name, key, by: 'heading' } : undefined;
};

/** The links to pages of the site that begin a line, each with what follows it there: maybe who posted or who comments. */
const linksFirst = (doc: Document, win: Window, links: readonly Element[]): { author: Author; rest: string }[] =>
  links.flatMap((link) => {
    const author = authorAt(doc, link);
    if (!author || isMixedUp(doc, link)) return [];
    const line = lineOf(win, link).map((node) => node.textContent ?? '').join('').replace(/\s+/g, ' ').trim();
    const text = textOf(link);
    return line.startsWith(text) ? [{ author, rest: line.slice(text.length).trim() }] : [];
  });

/** Nothing after the name, or "· 3 h". */
const isByline = (rest: string): boolean => /^(?:[·•∙⋅]|$)/.test(rest) || COUNT.test(rest) || DATE.test(rest);

/** In a group the heading names the group, and the line under it who posted. */
function memberOf(doc: Document, win: Window, post: Element, group: Author, texts: readonly Text[]): Author {
  const member = some(post, 'a[href*="/user/"]').find((link) => precedes(group.element, link) && isName(textOf(link)) && isMemberPage(sitePage(doc, link)));
  const author = member && authorAt(doc, member);
  return author?.key.startsWith(`${group.key}/`) === true && isMemberLine(win, post, author, texts) ? author : group;
}

/** The lines that read as a caption. */
function* linesOf(doc: Document, win: Window, texts: readonly Text[]): Generator<string> {
  let line: Node[] = [];
  for (const text of texts) {
    const parent = text.parentElement;
    if (!parent || line.some((node) => node.contains(text)) || !isRead(parent)) continue;
    const link = parent.closest('a[href]');
    if (link && isMixedUp(doc, link)) continue;
    line = lineOf(win, text);
    if (link && isInCard(doc, link, line)) continue;
    const read = cleanText(readText(line, []));
    if (read !== undefined && !isLabel(read) && !isCountOf(read)) yield read;
  }
}

/** "Anonymous member · 19 December", "Posted by admin ·": about the post, not what it says. */
const isAboutPost = (text: string): boolean =>
  isCountOf(text) || text.split(/[·•∙⋅]/).slice(1).map((part) => part.trim()).some((part) => COUNT.test(part) || DATE.test(part) || isCountOf(part));

/** The line that is clearly the caption; of several alike, none: a wrong one is worse than none. */
function guessedCaption(lines: readonly string[]): string | undefined {
  const [longest, second] = [...new Set(lines)].filter((line) => !isAboutPost(line)).sort((a, b) => widthOf(b) - widthOf(a));
  return longest !== undefined && second !== undefined && widthOf(longest) < widthOf(second) * MUCH_LONGER ? undefined : longest;
}

/** The caption on the name's side of the player; under it, no further than the next line that begins with a link: who comments. */
function captionBeside(doc: Document, win: Window, post: Element, video: HTMLVideoElement, author: Author, texts: readonly Text[]): string | undefined {
  const heading = author.element.closest(HEADINGS);
  const around = heading ? [heading] : lineOf(win, author.element);
  const isOver = precedes(author.element, video);
  const links = isOver ? [] : some(post, 'a[href]').filter((link) => precedes(author.element, link) && !around.some((node) => node.contains(link)));
  const next = linksFirst(doc, win, links).find((other) => other.author.key !== author.key)?.author;
  const read = texts.filter((text) => (isOver ? precedes(text, video) : !next || precedes(text, next.element)));
  return captionAfter(doc, win, post, author, [author], read, around, guessedCaption);
}

const keysOf = (authors: readonly Author[]): number => new Set(authors.map(({ key }) => key)).size;

export function guessPost(doc: Document, win: Window, video: HTMLVideoElement): VideoPost | undefined {
  const post = ownPost(doc, video);
  if (!post) return undefined;
  const texts = textsOf(doc, post);
  const isOver = (node: Node): boolean => precedes(node, video);
  const linesOver = [...linesOf(doc, win, texts.filter(isOver))];

  // One heading may name several ("Ann is with Bob"): its first.
  const headings = some(post, HEADINGS).flatMap((heading) => some(heading, 'a[href]').flatMap((link) => authorAt(doc, link) ?? [])[0] ?? []);
  // "Welcome Ann to the team" says something about her.
  if (headings.some((heading) => isMention(win, heading))) return undefined;
  const headingsOver = headings.filter(({ element }) => isOver(element));
  let [author] = headingsOver;
  // Under the player only when it is the first to read there: a comment and another film have their place there, too.
  if (!author && linesOver.length === 0 && headings[0]) {
    const { element } = headings[0];
    if (linesOf(doc, win, texts.filter((text) => !isOver(text) && precedes(text, element) && !element.closest(HEADINGS)?.contains(text))).next().done === true) [author] = headings;
  }
  if (author && keysOf(headingsOver.length > 0 ? headingsOver : headings) > 1) return undefined;
  if (!author) {
    const [line, second] = linesOver;
    return line !== undefined && second === undefined && widthOf(line) >= MIN_ALONE_WIDTH ? { caption: line, guess: true } : undefined;
  }
  const { key } = author;
  const heading = author;
  author = memberOf(doc, win, post, author, texts);
  // A heading longer than a name says what was posted; a group's name over its member may be long.
  if (author === heading && heading.name.length > MAX_NAME_LENGTH) {
    const caption = cleanText(heading.name);
    return caption === undefined ? undefined : { caption, guess: true };
  }
  // Somebody else over the player: a post that shares another, or two labels.
  if (linksFirst(doc, win, some(post, 'a[href]').filter(isOver)).some(({ author: other, rest }) => other.key !== key && !other.key.startsWith(`${key}/`) && isByline(rest))) return undefined;
  const name = cleanText(author.name, METADATA_LIMITS.maxAuthorLength);
  if (name === undefined) return undefined;
  const caption = captionBeside(doc, win, post, video, author, texts);
  return { author: name, ...(caption === undefined ? {} : { caption }), guess: true };
}
