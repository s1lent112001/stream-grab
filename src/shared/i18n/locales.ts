/**
 * The popup's languages (1.5.0). Codes are Chrome's `_locales` folder names; the files live in
 * src/_locales/<code>/messages.json and the build copies them to dist/_locales.
 */
export const LOCALES = ['en', 'vi', 'es', 'pt_BR', 'fr', 'de', 'ru', 'id', 'ja', 'ko', 'zh_CN'] as const;
export type LocaleCode = (typeof LOCALES)[number];

/** The manifest's `default_locale`: the language every missing message falls back to. */
export const DEFAULT_LOCALE: LocaleCode = 'en';

/**
 * Languages that ship a messages.json, in the order the Language setting lists them. A language
 * joins this list in the phase that adds its file (the locale-files test checks that both agree).
 */
export const AVAILABLE_LOCALES: readonly LocaleCode[] = ['en', 'vi'];

/** Each language named in itself: the Language setting shows these, never translated. */
export const LOCALE_NAMES: Readonly<Record<LocaleCode, string>> = {
  en: 'English',
  vi: 'Tiếng Việt',
  es: 'Español',
  pt_BR: 'Português (Brasil)',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский',
  id: 'Bahasa Indonesia',
  ja: '日本語',
  ko: '한국어',
  zh_CN: '中文（简体）',
};

/** The Language setting: `auto` follows Chrome's language, otherwise one of the available codes. */
export type Language = 'auto' | LocaleCode;

/** "pt_BR" → "pt-BR": the BCP 47 tag for Intl and `<html lang>`. */
export function localeTag(code: LocaleCode): string {
  return code.replace('_', '-');
}

/**
 * The language to show. An explicit choice wins while its file ships; `auto` (or a choice whose
 * file is gone) matches Chrome's UI language on its base language: `pt-PT` gets `pt_BR`, `es-419`
 * gets `es`. Chinese is the exception: only Simplified (`zh-CN`, `zh-SG`, `zh-Hans`) gets `zh_CN`;
 * Traditional gets English. Anything else gets English.
 */
export function resolveLocale(language: Language, uiLanguage: string, available: readonly LocaleCode[] = AVAILABLE_LOCALES): LocaleCode {
  if (language !== 'auto' && available.includes(language)) return language;
  const ui = uiLanguage.trim().toLowerCase().replace(/_/g, '-');
  const exact = available.find((code) => localeTag(code).toLowerCase() === ui);
  if (exact) return exact;
  const [base = '', ...rest] = ui.split('-');
  if (base === 'zh') {
    const simplified = rest.includes('hans') || rest.includes('cn') || rest.includes('sg');
    return simplified && available.includes('zh_CN') ? 'zh_CN' : DEFAULT_LOCALE;
  }
  return available.find((code) => code.split('_')[0]?.toLowerCase() === base) ?? DEFAULT_LOCALE;
}
