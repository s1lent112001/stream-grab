import english from '@/_locales/en/messages.json';
import { formatMessage, parseMessageFile, type MessageEntry, type MessageFile } from './catalog';
import { AVAILABLE_LOCALES, DEFAULT_LOCALE, localeTag, resolveLocale, type Language, type LocaleCode } from './locales';
import { formatBytes } from '@/shared/utils/bytes';
import { errorText, type NoteArg, type Text } from './text';

/**
 * Messages of the extension's own pages and notifications (1.5.0).
 *
 * `chrome.i18n.getMessage` always answers in Chrome's language, so the Language setting could not
 * switch it: the extension reads `_locales/<code>/messages.json` itself. English is bundled (the
 * fallback for any missing message, ready at once, also in tests); another language is fetched
 * from the package when it is chosen. Each context (popup, service worker) calls `startI18n` once
 * and then follows the setting; listeners hear every switch.
 */

/** A key of the English messages: `t('settingsTheme')` is checked by the compiler. */
export type MessageKey = Extract<keyof typeof english, string>;

/** The base of a plural message: `streamCount` for `streamCount_one` / `streamCount_other`. */
export type PluralKey = { [K in MessageKey]: K extends `${infer Base}_other` ? Base : never }[MessageKey];

type Substitution = string | number;

const ENGLISH: MessageFile = english;

interface LocaleState {
  code: LocaleCode;
  messages: MessageFile;
  plurals: Intl.PluralRules;
  numbers: Intl.NumberFormat;
  /** One decimal, no grouping: "45.3" / "45,3". */
  decimals: Intl.NumberFormat;
  lists: Intl.ListFormat;
}

function stateOf(code: LocaleCode, messages: MessageFile): LocaleState {
  const tag = localeTag(code);
  return {
    code,
    messages,
    plurals: new Intl.PluralRules(tag),
    numbers: new Intl.NumberFormat(tag),
    decimals: new Intl.NumberFormat(tag, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }),
    lists: new Intl.ListFormat(tag, { type: 'conjunction' }),
  };
}

const ENGLISH_STATE = stateOf(DEFAULT_LOCALE, ENGLISH);

export type MessageLoader = (code: LocaleCode) => Promise<unknown>;

/** Reads a messages.json from the extension package. */
const fetchFromPackage: MessageLoader = async (code) => {
  const response = await fetch(chrome.runtime.getURL(`_locales/${code}/messages.json`));
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  return response.json();
};

let state: LocaleState = ENGLISH_STATE;
let loader: MessageLoader = fetchFromPackage;
let available: readonly LocaleCode[] = AVAILABLE_LOCALES;
const files = new Map<LocaleCode, Promise<MessageFile>>();
const listeners = new Set<() => void>();
/** Switches still loading: only the newest may apply, so a slow file never overrides a later choice. */
let latest = 0;
let started: Promise<void> | undefined;
/** Ends the settings subscription of `startI18n` (tests reset it). */
let stopFollowing: (() => void) | undefined;

/** The language in effect. */
export function currentLocale(): LocaleCode {
  return state.code;
}

/** BCP 47 tag of the language in effect, for Intl formatters and `<html lang>`. */
export function currentLocaleTag(): string {
  return localeTag(state.code);
}

/** Text of a message in the language in effect, else in English; `$1`… are `substitutions`. */
export function t(key: MessageKey, ...substitutions: Substitution[]): string {
  return format(state.messages[key] ?? ENGLISH[key], key, substitutions);
}

/**
 * Text of a plural message for `count`: the form the language uses for that number
 * (Intl.PluralRules), its `_other` form when that one is missing, else English. `$1` is the count,
 * written the language's way; `$2`… are `substitutions`.
 */
export function tn(key: PluralKey, count: number, ...substitutions: Substitution[]): string {
  const entry =
    state.messages[`${key}_${state.plurals.select(count)}`] ??
    state.messages[`${key}_other`] ??
    ENGLISH[`${key}_${ENGLISH_STATE.plurals.select(count)}`] ??
    ENGLISH[`${key}_other`];
  return format(entry, key, [state.numbers.format(count), ...substitutions]);
}

/** A number written the language's way, decimals as it has them: 1.5 → "1,5" in Vietnamese. */
export function formatNumber(value: number): string {
  return state.numbers.format(value);
}

/** A number with one decimal, written the language's way: 45.3 → "45,3" in Vietnamese. */
export function formatDecimal(value: number): string {
  return state.decimals.format(value);
}

/** A percentage with one decimal: "45.3%". */
export function formatPercent(value: number): string {
  return t('percentValue', formatDecimal(value));
}

/** A file size with the language's decimal mark: "1.5 GB" / "1,5 GB". */
export function formatSize(bytes: number): string {
  return formatBytes(bytes, (value) => state.decimals.format(value));
}

/** Names shown one after the other ("English, Français"): joined by the language's separator. */
export function joinNames(names: readonly string[]): string {
  return names.join(t('listSeparator'));
}

function format(entry: MessageEntry | undefined, key: string, substitutions: readonly Substitution[]): string {
  return entry ? formatMessage(entry, substitutions.map(String)) : key;
}

/** Text saved by the background (text.ts), in the language in effect; a plain string as it is. */
export function textOf(text: Text): string {
  return render(text, state);
}

/** An error for the user, in the language in effect: its note (TextError, errors sent back) or its message. */
export function describeError(error: unknown): string {
  return textOf(errorText(error));
}

/** The same text in English: the `message` of an error, logs. */
export function englishOf(text: Text): string {
  return render(text, ENGLISH_STATE);
}

function render(text: Text, locale: LocaleState): string {
  if (typeof text === 'string') return text;
  const args = (text.args ?? []).map((arg) => renderArg(arg, locale));
  if (text.count === undefined) return format(locale.messages[text.key] ?? ENGLISH[text.key], text.key, args);
  const entry =
    locale.messages[`${text.key}_${locale.plurals.select(text.count)}`] ??
    locale.messages[`${text.key}_other`] ??
    ENGLISH[`${text.key}_${ENGLISH_STATE.plurals.select(text.count)}`] ??
    ENGLISH[`${text.key}_other`];
  return format(entry, text.key, [locale.numbers.format(text.count), ...args]);
}

function renderArg(arg: NoteArg, locale: LocaleState): string | number {
  if (typeof arg !== 'object') return arg;
  if ('size' in arg) return formatBytes(arg.size, (value) => locale.decimals.format(value));
  if ('list' in arg) return locale.lists.format(arg.list);
  return render(arg, locale);
}

/** Calls `listener` after each switch of language. Returns an unsubscribe function. */
export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Chrome's UI language ("en-US"); English where chrome.i18n is missing (tests). */
function uiLanguage(): string {
  try {
    return typeof chrome !== 'undefined' && typeof chrome.i18n?.getUILanguage === 'function' ? chrome.i18n.getUILanguage() : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function loadFile(code: LocaleCode): Promise<MessageFile> {
  if (code === DEFAULT_LOCALE) return Promise.resolve(ENGLISH);
  let file = files.get(code);
  if (!file) {
    file = loader(code).then(parseMessageFile);
    files.set(code, file);
    // A failed read may work next time (the setting changes again, the popup opens again).
    file.catch(() => files.delete(code));
  }
  return file;
}

/**
 * Switches to the language of a Language setting. Resolves once its messages are in effect; a
 * file that cannot be read leaves English, and a later call that finishes first wins.
 */
export async function applyLanguage(language: Language): Promise<void> {
  const code = resolveLocale(language, uiLanguage(), available);
  const call = ++latest;
  let next: LocaleState;
  try {
    next = code === DEFAULT_LOCALE ? ENGLISH_STATE : stateOf(code, await loadFile(code));
  } catch {
    next = ENGLISH_STATE;
  }
  if (call !== latest || next.code === state.code && next.messages === state.messages) return;
  state = next;
  for (const listener of [...listeners]) listener();
}

/** What `startI18n` needs from the settings store. */
export interface LanguageSource {
  load(): Promise<{ language: Language }>;
  subscribe(listener: (settings: { language: Language }) => void): () => void;
}

/**
 * Loads the language of the stored setting and follows its changes. Called once per context; the
 * popup awaits it before its first render, so it never shows English first.
 */
export function startI18n(source: LanguageSource): Promise<void> {
  started ??= (async () => {
    // A change heard while the stored value is read is newer than that value: it wins, and the
    // first render waits for it instead.
    let heard: Promise<void> | undefined;
    stopFollowing = source.subscribe((settings) => {
      heard = applyLanguage(settings.language);
    });
    let language: Language = 'auto';
    try {
      language = (await source.load()).language;
    } catch {
      // Settings unreadable: follow Chrome.
    }
    await (heard ?? applyLanguage(language));
  })();
  return started;
}

/** Resolves once `startI18n` has loaded the first language (at once when it was never called). */
export function i18nReady(): Promise<void> {
  return started ?? Promise.resolve();
}

/** Tests only: where files come from, which languages ship, and back to English with nothing started. */
export function configureI18n(options: { loader?: MessageLoader; available?: readonly LocaleCode[]; reset?: boolean }): void {
  if (options.loader) loader = options.loader;
  if (options.available) available = options.available;
  if (options.reset) {
    loader = options.loader ?? fetchFromPackage;
    available = options.available ?? AVAILABLE_LOCALES;
    files.clear();
    // Listeners stay: a component still mounted keeps hearing switches.
    stopFollowing?.();
    stopFollowing = undefined;
    latest += 1;
    started = undefined;
    state = ENGLISH_STATE;
  }
}
