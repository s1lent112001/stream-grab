import { isRecord } from '@/shared/utils/guards';
import type { MessageKey, PluralKey } from './i18n';

/**
 * Text made outside the popup and shown in it later (1.5.0): a task's status, a stream's reason, an
 * error sent back to the popup. The background saves a message key with its arguments, not a
 * sentence, so the popup shows it in the language in effect when it is read; a task saved before
 * 1.5.0 keeps its English sentence (a plain string), and so does text that comes from elsewhere
 * (a browser's error message).
 *
 * This module stays free of the message files: content scripts reach it through the error helpers.
 *
 * An argument can be a note itself: "… $1" with a further sentence, so each language decides how
 * the sentences join.
 */
export interface Note {
  key: string;
  /** A plural message: `key` is its base, `$1` is this count and `args` are `$2`…. */
  count?: number;
  args?: NoteArg[];
}

/**
 * A size in bytes, written when the text is shown: "1.5 GB" in English, "1,5 GB" in Vietnamese
 * (Phase 3a). The background saves the number, not a formatted string.
 */
export interface SizeArg {
  size: number;
}

/** Names joined the language's way when the text is shown: "Opus and VP9", "Opus và VP9". */
export interface ListArg {
  list: string[];
}

export type NoteArg = string | number | Note | SizeArg | ListArg;

/** A sentence for the user: a message to look up, or text to show as it is. */
export type Text = string | Note;

/** A message to show later: `note('statusDownloaded')`. */
export function note(key: MessageKey, ...args: NoteArg[]): Note {
  return args.length > 0 ? { key, args } : { key };
}

/** A plural message to show later: `pluralNote('retryCount', 3)`. */
export function pluralNote(key: PluralKey, count: number, ...args: NoteArg[]): Note {
  return args.length > 0 ? { key, count, args } : { key, count };
}

/** A size argument: `note('errDiskFullFree', sizeArg(free), hint)`. */
export function sizeArg(bytes: number): SizeArg {
  return { size: bytes };
}

/** A list argument: `note('reasonMkv', listArg(['Opus', 'VP9']))`. */
export function listArg(items: readonly string[]): ListArg {
  return { list: [...items] };
}

const MAX_DEPTH = 4;
const MAX_ARGS = 9;
const MAX_STRING = 2000;
const MAX_LIST = 20;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,99}$/;

/** Text read from storage or a message, in the expected shape; anything else is undefined. */
export function parseText(raw: unknown): Text | undefined {
  // An empty text says nothing: readers fall back to their own default ("The download failed.").
  if (typeof raw === 'string') return raw === '' ? undefined : raw.slice(0, MAX_STRING);
  return parseNote(raw, 0);
}

function parseNote(raw: unknown, depth: number): Note | undefined {
  if (!isRecord(raw) || depth > MAX_DEPTH) return undefined;
  const key = raw['key'];
  if (typeof key !== 'string' || !KEY.test(key)) return undefined;
  const result: Note = { key };
  const count = raw['count'];
  if (count !== undefined) {
    if (typeof count !== 'number' || !Number.isFinite(count)) return undefined;
    result.count = count;
  }
  const args = raw['args'];
  if (args !== undefined) {
    if (!Array.isArray(args) || args.length > MAX_ARGS) return undefined;
    const parsed: NoteArg[] = [];
    for (const arg of args) {
      if (typeof arg === 'string') parsed.push(arg.slice(0, MAX_STRING));
      else if (typeof arg === 'number' && Number.isFinite(arg)) parsed.push(arg);
      else if (isRecord(arg) && typeof arg['size'] === 'number' && Number.isFinite(arg['size'])) parsed.push({ size: arg['size'] });
      else if (isRecord(arg) && Array.isArray(arg['list']) && arg['list'].every((item) => typeof item === 'string')) {
        // A longer list is cut, not refused: the rest of the text still shows.
        parsed.push({ list: arg['list'].slice(0, MAX_LIST).map((item) => item.slice(0, MAX_STRING)) });
      } else {
        const inner = parseNote(arg, depth + 1);
        if (!inner) return undefined;
        parsed.push(inner);
      }
    }
    if (parsed.length > 0) result.args = parsed;
  }
  return result;
}

/** The text of an error for the user: its note when it has one, else its message. */
export function errorText(error: unknown): Text {
  if (typeof error === 'object' && error !== null && 'text' in error) {
    const text = parseText(error.text);
    if (text !== undefined) return text;
  }
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}
