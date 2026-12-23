import type { VideoPost } from '@/shared/types/page-metadata';

/**
 * The title of a video of a feed (1.6.0): "Author - caption". The download's file name is made from it
 * (`defaultBaseName`), so what a name has no use for is left out: links, and the tags after the text.
 */

const MAX_CAPTION_LENGTH = 120;
/** Also one without its scheme, as pages shorten them: "site.example/abc". */
const LINK = /https?:\/\/\S+|(?<![\p{L}\p{N}@])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+\/\S*/gu;
const TAGS_AT_END = /(?:\s*#[\p{L}\p{N}\p{M}_]+)+\s*$/u;
/** ". . ." on lines of their own, to push the tags out of sight. */
const DOTS_AT_END = /(?:\s+[.•·_-])+\s*$/u;
/** A caption the page cuts. */
const CUT_AT_END = /\s*(?:…|\.{3})$/u;

/** At a space when there is one near the end; scripts without spaces are cut anywhere. */
function shorten(text: string): string {
  const letters = [...text];
  if (letters.length <= MAX_CAPTION_LENGTH) return text;
  const cut = letters.slice(0, MAX_CAPTION_LENGTH).join('');
  const space = cut.lastIndexOf(' ');
  return `${(space > cut.length * 0.7 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function postTitle({ author, caption = '' }: VideoPost): string {
  const text = caption
    .replace(LINK, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(CUT_AT_END, '');
  const plain = text.replace(TAGS_AT_END, '').replace(DOTS_AT_END, '').replace(/[\s:,;\-–—|]+$/u, '');
  // A caption of tags only keeps them: they say more than nothing.
  const words = shorten(plain || text);
  return words === '' ? author : `${author} - ${words}`;
}
