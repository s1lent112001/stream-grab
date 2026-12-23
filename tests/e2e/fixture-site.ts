import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { createDownloadRouter, DEMO_MEDIA } from '@tests/fixtures/download-routes';
import { createFixtureRouter } from '@tests/fixtures/fixture-routes';
import { syntheticFiles } from '@tests/fixtures/media/synthetic-files';
import { syntheticMedia } from '@tests/fixtures/media/synthetic-media';
import { createPreviewRouter } from '@tests/fixtures/preview-routes';
import { createProgressiveRouter } from '@tests/fixtures/progressive-routes';
import { createRecordRouter } from '@tests/fixtures/record-routes';
import { createScriptFilesRouter } from '@tests/fixtures/script-files-routes';
import { sendResponse } from '@tests/fixtures/send-response';

const fixtures = resolve(import.meta.dirname, '..');

export interface FixtureSite {
  /** http://127.0.0.1:<port> */
  origin: string;
  /** Paths requested, in order, with the Referer (and Range, If-Range, Cookie) each request carried, and when (epoch ms). */
  requests: { path: string; at: number; referer: string | undefined; range?: string | undefined; ifRange?: string | undefined; cookie?: string }[];
  close(): Promise<void>;
}

/**
 * The fixture site of `npm run fixtures` (detection page, download demo with
 * real synthetic media, progressive files, preview pages), on a free port of 127.0.0.1.
 */
export async function startFixtureSite(options: { latencyMs: number; /** Added to every /previews/ answer (a CDN's round trip). */ previewLatencyMs?: number }): Promise<FixtureSite> {
  const media = await syntheticMedia(DEMO_MEDIA);
  const files = await syntheticFiles();
  const route = createFixtureRouter(
    {
      manifest: (path) => readFileSync(resolve(fixtures, 'fixtures/manifests', path), 'utf8'),
      page: () => readFileSync(resolve(fixtures, 'manual/detection-page.html'), 'utf8'),
      downloadPage: () => readFileSync(resolve(fixtures, 'manual/download-page.html'), 'utf8'),
    },
    createDownloadRouter(media, { latencyMs: options.latencyMs }),
    createProgressiveRouter(files),
    createPreviewRouter(media, files),
    createRecordRouter(),
    createScriptFilesRouter(files),
  );
  const requests: FixtureSite['requests'] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ifRange = req.headers['if-range']?.toString();
    const cookie = req.headers.cookie;
    requests.push({
      path: url.pathname,
      at: Date.now(),
      referer: req.headers.referer,
      range: req.headers.range,
      ...(ifRange !== undefined ? { ifRange } : {}),
      ...(cookie !== undefined ? { cookie } : {}),
    });
    const response = route(url.pathname, { referer: req.headers.referer, range: req.headers.range, ifRange, cookie, search: url.search });
    if (options.previewLatencyMs && url.pathname.startsWith('/previews/')) response.delayMs = (response.delayMs ?? 0) + options.previewLatencyMs;
    sendResponse(res, response);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => {
          done();
        });
      }),
  };
}
