import type { DetectedStream } from '@/core/models/detected-stream';
import { parseHttpUrl, urlShape } from '@/shared/utils/url';
import type { DetectionCandidate } from './detection-manager';
import { MAX_MEDIA_SHAPES } from './detection-store';

/**
 * MP4/WebM files a player loads by script (1.6.0): what the detection manager remembers about them
 * per page, and which of them are parts of a listed stream.
 *
 * Every request of a segmented stream may look like such a file, so checking is kept cheap: each
 * link is checked once, links of one shape one after the other (the first segment found rules out
 * the rest), and a page whose files keep turning out to be something else is left alone.
 */

/** Checks in a row that found no file with tracks, after which the page's files are not checked any more. */
export const MAX_SCRIPT_MISSES = 12;
/** Times a file that could not be fetched is checked; the page must ask for it again in between. */
const MAX_FAILED_CHECKS = 2;

export class ScriptFileChecks {
  /** URL shapes of files that are segments of a stream. */
  readonly #segmentShapes = new Set<string>();
  /** Files that are not listed, by dedupe key: how often they could not be fetched, or never to be checked again. */
  readonly #refused = new Map<string, { failures: number; at: number; failedMoment?: number }>();
  /** Checks waiting or running, by dedupe key: the newest request for the file, and when it was first asked for. */
  readonly #running = new Map<string, { newest: DetectionCandidate; moment: number }>();
  /** The last check of each URL shape. */
  readonly #turns = new Map<string, Promise<void>>();
  #misses = 0;

  /** Whether the file needs no check: found to be something else, or not worth asking again yet. */
  skips(url: string, key: string, now: number, retryAfterMs: number): boolean {
    if (this.#misses >= MAX_SCRIPT_MISSES || this.#segmentShapes.has(urlShape(url))) return true;
    const refused = this.#refused.get(key);
    return refused !== undefined && (refused.failures >= MAX_FAILED_CHECKS || now - refused.at < retryAfterMs);
  }

  addSegmentShape(url: string): void {
    this.#segmentShapes.add(urlShape(url));
  }

  /** The check found no file to keep. `failed`: it could not be fetched, which may pass. */
  refuse(key: string, now: number, failed: boolean): void {
    this.#misses += 1;
    const before = this.#refused.get(key);
    const failedMoment = failed ? (before?.failedMoment ?? this.#running.get(key)?.moment) : undefined;
    this.#refused.set(key, {
      failures: failed ? (before?.failures ?? 0) + 1 : MAX_FAILED_CHECKS,
      at: now,
      ...(failedMoment !== undefined ? { failedMoment } : {}),
    });
    this.#running.delete(key);
  }

  /**
   * When the page asked for files whose tracks are not known: being checked, or not fetched. One of
   * them may be the sound or the picture of a file asked for at the same moment.
   */
  unknownMoments(): number[] {
    return [...[...this.#running.values()].map(({ moment }) => moment), ...[...this.#refused.values()].flatMap(({ failedMoment }) => failedMoment ?? [])];
  }

  /** Whether files are being checked, or wait for it: one of them may be the sound of a picture file. */
  get busy(): boolean {
    return this.#running.size > 0;
  }

  /** The check found the file's tracks; returns when the page first asked for it, also when that check failed. */
  found(key: string): number | undefined {
    this.#misses = 0;
    const moment = this.#refused.get(key)?.failedMoment ?? this.#running.get(key)?.moment;
    this.#refused.delete(key);
    this.#running.delete(key);
    return moment;
  }

  /** Resolves once the checks running or waiting now are over. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#turns.values()]);
  }

  /** Notes a newer request for a file being checked; false when it is not being checked. */
  noteRunning(key: string, candidate: DetectionCandidate): boolean {
    const running = this.#running.get(key);
    if (!running) return false;
    running.newest = candidate;
    return true;
  }

  /** Runs `check` when the earlier ones of the same URL shape are done; `newest` gives the latest request for the file. */
  run(key: string, candidate: DetectionCandidate, check: (newest: () => DetectionCandidate) => Promise<void>): Promise<void> {
    const shape = urlShape(candidate.url);
    const before = this.#turns.get(shape);
    const running = { newest: candidate, moment: candidate.requestedAt ?? candidate.timestamp };
    this.#running.set(key, running);
    const turn = (async () => {
      await before?.catch(() => undefined);
      await check(() => running.newest);
    })();
    this.#turns.set(shape, turn);
    const done = (): void => {
      if (this.#running.get(key) === running) this.#running.delete(key);
      if (this.#turns.get(shape) === turn) this.#turns.delete(shape);
    };
    return turn.finally(done);
  }
}

/** Other links remembered with a file, the newest. */
const MAX_OTHER_KEYS = 20;

export function withOtherKey(keys: readonly string[] | undefined, key: string): string[] {
  return [...(keys ?? []), key].slice(-MAX_OTHER_KEYS);
}

/** The shapes to keep with a stream (`DetectedStream.mediaShapes`), from some of its media URLs. */
export function mediaShapesOf(urls: readonly string[]): string[] {
  return [...new Set(urls.map(urlShape))].slice(0, MAX_MEDIA_SHAPES);
}

/** Host and folder of a URL, without the file name. */
function folderOf(input: string): string | undefined {
  const url = parseHttpUrl(input);
  return url ? `${url.host}${url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1)}` : undefined;
}

/** What recognises the media files of an HLS or DASH stream, also after it left the list. */
export type StreamParts = Pick<DetectedStream, 'protocol' | 'manifest' | 'mediaShapes' | 'childKeys'>;

/** Streams that left the list whose files are still recognised, the newest. */
const MAX_GONE_STREAMS = 20;

/**
 * Remembers streams that leave the list (removed, cleared, or of the page before on a single-page
 * site): their player may go on loading their files, which must not come back as videos.
 */
export function withGoneStreams(gone: readonly StreamParts[], leaving: Iterable<DetectedStream>): StreamParts[] {
  const parts = [...leaving]
    .filter((stream) => stream.protocol !== 'progressive' && (stream.mediaShapes !== undefined || stream.childKeys !== undefined))
    .map(({ protocol, manifest, mediaShapes, childKeys }): StreamParts => ({
      protocol,
      ...(manifest ? { manifest } : {}),
      ...(mediaShapes ? { mediaShapes } : {}),
      ...(childKeys ? { childKeys } : {}),
    }));
  return [...gone, ...parts].slice(-MAX_GONE_STREAMS);
}

/** Whether two shapes are paths of one host that differ in one segment only (`/a/low/main.mp4`, `/a/high/main.mp4`). */
function siblings(a: string, b: string): boolean {
  const [x, y] = [a.split('/'), b.split('/')];
  return x.length === y.length && x[0] === y[0] && x.filter((part, index) => part !== y[index]).length <= 1;
}

/**
 * Whether a file loaded by script is a part of an HLS or DASH stream: it has the shape of one of the
 * stream's own media files. Of an HLS master only the first variant is read, and the player may play
 * another: a file whose path differs in one segment from the first variant's, or that lies next to
 * one of the master's playlists, is a part too.
 */
export function isPartOf(stream: StreamParts, fileUrl: string): boolean {
  if (stream.protocol === 'progressive') return false;
  const shape = urlShape(fileUrl);
  if (stream.mediaShapes?.includes(shape) === true) return true;
  if (stream.manifest?.role !== 'master') return false;
  if (stream.mediaShapes?.some((known) => siblings(known, shape)) === true) return true;
  const folder = folderOf(fileUrl);
  return folder !== undefined && (stream.childKeys ?? []).some((key) => folderOf(key) === folder);
}

/** Known only from a player's own requests by script: neither a media element nor the page's HTML names it. */
export function onlyLoadedByScript(stream: DetectedStream): boolean {
  return stream.evidence.length > 0 && stream.evidence.every((evidence) => evidence === 'script');
}
