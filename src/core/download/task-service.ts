import { TextError } from '@/shared/i18n/text-error';
import { errorText, note, type Text } from '@/shared/i18n/text';
import { BLOCKED_SITE_MESSAGE, involvesBlockedSite } from '@/core/detection/blocked-sites';
import { fileOfVariant, hasSound, soundFileOf } from '@/core/detection/video-files';
import { isEmptyRequestContext, isPageSubtitleId, PROGRESSIVE_VARIANT_ID, type DetectedStream, type TrackFile, type VariantSummary } from '@/core/models/detected-stream';
import {
  ACTIVE_TASK_STATUSES,
  type DownloadRequest,
  type DownloadTask,
  type RecordingTaskInfo,
  type SourceFile,
  type TaskSubtitle,
} from '@/core/models/download-task';
import type { StreamingManifest } from '@/core/models/streaming-manifest';
import type { VideoVariant } from '@/core/models/video-variant';
import { describeDrm } from '@/core/protocols/drm';
import type { ProtocolRegistry } from '@/core/protocols/protocol-adapter';
import { recordingStreamId } from '@/core/recording/recording-values';
import type { Settings } from '@/shared/settings/settings';
import { isRecord } from '@/shared/utils/guards';
import { dedupeKey, fileNameOf, parseHttpUrl } from '@/shared/utils/url';
import { defaultBaseName, sanitizeBaseName, uniqueBaseName, withoutVideoEnding } from './file-name';
import { variantLabel } from './labels';
import type { TaskStore } from './task-store';
import { matchVariant } from './variant-choice';

export interface StartDownloadsResult {
  created: { taskId: string; streamId: string; baseName: string }[];
  failed: { streamId: string; message: Text }[];
}

interface RowRequest {
  request: DownloadRequest;
  row: string;
}

export interface TaskServiceDeps {
  store: TaskStore;
  getStream(tabId: number, streamId: string): Promise<DetectedStream | undefined>;
  /** Waits while a video's sound is being checked (DetectionManager.soundChecked, 1.6.2): the id of its row then. */
  soundChecked?(tabId: number, streamId: string): Promise<string | undefined>;
  protocols: ProtocolRegistry;
  getSettings(): Promise<Settings>;
  now?: () => number;
  newId?: () => string;
}

export const MAX_REQUESTS_PER_CALL = 50;

/** The one "quality" of a recording from the player (the selection model expects a variant). */
export const RECORDING_VARIANT_ID = 'recording';

/** What a recording from the player starts with (1.3.0); built by the service worker. */
export interface RecordingRequest {
  tabId: number;
  frameId: number;
  /** Index of the `<video>` among its frame's `<video>` elements. */
  videoIndex: number;
  pageUrl: string;
  title: string;
  /** Base file name without extension; empty or absent → from the title. */
  fileName?: string;
  startSec?: number;
  endSec?: number;
  live?: boolean;
  rate?: number;
}

/** Validates a `downloads/start` payload from the popup; anything malformed is dropped. */
export function parseDownloadRequests(raw: unknown): DownloadRequest[] {
  if (!isRecord(raw) || !Array.isArray(raw['requests'])) return [];
  const requests: DownloadRequest[] = [];
  for (const item of raw['requests'].slice(0, MAX_REQUESTS_PER_CALL)) {
    if (!isRecord(item)) continue;
    const { tabId, streamId, variantId, audioTrackIds, subtitleTrackIds, fileName, withoutSound } = item;
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) continue;
    if (typeof streamId !== 'string' || streamId.length === 0 || streamId.length > 64) continue;
    if (typeof variantId !== 'string' || variantId.length === 0 || variantId.length > 64) continue;
    if (!Array.isArray(audioTrackIds) || audioTrackIds.length > 20) continue;
    if (!audioTrackIds.every((id): id is string => typeof id === 'string' && id.length <= 64)) continue;
    if (typeof fileName !== 'string' || fileName.length > 500) continue;
    if (subtitleTrackIds !== undefined && !isIdList(subtitleTrackIds)) continue;
    const request: DownloadRequest = { tabId, streamId, variantId, audioTrackIds, fileName };
    if (subtitleTrackIds !== undefined && subtitleTrackIds.length > 0) request.subtitleTrackIds = [...new Set(subtitleTrackIds)];
    if (withoutSound === true) request.withoutSound = true;
    requests.push(request);
  }
  return requests;
}

class RequestError extends TextError {
  constructor(text: Text) {
    super(text);
    this.name = 'RequestError';
  }
}

function isIdList(raw: unknown): raw is string[] {
  return Array.isArray(raw) && raw.length <= 20 && raw.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64);
}

/** The requested subtitle tracks, in request order; each must be offered for the chosen quality. */
function chosenSubtitles(ids: readonly string[] | undefined, offered: readonly TaskSubtitle[], variantIds: readonly string[]): TaskSubtitle[] {
  return (ids ?? []).map((id) => {
    const track = offered.find((candidate) => candidate.id === id);
    if (!track || !variantIds.includes(id)) throw new RequestError(note('errSubtitlesGone'));
    return track;
  });
}


/** The name the user typed, without a video's ending (1.6.2); else the default one. */
function wantedName(typed: string | undefined, byDefault: () => string): string {
  const name = withoutVideoEnding(typed ?? '');
  return name === '' ? byDefault() : sanitizeBaseName(name);
}

/**
 * Turns the popup's download requests into queued tasks.
 *
 * Every request is checked against the stream's current manifest (parsed by
 * its protocol adapter, normally from cache): the quality and audio tracks
 * must still exist, and DRM-protected or live streams are refused with a
 * reason. Each request succeeds or fails on its own. Execution of queued
 * tasks is the download manager's job (Phase 6).
 */
export class TaskService {
  readonly #deps: TaskServiceDeps;
  readonly #now: () => number;
  readonly #newId: () => string;
  /** The last start: the next one sees the tasks it added. */
  #starting: Promise<unknown> = Promise.resolve();

  constructor(deps: TaskServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#newId = deps.newId ?? (() => crypto.randomUUID());
  }

  /** `onQueued`: called whenever tasks were added, before the last of the requests is answered. */
  async start(requests: readonly DownloadRequest[], onQueued?: () => void): Promise<StartDownloadsResult> {
    if (requests.length === 0) return { created: [], failed: [] };
    const waits = await Promise.all(requests.map((request) => this.#waitsForSound(request)));
    const add = async (rows: readonly RowRequest[]): Promise<StartDownloadsResult> => {
      // One after the other: a second press during a wait (the popup opened anew) sees the tasks of the first.
      const adding = this.#starting.then(() => this.#add(rows));
      this.#starting = adding.catch(() => undefined);
      const result = await adding;
      if (result.created.length > 0) onQueued?.();
      return result;
    };
    const ready = requests.filter((_, index) => !waits[index]).map((request) => ({ request, row: request.streamId }));
    // Each video waits for its own sound only.
    const results = await Promise.all([
      ...(ready.length > 0 ? [add(ready)] : []),
      ...requests.filter((_, index) => waits[index]).map(async (request) => {
        const row = await this.#deps.soundChecked?.(request.tabId, request.streamId).catch(() => undefined);
        return add([{ request, row: row ?? request.streamId }]);
      }),
    ]);
    return { created: results.flatMap(({ created }) => created), failed: results.flatMap(({ failed }) => failed) };
  }

  /** Whether the quality is a picture file whose sound is being checked (1.6.2): it is listed before that is known. */
  async #waitsForSound({ tabId, streamId, variantId }: DownloadRequest): Promise<boolean> {
    const stream = await this.#deps.getStream(tabId, streamId).catch(() => undefined);
    return stream?.soundPending === true && stream.files !== undefined && isPictureAlone(stream.files, fileOfVariant(stream.files, variantId));
  }

  /** `row`: the video's entry now, which may have become another one than the request names. */
  async #add(requests: readonly RowRequest[]): Promise<StartDownloadsResult> {
    const result: StartDownloadsResult = { created: [], failed: [] };
    const settings = await this.#deps.getSettings();
    const existing = await this.#deps.store.list();
    // Active tasks plus those created in this batch: names stay unique, duplicates are refused.
    const active = existing.filter((task) => ACTIVE_TASK_STATUSES.includes(task.status));
    const taken = new Set(active.map((task) => task.output.baseName));

    const entries: Parameters<TaskStore['add']>[0][number][] = [];
    for (const { request, row } of requests) {
      try {
        const { task, context } = await this.#prepare({ ...request, streamId: row }, settings, taken, active);
        taken.add(task.output.baseName);
        active.push(task);
        entries.push({ task, context });
        result.created.push({ taskId: task.id, streamId: request.streamId, baseName: task.output.baseName });
      } catch (error) {
        result.failed.push({ streamId: request.streamId, message: errorText(error) });
      }
    }
    if (entries.length > 0) await this.#deps.store.add(entries);
    return result;
  }

  /**
   * A recording from the player (1.3.0): a queued task of protocol `player` for the chosen `<video>`
   * of a tab. The page side is armed and reloaded by the caller. One recording per tab at a time.
   * @throws Error with a message for the user.
   */
  async record(request: RecordingRequest): Promise<{ taskId: string; baseName: string }> {
    const page = parseHttpUrl(request.pageUrl);
    if (!page) throw new TextError(note('errRecordWebPagesOnly'));
    if (involvesBlockedSite(request.pageUrl, request.pageUrl)) throw new TextError(BLOCKED_SITE_MESSAGE);
    const settings = await this.#deps.getSettings();
    const active = (await this.#deps.store.list()).filter((task) => ACTIVE_TASK_STATUSES.includes(task.status));
    // Checked again where the task is added (1.4.0): a second request at the same time may be in between.
    const checkTab = (tasks: readonly DownloadTask[]): void => {
      if (tasks.some((task) => task.recording && task.source.tabId === request.tabId && (task.status === 'queued' || task.status === 'downloading'))) {
        throw new TextError(note('errRecordingTabBusyShort'));
      }
    };
    checkTab(active);
    const title = request.title.trim() || page.hostname;
    const wanted = wantedName(request.fileName, () => defaultBaseName(title));
    const recording: RecordingTaskInfo = { frameId: request.frameId, videoIndex: request.videoIndex };
    if (request.startSec !== undefined && request.startSec > 0) recording.startSec = request.startSec;
    if (request.endSec !== undefined && request.endSec > (recording.startSec ?? 0)) recording.endSec = request.endSec;
    if (request.live) recording.live = true;
    else if (request.rate !== undefined && request.rate > 1) recording.rate = request.rate;
    const now = this.#now();
    const id = this.#newId();
    const task: DownloadTask = {
      id,
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      source: {
        protocol: 'player',
        manifestUrl: request.pageUrl,
        title,
        pageUrl: request.pageUrl,
        tabId: request.tabId,
        // Its own picture (1.3.1): the recording's frames are stored under this id.
        streamId: recordingStreamId(id),
      },
      selection: { variantId: RECORDING_VARIANT_ID, variantLabel: request.live ? 'Live recording' : 'Recording', audioTrackIds: [], audioTrackNames: [] },
      output: { baseName: uniqueBaseName(wanted, new Set(active.map((other) => other.output.baseName))), format: settings.outputFormat },
      recording,
    };
    await this.#deps.store.add([{ task, context: {} }], checkTab);
    return { taskId: task.id, baseName: task.output.baseName };
  }

  /** Removes tasks that are not running; running ones must be cancelled first. Returns the removed IDs. */
  async remove(taskIds: readonly string[]): Promise<string[]> {
    const tasks = await this.#deps.store.list();
    const removable = tasks
      .filter((task) => taskIds.includes(task.id) && task.status !== 'downloading' && task.status !== 'processing')
      .map((task) => task.id);
    if (removable.length > 0) await this.#deps.store.remove(removable);
    return removable;
  }

  async #prepare(
    request: DownloadRequest,
    settings: Settings,
    taken: ReadonlySet<string>,
    active: readonly DownloadTask[],
  ) {
    const stream = await this.#deps.getStream(request.tabId, request.streamId);
    if (!stream) throw new RequestError(note('errVideoNotListed'));
    if (involvesBlockedSite(stream.url, stream.pageUrl, stream.requestContext.referer, stream.requestContext.origin)) {
      throw new RequestError(BLOCKED_SITE_MESSAGE);
    }
    switch (stream.status) {
      case 'pending':
        throw new RequestError(note('errStillInspecting'));
      case 'drm':
        throw new RequestError(stream.statusMessage ?? note('errDrmUnsupported'));
      case 'error':
        throw new RequestError(stream.statusMessage ?? note('errStreamUnavailable'));
      case 'ready':
        break;
    }
    if (stream.manifest?.live) throw new RequestError(note('errLiveNotYet'));
    if (stream.protocol === 'progressive') {
      const picture = stream.files ? fileOfVariant(stream.files, request.variantId) : undefined;
      if (stream.files && !picture) throw new RequestError(note('errQualityGoneChooseAgain'));
      const sound = stream.files && picture && !hasSound(picture) ? soundFileOf(stream.files) : undefined;
      if (stream.files && isPictureAlone(stream.files, picture)) {
        // No answer in time (1.6.2); or none found, and the row has not said so yet.
        if (stream.soundPending) throw new RequestError(note('errStillInspecting'));
        if (request.withoutSound !== true) throw new RequestError(note('errNoSoundFound'));
      }
      if (picture && sound) return this.#prepareFiles(request, stream, picture, sound, settings, taken, active);
      return this.#prepareFile(request, stream, picture, settings, taken, active);
    }

    const adapter = this.#deps.protocols.forProtocol(stream.protocol);
    if (!adapter) throw new RequestError(note('errProtocolUnsupported', stream.protocol.toUpperCase()));
    const manifest = await adapter.parseManifest(stream.url, { context: stream.requestContext });
    if (manifest.drmSystems.length > 0) throw new RequestError(describeDrm(manifest.drmSystems));
    if (manifest.isLive) throw new RequestError(note('errLiveNotYet'));
    if (manifest.encryption === 'sample-aes') throw new RequestError(note('errSampleAes'));

    const variant = this.#findVariant(manifest, stream, request.variantId);
    const audioTracks = request.audioTrackIds.map((id) => {
      const track = manifest.audioTracks.find((candidate) => candidate.id === id);
      if (!track || !variant.audioTrackIds.includes(id)) {
        throw new RequestError(note('errAudioGone'));
      }
      return track;
    });
    // The page's own WebVTT files (0.7.2) come from detection: the manifest does not name them.
    const pageSubtitles = (stream.media?.subtitleTracks ?? []).filter((track) => isPageSubtitleId(track.id) && track.url !== undefined);
    const subtitles = chosenSubtitles(
      request.subtitleTrackIds,
      [...(manifest.subtitleTracks ?? []), ...pageSubtitles].map((track) => taskSubtitle(track)),
      [...(variant.subtitleTrackIds ?? []), ...pageSubtitles.map((track) => track.id)],
    );

    const label = variantLabel(variant);
    const title = stream.title ?? (fileNameOf(stream.url) || 'video');
    const wanted = wantedName(request.fileName, () => defaultBaseName(title, label));
    const now = this.#now();
    const task: DownloadTask = {
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      source: {
        protocol: stream.protocol,
        manifestUrl: stream.url,
        title,
        tabId: stream.tabId,
        streamId: stream.id,
      },
      selection: {
        variantId: variant.id,
        variantLabel: label,
        audioTrackIds: audioTracks.map((track) => track.id),
        audioTrackNames: audioTracks.map((track) => track.name),
      },
      output: { baseName: uniqueBaseName(wanted, taken), format: settings.outputFormat },
    };
    if (stream.pageUrl !== undefined) task.source.pageUrl = stream.pageUrl;
    if (variant.width !== undefined) task.selection.width = variant.width;
    if (variant.height !== undefined) task.selection.height = variant.height;
    if (variant.bandwidth !== undefined) task.selection.bandwidth = variant.bandwidth;
    if (manifest.durationSec !== undefined) task.selection.durationSec = manifest.durationSec;
    if (subtitles.length > 0) {
      task.selection.subtitles = subtitles;
      task.output.subtitleFormat = settings.subtitleFormat;
      task.output.subtitleMode = settings.subtitleMode;
    }
    if (active.some((other) => isSameDownload(other, task))) {
      throw new RequestError(note('errAlreadyQueued'));
    }
    return { task, context: stream.requestContext };
  }

  /**
   * A progressive file (MP4/WebM, 0.3.0): there is no manifest to read again,
   * the detection describes the file. One "quality" (the file itself), no
   * audio tracks; it is saved in its own container, whatever the output format.
   * `chosen`: the file of a video with several (1.6.0), with sound or without any to add.
   */
  #prepareFile(
    request: DownloadRequest,
    stream: DetectedStream,
    chosen: TrackFile | undefined,
    settings: Settings,
    taken: ReadonlySet<string>,
    active: readonly DownloadTask[],
  ): { task: DownloadTask; context: DetectedStream['requestContext'] } {
    const file = chosen?.info ?? stream.progressive;
    const url = chosen?.url ?? stream.url;
    if (!file) throw new RequestError(note('errVideoUnavailable'));
    const variant = stream.media?.variants.find((candidate) => candidate.id === request.variantId);
    if ((!chosen && request.variantId !== PROGRESSIVE_VARIANT_ID) || request.audioTrackIds.length > 0) {
      throw new RequestError(note('errQualityGoneChooseAgain'));
    }
    const subtitles = chosenSubtitles(
      request.subtitleTrackIds,
      (stream.media?.subtitleTracks ?? []).filter((track) => track.url !== undefined).map((track) => taskSubtitle(track)),
      variant?.subtitleTrackIds ?? [],
    );
    const label = variantLabel(variant ?? { audioOnly: false });
    const title = stream.title ?? (fileNameOf(url) || 'video');
    const wanted = wantedName(request.fileName, () => defaultBaseName(title, severalQualities(stream) ? label : undefined));
    const now = this.#now();
    const context = chosen?.requestContext ?? stream.requestContext;
    // Known to refuse Chrome's own download (1.6.0): not tried, it would save (or ask where to save) a web page first.
    // Nor a link only the page's data names (1.6.1): Chrome's download would send cookies and follow redirects.
    const named = chosen?.named;
    const fetch = named !== undefined || (file.needsContext === true && !isEmptyRequestContext(context)) ? 'extension' : 'browser';
    const task: DownloadTask = {
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      source: { protocol: 'progressive', manifestUrl: url, title, tabId: stream.tabId, streamId: stream.id },
      selection: { variantId: request.variantId, variantLabel: label, ...pictureOf(variant), audioTrackIds: [], audioTrackNames: [] },
      output: { baseName: uniqueBaseName(wanted, taken), format: settings.outputFormat },
      progressive: { container: file.container, fetch, ...(file.bytes !== undefined ? { bytes: file.bytes } : {}), ...(file.print !== undefined ? { print: file.print } : {}), ...(named ? { named } : {}) },
    };
    if (stream.pageUrl !== undefined) task.source.pageUrl = stream.pageUrl;
    const durationSec = file.durationSec ?? stream.durationHint;
    if (durationSec !== undefined) task.selection.durationSec = durationSec;
    if (subtitles.length > 0) {
      task.selection.subtitles = subtitles;
      task.output.subtitleFormat = settings.subtitleFormat;
    }
    if (active.some((other) => isSameDownload(other, task))) {
      throw new RequestError(note('errAlreadyQueued'));
    }
    return { task, context };
  }

  /** A video whose picture and sound a player loaded as two files (1.6.0): downloaded as two tracks and merged like a stream. */
  #prepareFiles(
    request: DownloadRequest,
    stream: DetectedStream,
    picture: TrackFile,
    sound: TrackFile,
    settings: Settings,
    taken: ReadonlySet<string>,
    active: readonly DownloadTask[],
  ): { task: DownloadTask; context: DetectedStream['requestContext'] } {
    if (request.audioTrackIds.length > 0) throw new RequestError(note('errAudioGone'));
    const variant = stream.media?.variants.find((candidate) => candidate.id === request.variantId);
    const subtitles = chosenSubtitles(
      request.subtitleTrackIds,
      (stream.media?.subtitleTracks ?? []).filter((track) => track.url !== undefined).map((track) => taskSubtitle(track)),
      variant?.subtitleTrackIds ?? [],
    );
    const label = variantLabel(variant ?? { audioOnly: false });
    const title = stream.title ?? (fileNameOf(picture.url) || 'video');
    const wanted = wantedName(request.fileName, () => defaultBaseName(title, severalQualities(stream) ? label : undefined));
    const now = this.#now();
    const file = ({ key, url, info, named }: TrackFile): SourceFile => ({ key, url, container: info.container, ...(info.print !== undefined ? { print: info.print } : {}), ...(named ? { named } : {}) });
    const task: DownloadTask = {
      id: this.#newId(),
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      source: { protocol: 'files', manifestUrl: picture.url, title, tabId: stream.tabId, streamId: stream.id },
      selection: { variantId: request.variantId, variantLabel: label, ...pictureOf(variant), audioTrackIds: [], audioTrackNames: [] },
      output: { baseName: uniqueBaseName(wanted, taken), format: settings.outputFormat },
      files: { video: file(picture), audio: file(sound) },
    };
    if (stream.pageUrl !== undefined) task.source.pageUrl = stream.pageUrl;
    const durationSec = stream.media?.durationSec;
    if (durationSec !== undefined) {
      task.selection.durationSec = durationSec;
      if (task.files) task.files.durationSec = durationSec;
    }
    if (subtitles.length > 0) {
      task.selection.subtitles = subtitles;
      task.output.subtitleFormat = settings.subtitleFormat;
      task.output.subtitleMode = settings.subtitleMode;
    }
    if (active.some((other) => isSameDownload(other, task))) throw new RequestError(note('errAlreadyQueued'));
    return { task, context: picture.requestContext };
  }

  /** The variant the popup listed under `variantId`, matched in the current manifest. */
  #findVariant(manifest: StreamingManifest, stream: DetectedStream, variantId: string): VideoVariant {
    const listed = stream.media?.variants.find((variant) => variant.id === variantId);
    const variant = matchVariant(manifest.variants, { id: variantId, height: listed?.height, bandwidth: listed?.bandwidth });
    if (!variant) throw new RequestError(note('errQualityGoneChooseAgain'));
    return variant;
  }
}

/** Whether a quality is a picture file for which the video has no sound file. */
const isPictureAlone = (files: readonly TrackFile[], picture: TrackFile | undefined): boolean =>
  picture !== undefined && !hasSound(picture) && soundFileOf(files) === undefined;

/** Several files to choose from (1.6.0): the file name then says which one. */
const severalQualities = (stream: DetectedStream): boolean => (stream.media?.variants.length ?? 0) > 1;

/** The picture size and bitrate a listed quality names, for the task's selection. */
function pictureOf(variant: VariantSummary | undefined): Pick<DownloadTask['selection'], 'width' | 'height' | 'bandwidth'> {
  const { width, height, bandwidth } = variant ?? {};
  return { ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...(bandwidth !== undefined ? { bandwidth } : {}) };
}

function taskSubtitle(track: { id: string; name: string; language?: string; forced?: boolean; url?: string; offsetSec?: number }): TaskSubtitle {
  const subtitle: TaskSubtitle = { id: track.id, name: track.name };
  if (track.language !== undefined) subtitle.language = track.language;
  if (track.forced === true) subtitle.forced = true;
  if (track.url !== undefined) subtitle.url = track.url;
  if (track.url !== undefined && track.offsetSec !== undefined) subtitle.offsetSec = track.offsetSec;
  return subtitle;
}

/** Same video (manifest without tokens), same quality, same audio tracks; subtitles do not change the video file. */
function isSameDownload(a: DownloadTask, b: DownloadTask): boolean {
  const tracks = (task: DownloadTask) => [...task.selection.audioTrackIds].sort().join(',');
  // One file may be listed under another of its links by now, or as one quality of several (1.6.2).
  const print = a.progressive?.print;
  if (print !== undefined && print === b.progressive?.print) return true;
  return (
    dedupeKey(a.source.manifestUrl) === dedupeKey(b.source.manifestUrl) &&
    a.selection.variantId === b.selection.variantId &&
    tracks(a) === tracks(b)
  );
}
