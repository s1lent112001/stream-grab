import { resolve } from 'node:path';
import { defineConfig, type InlineConfig } from 'vite';
import { distDir, entryOutputs, srcDir } from './build/paths.ts';

/**
 * Content-script builds. Chrome injects manifest-declared content scripts as
 * classic scripts, so each bundle must be a single self-contained IIFE with
 * no `import`/`export` statements and no shared chunks: one build per
 * script (an IIFE library build takes one entry).
 */
export const CONTENT_ENTRIES = {
  contentScript: { source: 'content/content-script.ts', name: 'StreamGrabContent' },
  // 1.3.0: the player hook (main world) and the recording bridge (isolated world).
  recordHook: { source: 'content/record-hook.ts', name: 'StreamGrabRecordHook' },
  recordBridge: { source: 'content/record-bridge.ts', name: 'StreamGrabRecordBridge' },
} as const satisfies Partial<Record<keyof typeof entryOutputs, { source: string; name: string }>>;

export type ContentEntry = keyof typeof CONTENT_ENTRIES;

export function contentConfig(entry: ContentEntry, mode: string): InlineConfig {
  const isDev = mode === 'development';
  const { source, name } = CONTENT_ENTRIES[entry];
  return {
    configFile: false,
    mode,
    root: srcDir,
    publicDir: false,
    resolve: {
      alias: { '@': srcDir },
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify(isDev ? 'development' : 'production'),
    },
    build: {
      outDir: distDir,
      emptyOutDir: false,
      copyPublicDir: false,
      target: 'chrome116',
      sourcemap: isDev ? 'inline' : false,
      minify: !isDev,
      reportCompressedSize: false,
      lib: {
        entry: resolve(srcDir, source),
        formats: ['iife'],
        name,
        fileName: () => entryOutputs[entry],
      },
    },
  };
}

/** The content script alone (`vite build -c vite.content.config.ts`); scripts/build.ts builds every entry. */
export default defineConfig(({ mode }) => contentConfig('contentScript', mode));
