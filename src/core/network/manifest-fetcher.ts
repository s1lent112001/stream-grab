import { streamGrabError } from '@/shared/i18n/text-error';
import { note, type Text } from '@/shared/i18n/text';
import { MAX_MANIFEST_BYTES } from '@/core/detection/manifest-detector';
import { isEmptyRequestContext, type RequestContext, type StreamingProtocol } from '@/core/models/detected-stream';
import { sniffManifest } from '@/core/protocols/sniff';
import { errorMessage, type StreamGrabError } from '@/shared/utils/errors';
import { redactText } from '@/shared/utils/redact';

/**
 * Applies the page's request context (Referer/Origin) to the extension's own
 * requests to `url` until the returned release function is called. `signal`
 * stops waiting for another context's rule (it rejects with an AbortError):
 * the request's own timeout also covers that wait.
 */
export type AcquireRequestContext = (url: string, context: RequestContext, signal?: AbortSignal) => Promise<() => Promise<void>>;

export type FetchFunction = (input: string, init: RequestInit) => Promise<Response>;

/** How a check applies the page's request context (detection: RequestContextRules). */
export interface ContextDeps {
  acquireContext?: AcquireRequestContext;
  /** Ask with the header rule at once, without a plain request first (RequestContextRules.ruleFirst). */
  ruleFirst?: (url: string, context: RequestContext) => boolean;
  /** A plain request was refused and the one with the page's context got through (RequestContextRules.ruleHelped). */
  ruleHelped?: (url: string, context: RequestContext) => void;
  /** The host of `url` refused a plain request before (RequestContextRules.refusesPlain). */
  refusesPlain?: (url: string) => boolean;
}

/**
 * One request of a check. `refused`: the answer may be the server turning away a request without
 * the page's context. `ok`: the check found what it looked for (a rule that got it helped).
 */
export interface ContextAttempt<T> {
  value: T;
  refused: boolean;
  ok: boolean;
}

/**
 * An HTTP status a server may give a request without the page's Referer or Origin: a client error
 * (403, but also 401, 404, 410... some hotlink rules answer so), not 429 (asking again only adds
 * load) nor a server error.
 */
export function refusedStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * Runs a check with a plain request first, and with the page's request context only when the plain
 * answer looks refused (1.4.0). Every change of the header rules clears Chrome's back/forward cache
 * in every tab, and most servers answer the extension without the page's Referer or Origin, so a
 * check installs a rule only for a server that needs it. `attempt` gets the acquire function to apply
 * the context with, or undefined for a plain request. Straight to the rule when there is no context,
 * or when `ruleFirst` says so (another context's rule would change the plain request, or the host
 * refused before). A network error counts as refused (some hotlink rules close the connection), a
 * timeout does not (it would hold a detection slot for another 15 s). `ruleHelped` is told only
 * when the rule's attempt found what it looked for.
 */
export async function plainFirst<T>(
  deps: ContextDeps,
  url: string,
  context: RequestContext,
  attempt: (acquire: AcquireRequestContext | undefined) => Promise<ContextAttempt<T>>,
): Promise<T> {
  const acquire = deps.acquireContext;
  if (!acquire || isEmptyRequestContext(context)) return (await attempt(acquire)).value;
  if (deps.ruleFirst?.(url, context) === true) return (await attempt(acquire)).value;
  const plain = await attempt(undefined);
  if (!plain.refused) return plain.value;
  const withContext = await attempt(acquire);
  if (withContext.ok) deps.ruleHelped?.(url, context);
  return withContext.value;
}

export interface ManifestFetcherOptions extends ContextDeps {
  fetch: FetchFunction;
  timeoutMs?: number;
  maxBytes?: number;
  /** Bytes read before deciding whether the body can be a manifest at all. */
  sniffChars?: number;
}

export type ManifestFetchResult =
  | { kind: 'ok'; text: string; finalUrl: string; protocol: StreamingProtocol }
  /** `json`: the body is JSON (1.4.2): an answer of its own, not a server turning the request away. */
  | { kind: 'not-manifest'; reason: string; json?: true }
  | { kind: 'http-error'; status: number }
  | { kind: 'network-error'; message: string }
  | { kind: 'timeout' }
  | { kind: 'too-large' };

export type ManifestFetchFailure = Exclude<ManifestFetchResult, { kind: 'ok' }>;

/** User-facing explanation of a failed manifest request. */
export function describeFetchFailure(result: ManifestFetchFailure): Text {
  switch (result.kind) {
    case 'http-error':
      if (result.status === 401 || result.status === 403) return note('errFetchAccessDenied', result.status);
      if (result.status === 404 || result.status === 410) return note('errFetchNotFound', result.status);
      if (result.status >= 500) return note('errFetchServer', result.status);
      return note('errFetchFailed', result.status);
    case 'timeout':
      return note('errFetchTimeout');
    case 'network-error':
      return note('errFetchNetwork', result.message);
    case 'not-manifest':
      return result.reason;
    case 'too-large':
      return note('errFetchTooLarge');
  }
}

/** The failure as an error: unreachable/expired → MANIFEST_UNAVAILABLE, wrong content → MANIFEST_INVALID. */
export function fetchFailureError(result: ManifestFetchFailure): StreamGrabError {
  const code = result.kind === 'not-manifest' || result.kind === 'too-large' ? 'MANIFEST_INVALID' : 'MANIFEST_UNAVAILABLE';
  return streamGrabError(describeFetchFailure(result), code);
}

const noRelease = (): Promise<void> => Promise.resolve();

/**
 * Downloads manifest text from the extension (exempt from CORS through host
 * permissions; the browser attaches the site's cookies). The body is streamed:
 * reading stops as soon as the first few KB show it is not a manifest, or
 * when it exceeds the size cap.
 */
export class ManifestFetcher {
  readonly #fetch: FetchFunction;
  readonly #context: ContextDeps;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #sniffChars: number;

  constructor(options: ManifestFetcherOptions) {
    this.#fetch = options.fetch;
    this.#context = options;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#maxBytes = options.maxBytes ?? MAX_MANIFEST_BYTES;
    this.#sniffChars = options.sniffChars ?? 4096;
  }

  /**
   * A plain request first; with the page's context when it is refused, fails or is not a manifest
   * (`plainFirst`). A JSON body that is not a manifest is not asked again (1.4.2: every script-loaded
   * `playlist.json` is probed, and a header rule clears the back/forward cache in every tab).
   */
  fetchManifest(url: string, context: RequestContext, signal?: AbortSignal): Promise<ManifestFetchResult> {
    return plainFirst(this.#context, url, context, async (acquire) => {
      const value = await this.#attempt(url, context, acquire, signal);
      const refused =
        (value.kind === 'http-error' && refusedStatus(value.status)) ||
        (value.kind === 'not-manifest' && value.json !== true) ||
        (value.kind === 'network-error' && signal?.aborted !== true);
      return { value, refused, ok: value.kind === 'ok' };
    });
  }

  async #attempt(
    url: string,
    context: RequestContext,
    acquire: AcquireRequestContext | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ManifestFetchResult> {
    if (signal?.aborted) return { kind: 'network-error', message: 'Aborted' };
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const forwardAbort = (): void => {
      controller.abort();
    };
    signal?.addEventListener('abort', forwardAbort, { once: true });

    let release = noRelease;
    try {
      if (acquire) release = await acquire(url, context, controller.signal);
      const response = await this.#fetch(url, {
        credentials: 'include',
        redirect: 'follow',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: 'http-error', status: response.status };
      }
      const declaredLength = Number(response.headers.get('content-length') ?? Number.NaN);
      if (declaredLength > this.#maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: 'too-large' };
      }
      return await this.#readBody(response, url);
    } catch (error) {
      if (timedOut) return { kind: 'timeout' };
      return { kind: 'network-error', message: redactText(errorMessage(error)) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
      await release().catch(() => undefined);
    }
  }

  async #readBody(response: Response, requestedUrl: string): Promise<ManifestFetchResult> {
    const finalUrl = response.url || requestedUrl;
    const notManifest = (text: string): ManifestFetchResult => ({
      kind: 'not-manifest',
      reason: 'Body is neither an HLS playlist nor a DASH MPD',
      ...(/^\uFEFF?\s*[{[]/.test(text) ? { json: true as const } : {}),
    });
    const reader = response.body?.getReader();
    if (!reader) {
      const text = await response.text();
      const protocol = sniffManifest(text);
      return protocol ? { kind: 'ok', text, finalUrl, protocol } : notManifest(text);
    }

    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    let decided: StreamingProtocol | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > this.#maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'too-large' };
      }
      text += decoder.decode(value, { stream: true });
      if (decided === undefined && text.length >= this.#sniffChars) {
        const protocol = sniffManifest(text);
        if (!protocol) {
          await reader.cancel().catch(() => undefined);
          return notManifest(text);
        }
        decided = protocol;
      }
    }
    text += decoder.decode();
    const protocol = decided ?? sniffManifest(text);
    return protocol ? { kind: 'ok', text, finalUrl, protocol } : notManifest(text);
  }
}
