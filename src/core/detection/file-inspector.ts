import { note, type Text } from '@/shared/i18n/text';
import { documentKind } from '@/core/download/segment-fetcher';
import { isEmptyRequestContext, type ProgressiveContainer, type ProgressiveInfo, type RequestContext } from '@/core/models/detected-stream';
import {
  describeFetchFailure,
  plainFirst,
  refusedStatus,
  type AcquireRequestContext,
  type ContextAttempt,
  type ContextDeps,
  type FetchFunction,
} from '@/core/network/manifest-fetcher';
import { isRedirect, linkRequest, type NamedLink } from '@/core/network/named-link';
import { errorMessage } from '@/shared/utils/errors';
import { redactText } from '@/shared/utils/redact';
import { fileNameOf } from '@/shared/utils/url';
import { SMALL_FILE_BYTES } from './junk-filter';
import { mimeEssence } from './manifest-detector';
import { readFileHead, readMediaHead, type FileHead, type FilePart } from './media-head';
import type { InspectionOutcome } from './stream-inspector';

/**
 * Inspection of a progressive file candidate (MP4/WebM, since 0.3.0).
 *
 * A media element's request for a .mp4 or video/webm resource is usually a
 * whole file, but not always: native HLS playback and some players fetch
 * fMP4/WebM segments through the media element too. One ranged request for
 * the file's first bytes tells them apart, the way manifest inspection
 * confirms a manifest from its body:
 *
 * - MP4 (ISO BMFF): a file starts with `ftyp` (or `moov`/`mdat`/`free`…); a
 *   media segment starts with `styp`/`moof`/`sidx`/`emsg`/`prft`; an
 *   initialisation segment is `ftyp` + `moov` alone, without media data.
 * - WebM: an EBML header with DocType "webm"; a segment starts with a Cluster;
 *   an initialisation segment is a header without any Cluster.
 *
 * The same request reports the size (Content-Range total, or Content-Length
 * of a 200), whether the server serves byte ranges (206), the server's file
 * name and the URL after redirects: what downloading needs later. Since 1.1.0
 * the same bytes also give the duration and picture size when the file's
 * header comes first (core/detection/media-head.ts), for the junk filter. The page's
 * Referer/Origin are applied like for manifests (DNR session rule); cookies
 * are the browser's own. At most FILE_SNIFF_BYTES are read; the rest of the
 * body is never transferred (the reader is cancelled).
 *
 * A file loaded by script (1.6.0, `inspectScriptFile`) must also say which tracks it has: a player
 * may load the picture and the sound of a video as two files. When its header is longer than the
 * first bytes, a few more small ranges are read (media-head.ts).
 */

/** Bytes of a file read to recognise it. */
export const FILE_SNIFF_BYTES = 64 * 1024;
/** Files loaded by script (1.6.0): bytes read at each further place of a long header, and how many places. */
const HEADER_PART_BYTES = 16 * 1024;
const MAX_HEADER_PARTS = 6;
/** The same when the server serves no byte ranges: read from the start on, at most this much. */
const UNRANGED_HEADER_BYTES = 512 * 1024;

export type FileSniff =
  | { kind: 'file'; container: ProgressiveContainer }
  /** Part of a stream (or its initialisation segment), not a video on its own: not listed. */
  | { kind: 'segment'; reason: Text }
  /** A web page or JSON error instead of media: listed as unavailable with the reason. */
  | { kind: 'document'; reason: Text }
  /** Neither MP4 nor WebM: not listed. */
  | { kind: 'unknown'; reason: Text };

/** ISO BMFF boxes that open a file (QuickTime-style files may start without `ftyp`). */
const FILE_START_BOXES = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'pdin', 'uuid']);
/** ISO BMFF boxes that open a media segment (CMAF, DASH, HLS fMP4). */
const SEGMENT_START_BOXES = new Set(['styp', 'moof', 'sidx', 'ssix', 'emsg', 'prft']);
const MAX_BOXES = 64;

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];
const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];
const DOCTYPE_ID = [0x42, 0x82];

const INIT_SEGMENT = note('errInitSegment');
const MEDIA_SEGMENT = note('errMediaSegment');

function startsWith(bytes: Uint8Array, magic: readonly number[], at = 0): boolean {
  return magic.every((value, index) => bytes[at + index] === value);
}

function indexOf(bytes: Uint8Array, pattern: readonly number[], from = 0, to = bytes.length): number {
  for (let at = from; at + pattern.length <= to; at++) if (startsWith(bytes, pattern, at)) return at;
  return -1;
}

function boxType(bytes: Uint8Array, at: number): string | undefined {
  if (at + 8 > bytes.length) return undefined;
  let type = '';
  for (let index = at + 4; index < at + 8; index++) {
    const code = bytes[index] ?? 0;
    if (code < 0x20 || code > 0x7e) return undefined;
    type += String.fromCharCode(code);
  }
  return type;
}

/** Types of the top-level ISO BMFF boxes that start within `bytes`, in order. */
export function topLevelBoxes(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const types: string[] = [];
  let at = 0;
  while (types.length < MAX_BOXES) {
    const type = boxType(bytes, at);
    if (type === undefined) break;
    types.push(type);
    let size = view.getUint32(at);
    if (size === 0) break; // the box runs to the end of the file
    if (size === 1) {
      if (at + 16 > bytes.length) break;
      size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12);
    }
    if (size < 8) break; // malformed: stop rather than loop
    at += size;
  }
  return types;
}

/** The EBML header's DocType ("webm", "matroska"), if it is within the first bytes. */
function ebmlDocType(bytes: Uint8Array): string | undefined {
  const at = indexOf(bytes, DOCTYPE_ID, 4, Math.min(bytes.length, 64));
  if (at < 0) return undefined;
  const sizeByte = bytes[at + 2] ?? 0;
  if ((sizeByte & 0x80) === 0) return undefined; // only the 1-byte size form is used for short strings
  const length = sizeByte & 0x7f;
  const start = at + 3;
  if (length === 0 || start + length > bytes.length) return undefined;
  return String.fromCharCode(...bytes.subarray(start, start + length)).replace(/\0+$/, '');
}

/**
 * Recognises a progressive file from its first bytes. `complete`: `prefix` is
 * the whole file (an initialisation segment is only recognisable as such
 * when nothing follows it).
 */
export function sniffMediaFile(prefix: Uint8Array, complete: boolean, contentType?: string | null): FileSniff {
  const page = documentKind(prefix.subarray(0, 64), contentType ?? null, false);
  if (page !== undefined) {
    return { kind: 'document', reason: note(page === 'web page' ? 'errFileIsPage' : 'errFileIsJson') };
  }
  if (startsWith(prefix, EBML_MAGIC)) {
    const docType = ebmlDocType(prefix);
    if (docType !== 'webm') return { kind: 'unknown', reason: note('errMatroskaNotWebm', docType ?? 'unknown') };
    if (complete && indexOf(prefix, CLUSTER_ID) < 0) return { kind: 'segment', reason: INIT_SEGMENT };
    return { kind: 'file', container: 'webm' };
  }
  if (startsWith(prefix, CLUSTER_ID)) return { kind: 'segment', reason: MEDIA_SEGMENT };
  const boxes = topLevelBoxes(prefix);
  const first = boxes[0];
  if (first !== undefined && SEGMENT_START_BOXES.has(first)) return { kind: 'segment', reason: MEDIA_SEGMENT };
  if (first !== undefined && FILE_START_BOXES.has(first)) {
    // A whole file always holds media data; one that ends after its header is an initialisation segment.
    if (complete && !boxes.includes('mdat')) return { kind: 'segment', reason: INIT_SEGMENT };
    return { kind: 'file', container: 'mp4' };
  }
  return { kind: 'unknown', reason: note('errNotMp4OrWebm') };
}

/** The file name a Content-Disposition header suggests (RFC 6266: `filename*` wins), without any path. */
export function contentDispositionFileName(header: string | null | undefined): string | undefined {
  if (!header) return undefined;
  let name: string | undefined;
  const extended = /filename\*\s*=\s*"?([^";]+)"?/i.exec(header)?.[1]?.trim();
  const encoded = extended === undefined ? undefined : /^[\w!#$%&+^`{}~-]+'[^']*'(.+)$/.exec(extended)?.[1];
  if (encoded !== undefined) {
    try {
      name = decodeURIComponent(encoded);
    } catch {
      name = undefined;
    }
  }
  if (name === undefined) {
    const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(header);
    name = plain?.[1]?.replace(/\\(.)/g, '$1') ?? plain?.[2]?.trim();
  }
  return cleanFileName(name);
}

function cleanFileName(name: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const base = name?.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!base) return undefined;
  return base.length > 255 ? base.slice(0, 255) : base;
}

/** Total size from `Content-Range: bytes 0-65535/1234567`; undefined when unknown (`*`) or malformed. */
export function contentRangeTotal(header: string | null): number | undefined {
  const total = /^\s*bytes\s+\d+-\d+\/(\d+)\s*$/i.exec(header ?? '')?.[1];
  return total === undefined ? undefined : Number(total);
}

function declaredLength(response: Response): number | undefined {
  const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase();
  if (encoding !== '' && encoding !== 'identity') return undefined; // the length of the compressed body
  const value = (response.headers.get('content-length') ?? '').trim();
  return /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Reads at most `max` bytes, then cancels the body. `ended`: the body had no more. */
async function readPrefix(response: Response, max: number): Promise<{ prefix: Uint8Array; ended: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) {
    const all = new Uint8Array(await response.arrayBuffer());
    return { prefix: all.subarray(0, max), ended: all.byteLength <= max };
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
    if (length >= max) {
      await reader.cancel().catch(() => undefined);
      return { prefix: concat(chunks, max), ended: false };
    }
  }
  return { prefix: concat(chunks, length), ended: true };
}

function concat(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, length - offset);
    out.set(part, offset);
    offset += part.byteLength;
    if (offset >= length) break;
  }
  return out;
}

/** `acquireContext` applies the page's Referer/Origin to the request (RequestContextRules). */
export interface FileInspectorDeps extends ContextDeps {
  fetch: FetchFunction;
  timeoutMs?: number;
}

/**
 * Fetches the first bytes of a candidate file and describes it (see the top of this file): a plain
 * request first, with the page's context when it is refused or does not answer with a media file
 * (`plainFirst`).
 */
export function inspectProgressiveFile(
  deps: FileInspectorDeps,
  url: string,
  context: RequestContext,
  signal?: AbortSignal,
): Promise<InspectionOutcome> {
  return inspectFile(deps, url, context, signal, false);
}

/**
 * The same for a file a player loaded by script (1.6.0). `progressive` only for a file whose tracks
 * are known (`info.tracks`) and not encrypted, with its `print` when the server says its size.
 * `named`: only the page's data names the link (1.6.1).
 */
export function inspectScriptFile(
  deps: FileInspectorDeps,
  url: string,
  context: RequestContext,
  signal?: AbortSignal,
  named?: NamedLink,
): Promise<InspectionOutcome> {
  return inspectFile(deps, url, context, signal, true, named);
}

/** Marks a file the server refuses to a plain request (`ProgressiveInfo.needsContext`), now or at an earlier check of its host. */
async function inspectFile(deps: FileInspectorDeps, url: string, context: RequestContext, signal: AbortSignal | undefined, script: boolean, named?: NamedLink): Promise<InspectionOutcome> {
  let needsContext = false;
  const outcome = await plainFirst(deps, url, context, async (acquire) => {
    // Another page's rule can also send a check straight to the context: that says nothing about the server.
    if (acquire && deps.refusesPlain?.(url) === true) needsContext = true;
    const attempt = await inspectOnce(deps, acquire, url, context, signal, script, named);
    if (!acquire && attempt.refused) needsContext = true;
    return attempt;
  });
  if (outcome.kind === 'progressive' && needsContext && !isEmptyRequestContext(context)) outcome.info.needsContext = true;
  return outcome;
}

/**
 * Size and hash of the first bytes: the same file under another link has the same (ProgressiveInfo.print).
 * With their number when the server sent fewer than asked for: only prints of as many can differ (`samePrint`).
 */
async function filePrint(prefix: Uint8Array, size: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(prefix.subarray(0, FILE_SNIFF_BYTES))));
  const short = prefix.byteLength < Math.min(FILE_SNIFF_BYTES, size) ? `-${prefix.byteLength}` : '';
  return `${String(size)}-${[...digest.subarray(0, 12)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}${short}`;
}

/** The header of a file, read on from its first bytes until its tracks are known. */
async function readWholeHead(prefix: Uint8Array, container: ProgressiveContainer, size: number | undefined, read: (at: number) => Promise<Uint8Array | undefined>): Promise<FileHead> {
  const parts: FilePart[] = [{ at: 0, bytes: prefix }];
  let head = readFileHead(parts, container, size);
  for (let count = 0; count < MAX_HEADER_PARTS; count++) {
    const at = head.missing;
    if (at === undefined || (head.tracks.video !== undefined && head.tracks.audio !== undefined)) break;
    const bytes = await read(at);
    if (!bytes || bytes.byteLength === 0) break;
    parts.push({ at, bytes });
    head = readFileHead(parts, container, size);
    if (head.missing === at) break;
  }
  return head;
}

async function inspectOnce(
  deps: FileInspectorDeps,
  acquire: AcquireRequestContext | undefined,
  url: string,
  context: RequestContext,
  signal: AbortSignal | undefined,
  script: boolean,
  named: NamedLink | undefined,
): Promise<ContextAttempt<InspectionOutcome>> {
  const refused = (value: InspectionOutcome): ContextAttempt<InspectionOutcome> => ({ value, refused: true, ok: false });
  const answered = (value: InspectionOutcome): ContextAttempt<InspectionOutcome> => ({ value, refused: false, ok: value.kind === 'progressive' });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deps.timeoutMs ?? 15_000);
  const forwardAbort = (): void => {
    controller.abort();
  };
  signal?.addEventListener('abort', forwardAbort, { once: true });

  let release: () => Promise<void> = () => Promise.resolve();
  try {
    if (acquire) release = await acquire(url, context, controller.signal);
    const request = (first: number, length: number): Promise<Response> =>
      deps.fetch(url, {
        ...linkRequest(named),
        cache: 'no-store',
        headers: { Range: `bytes=${first}-${first + length - 1}` },
        signal: controller.signal,
      });
    const response = await request(0, FILE_SNIFF_BYTES);
    if (named && isRedirect(response)) {
      await response.body?.cancel().catch(() => undefined);
      return answered({ kind: 'failed', reason: 'The link leads to another address' });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const failed: InspectionOutcome = { kind: 'failed', reason: describeFetchFailure({ kind: 'http-error', status: response.status }) };
      return refusedStatus(response.status) ? refused(failed) : answered(failed);
    }
    const ranged = response.status === 206;
    const { prefix, ended } = await readPrefix(response, script && !ranged ? UNRANGED_HEADER_BYTES : FILE_SNIFF_BYTES);
    const declared = ranged ? contentRangeTotal(response.headers.get('content-range')) : declaredLength(response);
    // A 200 read to its end is the whole file, whatever its headers say.
    const bytes = !ranged && ended ? prefix.byteLength : declared;
    const complete = ended && (!ranged || (bytes !== undefined && bytes <= prefix.byteLength));
    const contentType = response.headers.get('content-type');
    const sniff = sniffMediaFile(prefix, complete, contentType);
    switch (sniff.kind) {
      // A web page or an unknown body (a placeholder picture, an error text) can be a server's answer to a request
      // without the page's Referer; audio or video of another kind (MP3, Matroska) is an answer.
      case 'document':
        return refused({ kind: 'failed', reason: sniff.reason });
      case 'unknown': {
        const outcome: InspectionOutcome = { kind: 'not-manifest', reason: sniff.reason };
        return /^(audio|video)\//i.test(contentType ?? '') ? answered(outcome) : refused(outcome);
      }
      case 'segment':
        return answered({ kind: 'not-manifest', reason: sniff.reason, segment: true });
      case 'file':
        break;
    }
    const finalUrl = response.url || url;
    const info: ProgressiveInfo = { container: sniff.container, acceptsRanges: ranged };
    const mimeType = mimeEssence(contentType ?? undefined);
    if (mimeType !== '' && mimeType.length <= 255) info.mimeType = mimeType;
    if (bytes !== undefined && bytes > 0) info.bytes = bytes;
    const fileName =
      contentDispositionFileName(response.headers.get('content-disposition')) ?? cleanFileName(fileNameOf(finalUrl) || fileNameOf(url));
    if (fileName !== undefined) info.fileName = fileName;
    const readPart = async (at: number): Promise<Uint8Array | undefined> => {
      if (!ranged) return undefined;
      const part = await request(at, HEADER_PART_BYTES);
      if (part.status === 206) return (await readPrefix(part, HEADER_PART_BYTES)).prefix;
      await part.body?.cancel().catch(() => undefined);
      return undefined;
    };
    if (!script) {
      let head = readMediaHead(prefix, sniff.container);
      // A small file whose index comes last (1.6.0): read there, for only its length tells a real video from an animation of the page.
      if (head.durationSec === undefined && ranged && bytes !== undefined && bytes < SMALL_FILE_BYTES) {
        const { durationSec, width, height } = await readWholeHead(prefix, sniff.container, bytes, (at) =>
          // The file is known already: a server that gives no second part only leaves its length unknown.
          readPart(at).catch(() => undefined),
        );
        head = { ...(durationSec !== undefined ? { durationSec } : {}), ...(width !== undefined && height !== undefined ? { width, height } : {}) };
      }
      Object.assign(info, head);
      // Not from less than a server should have sent (1.6.2): two files may begin alike.
      if (info.bytes !== undefined && prefix.byteLength >= Math.min(FILE_SNIFF_BYTES, info.bytes)) {
        // Everything is read: a header rule is not held for the hash.
        await release().catch(() => undefined);
        release = () => Promise.resolve();
        info.print = await filePrint(prefix, info.bytes);
      }
      return answered({ kind: 'progressive', info, finalUrl });
    }
    const head = await readWholeHead(prefix, sniff.container, bytes, readPart);
    const { tracks, encrypted, missing, ...media } = head;
    if (encrypted) return answered({ kind: 'not-manifest', reason: 'The file is encrypted' });
    const both = tracks.video !== undefined && tracks.audio !== undefined;
    if (!both && (missing !== undefined || (tracks.video ?? tracks.audio) === undefined)) {
      return answered({ kind: 'not-manifest', reason: 'The file does not say which tracks it has' });
    }
    Object.assign(info, media, { tracks });
    if (info.bytes !== undefined) info.print = await filePrint(prefix, info.bytes);
    return answered({ kind: 'progressive', info, finalUrl });
  } catch (error) {
    if (timedOut) return answered({ kind: 'failed', reason: describeFetchFailure({ kind: 'timeout' }) });
    // A connection closed without an answer can be a hotlink rule (nginx 444): asked again with the page's context.
    const failed: InspectionOutcome = { kind: 'failed', reason: describeFetchFailure({ kind: 'network-error', message: redactText(errorMessage(error)) }) };
    return signal?.aborted === true ? answered(failed) : refused(failed);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
    await release().catch(() => undefined);
  }
}
