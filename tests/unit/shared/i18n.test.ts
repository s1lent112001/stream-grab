import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMessage, parseMessageFile, splitPluralKey } from '@/shared/i18n/catalog';
import { applyLanguage, configureI18n, currentLocale, currentLocaleTag, i18nReady, startI18n, subscribeLocale, t, tn, type LanguageSource } from '@/shared/i18n/i18n';
import { localeTag, resolveLocale, type Language, type LocaleCode } from '@/shared/i18n/locales';
import { installLocales, resetLocales, switchLocale } from '@tests/fakes/i18n';

afterEach(() => {
  resetLocales();
  vi.unstubAllGlobals();
});

const ALL: LocaleCode[] = ['en', 'vi', 'es', 'pt_BR', 'fr', 'de', 'ru', 'id', 'ja', 'ko', 'zh_CN'];

const VIETNAMESE = {
  settingsTheme: { message: 'Giao diện' },
  streamCount_other: { message: '$count$ luồng', placeholders: { count: { content: '$1' } } },
};

const RUSSIAN = {
  streamCount_one: { message: '$count$ поток', placeholders: { count: { content: '$1' } } },
  streamCount_few: { message: '$count$ потока', placeholders: { count: { content: '$1' } } },
  streamCount_many: { message: '$count$ потоков', placeholders: { count: { content: '$1' } } },
  streamCount_other: { message: '$count$ потока', placeholders: { count: { content: '$1' } } },
};

describe('i18n: which language (1.5.0)', () => {
  it('keeps an explicit choice while its file ships, else follows Chrome', () => {
    expect(resolveLocale('vi', 'en-US', ALL)).toBe('vi');
    expect(resolveLocale('vi', 'de-DE', ['en'])).toBe('en');
    expect(resolveLocale('auto', 'de-DE', ALL)).toBe('de');
  });

  it('matches Chrome on the base language, Portuguese and Spanish variants included', () => {
    expect(resolveLocale('auto', 'pt-PT', ALL)).toBe('pt_BR');
    expect(resolveLocale('auto', 'pt-BR', ALL)).toBe('pt_BR');
    expect(resolveLocale('auto', 'es-419', ALL)).toBe('es');
    expect(resolveLocale('auto', 'en-GB', ALL)).toBe('en');
    expect(resolveLocale('auto', 'vi', ALL)).toBe('vi');
    expect(resolveLocale('auto', 'ja_JP', ALL)).toBe('ja');
  });

  it('gives Simplified Chinese to zh-CN and zh-SG only; Traditional and unknown languages get English', () => {
    expect(resolveLocale('auto', 'zh-CN', ALL)).toBe('zh_CN');
    expect(resolveLocale('auto', 'zh-SG', ALL)).toBe('zh_CN');
    expect(resolveLocale('auto', 'zh-Hans-HK', ALL)).toBe('zh_CN');
    expect(resolveLocale('auto', 'zh-TW', ALL)).toBe('en');
    expect(resolveLocale('auto', 'zh-HK', ALL)).toBe('en');
    expect(resolveLocale('auto', 'zh', ALL)).toBe('en');
    expect(resolveLocale('auto', 'ar', ALL)).toBe('en');
    expect(resolveLocale('auto', '', ALL)).toBe('en');
  });

  it('names a locale with its BCP 47 tag', () => {
    expect(localeTag('pt_BR')).toBe('pt-BR');
    expect(localeTag('en')).toBe('en');
  });
});

describe('i18n: message text', () => {
  it("fills placeholders by Chrome's rules", () => {
    const entry = {
      message: 'Saved $File$ ($size$), costs $$5',
      placeholders: { file: { content: '"$1"' }, size: { content: '$2' } },
    };
    expect(formatMessage(entry, ['a$1b.mp4', '3 MB'])).toBe('Saved "a$1b.mp4" (3 MB), costs $5');
    // Missing substitution: empty; unknown placeholder: left visible.
    expect(formatMessage({ message: '$1 and $nope$' })).toBe(' and $nope$');
  });

  it('keeps only well-formed messages of a fetched file', () => {
    expect(
      parseMessageFile({
        ok: { message: 'Hi $who$', description: 'x', placeholders: { who: { content: '$1' }, bad: { example: 'y' } } },
        noText: { description: 'x' },
        wrong: 'text',
      }),
    ).toEqual({ ok: { message: 'Hi $who$', placeholders: { who: { content: '$1' } } } });
    expect(parseMessageFile(null)).toEqual({});
  });

  it('splits plural keys', () => {
    expect(splitPluralKey('streamCount_few')).toEqual({ base: 'streamCount', category: 'few' });
    expect(splitPluralKey('settingsTheme')).toBeUndefined();
  });

  it('answers in bundled English before any language is loaded', () => {
    expect(currentLocale()).toBe('en');
    expect(t('settingsTheme')).toBe('Theme');
    expect(tn('streamCount', 1)).toBe('1 stream');
    expect(tn('streamCount', 0)).toBe('0 streams');
    expect(tn('streamCount', 2)).toBe('2 streams');
    expect(tn('streamCount', 1234)).toBe('1,234 streams');
  });
});

describe('i18n: switching', () => {
  it('switches to a chosen language, falling back to English per message', async () => {
    installLocales({ vi: VIETNAMESE });
    const heard = vi.fn();
    subscribeLocale(heard);
    await switchLocale('vi');
    expect(currentLocale()).toBe('vi');
    expect(currentLocaleTag()).toBe('vi');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(t('settingsTheme')).toBe('Giao diện');
    expect(t('settingsLanguage')).toBe('Language');
    // One form in Vietnamese: _other for every count.
    expect(tn('streamCount', 1)).toBe('1 luồng');
    await switchLocale('vi');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("picks each plural form the language uses, and writes numbers the language's way", async () => {
    installLocales({ ru: RUSSIAN, de: { streamCount_one: { message: '$count$ Stream', placeholders: { count: { content: '$1' } } } } });
    await switchLocale('ru');
    expect([1, 3, 5, 21, 22, 25, 11].map((count) => tn('streamCount', count))).toEqual([
      '1 поток',
      '3 потока',
      '5 потоков',
      '21 поток',
      '22 потока',
      '25 потоков',
      '11 потоков',
    ]);
    await switchLocale('de');
    // No German _other: English, with the number written in German.
    expect(tn('streamCount', 1)).toBe('1 Stream');
    expect(tn('streamCount', 1234)).toBe('1.234 streams');
  });

  it('stays in English when a file cannot be read, and tries again on the next switch', async () => {
    const { loaded } = installLocales({ ja: null });
    await switchLocale('ja');
    expect(currentLocale()).toBe('en');
    await switchLocale('ja');
    expect(currentLocale()).toBe('en');
    expect(loaded).toEqual(['ja', 'ja']);
  });

  it('lets the newest switch win over a slower one', async () => {
    let finish: (value: unknown) => void = () => undefined;
    installLocales({ vi: VIETNAMESE, fr: { settingsTheme: { message: 'Thème' } } });
    configureI18n({
      loader: (code) =>
        code === 'vi'
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : Promise.resolve({ settingsTheme: { message: 'Thème' } }),
    });
    const slow = applyLanguage('vi');
    await applyLanguage('fr');
    finish(VIETNAMESE);
    await slow;
    expect(currentLocale()).toBe('fr');
    expect(t('settingsTheme')).toBe('Thème');
  });

  it('starts from the stored setting, follows its changes, and reads each file once', async () => {
    const { loaded } = installLocales({ vi: VIETNAMESE, fr: { settingsTheme: { message: 'Thème' } } });
    let listener: (settings: { language: Language }) => void = () => undefined;
    const source: LanguageSource = {
      load: () => Promise.resolve({ language: 'vi' }),
      subscribe: (next) => {
        listener = next;
        return () => undefined;
      },
    };
    const started = startI18n(source);
    expect(startI18n(source)).toBe(started);
    await i18nReady();
    expect(currentLocale()).toBe('vi');
    listener({ language: 'fr' });
    listener({ language: 'vi' });
    await vi.waitFor(() => {
      expect(currentLocale()).toBe('vi');
    });
    expect(loaded).toEqual(['vi', 'fr']);
  });

  it('lets a change heard while the stored value is read win over that value', async () => {
    installLocales({ vi: VIETNAMESE, fr: { settingsTheme: { message: 'Thème' } } });
    let listener: (settings: { language: Language }) => void = () => undefined;
    let answer: (settings: { language: Language }) => void = () => undefined;
    const started = startI18n({
      load: () => new Promise((resolve) => (answer = resolve)),
      subscribe: (next) => {
        listener = next;
        return () => undefined;
      },
    });
    listener({ language: 'fr' });
    answer({ language: 'vi' });
    await started;
    expect(currentLocale()).toBe('fr');
  });

  it("follows Chrome's language when the setting is auto or unreadable", async () => {
    installLocales({ vi: VIETNAMESE });
    vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'vi-VN' } });
    await startI18n({ load: () => Promise.reject(new Error('no storage')), subscribe: () => () => undefined });
    expect(currentLocale()).toBe('vi');
  });
});
