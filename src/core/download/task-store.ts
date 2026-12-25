import { parseNamedLink } from '@/core/network/named-link';
import { parseText } from '@/shared/i18n/text';
import { parseOffsetSec } from '@/core/subtitles/cue-offset';
import {
  PROGRESSIVE_CONTAINERS,
  TASK_PROTOCOLS,
  type RequestContext,
} from '@/core/models/detected-stream';
import { parseRecordingProgress, parseRecordingTask } from '@/core/recording/recording-values';
import {
  ACTIVE_TASK_STATUSES,
  MEDIA_FAILURE_REASONS,
  PROGRESSIVE_FETCHES,
  TASK_STATUSES,
  type DownloadTask,
  type MediaProgress,
  type ProgressiveTaskInfo,
  type SavedFile,
  type SubtitleOutput,
  type TaskProgress,
  type TaskSubtitle,
} from '@/core/models/download-task';
import { STORAGE_KEYS } from '@/shared/constants';
import { OUTPUT_FORMATS, SUBTITLE_FORMATS, SUBTITLE_MODES } from '@/shared/settings/settings';
import type { RemovableKeyValueArea } from '@/shared/storage/storage-area';
import { isOneOf, isRecord } from '@/shared/utils/guards';
import { parseHttpUrl } from '@/shared/utils/url';
import { parseMediaAnalysis, parseMediaProgress, parseSourceFiles, parseTrackProgress } from './engine-messages';

/**
 * Persistence of download tasks.
 *
 * Tasks live in chrome.storage.local so they survive popup closes, worker
 * restarts and browser restarts. The request context (Referer/Origin of the
 * page) is kept apart in chrome.storage.session, which is never written to
 * disk: it is sensitive and only valid for the current browsing session.
 * The service worker is the only writer; writes are serialised.
 *
 * Progress (`progress`, `processing`) changes several times a second while
 * tasks run, the rest of a task only when its status does. They are stored
 * under two keys: `taskProgress` (small) on every report, `tasks` (up to 500
 * tasks with their media details, hundreds of KB) only when something other
 * than progress changed. Each write of a key costs Chrome the whole value, on
 * disk and again in the onChanged event every extension context receives.
 * Only active tasks (ACTIVE_TASK_STATUSES) have their progress under
 * `taskProgress` (1.4.0): a finished task's progress no longer changes and is
 * stored inline in `tasks`, so the key written several times a second stays
 * as small as the work running. Readers merge the two (mergeStoredTasks); a
 * task without an entry keeps the progress it carries inline.
 *
 * The worker keeps the list in memory (1.4.0): it is read from storage once
 * per worker start, and each change is written to storage first and kept
 * only once the write succeeded, so the memory never holds what storage does
 * not. A progress report no longer reads and parses the whole list. Each
 * task kept is a copy that went through JSON and parseTask, as a read back
 * from storage would give: what callers do with their own objects later
 * cannot change it. Callers must not change the tasks they are given.
 */

export interface StoredTasks {
  version: 1;
  tasks: DownloadTask[];
}

/** The fast-changing part of each task that has any, with the time of its last change. */
export type StoredProgress = Record<string, ProgressEntry>;

interface ProgressEntry {
  progress?: TaskProgress;
  processing?: MediaProgress;
  updatedAt?: number;
}

export const MAX_STORED_TASKS = 500;

export class TaskStore {
  readonly #local: RemovableKeyValueArea;
  readonly #session: RemovableKeyValueArea;
  #chain: Promise<unknown> = Promise.resolve();
  /** The list as last read or written (undefined until the first read). */
  #cache: CachedTasks | undefined;
  #loading: Promise<CachedTasks> | undefined;

  constructor(local: RemovableKeyValueArea, session: RemovableKeyValueArea) {
    this.#local = local;
    this.#session = session;
  }

  /** The tasks as last written (a new array; the tasks in it are shared and must not be changed). */
  async list(): Promise<DownloadTask[]> {
    return [...(await this.#load()).tasks];
  }

  #load(): Promise<CachedTasks> {
    if (this.#cache) return Promise.resolve(this.#cache);
    this.#loading ??= this.#read().then(
      (read) => {
        this.#loading = undefined;
        // A write that finished meanwhile already holds a newer list.
        this.#cache ??= read;
        return this.#cache;
      },
      (error: unknown) => {
        this.#loading = undefined;
        throw error;
      },
    );
    return this.#loading;
  }

  /** The stored tasks, and whether the progress key still holds a finished task's progress (stored before 1.4.0). */
  async #read(): Promise<CachedTasks> {
    const [stored, progress] = await Promise.all([this.#local.get(STORAGE_KEYS.tasks), this.#local.get(STORAGE_KEYS.taskProgress)]);
    const raw = progress[STORAGE_KEYS.taskProgress];
    const tasks = mergeStoredTasks(stored[STORAGE_KEYS.tasks], raw);
    const finishedProgress = isRecord(raw) && tasks.some((task) => !ACTIVE_TASK_STATUSES.includes(task.status) && Object.hasOwn(raw, task.id));
    return { tasks: tasks.map(sealed), finishedProgress };
  }

  /**
   * Adds tasks (newest last) with their request contexts. Oldest finished tasks are dropped past the cap.
   * `check` sees the stored tasks in the same step (1.4.0) and may throw to add nothing.
   */
  add(entries: readonly { task: DownloadTask; context: RequestContext }[], check?: (tasks: readonly DownloadTask[]) => void): Promise<void> {
    return this.#enqueue(async () => {
      const stored = (await this.#load()).tasks;
      check?.(stored);
      const added = entries.map((entry) => keptCopy(entry.task)).filter((task) => task !== undefined);
      await this.#writeTasks(trimTasks([...stored, ...added]));
      const contexts = await this.#contexts();
      for (const { task, context } of entries) contexts[task.id] = context;
      await this.#session.set({ [STORAGE_KEYS.taskContexts]: contexts });
    });
  }

  /** Applies `change` to one task; returns the updated task, or undefined when it does not exist. */
  update(id: string, change: (task: DownloadTask) => DownloadTask): Promise<DownloadTask | undefined> {
    return this.#enqueue(async () => {
      const { tasks: stored, finishedProgress } = await this.#load();
      const index = stored.findIndex((task) => task.id === id);
      const current = stored[index];
      if (current === undefined) return undefined;
      const next = change(current);
      if (next === current) return next;
      const kept = keptCopy(next);
      const tasks = [...stored];
      if (kept) tasks[index] = kept;
      else tasks.splice(index, 1);
      // A progress report changes nothing else (but the time): only the small progress key is written. Unless
      // that key still holds a finished task's progress: the list takes it over first, or it would be lost.
      await this.#writeTasks(tasks, finishedProgress || !kept || JSON.stringify(listPart(current)) !== JSON.stringify(listPart(kept)));
      return next;
    });
  }

  /** Removes tasks and their contexts; returns how many existed. */
  remove(ids: readonly string[]): Promise<number> {
    return this.#enqueue(async () => {
      const remove = new Set(ids);
      const { tasks } = await this.#load();
      const kept = tasks.filter((task) => !remove.has(task.id));
      if (kept.length !== tasks.length) await this.#writeTasks(kept);
      const contexts = await this.#contexts();
      for (const id of ids) delete contexts[id];
      await this.#session.set({ [STORAGE_KEYS.taskContexts]: contexts });
      return tasks.length - kept.length;
    });
  }

  async getContext(id: string): Promise<RequestContext> {
    return (await this.findContext(id)) ?? {};
  }

  /**
   * The task's request context, or undefined when session storage has none
   * for it: every task gets one when created (possibly empty), so a missing
   * one means the browser session that held it ended (browser restart,
   * extension reload).
   */
  async findContext(id: string): Promise<RequestContext | undefined> {
    return (await this.#contexts())[id];
  }

  /** Replaces a task's request context (the page re-sent its manifest request with a new Referer). */
  setContext(id: string, context: RequestContext): Promise<void> {
    return this.#enqueue(async () => {
      const contexts = await this.#contexts();
      contexts[id] = context;
      await this.#session.set({ [STORAGE_KEYS.taskContexts]: contexts });
    });
  }

  async #contexts(): Promise<Record<string, RequestContext>> {
    const items = await this.#session.get(STORAGE_KEYS.taskContexts);
    const raw = items[STORAGE_KEYS.taskContexts];
    const contexts: Record<string, RequestContext> = {};
    if (!isRecord(raw)) return contexts;
    for (const [id, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue;
      const context: RequestContext = {};
      if (typeof value['referer'] === 'string') context.referer = value['referer'];
      if (typeof value['origin'] === 'string') context.origin = value['origin'];
      contexts[id] = context;
    }
    return contexts;
  }

  /**
   * Writes the progress key, and the task list unless only progress changed (one storage write either way);
   * then keeps `tasks` as the list. A failed write keeps the list as it was.
   */
  async #writeTasks(tasks: DownloadTask[], listChanged = true): Promise<void> {
    const progress: StoredProgress = {};
    for (const task of tasks) {
      if (!hasProgressEntry(task)) continue;
      progress[task.id] = {
        ...(task.progress !== undefined ? { progress: task.progress } : {}),
        ...(task.processing !== undefined ? { processing: task.processing } : {}),
        updatedAt: task.updatedAt,
      };
    }
    const items: Record<string, unknown> = { [STORAGE_KEYS.taskProgress]: progress };
    if (listChanged) {
      const data: StoredTasks = { version: 1, tasks: tasks.map((task) => (hasProgressEntry(task) ? withoutProgress(task) : task)) };
      items[STORAGE_KEYS.tasks] = data;
    }
    await this.#local.set(items);
    // The progress key now holds active tasks only (update writes the list while it held more).
    this.#cache = { tasks, finishedProgress: false };
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(operation, operation);
    this.#chain = result.catch(() => undefined);
    return result;
  }
}

interface CachedTasks {
  readonly tasks: readonly DownloadTask[];
  /** The progress key still holds a finished task's progress (stored before 1.4.0): the next write must write the list. */
  readonly finishedProgress: boolean;
}

/** The task as storage would give it back (JSON, then parseTask), sealed; undefined when parseTask drops it. */
function keptCopy(task: DownloadTask): DownloadTask | undefined {
  const copy = parseTask(JSON.parse(JSON.stringify(task)) as unknown);
  return copy ? sealed(copy) : undefined;
}

/**
 * In development and tests the kept tasks are frozen, so code that changes a task it was given fails
 * there instead of changing the worker's list without a write. Production builds skip it.
 */
function sealed(task: DownloadTask): DownloadTask {
  if (import.meta.env.DEV) deepFreeze(task);
  return task;
}

function deepFreeze(value: object): void {
  for (const item of Object.values(value) as unknown[]) {
    if (typeof item === 'object' && item !== null && !Object.isFrozen(item)) deepFreeze(item);
  }
  Object.freeze(value);
}

/** Whether a task's progress is stored under `taskProgress` (an active task with any) rather than inline. */
function hasProgressEntry(task: DownloadTask): boolean {
  return ACTIVE_TASK_STATUSES.includes(task.status) && (task.progress !== undefined || task.processing !== undefined);
}

function withoutProgress(task: DownloadTask): DownloadTask {
  const { progress: _progress, processing: _processing, ...rest } = task;
  return rest;
}

/** What only the `tasks` key holds: everything but the time of the last change, and progress for an active task. */
function listPart(task: DownloadTask): Omit<DownloadTask, 'updatedAt'> {
  const { updatedAt: _updatedAt, ...rest } = ACTIVE_TASK_STATUSES.includes(task.status) ? withoutProgress(task) : task;
  return rest;
}

/** Keeps at most MAX_STORED_TASKS, dropping the oldest finished tasks first. */
function trimTasks(tasks: DownloadTask[]): DownloadTask[] {
  let excess = tasks.length - MAX_STORED_TASKS;
  if (excess <= 0) return tasks;
  return tasks.filter((task) => {
    if (excess > 0 && (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled')) {
      excess -= 1;
      return false;
    }
    return true;
  });
}

// ------------------------------------------------------------- validation

const str = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

export function parseTask(raw: unknown): DownloadTask | null {
  if (!isRecord(raw)) return null;
  const { source, selection, output } = raw;
  if (!isRecord(source) || !isRecord(selection) || !isRecord(output)) return null;
  const id = str(raw['id']);
  const createdAt = num(raw['createdAt']);
  const updatedAt = num(raw['updatedAt']);
  const status = raw['status'];
  const protocol = source['protocol'];
  const manifestUrl = str(source['manifestUrl']);
  const title = str(source['title']);
  const tabId = num(source['tabId']);
  const streamId = str(source['streamId']);
  const variantId = str(selection['variantId']);
  const variantLabel = str(selection['variantLabel']);
  const baseName = str(output['baseName']);
  const format = output['format'];
  if (
    id === undefined ||
    createdAt === undefined ||
    updatedAt === undefined ||
    !isOneOf(status, TASK_STATUSES) ||
    !isOneOf(protocol, TASK_PROTOCOLS) ||
    manifestUrl === undefined ||
    title === undefined ||
    tabId === undefined ||
    streamId === undefined ||
    variantId === undefined ||
    variantLabel === undefined ||
    baseName === undefined ||
    !isOneOf(format, OUTPUT_FORMATS)
  ) {
    return null;
  }
  const task: DownloadTask = {
    id,
    createdAt,
    updatedAt,
    status,
    source: { protocol, manifestUrl, title, tabId, streamId },
    selection: {
      variantId,
      variantLabel,
      audioTrackIds: strings(selection['audioTrackIds']),
      audioTrackNames: strings(selection['audioTrackNames']),
    },
    output: { baseName, format },
  };
  const statusMessage = parseText(raw['statusMessage']);
  if (statusMessage !== undefined) task.statusMessage = statusMessage;
  if (isOneOf(raw['failureReason'], MEDIA_FAILURE_REASONS)) task.failureReason = raw['failureReason'];
  const pageUrl = str(source['pageUrl']);
  if (pageUrl !== undefined) task.source.pageUrl = pageUrl;
  const subtitles = parseTaskSubtitles(selection['subtitles']);
  if (subtitles.length > 0) {
    task.selection.subtitles = subtitles;
    task.output.subtitleFormat = isOneOf(output['subtitleFormat'], SUBTITLE_FORMATS) ? output['subtitleFormat'] : 'srt';
    if (isOneOf(output['subtitleMode'], SUBTITLE_MODES)) task.output.subtitleMode = output['subtitleMode'];
  }
  for (const key of ['width', 'height', 'bandwidth', 'durationSec'] as const) {
    const value = num(selection[key]);
    if (value !== undefined && value > 0) task.selection[key] = value;
  }
  const progress = parseProgress(raw['progress']);
  if (progress) task.progress = progress;
  const processing = parseMediaProgress(raw['processing']);
  if (processing) task.processing = processing;
  const media = parseMediaAnalysis(raw['media']);
  if (media) task.media = media;
  const downloadId = num(output['downloadId']);
  if (downloadId !== undefined && Number.isInteger(downloadId) && downloadId >= 0) task.output.downloadId = downloadId;
  const saved = parseSavedFile(output['saved']);
  if (saved) task.output.saved = saved;
  if (subtitles.length > 0) {
    const files = parseSubtitleOutputs(output['subtitles'], subtitles);
    if (files.length > 0) task.output.subtitles = files;
  }
  if (raw['dismissed'] === true) task.dismissed = true;
  const run = num(raw['run']);
  if (run !== undefined && Number.isInteger(run) && run > 0) task.run = run;
  if (protocol === 'progressive') {
    // A progressive task always knows its container and how it is fetched.
    const progressive = parseProgressiveTask(raw['progressive']);
    if (!progressive) return null;
    task.progressive = progressive;
  }
  if (protocol === 'files') {
    // Two files, or nothing to download.
    const files = parseSourceFiles(raw['files']);
    if (!files) return null;
    task.files = files;
  }
  if (protocol === 'player') {
    // A recording always knows which player it records.
    const recording = parseRecordingTask(raw['recording']);
    if (!recording) return null;
    task.recording = recording;
  }
  return task;
}

function parseProgressiveTask(raw: unknown): ProgressiveTaskInfo | undefined {
  if (!isRecord(raw) || !isOneOf(raw['container'], PROGRESSIVE_CONTAINERS) || !isOneOf(raw['fetch'], PROGRESSIVE_FETCHES)) return undefined;
  const info: ProgressiveTaskInfo = { container: raw['container'], fetch: raw['fetch'] };
  const bytes = num(raw['bytes']);
  if (bytes !== undefined && bytes > 0 && Number.isInteger(bytes)) info.bytes = bytes;
  const resumeId = num(raw['resumeId']);
  if (resumeId !== undefined && Number.isInteger(resumeId) && resumeId >= 0) info.resumeId = resumeId;
  if (typeof raw['print'] === 'string' && raw['print'].length <= 64) info.print = raw['print'];
  const named = parseNamedLink(raw['named']);
  // Whatever the record says: Chrome's own download would send cookies and follow redirects.
  if (named) {
    info.named = named;
    info.fetch = 'extension';
    delete info.resumeId;
  }
  return info;
}

function parseProgress(raw: unknown): TaskProgress | undefined {
  if (!isRecord(raw)) return undefined;
  const fields = ['segmentsTotal', 'segmentsDone', 'bytes', 'bytesPerSecond', 'percent', 'retries', 'startedAt'] as const;
  const progress: Partial<TaskProgress> = {};
  for (const field of fields) {
    const value = num(raw[field]);
    if (value === undefined || value < 0) return undefined;
    progress[field] = value;
  }
  const resumed = num(raw['resumedSegments']);
  if (resumed !== undefined && resumed > 0) progress.resumedSegments = resumed;
  if (raw['stale'] === true) progress.stale = true;
  const average = num(raw['averageBytesPerSecond']);
  if (average !== undefined && average >= 0) progress.averageBytesPerSecond = average;
  const tracks = parseTrackProgress(raw['tracks']);
  if (tracks) progress.tracks = tracks;
  const recording = parseRecordingProgress(raw['recording']);
  if (recording) progress.recording = recording;
  return progress as TaskProgress;
}

export function parseStoredTasks(raw: unknown): DownloadTask[] {
  if (!isRecord(raw) || raw['version'] !== 1 || !Array.isArray(raw['tasks'])) return [];
  return raw['tasks'].map(parseTask).filter((task) => task !== null);
}

function parseStoredProgress(raw: unknown): Map<string, ProgressEntry> {
  const entries = new Map<string, ProgressEntry>();
  if (!isRecord(raw)) return entries;
  for (const [id, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const entry: ProgressEntry = {};
    const progress = parseProgress(value['progress']);
    const processing = parseMediaProgress(value['processing']);
    const updatedAt = num(value['updatedAt']);
    if (progress) entry.progress = progress;
    if (processing) entry.processing = processing;
    if (updatedAt !== undefined) entry.updatedAt = updatedAt;
    entries.set(id, entry);
  }
  return entries;
}

/**
 * Tasks as stored under `tasks` with their progress from `taskProgress`. A
 * task without an entry there keeps what it carries itself (stored before
 * the split) or has none.
 */
export function mergeStoredTasks(tasksRaw: unknown, progressRaw: unknown): DownloadTask[] {
  const progress = parseStoredProgress(progressRaw);
  return parseStoredTasks(tasksRaw).map((task) => withEntry(task, progress.get(task.id)));
}

function withEntry(task: DownloadTask, entry: ProgressEntry | undefined): DownloadTask {
  if (!entry) return task;
  const merged = withoutProgress(task);
  if (entry.progress) merged.progress = entry.progress;
  if (entry.processing) merged.processing = entry.processing;
  if (entry.updatedAt !== undefined && entry.updatedAt > merged.updatedAt) merged.updatedAt = entry.updatedAt;
  return merged;
}

/**
 * mergeStoredTasks for a reader that follows the two keys as they change (the popup, 1.4.0): a task whose
 * stored data did not change keeps its object, and the list keeps its array when no task changed, so the
 * popup re-renders only the rows that changed. The list is parsed again only when its key's value is
 * another object; on a progress report only the progress entries are compared.
 */
export class StoredTasksMerger {
  #listRaw: unknown = undefined;
  /** Parsed tasks of the last list value, with the JSON they were parsed from. */
  #parsed = new Map<string, { json: string; task: DownloadTask }>();
  #base: DownloadTask[] = [];
  /** Merged tasks of the last result, with the base task and progress-entry JSON they came from. */
  #merged = new Map<string, { base: DownloadTask; entry: string | undefined; task: DownloadTask }>();
  #result: DownloadTask[] | undefined;

  merge(tasksRaw: unknown, progressRaw: unknown): DownloadTask[] {
    if (this.#result === undefined || tasksRaw !== this.#listRaw) this.#parseList(tasksRaw);
    const rawEntries = isRecord(progressRaw) ? progressRaw : {};
    const entries = parseStoredProgress(progressRaw);
    const merged = new Map<string, { base: DownloadTask; entry: string | undefined; task: DownloadTask }>();
    const result = this.#base.map((base) => {
      const raw = Object.hasOwn(rawEntries, base.id) ? rawEntries[base.id] : undefined;
      const entry = raw === undefined ? undefined : JSON.stringify(raw);
      const last = this.#merged.get(base.id);
      const task = last && last.base === base && last.entry === entry ? last.task : withEntry(base, entries.get(base.id));
      merged.set(base.id, { base, entry, task });
      return task;
    });
    this.#merged = merged;
    const last = this.#result;
    if (last && last.length === result.length && result.every((task, index) => task === last[index])) return last;
    this.#result = result;
    return result;
  }

  #parseList(tasksRaw: unknown): void {
    this.#listRaw = tasksRaw;
    const parsed = new Map<string, { json: string; task: DownloadTask }>();
    const base: DownloadTask[] = [];
    if (isRecord(tasksRaw) && tasksRaw['version'] === 1 && Array.isArray(tasksRaw['tasks'])) {
      for (const raw of tasksRaw['tasks']) {
        const json = JSON.stringify(raw);
        const id = isRecord(raw) ? raw['id'] : undefined;
        const last = typeof id === 'string' ? this.#parsed.get(id) : undefined;
        const task = last && last.json === json ? last.task : parseTask(raw);
        if (task === null) continue;
        parsed.set(task.id, { json, task });
        base.push(task);
      }
    }
    this.#parsed = parsed;
    this.#base = base;
  }
}

function parseSavedFile(raw: unknown): SavedFile | undefined {
  if (!isRecord(raw)) return undefined;
  const path = str(raw['path']);
  const bytes = num(raw['bytes']);
  const savedAt = num(raw['savedAt']);
  return path !== undefined && bytes !== undefined && bytes >= 0 && savedAt !== undefined ? { path, bytes, savedAt } : undefined;
}

/** Subtitle files of a stored task (0.7.0), for its chosen tracks only; damaged entries are dropped. */
export function parseSubtitleOutputs(raw: unknown, chosen: readonly TaskSubtitle[]): SubtitleOutput[] {
  if (!Array.isArray(raw)) return [];
  const files: SubtitleOutput[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!isRecord(item)) continue;
    const trackId = item['trackId'];
    if (typeof trackId !== 'string' || !chosen.some((subtitle) => subtitle.id === trackId) || files.some((file) => file.trackId === trackId)) continue;
    const file: SubtitleOutput = { trackId };
    if (item['embedded'] === true) file.embedded = true;
    const url = item['url'];
    if (typeof url === 'string' && url.startsWith('blob:') && url.length <= 200) file.url = url;
    const downloadId = num(item['downloadId']);
    if (downloadId !== undefined && Number.isInteger(downloadId) && downloadId >= 0) file.downloadId = downloadId;
    const saved = parseSavedFile(item['saved']);
    if (saved) file.saved = saved;
    const error = parseText(item['error']);
    if (error !== undefined) file.error = error;
    files.push(file);
  }
  return files;
}

/** Subtitle tracks of a stored task (0.7.0); damaged entries are dropped. */
export function parseTaskSubtitles(raw: unknown): TaskSubtitle[] {
  if (!Array.isArray(raw)) return [];
  const subtitles: TaskSubtitle[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!isRecord(item)) continue;
    const id = item['id'];
    const name = item['name'];
    if (typeof id !== 'string' || id.length === 0 || id.length > 64 || typeof name !== 'string' || name.length > 200) continue;
    const subtitle: TaskSubtitle = { id, name };
    const language = item['language'];
    if (typeof language === 'string' && language.length > 0 && language.length <= 35) subtitle.language = language;
    if (item['forced'] === true) subtitle.forced = true;
    if (item['url'] !== undefined) {
      const url = typeof item['url'] === 'string' ? parseHttpUrl(item['url']) : null;
      if (url === null) continue;
      subtitle.url = url.href;
    }
    const offsetSec = parseOffsetSec(item['offsetSec']);
    if (offsetSec !== undefined && subtitle.url !== undefined) subtitle.offsetSec = offsetSec;
    subtitles.push(subtitle);
  }
  return subtitles;
}
