import type { MessageFile } from '@/shared/i18n/catalog';
import { applyLanguage, configureI18n } from '@/shared/i18n/i18n';
import { DEFAULT_LOCALE, type LocaleCode } from '@/shared/i18n/locales';

/**
 * Languages for tests (1.5.0): the message files given here stand in for `_locales/<code>`, and
 * only these (plus English) count as shipped; `null` is a file that cannot be read. Without this,
 * `t()` answers in bundled English.
 * Returns the codes asked for, in the order the loader was called.
 */
export function installLocales(files: Partial<Record<LocaleCode, MessageFile | null>>): { loaded: LocaleCode[] } {
  const loaded: LocaleCode[] = [];
  configureI18n({
    reset: true,
    available: [DEFAULT_LOCALE, ...(Object.keys(files) as LocaleCode[]).filter((code) => code !== DEFAULT_LOCALE)],
    loader: (code) => {
      loaded.push(code);
      const file = files[code];
      return file ? Promise.resolve(file) : Promise.reject(new Error(`no messages for ${code}`));
    },
  });
  return { loaded };
}

/** Switches the messages to `code` (installed with installLocales). */
export async function switchLocale(code: LocaleCode): Promise<void> {
  await applyLanguage(code);
}

/** Back to English, nothing started, the real loader: for afterEach. */
export function resetLocales(): void {
  configureI18n({ reset: true });
}
