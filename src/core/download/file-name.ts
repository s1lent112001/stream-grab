import { note, type Note } from '@/shared/i18n/text';
import type { OutputFormat } from '@/shared/settings/settings';

/**
 * Output file names. They end up in chrome.downloads, which rejects names
 * Windows cannot store, so everything is sanitised for the strictest
 * platform: no reserved characters or device names, no trailing dots or
 * spaces, bounded length. Letters of any script are kept (Vietnamese,
 * Japanese… titles stay readable).
 */

export const MAX_BASE_NAME_LENGTH = 120;
const FALLBACK_NAME = 'video';

// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f]+/g;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** A safe base name (no extension); empty input yields "video". */
export function sanitizeBaseName(input: string, maxLength: number = MAX_BASE_NAME_LENGTH): string {
  return sanitizeName(input, maxLength) || FALLBACK_NAME;
}

/** A typed name without a video's ending, which the saved file gets from its container; '' when nothing else was typed (1.6.2). */
export function withoutVideoEnding(name: string): string {
  return name.trim().replace(/\.(?:mp4|m4v|mkv|webm|mov)[\s.]*$/i, '').trim();
}

/** The same rules as `sanitizeBaseName`, but nothing left is '' (a folder name that is only dots or reserved characters). */
function sanitizeName(input: string, maxLength: number): string {
  let name = input
    .normalize('NFC')
    .replace(FORBIDDEN, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // A leading dot hides the file on Unix; trailing dots/spaces are dropped by Windows.
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (name.length > maxLength) {
    name = [...name].slice(0, maxLength).join('').replace(/[.\s]+$/g, '');
  }
  if (name === '') return '';
  // "CON", "nul.txt" etc. are device names on Windows, even with an extension.
  if (RESERVED.test(name.split('.')[0] ?? '')) name = `${name}_`;
  return name;
}

/** Longest subfolder of Downloads, so that folder + name (≤ 120) + Downloads' own path stay under Windows' 260 characters. */
export const MAX_FOLDER_LENGTH = 80;
const MAX_FOLDER_SEGMENT_LENGTH = 60;

export type FolderResult = { ok: true; folder: string } | { ok: false; reason: Note };

/**
 * The "Save in a subfolder of Downloads" setting as chrome.downloads accepts
 * it ('' = Downloads itself): segments joined by '/', each a safe name
 * (same rules as file names), empty and '.' segments dropped. A path that
 * leaves Downloads ('..', 'C:\\…') is refused: Chrome rejects it ("Invalid
 * filename"), and a folder elsewhere cannot be chosen by an extension.
 */
export function parseDownloadFolder(input: string): FolderResult {
  const path = input.normalize('NFC').trim().replaceAll('\\', '/');
  if (/^[a-z]:/i.test(path) || path.startsWith('//')) {
    return { ok: false, reason: note('folderNotFullPath') };
  }
  const segments = path.split('/').map((segment) => segment.trim());
  if (segments.includes('..')) return { ok: false, reason: note('folderNoParent') };
  const folder = segments
    .filter((segment) => segment !== '' && segment !== '.')
    .map((segment) => sanitizeName(segment, MAX_FOLDER_SEGMENT_LENGTH))
    .filter((segment) => segment !== '')
    .join('/');
  if (folder.length > MAX_FOLDER_LENGTH) return { ok: false, reason: note('folderTooLong', MAX_FOLDER_LENGTH) };
  return { ok: true, folder };
}

/** `fileName` inside the Downloads subfolder `folder` ('' = Downloads itself), as chrome.downloads takes it. */
export function inDownloadFolder(folder: string, fileName: string): string {
  return folder === '' ? fileName : `${folder}/${fileName}`;
}

/** Letters in a drawn style ("𝗛𝗲𝗹𝗹𝗼"), which some use for bold text, as plain ones. */
export const unstyled = (text: string): string => text.replace(/[\u{1D400}-\u{1D7FF}]+/gu, (letters) => letters.normalize('NFKC'));

/** Latin letters that are no letter plus an accent: Unicode takes nothing off them. */
const PLAIN_LETTERS: Readonly<Record<string, string>> = { đ: 'd', ð: 'd', ł: 'l', ø: 'o', ı: 'i', ħ: 'h', ŧ: 't', ß: 'ss', æ: 'ae', œ: 'oe', þ: 'th' };

/**
 * Latin letters without accents: "Tập Đầu" → "Tap Dau". Other scripts keep their marks,
 * which are part of the letter there (が, й, ก็).
 */
export function plainText(text: string): string {
  return unstyled(text)
    .normalize('NFC')
    .replace(/\p{sc=Latin}\p{M}*/gu, (letter) => {
      const plain = letter.normalize('NFD').replace(/\p{M}/gu, '');
      const small = PLAIN_LETTERS[plain.toLowerCase()];
      if (small === undefined) return plain;
      return plain === plain.toLowerCase() ? small : small.toUpperCase();
    });
}

/** Longest part of a default name made from the title (letters): a post's text can be a whole story. */
export const MAX_TITLE_LENGTH = 80;

/**
 * Default name: plain words joined by underscores plus the quality, e.g.
 * "Phim hay – Tập 1" + "1080p" → "Phim_hay_Tap_1_1080p". A long title is cut between two words.
 * A name the user types stays as typed.
 */
export function defaultBaseName(title: string | undefined, qualityLabel?: string): string {
  const words = plainText(sanitizeBaseName(title ?? ''))
    // What makes an emoji of a sign counts as a mark of a letter: "☘️" would leave an invisible word.
    .replace(/[\uFE00-\uFE0F\u20E3]/g, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  // Letters, not code units; a first word longer than all of it (a script without spaces) is cut anywhere.
  const letters = [...words.join('_')];
  const cut = letters.slice(0, MAX_TITLE_LENGTH).join('');
  const last = letters.length > MAX_TITLE_LENGTH && letters[MAX_TITLE_LENGTH] !== '_' ? cut.lastIndexOf('_') : -1;
  const stem = (last > cut.length * 0.7 ? cut.slice(0, last) : cut) || FALLBACK_NAME;
  const suffix = qualityLabel ? plainText(sanitizeBaseName(qualityLabel, 20)).replace(/[^\p{L}\p{N}]+/gu, '') : '';
  return sanitizeBaseName(suffix && !stem.endsWith(`_${suffix}`) ? `${stem}_${suffix}` : stem);
}

/** Appends _2, _3, … until the name differs (case-insensitively) from every name in `taken`. */
export function uniqueBaseName(baseName: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((name) => name.toLowerCase()));
  if (!used.has(baseName.toLowerCase())) return baseName;
  for (let n = 2; ; n++) {
    const candidate = `${baseName.slice(0, MAX_BASE_NAME_LENGTH - String(n).length - 1)}_${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Extension implied by the output format alone. `auto` starts as MP4; once
 * FFmpeg has analysed the download it may become MKV (MediaAnalysis.container).
 */
export function extensionFor(format: OutputFormat): string {
  return format === 'mkv' ? '.mkv' : '.mp4';
}
