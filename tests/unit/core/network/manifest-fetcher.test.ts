import { describe, expect, it, vi } from 'vitest';
import { ManifestFetcher, type FetchFunction } from '@/core/network/manifest-fetcher';
import dashStatic from '@tests/fixtures/manifests/dash/static-separate-av.mpd?raw';

const encoder = new TextEncoder();

/** A body delivered in chunks that records whether the reader cancelled it. */
function chunkedBody(chunks: string[]): { stream: ReadableStream<Uint8Array>; cancelled: () => boolean; served: () => number } {
  let index = 0;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk === undefined) controller.close();
      else controller.enqueue(encoder.encode(chunk));
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return { stream, cancelled: () => wasCancelled, served: () => index };
}

function respond(body: BodyInit | null, init: ResponseInit = {}): FetchFunction {
  return vi.fn<FetchFunction>(() => Promise.resolve(new Response(body, init)));
}

describe('ManifestFetcher', () => {
  it('returns the text and sniffed protocol of a manifest', async () => {
    const fetcher = new ManifestFetcher({ fetch: respond(dashStatic) });
    const result = await fetcher.fetchManifest('https://cdn.example.com/a.mpd', {});
    expect(result).toMatchObject({ kind: 'ok', protocol: 'dash', finalUrl: 'https://cdn.example.com/a.mpd' });
  });

  it('sends cookies, follows redirects and does not cache tokenised responses', async () => {
    const fetch = respond('#EXTM3U\n#EXT-X-TARGETDURATION:4');
    await new ManifestFetcher({ fetch }).fetchManifest('https://cdn.example.com/a.m3u8', {});
    expect(fetch).toHaveBeenCalledWith(
      'https://cdn.example.com/a.m3u8',
      expect.objectContaining({ credentials: 'include', redirect: 'follow', cache: 'no-store' }),
    );
  });

  it('stops reading as soon as the first bytes show the body is not a manifest', async () => {
    const body = chunkedBody(['<!DOCTYPE html>', `<html>${'x'.repeat(5000)}`, 'never read', 'never read']);
    const fetcher = new ManifestFetcher({ fetch: respond(body.stream), sniffChars: 1024 });
    await expect(fetcher.fetchManifest('https://a.example/x.m3u8', {})).resolves.toMatchObject({ kind: 'not-manifest' });
    expect(body.cancelled()).toBe(true);
    expect(body.served()).toBeLessThan(4);
  });

  it('enforces the size cap while streaming', async () => {
    const body = chunkedBody(['#EXTM3U\n', '#'.repeat(600), '#'.repeat(600), '#'.repeat(600), '#'.repeat(600)]);
    const fetcher = new ManifestFetcher({ fetch: respond(body.stream), maxBytes: 1000 });
    await expect(fetcher.fetchManifest('https://a.example/x.m3u8', {})).resolves.toEqual({ kind: 'too-large' });
    expect(body.cancelled()).toBe(true);
  });

  it('rejects a declared Content-Length above the cap without reading', async () => {
    const fetcher = new ManifestFetcher({
      fetch: respond('#EXTM3U', { headers: { 'content-length': '999999' } }),
      maxBytes: 1000,
    });
    await expect(fetcher.fetchManifest('https://a.example/x.m3u8', {})).resolves.toEqual({ kind: 'too-large' });
  });

  it('reports HTTP errors with their status', async () => {
    const fetcher = new ManifestFetcher({ fetch: respond('Forbidden', { status: 403 }) });
    await expect(fetcher.fetchManifest('https://a.example/x.m3u8', {})).resolves.toEqual({
      kind: 'http-error',
      status: 403,
    });
  });

  it('times out on unresponsive servers', async () => {
    const fetch: FetchFunction = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    const fetcher = new ManifestFetcher({ fetch, timeoutMs: 20 });
    await expect(fetcher.fetchManifest('https://a.example/x.m3u8', {})).resolves.toEqual({ kind: 'timeout' });
  });

  it('redacts URLs in network error messages', async () => {
    const fetch: FetchFunction = () => Promise.reject(new TypeError('Failed to fetch https://a.example/x.m3u8?token=secret'));
    const result = await new ManifestFetcher({ fetch }).fetchManifest('https://a.example/x.m3u8?token=secret', {});
    expect(result).toEqual({ kind: 'network-error', message: 'Failed to fetch https://a.example/x.m3u8?token=***' });
  });

  it('applies the request context for the duration of the request and always releases it', async () => {
    const events: string[] = [];
    const acquireContext = vi.fn((url: string) => {
      events.push(`acquire ${url}`);
      return Promise.resolve(() => {
        events.push('release');
        return Promise.resolve();
      });
    });
    const fetch: FetchFunction = (url) => {
      events.push(`fetch ${url}`);
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    const context = { referer: 'https://site.example/watch' };
    await new ManifestFetcher({ fetch, acquireContext, ruleFirst: () => true }).fetchManifest('https://cdn.example/a.m3u8', context);
    expect(acquireContext).toHaveBeenCalledWith('https://cdn.example/a.m3u8', context, expect.any(AbortSignal));
    expect(events).toEqual(['acquire https://cdn.example/a.m3u8', 'fetch https://cdn.example/a.m3u8', 'release']);
  });

  it('times out while waiting for another context rule, without fetching', async () => {
    const fetch = vi.fn<FetchFunction>();
    // Waits (for a download's rule on the same server) until the request gives up.
    const acquireContext = (_url: string, _context: unknown, signal?: AbortSignal) =>
      new Promise<() => Promise<void>>((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    const result = await new ManifestFetcher({ fetch, acquireContext, ruleFirst: () => true, timeoutMs: 20 }).fetchManifest('https://cdn.example/a.m3u8', {
      referer: 'https://site.example/',
    });
    expect(result).toEqual({ kind: 'timeout' });
    expect(fetch).not.toHaveBeenCalled();
  });
  describe('a plain request first (1.4.0: a header rule change clears the back/forward cache)', () => {
    const URL = 'https://cdn.example/a.m3u8';
    const context = { referer: 'https://site.example/watch' };
    const hls = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n';
    const lease = () => vi.fn(() => Promise.resolve(() => Promise.resolve()));
    /** Answers `refusal` to a request made without the rule, the playlist to one made with it. */
    function server(refusal: () => Response) {
      let ruled = false;
      const acquireContext = vi.fn(() => {
        ruled = true;
        return Promise.resolve(() => {
          ruled = false;
          return Promise.resolve();
        });
      });
      const fetch = vi.fn<FetchFunction>(() => Promise.resolve(ruled ? new Response(hls) : refusal()));
      return { fetch, acquireContext };
    }

    it('installs no rule when the server answers the plain request', async () => {
      const acquireContext = lease();
      const ruleHelped = vi.fn();
      const fetch = respond(hls);
      const result = await new ManifestFetcher({ fetch, acquireContext, ruleFirst: () => false, ruleHelped }).fetchManifest(URL, context);
      expect(result).toMatchObject({ kind: 'ok', protocol: 'hls' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(acquireContext).not.toHaveBeenCalled();
      expect(ruleHelped).not.toHaveBeenCalled();
    });

    it.each([
      ['refused (403)', () => new Response('Forbidden', { status: 403 })],
      ['answered with a web page', () => new Response(`<!DOCTYPE html><html>${'x'.repeat(5000)}</html>`)],
    ])('asks again with the page context when the plain request is %s, and remembers the host', async (_name, refusal) => {
      const { fetch, acquireContext } = server(refusal);
      const ruleHelped = vi.fn();
      const result = await new ManifestFetcher({ fetch, acquireContext, ruleHelped }).fetchManifest(URL, context);
      expect(result).toMatchObject({ kind: 'ok', protocol: 'hls' });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(acquireContext).toHaveBeenCalledTimes(1);
      expect(ruleHelped).toHaveBeenCalledWith(URL, context);
    });

    it('takes a JSON body that is not a manifest as the answer: no header rule (1.4.2: every playlist.json is probed)', async () => {
      const acquireContext = lease();
      const fetch = respond('  {"tracks":[{"title":"Song"}]}');
      const result = await new ManifestFetcher({ fetch, acquireContext }).fetchManifest(URL, context);
      expect(result).toEqual({ kind: 'not-manifest', reason: 'Body is neither an HLS playlist nor a DASH MPD', json: true });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(acquireContext).not.toHaveBeenCalled();
    });

    it('reports the second answer, without remembering the host, when the context does not help either', async () => {
      const acquireContext = lease();
      const ruleHelped = vi.fn();
      const fetch = vi.fn<FetchFunction>(() => Promise.resolve(new Response('Gone', { status: 410 })));
      const result = await new ManifestFetcher({ fetch, acquireContext, ruleHelped }).fetchManifest(URL, context);
      expect(result).toEqual({ kind: 'http-error', status: 410 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(ruleHelped).not.toHaveBeenCalled();
    });

    it('asks again with the page context after a network error (a hotlink rule may close the connection), not after a timeout', async () => {
      const { fetch, acquireContext } = server(() => new Response(''));
      fetch.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')));
      const ruleHelped = vi.fn();
      expect(await new ManifestFetcher({ fetch, acquireContext, ruleHelped }).fetchManifest(URL, context)).toMatchObject({ kind: 'ok' });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(ruleHelped).toHaveBeenCalledWith(URL, context);

      const lease = vi.fn(() => Promise.resolve(() => Promise.resolve()));
      const hanging = vi.fn<FetchFunction>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      );
      expect(await new ManifestFetcher({ fetch: hanging, acquireContext: lease, timeoutMs: 20 }).fetchManifest(URL, context)).toEqual({ kind: 'timeout' });
      expect(hanging).toHaveBeenCalledTimes(1);
      expect(lease).not.toHaveBeenCalled();
    });

    it.each([429, 500, 503])('does not ask again after HTTP %i (not a refusal of the request itself)', async (status) => {
      const acquireContext = lease();
      const fetch = vi.fn<FetchFunction>(() => Promise.resolve(new Response('', { status })));
      expect(await new ManifestFetcher({ fetch, acquireContext }).fetchManifest(URL, context)).toEqual({ kind: 'http-error', status });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(acquireContext).not.toHaveBeenCalled();
    });

    it('does not remember the host when the request with the rule fails too (timeout)', async () => {
      const acquireContext = lease();
      const ruleHelped = vi.fn();
      const fetch = vi.fn<FetchFunction>(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      );
      fetch.mockImplementationOnce(() => Promise.resolve(new Response('Forbidden', { status: 403 })));
      expect(await new ManifestFetcher({ fetch, acquireContext, ruleHelped, timeoutMs: 20 }).fetchManifest(URL, context)).toEqual({ kind: 'timeout' });
      expect(acquireContext).toHaveBeenCalledOnce();
      expect(ruleHelped).not.toHaveBeenCalled();
    });

    it('asks with the rule at once for a host that needed it before', async () => {
      const { fetch, acquireContext } = server(() => new Response('Forbidden', { status: 403 }));
      expect(await new ManifestFetcher({ fetch, acquireContext, ruleFirst: () => true }).fetchManifest(URL, context)).toMatchObject({ kind: 'ok' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(acquireContext).toHaveBeenCalledOnce();
    });

    it('asks once, without a rule, when there is no page context to apply', async () => {
      const acquireContext = lease();
      const fetch = vi.fn<FetchFunction>(() => Promise.resolve(new Response('Forbidden', { status: 403 })));
      expect(await new ManifestFetcher({ fetch, acquireContext }).fetchManifest(URL, {})).toEqual({ kind: 'http-error', status: 403 });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not ask again once the caller has given up', async () => {
      const { fetch, acquireContext } = server(() => new Response('Forbidden', { status: 403 }));
      const controller = new AbortController();
      fetch.mockImplementationOnce(() => {
        controller.abort();
        return Promise.resolve(new Response('Forbidden', { status: 403 }));
      });
      const result = await new ManifestFetcher({ fetch, acquireContext }).fetchManifest(URL, context, controller.signal);
      expect(result).toMatchObject({ kind: 'network-error' });
      expect(acquireContext).not.toHaveBeenCalled();
    });
  });
});
