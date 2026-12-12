import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

interface ManifestPluginOptions {
  /** Absolute path of the source manifest (src/manifest/manifest.json). */
  manifestPath: string;
  /** Absolute path of package.json; its version is the single source of truth. */
  packageJsonPath: string;
  /** Absolute path of the message folders (src/_locales), copied to `_locales/` (1.5.0). */
  localesDir: string;
}

/** `__MSG_appName__` → `appName`, for every message the manifest names. */
export function manifestMessageKeys(manifest: unknown): string[] {
  return [...JSON.stringify(manifest).matchAll(/__MSG_(\w+?)__/g)].map((match) => match[1] ?? '');
}

/**
 * Emits `manifest.json` and `_locales/<code>/messages.json` into the build output.
 *
 * The source manifest stays a plain JSON file (easy to review, testable without a
 * build) and the extension version is stamped from package.json so the two can never
 * drift apart. Every `__MSG_name__` of the manifest must exist in the default locale.
 */
export function manifestPlugin(options: ManifestPluginOptions): Plugin {
  const localeFiles = (): { code: string; path: string }[] =>
    existsSync(options.localesDir)
      ? readdirSync(options.localesDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ code: entry.name, path: join(options.localesDir, entry.name, 'messages.json') }))
          .filter((file) => existsSync(file.path))
      : [];
  return {
    name: 'streamgrab:manifest',
    apply: 'build',
    buildStart() {
      this.addWatchFile(options.manifestPath);
      this.addWatchFile(options.packageJsonPath);
      for (const file of localeFiles()) this.addWatchFile(file.path);
    },
    generateBundle() {
      const manifest = JSON.parse(readFileSync(options.manifestPath, 'utf8')) as Record<string, unknown>;
      const pkg = JSON.parse(readFileSync(options.packageJsonPath, 'utf8')) as { version?: unknown };
      if (typeof pkg.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(pkg.version)) {
        this.error(`package.json version "${String(pkg.version)}" is not a valid Chrome extension version`);
      }
      manifest['version'] = pkg.version;
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });

      const messages = new Map<string, Record<string, unknown>>();
      for (const file of localeFiles()) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(readFileSync(file.path, 'utf8')) as Record<string, unknown>;
        } catch (error) {
          this.error(`${file.path} is not valid JSON: ${String(error)}`);
        }
        messages.set(file.code, parsed);
        // Compact: Chrome and the popup read it, people read the source.
        this.emitFile({ type: 'asset', fileName: `_locales/${file.code}/messages.json`, source: JSON.stringify(parsed) });
      }
      const defaultLocale = manifest['default_locale'];
      if (typeof defaultLocale === 'string') {
        const defaults = messages.get(defaultLocale);
        if (!defaults) this.error(`default_locale "${defaultLocale}" has no ${defaultLocale}/messages.json`);
        const known = new Set(Object.keys(defaults).map((key) => key.toLowerCase()));
        for (const key of manifestMessageKeys(manifest)) {
          if (!known.has(key.toLowerCase())) this.error(`manifest uses __MSG_${key}__, missing from ${defaultLocale}/messages.json`);
        }
      }
    },
  };
}
