import { cleanText, METADATA_LIMITS, type VideoPost } from '@/shared/types/page-metadata';

/**
 * Who posted a video of a feed, and its caption (1.6.0), read from the text around the `<video>`: the
 * page's title is the same for every video of a feed. Rules for any site, no list of sites: the
 * author is a link to a profile (`/@name`, a link whose text is its path, a heading that links to a
 * page of the first level) or a text `@name`; the caption is the first line of text after it that is
 * no label, date or number. Nothing that looks like an author, no answer: a wrong name is worse than
 * the page's title.
 */

/** Never read as author or caption: controls, times, pictures. */
export const UNREAD = 'button, input, textarea, time, video, svg, script, style, noscript, [aria-hidden="true"]';
export const MENU = 'nav, [role="navigation"], [role="menu"], [role="tablist"]';
/** Around the content of the page, not one of its videos: a name found there is the site's own. */
export const PAGE = 'main, [role="main"], nav, [role="navigation"]';
/** "69.4K", "· 3d", "1,953", "01:42 / 02:24". */
export const COUNT = /^[\p{N}\p{P}\p{S}\s]*\p{L}{0,2}$/u;
/** "· 2025年11月23日", "3 weeks ago", "vor 3 Wochen", "23 December 2025", "Dec 21, 2025"; not "10 tips for cats". */
export const DATE = new RegExp(
  `^[\\p{P}\\p{S}\\s]*(?:${[
    '(?:\\p{N}+[年月日号]\\s*)+',
    '(?:vor |hace |há |il y a )?\\p{N}+\\s?(?:[\\p{sc=Latn}\\p{sc=Cyrl}]{1,10}|[\\p{sc=Thai}\\p{M}]{1,20})(?: (?:ago|trước|lalu|назад|atrás|temu|önce|fa))?',
    '\\p{N}{1,2}\\.? (?:de )?\\p{L}{3,10}\\.?,?(?: de)? \\p{N}{4}',
    '\\p{L}{3,10}\\.? \\p{N}{1,2}(?:, \\p{N}{4})?',
  ].join('|')})(?:\\s*\\p{N}{1,2}:\\p{N}{2})?$`,
  'u',
);
/** Links and texts looked at for one video: a feed's item has far fewer. */
const MAX_LINKS = 200;
const MAX_TEXTS = 400;
export const MAX_LEVELS = 40;
const MAX_AUTHOR_LENGTH = 60;
/** Shorter (a letter of a script without spaces counts twice), it is a label or a date rather than a caption. */
const MIN_CAPTION_WIDTH = 9;
/** A later text this many times as long is the caption: the first one was a label ("Replying to @name"). */
export const MUCH_LONGER = 3;
/** One word up to this long in an element that acts as a button is its label ("Following"); captions can be pressed, too. */
const MAX_LABEL_LENGTH = 13;
/** Longer, an element that acts as a button inside a line is a part of its text. */
const MAX_BUTTON_LENGTH = 20;

/** First levels of a site that are nobody's page. */
const NOBODY = /^(?:log-?in|sign-?in|sign-?up|register|accounts?|watch|video|reel)$/;

export interface Author {
  /** Where its name stands. */
  element: Element;
  name: string;
  /** The same for two links to one profile. */
  key: string;
  /**
   * `at`: by an `@`, a name anywhere. The others may be any link of the site, and count only in a feed:
   * `plain`, the text is the path; `heading`, a heading that links to a page of the first level.
   */
  by: 'at' | 'plain' | 'heading';
}

export const textOf = (node: Node): string => node.textContent?.replace(/\s+/g, ' ').trim() ?? '';

export const bare = (name: string): string => name.replace(/^@\s*/, '');

const pathParts = (pathname: string): string[] =>
  pathname
    .split('/')
    .filter((part) => part !== '')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

/** A page of this site a link leads to, its path in parts. */
export function sitePage(doc: Document, link: Element): { parts: string[]; key: string } | undefined {
  let url: URL;
  try {
    url = new URL(link.getAttribute('href') ?? '', doc.baseURI);
  } catch {
    return undefined;
  }
  if (url.host !== new URL(doc.baseURI).host) return undefined;
  const parts = pathParts(url.pathname);
  // `/profile.php?id=1`: the page is the same for everybody.
  const id = url.searchParams.get('id');
  return parts.length === 0 ? undefined : { parts, key: `${parts.join('/').toLowerCase()}${id === null ? '' : `?${id}`}` };
}

function linkedAuthor(doc: Document, link: Element): Author | undefined {
  if (link.closest(MENU)) return undefined;
  const text = textOf(link);
  const name = bare(text);
  if (name === '' || name.length > MAX_AUTHOR_LENGTH) return undefined;
  const page = sitePage(doc, link);
  if (!page || page.parts.length > 2) return undefined;
  const { parts, key } = page;
  const sure = text.startsWith('@') || (parts.length === 1 && /^@./.test(parts[0] ?? ''));
  // Not the title of a page that links to itself.
  const heading = parts.length === 1 && link.closest('h1, h2, h3, h4') !== null && parts.join('/') !== pathParts(new URL(doc.URL).pathname).join('/');
  // By its exact letters: a menu's "Explore" leads to `/explore`.
  const by = sure ? 'at' : name === parts[0] ? 'plain' : heading ? 'heading' : undefined;
  return by && { element: link, name, key, by };
}

/** A name that is text only: "@name", maybe in several elements. */
function writtenAuthor(text: Text, scope: Element): Author | undefined {
  let element = text.parentElement;
  if (!element || element.closest(`a, ${UNREAD}, ${MENU}`)) return undefined;
  const named = (of: Element) => /^@\s*[^\s@#·•|][^@#·•|]*$/u.test(textOf(of)) && textOf(of).length <= MAX_AUTHOR_LENGTH;
  while (element.parentElement && element.parentElement !== scope && scope.contains(element.parentElement) && textOf(element) === '@') element = element.parentElement;
  if (!named(element)) return undefined;
  const name = bare(textOf(element));
  return { element, name, key: `@${name.toLowerCase()}`, by: 'at' };
}

export function textsOf(doc: Document, scope: Element): Text[] {
  const walker = doc.createTreeWalker(scope, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  while (texts.length < MAX_TEXTS && walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (text.data.trim() !== '') texts.push(text);
  }
  return texts;
}

export const precedes = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & 4) /* Node.DOCUMENT_POSITION_FOLLOWING */ !== 0;

/** The authors named in `scope`, in document order. */
function authorsIn(doc: Document, scope: Element, texts: readonly Text[]): Author[] {
  const linked = [...scope.querySelectorAll('a[href]')].slice(0, MAX_LINKS).flatMap((link) => linkedAuthor(doc, link) ?? []);
  const written = texts.filter((text) => text.data.trimStart().startsWith('@')).flatMap((text) => writtenAuthor(text, scope) ?? []);
  return [...linked, ...written].sort((a, b) => (a.element === b.element ? 0 : precedes(a.element, b.element) ? -1 : 1));
}

const isInline = (win: Window, node: Node): boolean =>
  node.nodeType === 3 /* TEXT_NODE */ ||
  node.nodeType === 8 /* COMMENT_NODE: some frameworks put them between texts */ ||
  (node.nodeType === 1 /* ELEMENT_NODE */ && /^(?:inline|contents)/.test(win.getComputedStyle(node as Element).display));

/** The line of text a node is in: the pieces beside each other that no block breaks. */
export function lineOf(win: Window, node: Node): Node[] {
  if (!isInline(win, node)) return [node];
  let top = node;
  while (top.parentElement && isInline(win, top.parentElement)) top = top.parentElement;
  const line = [top];
  for (let before = top.previousSibling; before && isInline(win, before); before = before.previousSibling) line.unshift(before);
  for (let after = top.nextSibling; after && isInline(win, after); after = after.nextSibling) line.push(after);
  return line;
}

/** The name is a line of its own, as over a post or a comment; one inside a sentence is a mention. */
const standsAlone = (win: Window, { element }: Author): boolean => bare(lineOf(win, element).map(textOf).join('')) === bare(textOf(element));

/** The text as it reads, without controls and the author's name; a line break is a space. */
export function readText(nodes: Iterable<Node>, own: readonly Author[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.nodeType === 3 /* TEXT_NODE */) out += node.textContent;
    else if (node.nodeType === 1 /* ELEMENT_NODE */) {
      const element = node as Element;
      if (element.tagName === 'BR') out += ' ';
      // "See more" at the end of the line; a caption that can be pressed is inside such an element instead.
      else if (element.matches('[role="button"]') && textOf(element).length <= MAX_BUTTON_LENGTH) out += ' ';
      else if (!element.matches(UNREAD) && !(element.matches('a[href]') && isMixedUp(element.ownerDocument, element)) && !own.some((author) => author.element === element)) out += readText(element.childNodes, own);
    }
  }
  return out;
}

/** The letters of a name: "Ann Lee" is written "annlee" in a link. */
const lettersOf = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The name stands inside a sentence: words before it on its line that are neither a link to the same page nor the same name in full. */
export function isMention(win: Window, { element, name }: Author): boolean {
  const href = element.getAttribute('href');
  const before = lineOf(win, element).filter((node) => node === element || node.contains(element) || precedes(node, element));
  const wordsBefore = (node: Node): string => {
    if (node === element || !(node.contains(element) || precedes(node, element))) return '';
    if (node.nodeType === 3 /* TEXT_NODE */) return node.textContent ?? '';
    if (node.nodeType !== 1 /* ELEMENT_NODE */ || (node as Element).matches(UNREAD) || (href !== null && (node as Element).getAttribute('href') === href)) return '';
    return [...node.childNodes].map(wordsBefore).join('');
  };
  const words = lettersOf(before.map(wordsBefore).join(''));
  return words !== '' && words !== lettersOf(name);
}

export const isShown = (element: Element): boolean => typeof element.checkVisibility !== 'function' || element.checkVisibility({ checkVisibilityCSS: true });

export const widthOf = (text: string): number =>
  [...text].reduce((sum, letter) => sum + (/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(letter) ? 2 : /[\p{L}\p{N}#]/u.test(letter) ? 1 : 0), 0);

/** A number, a time, a date, or too short to say anything. */
export const isLabel = (text: string): boolean => COUNT.test(text) || DATE.test(text) || widthOf(text) < MIN_CAPTION_WIDTH;

/** The page of a member of a group: `/groups/1/user/2`. */
export const isMemberPage = (page: { parts: string[] } | undefined): boolean => page?.parts.length === 4 && page.parts[2] === 'user';

/**
 * The first line after the author's name that reads as a caption, up to the next name that stands
 * alone (another post, a comment). `around`: what the name stands in, no part of the caption.
 * `choose`: which of the lines that read as a caption it is.
 */
export function captionAfter(doc: Document, win: Window, scope: Element, author: Author, authors: readonly Author[], texts: readonly Text[], around: readonly Node[] = [], choose = firstUnlessMuchLonger): string | undefined {
  const own = authors.filter(({ key }) => key === author.key);
  // Also a name no rule knows as one ("Bob Smith" leading to `/bob.7`): a link to a page of the first level that has its line for itself.
  const [first] = sitePage(doc, author.element)?.parts ?? [];
  const links = [...scope.querySelectorAll('a[href]')].slice(0, MAX_LINKS).flatMap((element): Author[] => {
    const page = sitePage(doc, element);
    const name = bare(textOf(element));
    if (page && page.key !== author.key && name !== '' && isMemberPage(page)) return [{ element, name, key: page.key, by: 'plain' }];
    if (page?.parts.length !== 1 || page.key === author.key || (page.key === page.parts[0]?.toLowerCase() && page.parts[0] === first)) return [];
    // One word that is not in the link is a label: "Follow" leading to `/login`.
    const person = !NOBODY.test(page.parts[0]?.toLowerCase() ?? '') && !name.startsWith('#') && !COUNT.test(name) && !DATE.test(name) && (name.includes(' ') || page.key.includes(name.toLowerCase()));
    return person ? [{ element, name, key: page.key, by: 'plain' }] : [];
  });
  const next = [...links, ...authors.filter(({ key }) => key !== author.key)]
    .filter((other) => precedes(author.element, other.element) && standsAlone(win, other))
    .reduce<Author | undefined>((first, other) => (first && precedes(first.element, other.element) ? first : other), undefined);
  const lines: string[] = [];
  let line: Node[] = [];
  for (const [at, text] of texts.entries()) {
    const parent = text.parentElement;
    if (!parent || !precedes(author.element, text) || [...line, ...around].some((node) => node.contains(text))) continue;
    if (next && !precedes(text, next.element)) break;
    if (parent.closest(UNREAD) || own.some(({ element }) => element.contains(text))) continue;
    const link = parent.closest('a[href]');
    if (link && isMixedUp(doc, link)) continue;
    line = lineOf(win, text);
    if (link && isInCard(doc, link, line)) continue;
    // "Was live 5 hours ago", "3 h": beside the name of a post, with a "·" between them.
    if (author.by === 'heading' && isBeforeDot(texts, at, line)) continue;
    const read = cleanText(readText(line, own));
    if (read === undefined || isLabel(read) || !isShown(parent)) continue;
    if (parent.closest('[role="button"]') && !/[\s#]/.test(read) && read.length <= MAX_LABEL_LENGTH) continue;
    lines.push(read);
  }
  return choose(lines);
}

/** The first line, unless a later one is much longer. */
const firstUnlessMuchLonger = (lines: readonly string[]): string | undefined =>
  lines.reduce<string | undefined>((caption, read) => (caption === undefined || widthOf(read) >= widthOf(caption) * MUCH_LONGER ? read : caption), undefined);

/** One of several lines inside a link to another site, not one that is such a link itself: an advertisement or a page the post shows as a card. */
export function isInCard(doc: Document, link: Element, line: readonly Node[]): boolean {
  if (!line.every((node) => node !== link && link.contains(node)) || line.map((node) => node.textContent ?? '').join('').replace(/\s+/g, ' ').trim() === textOf(link)) return false;
  try {
    const url = new URL(link.getAttribute('href') ?? '', doc.baseURI);
    return /^https?:$/.test(url.protocol) && url.host !== new URL(doc.baseURI).host;
  } catch {
    return false;
  }
}

function boxOf(text: Text): DOMRect {
  const range = text.ownerDocument.createRange();
  range.selectNodeContents(text);
  return range.getBoundingClientRect();
}

/** The next text is a "·" alone, beside the line: not one below it, as between the lines of a caption or under a post. */
function isBeforeDot(texts: readonly Text[], at: number, line: readonly Node[]): boolean {
  const next = texts.slice(at + 1).find((text) => !line.some((node) => node.contains(text)));
  if (!next || !/^\s*[·•∙⋅]\s*$/.test(next.data)) return false;
  // Of the texts: an element may hold the whole post.
  const [here, there] = [boxOf(texts[at]!), boxOf(next)];
  return here.top < there.bottom && there.top < here.bottom;
}

/** One long word of Latin letters with digits in three places or more: no caption, and no word of one. Not a tag, a file name, a short link. */
const isMixedUpWord = (text: string): boolean =>
  text.length >= 12 && text.length <= 300 && !/^#|[._/]/.test(text) && /^[\p{sc=Latn}\p{M}\p{N}\p{P}\p{S}]+$/u.test(text) && /\p{L}/u.test(text) && (text.match(/\p{N}+/gu)?.length ?? 0) >= 3;

/** A link to the site's front page whose text is mixed up: one platform hides a post's date so (measured). */
export function isMixedUp(doc: Document, element: Element): boolean {
  const href = element.getAttribute('href');
  if (href === null || !isMixedUpWord(textOf(element))) return false;
  try {
    const url = new URL(href, doc.baseURI);
    return url.host === new URL(doc.baseURI).host && url.pathname === '/' && url.hash === '';
  } catch {
    return false;
  }
}

/** What is made the same way beside an element of a list. Plain `<div>`s in a row are no list. */
const likeIt = (element: Element): Element[] =>
  element.className === '' && !/^(?:ARTICLE|LI|SECTION)$/.test(element.tagName)
    ? []
    : [...(element.parentElement?.children ?? [])].filter((other) => other !== element && other.tagName === element.tagName && other.className === element.className);

const isListItem = (element: Element): boolean => likeIt(element).length > 0;

/** Inside a post: an `<article>`, or one of a list. */
function inPost(scope: Element): boolean {
  for (let element: Element | null = scope; element && !element.matches(PAGE) && element !== scope.ownerDocument.body; element = element.parentElement) {
    if (element.tagName === 'ARTICLE' || isListItem(element)) return true;
  }
  return false;
}

/** Inside an item of a feed: another item has a video, or (a feed of pictures and videos) a post by someone named the same way. */
function inFeed(doc: Document, scope: Element): boolean {
  const isPost = (item: Element) =>
    item.querySelector('video') !== null ||
    (/^(?:ARTICLE|LI)$/.test(item.tagName) && [...item.querySelectorAll('a[href]')].slice(0, MAX_LINKS).some((link) => linkedAuthor(doc, link)?.by === 'plain'));
  for (let element: Element | null = scope; element && !element.matches(PAGE) && element !== scope.ownerDocument.body; element = element.parentElement) {
    if (likeIt(element).some(isPost)) return true;
  }
  return false;
}

/** Alike elements looked at on each side of one: a long feed has thousands. */
const NEAR = 30;

export function alikeNear(element: Element): Element[] {
  const all = [...(element.parentElement?.children ?? [])];
  const at = all.indexOf(element);
  const near = new Set(all.slice(Math.max(0, at - NEAR), at + NEAR + 1));
  return likeIt(element).filter((other) => near.has(other));
}

/** A link with one parameter this long tells the site where in its feed it was pressed; a playlist's id is shorter. */
const MIN_FEED_PARAMETER = 40;

/** A link to a person as a feed has them: `/profile.php?id=1`, or any page of the first level with a long parameter. Not a front page's `/sports`, a film's `/watch?v=a1`, a `/category.php?id=3`. */
function isFeedLink(doc: Document, link: Element): boolean {
  const { pathname, searchParams } = new URL(link.getAttribute('href') ?? '', doc.baseURI);
  const [page = ''] = pathParts(pathname);
  if (page.endsWith('.php')) return page === 'profile.php' && searchParams.has('id');
  return !NOBODY.test(page.toLowerCase()) && [...searchParams].some(([key, value]) => value.length >= MIN_FEED_PARAMETER && !key.startsWith('utm_'));
}

export const HEADING = 'h1, h2, h3, h4';

/** The person a heading's link leads to. A name of one word may be its page's path to the letter, which is `plain` elsewhere. */
function headingName(doc: Document, link: Element): Author | undefined {
  const author = linkedAuthor(doc, link);
  const named = author?.by === 'heading' || (author?.by === 'plain' && author.key !== pathParts(new URL(doc.URL).pathname).join('/').toLowerCase());
  return named && isFeedLink(doc, link) ? { ...author, by: 'heading' } : undefined;
}

/** A post in a group: its heading leads to the group (`/groups/1`), a link under it to the member who posted (`/groups/1/user/2`). */
function memberUnder(doc: Document, link: Element, members: () => readonly Author[], isNamed: (heading: Element | null) => boolean): Author | undefined {
  const group = sitePage(doc, link);
  if (group?.parts.length !== 2 || !isFeedLink(doc, link) || isNamed(link.closest(HEADING))) return undefined;
  return members().find((member) => member.key.startsWith(`${group.key}/`) && precedes(link, member.element));
}

/** The links of an element to members of a group, by their names. */
const memberLinks = (doc: Document, element: Element): Author[] =>
  [...element.querySelectorAll('a[href*="/user/"]')].slice(0, MAX_LINKS).flatMap((link): Author[] => {
    const page = sitePage(doc, link);
    const name = textOf(link);
    return page && isMemberPage(page) && name !== '' && name.length <= MAX_AUTHOR_LENGTH ? [{ element: link, name, key: page.key, by: 'heading' }] : [];
  });

/**
 * A member's name stands right under the heading, alone or before a "·". One that begins a caption is a
 * mention, and so is one after other words: "Anonymous member" stands where the name would.
 */
export function isMemberLine(win: Window, scope: Element, { element, name }: Author, texts: readonly Text[]): boolean {
  const heading = [...scope.querySelectorAll(HEADING)].findLast((other) => precedes(other, element));
  if (!heading) return false;
  const between = texts.filter((text) => precedes(heading, text) && !heading.contains(text) && precedes(text, element) && !text.parentElement?.closest(`${UNREAD}, [role="button"]`));
  if (between.some((text) => !COUNT.test(text.data.trim()) && !DATE.test(text.data.trim()))) return false;
  const line = lineOf(win, element).map((node) => node.textContent ?? '').join('').replace(/\s+/g, ' ').trim();
  return line.startsWith(name) && /^(?:\s*[·•∙⋅]|$)/.test(line.slice(name.length));
}

/** The names in the headings of an element, by links as a feed has them; of a post in a group, its member's. */
const headingNames = (doc: Document, element: Element): Author[] => namesByHeading(doc, element).map(({ author }) => author);

/** "Ann is with Bob" is one post: how many headings have a name. */
const namedHeadings = (doc: Document, element: Element): number => new Set(namesByHeading(doc, element).map(({ heading }) => heading)).size;

function namesByHeading(doc: Document, element: Element): { author: Author; heading: Element | null }[] {
  // Read once, however many links ask: a page may have hundreds of each.
  let members: Author[] | undefined;
  const headings = new Map<Element | null, boolean>();
  const isNamed = (heading: Element | null): boolean => {
    let named = headings.get(heading);
    if (named === undefined) {
      named = [...(heading?.querySelectorAll('a[href]') ?? [])].some((other) => headingName(doc, other));
      headings.set(heading, named);
    }
    return named;
  };
  return [...element.querySelectorAll('h1 a[href*="?"], h2 a[href*="?"], h3 a[href*="?"], h4 a[href*="?"]')].slice(0, MAX_LINKS).flatMap((link) => {
    const author = headingName(doc, link) ?? memberUnder(doc, link, () => (members ??= memberLinks(doc, element)), isNamed);
    return author ? [{ author, heading: link.closest(HEADING) }] : [];
  });
}

/**
 * One of several posts. Two parts of one post may be made the same way too (measured on one platform):
 * beside such a part is no other video, and at most one name, the post's own. Then the post is itself
 * one of a list, and most of the others there have one name as well; a column or a week of posts has more.
 * `namesIn`: how many names an element has.
 */
export function isAmongPosts(doc: Document, element: Element, namesIn = namedHeadings): boolean {
  const others = alikeNear(element);
  if (others.length === 0) return false;
  if (/^(?:ARTICLE|LI|SECTION)$/.test(element.tagName) || others.some((other) => other.querySelector('video') !== null)) return true;
  let names = 0;
  for (const other of others) {
    names += namesIn(doc, other);
    if (names > 1) return true;
  }
  if (names === 0) return false;
  for (let post = element.parentElement; post && !post.matches(PAGE) && post !== doc.body; post = post.parentElement) {
    const counts = alikeNear(post).map((other) => namesIn(doc, other)).filter((count) => count > 0);
    if (counts.length > 0) return counts.filter((count) => count === 1).length * 2 <= counts.length;
  }
  return true;
}

/** Inside an item of a feed whose other items have a video, or somebody's name in a heading: most posts of a mixed feed have no video. */
function inNamedFeed(doc: Document, scope: Element): boolean {
  for (let element: Element | null = scope; element && !element.matches(PAGE) && element !== scope.ownerDocument.body; element = element.parentElement) {
    if (alikeNear(element).some((other) => other.querySelector('video') !== null || headingNames(doc, other).length > 0)) return true;
  }
  return false;
}

/**
 * By a name in a heading over the video, in a feed. Where two parts of the post look like a list, or no
 * post beside has a video, the rules of a list find nobody. Not for a post that shares somebody
 * else's, both named around the video: whose it is, is not sure.
 */
function postUnderHeading(doc: Document, win: Window, video: HTMLVideoElement): VideoPost | undefined {
  let scope = video.parentElement;
  for (let level = 0; scope && scope !== doc.body && level < MAX_LEVELS; level += 1, scope = scope.parentElement) {
    if (scope.matches(PAGE) || scope.querySelector(PAGE) || scope.querySelectorAll('video').length > 1) return undefined;
    const named = headingNames(doc, scope);
    const author = named.find(({ element }) => precedes(element, video));
    if (author) {
      if (!inNamedFeed(doc, scope) || isMention(win, author)) return undefined;
      const texts = textsOf(doc, scope);
      const heading = author.element.closest(HEADING);
      if (!heading && !isMemberLine(win, scope, author, texts)) return undefined;
      const authors = [...named, ...authorsIn(doc, scope, texts).filter(({ by, element }) => by !== 'plain' && !named.some((other) => other.element === element))];
      if (authors.some((other) => other.key !== author.key && other.by === 'heading' && standsAlone(win, other))) return undefined;
      const name = cleanText(author.name, METADATA_LIMITS.maxAuthorLength);
      if (name === undefined) return undefined;
      const caption = captionAfter(doc, win, scope, author, authors, texts, heading ? [heading] : lineOf(win, author.element));
      return caption === undefined ? { author: name } : { author: name, caption };
    }
    if (isAmongPosts(doc, scope)) return undefined;
  }
  return undefined;
}

/**
 * By the rules of a list. Outside the video's own item of a list, only for the one being watched
 * once it played, and when the text there names one author (measured: one platform keeps the names of
 * the current post in a panel of its own, and loads the next video beside a post without one).
 */
function listedPost(doc: Document, win: Window, video: HTMLVideoElement, watched: boolean): VideoPost | undefined {
  /** The text looked at is outside the video's own item. */
  let left = false;
  let scope = video.parentElement;
  for (let level = 0; scope && scope !== doc.body && level < MAX_LEVELS; level += 1, scope = scope.parentElement) {
    if (scope.matches(PAGE) || scope.querySelector(PAGE)) return undefined;
    if (scope.querySelectorAll('video').length > 1) left = true;
    if (left && !(watched && video.played.length > 0)) return undefined;
    if (textOf(scope) !== '') {
      const texts = textsOf(doc, scope);
      // On an ordinary page a link of the site (a category, a related film) looks the same as a plain name.
      const feed = !left && inFeed(doc, scope);
      const authors = authorsIn(doc, scope, texts).filter(({ by }) => by === 'at' || feed);
      const [author] = authors;
      // Someone mentioned in the caption: the author is named further out, if at all.
      if (author && !isMention(win, author)) {
        const own = !left && author.by !== 'heading' && inPost(scope);
        if (!own && authors.some((other) => other.key !== author.key && standsAlone(win, other))) return undefined;
        const name = cleanText(author.name, METADATA_LIMITS.maxAuthorLength);
        if (name === undefined) return undefined;
        const caption = captionAfter(doc, win, scope, author, authors, texts);
        return caption === undefined ? { author: name } : { author: name, caption };
      }
    }
    if (isListItem(scope)) left = true;
  }
  return undefined;
}

/** The post `video` belongs to; `watched`: it is the video being watched. What the rules of a list say stands. */
export function describePost(doc: Document, win: Window, video: HTMLVideoElement, watched: boolean): VideoPost | undefined {
  return listedPost(doc, win, video, watched) ?? postUnderHeading(doc, win, video);
}
