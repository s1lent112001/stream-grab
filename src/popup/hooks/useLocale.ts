import { useSyncExternalStore } from 'react';
import { currentLocale, subscribeLocale } from '@/shared/i18n/i18n';
import type { LocaleCode } from '@/shared/i18n/locales';

/**
 * The language in effect, re-rendering on each switch (1.5.0). The popup root uses it; a component
 * wrapped in `memo` calls it too, or it would keep its old text until its props change.
 */
export function useLocale(): LocaleCode {
  return useSyncExternalStore(subscribeLocale, currentLocale);
}
