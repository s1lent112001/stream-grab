import type { DetectionCandidate, SubtitleFileCandidate, UnansweredRequest } from '@/core/detection/detection-manager';
import { classifyResponse, OBSERVED_RESOURCE_TYPES } from '@/core/detection/manifest-detector';
import { pickRequestContext, type HeaderLike } from './request-context';

/**
 * Observes the network with chrome.webRequest (non-blocking, as MV3 allows):
 *  - onSendHeaders captures the Referer/Origin of candidate requests,
 *  - onResponseStarted classifies responses (status, Content-Type, URL):
 *    manifests, progressive MP4/WebM files played by media elements or
 *    loaded by script (1.6.0), and WebVTT files a player loads next to its video (0.7.2),
 *  - onResponseStarted for main frames signals navigations.
 *
 * Requests that are not tied to a tab (tabId -1) are skipped: that includes
 * the extension's own manifest fetches, so they can never be detected as new
 * streams. Prerendering and unloading documents are skipped too.
 */

type Listener<T> = (details: T) => void;

/** The subset of a chrome.webRequest event used here (injectable for tests). */
export interface WebRequestEventLike<T> {
  addListener(callback: Listener<T>, filter: chrome.webRequest.RequestFilter, extraInfoSpec?: string[]): void;
  removeListener(callback: Listener<T>): void;
}

export interface WebRequestApi {
  onSendHeaders: WebRequestEventLike<chrome.webRequest.OnSendHeadersDetails>;
  onResponseStarted: WebRequestEventLike<chrome.webRequest.OnResponseStartedDetails>;
  onErrorOccurred: WebRequestEventLike<chrome.webRequest.OnErrorOccurredDetails>;
}

export interface NetworkMonitorSink {
  candidate(candidate: DetectionCandidate): void;
  /** A WebVTT file the page loaded on its own (0.7.2): a player's subtitles, next to its video. */
  subtitleFile(file: SubtitleFileCandidate): void;
  /** A tab's top frame started loading a new document (`timestamp`: when its response started). */
  navigation(tabId: number, url: string, timestamp: number): void;
}

const HTTP_URLS = ['http://*/*', 'https://*/*'];
export const MEDIA_REQUEST_FILTER: chrome.webRequest.RequestFilter = {
  urls: HTTP_URLS,
  types: [...OBSERVED_RESOURCE_TYPES],
};
export const NAVIGATION_FILTER: chrome.webRequest.RequestFilter = { urls: HTTP_URLS, types: ['main_frame'] };

/** In-flight requests remembered until their response starts. */
const MAX_PENDING_REQUESTS = 2000;
/** Requests by script that the page cut off before their answer (1.6.1): the newest, of the last minute. */
const MAX_CUT_REQUESTS = 200;
const CUT_REQUEST_AGE_MS = 60_000;

interface SentRequest extends UnansweredRequest {
  tabId: number;
  byScript: boolean;
}

function headerValue(headers: readonly HeaderLike[] | undefined, name: string): string | undefined {
  return headers?.find((header) => header.name.toLowerCase() === name)?.value;
}

function contentLength(headers: readonly HeaderLike[] | undefined): number | undefined {
  const value = headerValue(headers, 'content-length');
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  return Number(value);
}

export class NetworkMonitor {
  readonly #api: WebRequestApi;
  readonly #sink: NetworkMonitorSink;
  readonly #extensionOrigin: string;
  /** Requests waiting for their response: what the page sent with them, and when. */
  readonly #sent = new Map<string, SentRequest>();
  readonly #cut: SentRequest[] = [];
  #enabled = false;
  #navigationRegistered = false;

  constructor(api: WebRequestApi, sink: NetworkMonitorSink, extensionId: string) {
    this.#api = api;
    this.#sink = sink;
    this.#extensionOrigin = `chrome-extension://${extensionId}`;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  /** Navigation tracking stays on even when detection is disabled, so stale lists are still cleared. */
  registerNavigationListener(): void {
    if (this.#navigationRegistered) return;
    this.#navigationRegistered = true;
    this.#api.onResponseStarted.addListener(this.#onNavigation, NAVIGATION_FILTER);
  }

  /**
   * Adds or removes the media listeners. Removing them (detection disabled)
   * also stops Chrome from waking the service worker for every XHR.
   */
  setEnabled(enabled: boolean): void {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    if (enabled) {
      this.#api.onSendHeaders.addListener(this.#onSendHeaders, MEDIA_REQUEST_FILTER, ['requestHeaders', 'extraHeaders']);
      this.#api.onResponseStarted.addListener(this.#onResponseStarted, MEDIA_REQUEST_FILTER, ['responseHeaders']);
      this.#api.onErrorOccurred.addListener(this.#onErrorOccurred, MEDIA_REQUEST_FILTER);
    } else {
      this.#api.onSendHeaders.removeListener(this.#onSendHeaders);
      this.#api.onResponseStarted.removeListener(this.#onResponseStarted);
      this.#api.onErrorOccurred.removeListener(this.#onErrorOccurred);
      this.#sent.clear();
      this.#cut.length = 0;
    }
  }

  /**
   * The tab's requests by script without an answer: still waiting, or cut off by the page (1.6.1). A
   * feed scrolled fast cuts off the sound of a video whose picture was already answered.
   */
  unanswered(tabId: number): UnansweredRequest[] {
    return [...this.#cut, ...this.#sent.values()].filter((request) => request.byScript && request.tabId === tabId);
  }

  #isObservable(details: chrome.webRequest.WebRequestDetails): boolean {
    return (
      details.tabId >= 0 &&
      details.method === 'GET' &&
      details.initiator !== this.#extensionOrigin &&
      details.documentLifecycle !== 'prerender' &&
      details.documentLifecycle !== 'pending_deletion'
    );
  }

  readonly #onSendHeaders = (details: chrome.webRequest.OnSendHeadersDetails): void => {
    if (!this.#isObservable(details)) return;
    while (this.#cut[0] && this.#cut[0].at < details.timeStamp - CUT_REQUEST_AGE_MS) this.#cut.shift();
    if (this.#sent.size >= MAX_PENDING_REQUESTS) {
      const oldest = this.#sent.keys().next();
      if (!oldest.done) this.#sent.delete(oldest.value);
    }
    // Redirect hops reuse the request ID; the last hop's headers win, and the first one's time.
    const at = this.#sent.get(details.requestId)?.at ?? details.timeStamp;
    this.#sent.set(details.requestId, {
      tabId: details.tabId,
      frameId: Math.max(0, details.frameId),
      url: details.url,
      requestContext: pickRequestContext(details.requestHeaders),
      at,
      byScript: details.type === 'xmlhttprequest',
    });
  };

  readonly #onResponseStarted = (details: chrome.webRequest.OnResponseStartedDetails): void => {
    const sent = this.#sent.get(details.requestId);
    const context = sent?.requestContext ?? {};
    this.#sent.delete(details.requestId);
    if (!this.#isObservable(details)) return;

    const verdict = classifyResponse({
      url: details.url,
      method: details.method,
      resourceType: details.type,
      statusCode: details.statusCode,
      contentType: headerValue(details.responseHeaders, 'content-type'),
      contentLength: contentLength(details.responseHeaders),
    });
    if (verdict.kind === 'ignore') return;
    if (verdict.kind === 'subtitle') {
      this.#sink.subtitleFile({
        tabId: details.tabId,
        frameId: Math.max(0, details.frameId),
        url: details.url,
        requestContext: context,
        timestamp: details.timeStamp,
      });
      return;
    }

    const candidate: DetectionCandidate = {
      tabId: details.tabId,
      // Requests from workers report frameId -1; attribute them to the top frame.
      frameId: Math.max(0, details.frameId),
      url: verdict.kind !== 'manifest' && verdict.url !== undefined ? verdict.url : details.url,
      requestContext: context,
      timestamp: details.timeStamp,
    };
    if (verdict.kind === 'manifest') candidate.match = { protocol: verdict.protocol, evidence: verdict.evidence };
    if (verdict.kind === 'progressive') {
      candidate.match = { protocol: 'progressive', evidence: verdict.evidence };
      if (sent && verdict.evidence === 'script') candidate.requestedAt = sent.at;
      candidate.progressive = { container: verdict.container, ...(verdict.mimeType !== undefined ? { mimeType: verdict.mimeType } : {}) };
    }
    this.#sink.candidate(candidate);
  };

  readonly #onErrorOccurred = (details: chrome.webRequest.OnErrorOccurredDetails): void => {
    const sent = this.#sent.get(details.requestId);
    this.#sent.delete(details.requestId);
    // Only what the page itself gave up, not what failed or was blocked.
    if (sent?.byScript !== true || details.error !== 'net::ERR_ABORTED') return;
    this.#cut.push(sent);
    if (this.#cut.length > MAX_CUT_REQUESTS) this.#cut.shift();
  };

  readonly #onNavigation = (details: chrome.webRequest.OnResponseStartedDetails): void => {
    if (details.tabId < 0 || details.frameId !== 0 || details.documentLifecycle === 'prerender') return;
    if (details.statusCode < 200 || details.statusCode >= 300 || details.statusCode === 204) return;
    this.#sink.navigation(details.tabId, details.url, details.timeStamp);
  };
}
