import { isRecord } from '@/shared/utils/guards';

/** One entry of a Chrome `messages.json`. */
export interface MessageEntry {
  message: string;
  /** For translators: where the text shows, how much room it has, what a placeholder holds. */
  description?: string;
  /** `$name$` in the message → `content`, whose `$1`…`$9` are the substitutions. */
  placeholders?: Record<string, { content: string; example?: string }>;
}

export type MessageFile = Record<string, MessageEntry>;

/**
 * Plural messages share a base key with a CLDR category suffix (`streamCount_one`,
 * `streamCount_other`): chrome.i18n has no plurals, so `tn()` picks the key with Intl.PluralRules.
 * Every plural message has an `_other` form.
 */
export const PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;

/** The base and category of a plural key, or undefined for a plain key. */
export function splitPluralKey(key: string): { base: string; category: Intl.LDMLPluralRule } | undefined {
  const match = /^(.+)_(zero|one|two|few|many|other)$/.exec(key);
  return match ? { base: match[1] ?? '', category: match[2] as Intl.LDMLPluralRule } : undefined;
}

/**
 * Text of a message with Chrome's rules: `$name$` is replaced by its placeholder's content (names
 * ignore case), `$1`…`$9` there by the substitutions, and `$$` is a literal `$`. A substitution is
 * inserted as is: a `$` in a file name stays a `$`.
 */
export function formatMessage(entry: MessageEntry, substitutions: readonly string[] = []): string {
  const fill = (text: string): string =>
    text.replace(/\$\$|\$([1-9])/g, (_match, index: string | undefined) => (index ? (substitutions[Number(index) - 1] ?? '') : '$'));
  return entry.message.replace(/\$\$|\$([A-Za-z0-9_@]+)\$|\$([1-9])/g, (match, name: string | undefined, index: string | undefined) => {
    if (index) return substitutions[Number(index) - 1] ?? '';
    if (!name) return '$';
    const placeholder = Object.entries(entry.placeholders ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
    return placeholder ? fill(placeholder[1].content) : match;
  });
}

/** A fetched messages.json in the expected shape; what is malformed is dropped. */
export function parseMessageFile(raw: unknown): MessageFile {
  const file: MessageFile = {};
  if (!isRecord(raw)) return file;
  for (const [key, value] of Object.entries(raw)) {
    if (!isRecord(value) || typeof value['message'] !== 'string') continue;
    const entry: MessageEntry = { message: value['message'] };
    const placeholders = value['placeholders'];
    if (isRecord(placeholders)) {
      entry.placeholders = {};
      for (const [name, placeholder] of Object.entries(placeholders)) {
        if (isRecord(placeholder) && typeof placeholder['content'] === 'string') entry.placeholders[name] = { content: placeholder['content'] };
      }
    }
    file[key] = entry;
  }
  return file;
}
