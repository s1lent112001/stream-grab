import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifestMessageKeys } from '../../build/manifest-plugin.ts';
import { srcDir } from '../../build/paths.ts';
import manifest from '@/manifest/manifest.json';
import { splitPluralKey, type MessageEntry, type MessageFile } from '@/shared/i18n/catalog';
import { AVAILABLE_LOCALES, DEFAULT_LOCALE, localeTag, LOCALES, type LocaleCode } from '@/shared/i18n/locales';

/**
 * Checks every `_locales/<code>/messages.json` against English (1.5.0): same messages, same
 * placeholders, the plural forms each language uses, nothing empty, store name and summary within
 * the store's limits. A translation far longer than English is reported, not failed: some languages
 * are longer, and the e2e overflow check is the real test of room.
 */

const STORE_LIMITS: Record<string, number> = { appName: 75, appDesc: 132 };
/** Longer than this many times the English text (plus a little for very short texts): reported. */
const LONG_FACTOR = 1.8;

interface Report {
  errors: string[];
  long: string[];
}

/** Placeholders a message uses (`$name$`), lowercased. */
function usedPlaceholders(message: string): string[] {
  return [...message.matchAll(/\$([A-Za-z0-9_@]+)\$/g)].map((match) => (match[1] ?? '').toLowerCase());
}

function placeholderNames(entry: MessageEntry): string[] {
  return Object.keys(entry.placeholders ?? {})
    .map((name) => name.toLowerCase())
    .sort();
}

/** Plural forms a language can reach with whole numbers; `other` is always required as the fallback. */
function pluralForms(code: string): { required: Set<string>; allowed: Set<string> } {
  const rules = new Intl.PluralRules(localeTag(code as LocaleCode));
  const required = new Set<string>(['other']);
  for (let count = 0; count <= 200; count++) required.add(rules.select(count));
  return { required, allowed: new Set<string>([...rules.resolvedOptions().pluralCategories, 'other']) };
}

/** Plural bases and their forms; plain keys. */
function shape(file: MessageFile): { plain: string[]; plurals: Map<string, string[]> } {
  const plain: string[] = [];
  const plurals = new Map<string, string[]>();
  for (const key of Object.keys(file)) {
    const plural = splitPluralKey(key);
    if (plural && `${plural.base}_other` in file) plurals.set(plural.base, [...(plurals.get(plural.base) ?? []), plural.category]);
    else plain.push(key);
  }
  return { plain, plurals };
}

function checkLocale(code: string, file: MessageFile, english: MessageFile): Report {
  const errors: string[] = [];
  const long: string[] = [];
  const isEnglish = file === english;
  const englishShape = shape(english);
  const own = shape(file);

  const lowered = new Map<string, string>();
  for (const [key, entry] of Object.entries(file)) {
    if (!/^[A-Za-z0-9_]+$/.test(key)) errors.push(`${code}: ${key}: keys use only letters, digits and _`);
    const clash = lowered.get(key.toLowerCase());
    if (clash) errors.push(`${code}: ${key} and ${clash} differ only in case (Chrome ignores case)`);
    lowered.set(key.toLowerCase(), key);
    if (typeof entry.message !== 'string' || entry.message.trim() === '') errors.push(`${code}: ${key} is empty`);
    if (isEnglish && !entry.description?.trim()) errors.push(`${code}: ${key} has no description for translators`);
    if (/(^|[^$])\$[1-9]/.test(entry.message.replace(/\$\$/g, ''))) errors.push(`${code}: ${key} uses $1 directly; name it with a placeholder`);
    // Chrome drops a "$" that starts nothing ("5 $" loses it): write "$$" for a dollar sign.
    if (entry.message.replace(/\$\$|\$[A-Za-z0-9_@]+\$|\$[1-9]/g, '').includes('$')) errors.push(`${code}: ${key} has a lone $; write $$`);
    for (const [name, placeholder] of Object.entries(entry.placeholders ?? {})) {
      if (placeholder.content.replace(/\$\$|\$[1-9]/g, '').includes('$')) errors.push(`${code}: ${key}: placeholder ${name} has a lone $; write $$`);
    }
    const used = new Set(usedPlaceholders(entry.message));
    const defined = placeholderNames(entry);
    for (const name of used) if (!defined.includes(name)) errors.push(`${code}: ${key} uses $${name}$ without defining it`);
    for (const name of defined) if (!used.has(name)) errors.push(`${code}: ${key} defines placeholder ${name} but never uses it`);
    const limit = STORE_LIMITS[key];
    if (limit !== undefined && [...entry.message].length > limit) errors.push(`${code}: ${key} is longer than the store's ${String(limit)} characters`);
  }

  if (!isEnglish) {
    const known = new Set(englishShape.plain);
    for (const key of own.plain) if (!known.has(key)) errors.push(`${code}: ${key} is not an English message`);
    for (const key of englishShape.plain) if (!(key in file)) errors.push(`${code}: ${key} is missing`);
    for (const base of own.plurals.keys()) if (!englishShape.plurals.has(base)) errors.push(`${code}: plural ${base} is not an English message`);
  }

  const forms = pluralForms(code);
  for (const base of englishShape.plurals.keys()) {
    const categories = own.plurals.get(base);
    if (!categories) {
      if (!isEnglish) errors.push(`${code}: plural ${base} is missing`);
      continue;
    }
    for (const category of forms.required) if (!categories.includes(category)) errors.push(`${code}: ${base}_${category} is missing`);
    for (const category of categories) if (!forms.allowed.has(category)) errors.push(`${code}: ${base}_${category} is a form this language does not use`);
  }

  // Same placeholders as the English message (a plural form against English's _other).
  for (const [key, entry] of Object.entries(file)) {
    const plural = splitPluralKey(key);
    const reference = english[key] ?? (plural ? english[`${plural.base}_other`] : undefined);
    if (!reference || isEnglish) continue;
    if (placeholderNames(entry).join() !== placeholderNames(reference).join()) errors.push(`${code}: ${key} has other placeholders than English`);
    if ([...entry.message].length > reference.message.length * LONG_FACTOR + 6) long.push(`${code}: ${key}`);
  }
  return { errors, long };
}

const localesDir = join(srcDir, '_locales');

function readLocale(code: string): MessageFile {
  return JSON.parse(readFileSync(join(localesDir, code, 'messages.json'), 'utf8')) as MessageFile;
}

describe('_locales (1.5.0)', () => {
  const english = readLocale(DEFAULT_LOCALE);

  it('ships a messages.json for exactly the available languages, English as the default', () => {
    const folders = readdirSync(localesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect([...folders].sort()).toEqual([...AVAILABLE_LOCALES].sort());
    expect(AVAILABLE_LOCALES[0]).toBe(DEFAULT_LOCALE);
    expect(manifest.default_locale).toBe(DEFAULT_LOCALE);
    for (const code of AVAILABLE_LOCALES) expect(LOCALES).toContain(code);
  });

  it('names the store name, summary and toolbar title from the messages', () => {
    expect(manifest.name).toBe('__MSG_appName__');
    expect(manifest.description).toBe('__MSG_appDesc__');
    expect(manifest.action.default_title).toBe('__MSG_actionTitle__');
    for (const key of manifestMessageKeys(manifest)) expect(Object.keys(english)).toContain(key);
  });

  it.for(AVAILABLE_LOCALES)('%s matches English', async (code, { annotate }) => {
    const report = checkLocale(code, code === DEFAULT_LOCALE ? english : readLocale(code), english);
    expect(report.errors).toEqual([]);
    if (report.long.length > 0) await annotate(`Much longer than English, check the room: ${report.long.join(', ')}`, 'warning');
  });

  it('catches what a broken translation gets wrong', () => {
    const base: MessageFile = {
      appName: { message: 'StreamGrab', description: 'name' },
      hello: { message: 'Hi $who$', description: 'greeting', placeholders: { who: { content: '$1' } } },
      count_one: { message: '$n$ file', description: 'count', placeholders: { n: { content: '$1' } } },
      count_other: { message: '$n$ files', description: 'count', placeholders: { n: { content: '$1' } } },
    };
    const russian: MessageFile = {
      appName: { message: 'S'.repeat(80) },
      hello: { message: 'Привет $1 за 5 $' },
      extra: { message: 'x' },
      count_one: { message: '$n$ файл', placeholders: { n: { content: '$1' } } },
      count_two: { message: '$n$ файла', placeholders: { n: { content: '$1' } } },
      count_other: { message: '', placeholders: { n: { content: '$1' } } },
    };
    expect(checkLocale('ru', russian, base).errors).toEqual([
      "ru: appName is longer than the store's 75 characters",
      'ru: hello uses $1 directly; name it with a placeholder',
      'ru: hello has a lone $; write $$',
      'ru: count_other is empty',
      'ru: count_other defines placeholder n but never uses it',
      'ru: extra is not an English message',
      'ru: count_many is missing',
      'ru: count_few is missing',
      'ru: count_two is a form this language does not use',
      'ru: hello has other placeholders than English',
    ]);
    // Japanese has one form: _other alone is complete.
    const japanese: MessageFile = {
      appName: { message: 'StreamGrab' },
      hello: { message: 'こんにちは $who$', placeholders: { who: { content: '$1' } } },
      count_other: { message: '$n$ 件', placeholders: { n: { content: '$1' } } },
    };
    expect(checkLocale('ja', japanese, base)).toEqual({ errors: [], long: [] });
    const undocumented: MessageFile = { ...base, bare: { message: 'x' } };
    expect(checkLocale('en', undocumented, undocumented).errors).toEqual(['en: bare has no description for translators']);
  });
});
