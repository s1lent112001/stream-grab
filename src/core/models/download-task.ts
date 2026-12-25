import type { Text } from '@/shared/i18n/text';
import type { OutputFormat, SubtitleFormat, SubtitleMode } from '@/shared/settings/settings';
import type { NamedLink } from '@/core/network/named-link';
import type { ProgressiveContainer, RequestContext, TaskProtocol } from './detected-stream';
import type { MediaAnalysis, OutputContainer } from './media-info';
import type { RecordingEndReason } from '@/core/recording/recording-journal';

/**
 * How a progressive file (MP4/WebM, since 0.3.0) is fetched:
 * - `browser`: Chrome downloads the URL itself (chrome.downloads): the site's
 *   cookies, Chrome's own resume, but no Referer/Origin — declarativeNetRequest
 *   rules do not reach those requests (checked in Chrome 157).
 * - `extension`: the offscreen engine fetches the file with the page's
 *   Referer/Origin (the same DNR leases as segments) and hands it to Chrome as
 *   a blob: URL, like a merged video. Used when the server refused the
 *   browser's download, or its check already showed that it would (1.6.0), and the task has a request
 *   context to replay.
 */
export const PROGRESSIVE_FETCHES = ['browser', 'extension'] as const;
export type ProgressiveFetch = (typeof PROGRESSIVE_FETCHES)[number];

export interface ProgressiveTaskInfo {
  container: ProgressiveContainer;
  fetch: ProgressiveFetch;
  /** Size the detection reported. Chrome receiving another size means another response (e.g. a hotlink placeholder). */
  bytes?: number;
  /** An interrupted Chrome download of this task that Chrome can resume (Retry continues it). */
  resumeId?: number;
  /** `ProgressiveInfo.print` (1.6.1): finds the file again when the page signs its links anew. */
  print?: string;
  /** The task's link is one only the page's data named (1.6.1): `fetch` is then always `extension`. */
  named?: NamedLink;
}

/** One of the two files of a `files` task (1.6.0). */
export interface SourceFile {
  /** `dedupeKey` of the link it was found under: the page's current link to it is looked up by this. */
  key: string;
  url: string;
  container: ProgressiveContainer;
  /** `ProgressiveInfo.print`: finds the file again when the page signs its links anew. */
  print?: string;
  /** Only the page's data named the link (1.6.1). */
  named?: NamedLink;
}

/** A video whose picture and sound are two files (1.6.0, protocol `files`): downloaded as two tracks and merged. */
export interface SourceFiles {
  video: SourceFile;
  audio: SourceFile;
  /** Seconds, by the files' headers. */
  durationSec?: number;
}

/** The print of the task's own file (its picture file), when known. */
export const printOf = (task: Pick<DownloadTask, 'files' | 'progressive'>): string | undefined => task.files?.video.print ?? task.progressive?.print;

/** Where a task's video is now: the page's newest link (a task's own may have expired). */
export interface TaskSource {
  /** The manifest, or the (picture) file. */
  manifestUrl: string;
  context: RequestContext;
  /** Protocol `files` only. */
  files?: SourceFiles;
  /** A progressive file: only the page's data named the link (1.6.1). */
  named?: NamedLink;
}

/**
 * Lifecycle of a download task:
 *   queued → downloading → downloaded → processing → completed
 *                 ↘ failed / cancelled (from any non-final state)
 * `downloaded`: every segment is stored, waiting for FFmpeg. `processing`:
 * FFmpeg analyses and merges the stored segments, then Chrome saves the file
 * (stage `saving`). `completed`: the file is in the Downloads folder and the
 * segments are deleted.
 */
export const TASK_STATUSES = [
  'queued',
  'downloading',
  'downloaded',
  'processing',
  'completed',
  'failed',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Tasks in these states hold an output name and count as pending work. */
export const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ['queued', 'downloading', 'downloaded', 'processing'];

/** Tasks the user can still cancel. */
export const CANCELLABLE_TASK_STATUSES: readonly TaskStatus[] = ['queued', 'downloading', 'downloaded', 'processing'];

/** Tasks the user can retry. */
export const RETRYABLE_TASK_STATUSES: readonly TaskStatus[] = ['failed', 'cancelled'];

/** What the user asked for, from the popup. Validated by the service worker before a task is created. */
export interface DownloadRequest {
  tabId: number;
  streamId: string;
  /** VideoVariant.id from the stream's media summary. */
  variantId: string;
  /** Alternative audio tracks to include. */
  audioTrackIds: string[];
  /** WebVTT subtitle tracks to save with the video (0.7.0; absent from older popups). */
  subtitleTrackIds?: string[];
  /** Base file name without extension; empty → generated. */
  fileName: string;
  /** The row said that this quality has no sound (1.6.2): only then is a picture saved alone. */
  withoutSound?: true;
}

/** A subtitle track chosen for a task (0.7.0). */
export interface TaskSubtitle {
  /** SubtitleTrack.id in the manifest; `track-N` for a progressive file's `<track>`; `page-N` for a page subtitle file (0.7.2). */
  id: string;
  name: string;
  language?: string;
  forced?: boolean;
  /**
   * The WebVTT file, when no manifest names it: a progressive file's `<track src>`, or a page
   * subtitle file (0.7.2, any protocol). Manifest renditions have none.
   */
  url?: string;
  /** Page subtitle files (0.7.2): seconds the page's player adds to the file's cue times. */
  offsetSec?: number;
}

/** Download progress of a task, reported by the engine. */
export interface TaskProgress {
  segmentsTotal: number;
  segmentsDone: number;
  /** Bytes stored so far. */
  bytes: number;
  /** Current speed over the last few seconds; 0 when idle. */
  bytesPerSecond: number;
  /** Tốc độ trung bình trượt (hàm mũ, ~10 s) để tính ETA ổn định (từ v0.2.0). */
  averageBytesPerSecond?: number;
  /** 0–100, by completed segments. */
  percent: number;
  /** Retried segment requests so far. */
  retries: number;
  startedAt: number;
  /** Segments an earlier run had stored, reused instead of downloaded again (counted in segmentsDone and bytes). */
  resumedSegments?: number;
  /**
   * Set by the service worker on progress carried over from an earlier run
   * (Retry, browser restart): what storage holds, not yet confirmed by the
   * engine. The engine's first report replaces it.
   */
  stale?: boolean;
  /**
   * Số liệu theo từng track (từ v0.2.0; progress lưu bởi v0.1.0 không có).
   * Dùng để ước lượng tổng dung lượng: plan tải hết track chính rồi mới tới
   * các track audio, nên trung bình bytes/segment của cả task bị lệch.
   */
  tracks?: TrackProgress[];
  /** A recording from the player (1.3.0): segments and bytes are the appends it stored; `percent` is 0. */
  recording?: RecordingProgress;
}

export const RECORDING_STATES = ['recording', 'stopping', 'finished'] as const;
export type RecordingState = (typeof RECORDING_STATES)[number];

/** State of a recording from the player (TaskProgress.recording). */
export interface RecordingProgress {
  /** Seconds of the player's timeline the main track's appends cover. */
  recordedSec: number;
  state: RecordingState;
  /** Once finished: why it ended. */
  reason?: RecordingEndReason;
  /** The player is paused (by the page or the viewer): nothing is recorded meanwhile. */
  paused?: true;
  /** The main track's initialization segment changed this many times (a quality change each). */
  qualityChanges?: number;
  /** The player's playback rate when not 1 (a faster recording; it steps down when the player stalls). */
  rate?: number;
  /** The frame whose page sends the recording, once it connected (1.3.1: its picture is asked of that frame). */
  frameId?: number;
  /** That frame's document (1.3.1): the picture is asked of it only while the frame still shows it. */
  documentId?: string;
}

/** Tiến độ của một track: chỉ tính media segment (init segment rất nhỏ, không tính). */
export interface TrackProgress {
  trackId: string;
  segmentsTotal: number;
  segmentsDone: number;
  /** Bytes đã lưu của các media segment đã xong. */
  bytes: number;
  /**
   * Tổng dung lượng media segment của track khi manifest khai báo kích thước
   * của từng segment (byte range, không mã hoá) — kích thước biết chính xác.
   */
  declaredBytes?: number;
}

/**
 * A download, persisted in chrome.storage.local so it survives popup closes,
 * service-worker restarts and browser restarts. The page's request context
 * (Referer/Origin) is not stored here: it stays in session storage, so after
 * a browser restart it is gone and must be recovered from a new detection.
 */
export interface DownloadTask {
  id: string;
  createdAt: number;
  updatedAt: number;
  status: TaskStatus;
  statusMessage?: Text;
  /** Set with a failed task whose failure has a one-click fix (media processing only). */
  failureReason?: MediaFailureReason;
  source: {
    protocol: TaskProtocol;
    /** Manifest URL (a progressive file: the file's URL) when the task was created (may carry a signed token). */
    manifestUrl: string;
    title: string;
    pageUrl?: string;
    tabId: number;
    streamId: string;
  };
  selection: {
    variantId: string;
    /** "1080p", "Audio only", "2.8 Mbps"… */
    variantLabel: string;
    width?: number;
    height?: number;
    bandwidth?: number;
    audioTrackIds: string[];
    audioTrackNames: string[];
    /** WebVTT subtitles saved with the video (0.7.0). */
    subtitles?: TaskSubtitle[];
    durationSec?: number;
  };
  output: {
    /** Sanitised base name without extension, unique among active tasks. */
    baseName: string;
    format: OutputFormat;
    /** Format of the subtitle files (0.7.0), from Settings when the task was created; set only with subtitles. */
    subtitleFormat?: SubtitleFormat;
    /** Where the subtitles go (0.7.0), from Settings when the task was created; HLS/DASH with subtitles only (progressive: files). */
    subtitleMode?: SubtitleMode;
    /** chrome.downloads ID of the merged file, from the moment Chrome starts saving it. */
    downloadId?: number;
    /** The saved file, once completed: full path as Chrome reports it, and size. */
    saved?: SavedFile;
    /** Subtitle files saved next to the video (0.7.0), one per chosen track, once the video is handed to Chrome. */
    subtitles?: SubtitleOutput[];
  };
  progress?: TaskProgress;
  /** Media processing progress, while `processing`. */
  processing?: MediaProgress;
  /** What FFmpeg found in the downloaded data (set when the merged file is handed to Chrome). */
  media?: MediaAnalysis;
  /** Completed task the user cleared from the Queue tab (it stays under Completed). */
  dismissed?: boolean;
  /** Counts the task's runs in the engine (0.9.0): one more each time it starts downloading. */
  run?: number;
  /** Progressive files only (0.3.0): no segments, no FFmpeg; the original file is saved as it is. */
  progressive?: ProgressiveTaskInfo;
  /** Protocol `files` only (1.6.0): the picture file (also `source.manifestUrl`) and the sound file. */
  files?: SourceFiles;
  /** Recorded from the page's player (1.3.0, protocol `player`): what the page records. */
  recording?: RecordingTaskInfo;
}

/**
 * A recording from the player (1.3.0): the `<video>` it records and the choices made when it
 * started. The page side (the hook armed by a reload) reads them from its mark; the engine keeps the
 * start and end with the recording's plan.
 */
export interface RecordingTaskInfo {
  /** Frame of the tab whose player is recorded. */
  frameId: number;
  /** Index of the `<video>` among its frame's `<video>` elements. */
  videoIndex: number;
  /** Player time (seconds) to start from; absent: from the start. */
  startSec?: number;
  /** Player time (seconds) to end at; absent: until Stop or the end. */
  endSec?: number;
  /** A live stream: joins the live edge, never played faster. */
  live?: true;
  /** Playback rate while recording a video that is not live (2 or 4); absent: normal speed. */
  rate?: number;
  /**
   * When the recording's picture was stored in the preview cache (1.3.1, under the task's stream id):
   * the popup's tile asks for it again once this is set.
   */
  previewAt?: number;
}

export interface SavedFile {
  path: string;
  bytes: number;
  savedAt: number;
}

/**
 * A subtitle file of a task (0.7.0). It is saved after the video, named after
 * the video's final name: `url` waits for that (a blob: URL the engine holds,
 * merged videos only), `downloadId` follows Chrome's save, then `saved` or
 * `error` tell how it ended. A track that could not be made has only `error`.
 * `embedded`: the track is in the merged video; such an entry without `url`
 * has no file to save (Settings → subtitles in the video only).
 */
export interface SubtitleOutput {
  trackId: string;
  embedded?: true;
  url?: string;
  downloadId?: number;
  saved?: SavedFile;
  error?: Text;
}

/**
 * A WebVTT file the page loaded on its own (0.7.2), saved with an HLS/DASH
 * video. Its cues are on the player's timeline: 0 is where the video starts.
 */
export interface PageSubtitleFile {
  /** TaskSubtitle.id (`page-N`). */
  id: string;
  url: string;
  name: string;
  language?: string;
  /** Seconds the page's player adds to the file's cue times. */
  offsetSec?: number;
}

/** What the engine needs to run one task; built by the service worker. */
export interface EngineTaskSpec {
  taskId: string;
  /** `progressive`: a file fetched by the engine (ProgressiveFetch `extension`); `file` is set and `manifestUrl` is the file's URL. */
  protocol: TaskProtocol;
  manifestUrl: string;
  context: RequestContext;
  variant: { id: string; height?: number; bandwidth?: number };
  audioTrackIds: string[];
  /** WebVTT subtitle tracks downloaded with the segments (0.7.0); absent when none. */
  subtitleTrackIds?: string[];
  /** HLS/DASH (0.7.2): the page's own WebVTT files, downloaded as one-file subtitle tracks. */
  pageSubtitles?: PageSubtitleFile[];
  /** Simultaneous segment requests (Settings, 1–16). */
  concurrency: number;
  file?: { container: ProgressiveContainer; bytes?: number; named?: NamedLink };
  /** Protocol `files` (1.6.0): the picture file and the sound file. */
  files?: SourceFiles;
  /** Protocol `player` (1.3.0): the recording's chosen start and end, and its limits. */
  recording?: RecordingOptions;
  /** The task's run (DownloadTask.run): an engine re-sends a run's outcome rather than start that run again. */
  run?: number;
}

/** How the engine runs a recording from the player (EngineTaskSpec.recording). */
export interface RecordingOptions {
  /** The recorded tab: only its page's bridge may send the recording. */
  tabId?: number;
  /** Player time (seconds) the user chose to start from. */
  startSec?: number;
  /** Player time (seconds) the user chose to end at. */
  endSec?: number;
  /** Seconds of the main track after which the recording stops by itself. */
  maxSeconds?: number;
  /** Bytes stored (all tracks) after which the recording stops by itself. */
  maxBytes?: number;
}

/** Why a run failed, when the service worker may act on it (wording, recovery). */
export const FAILURE_REASONS = ['expired', 'disk-full'] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/**
 * Why media processing failed, when the user has a one-click way out:
 * `mp4-unsupported`: Output format is MP4 and a track cannot be stored in it (Save as MKV).
 */
export const MEDIA_FAILURE_REASONS = ['mp4-unsupported'] as const;
export type MediaFailureReason = (typeof MEDIA_FAILURE_REASONS)[number];

/** Engine → service worker report. `progress` comes with every report; `outcome` once, at the end. */
export interface EngineReport {
  taskId: string;
  progress: TaskProgress;
  outcome?:
    | { status: 'downloaded' }
    | { status: 'failed'; message: Text; reason?: FailureReason }
    | { status: 'cancelled' };
}

/**
 * Media processing stages: `waiting` (the service worker handed the task over,
 * the engine has not started it), `preparing` (reading the stored segments),
 * `loading` (FFmpeg is being loaded), `analysing` (FFmpeg reads each track),
 * `merging` (FFmpeg writes the file), `verifying` (FFmpeg reads the result),
 * `saving` (Chrome writes it to the Downloads folder).
 */
export const MEDIA_STAGES = ['waiting', 'preparing', 'loading', 'analysing', 'merging', 'verifying', 'saving'] as const;
export type MediaStage = (typeof MEDIA_STAGES)[number];

export interface MediaProgress {
  stage: MediaStage;
  /** Current step (1-based) and number of steps of the stage, e.g. track 2 of 3. */
  step: number;
  steps: number;
  /** 0–100 over the whole job. */
  percent: number;
  startedAt: number;
  /** What the step works on, e.g. an audio track's name. */
  detail?: string;
}

/** Media processing the engine runs for one downloaded task: analyse, merge, hand the file over for saving. */
export interface MediaTaskSpec {
  taskId: string;
  job: 'process';
  /** The task's output format, which decides the container. */
  format: OutputFormat;
  /** Written into the file's metadata. */
  title: string;
  /** Subtitle tracks were downloaded with the segments (0.7.0): how to time them, and the file format to write. */
  subtitles?: { protocol: 'hls' | 'dash' | 'files'; format: SubtitleFormat; mode: SubtitleMode };
  /** A recording from the player (1.3.0): it cannot be recorded again, so its data is never discarded. */
  recording?: true;
}

/**
 * Engine → service worker report on a media job. Success is not reported
 * here: the engine hands the merged file over with `engine/save`, and the
 * service worker follows Chrome's download of it.
 */
export interface MediaReport {
  taskId: string;
  progress: MediaProgress;
  outcome?:
    /** `discardedData`: the stored segments were unusable and are deleted (Retry downloads again). */
    | { status: 'failed'; message: Text; discardedData?: boolean; reason?: MediaFailureReason }
    | { status: 'cancelled' };
}

/**
 * Engine → service worker: the merged file is ready at `url` (a blob: URL of
 * the offscreen document, valid until the engine is told to let go of it).
 * A progressive file fetched by the engine comes without `container` and
 * `media` (its task knows its container; FFmpeg never looked at it).
 */
export interface SaveRequest {
  taskId: string;
  url: string;
  container?: OutputContainer;
  /** Bytes. */
  size: number;
  media?: MediaAnalysis;
  /**
   * Merged videos with subtitles (0.7.0): each track's file as a blob: URL held
   * like the video's, or why it could not be made.
   */
  subtitles?: SubtitleFileRequest[];
}

/**
 * One chosen subtitle track of a merged video: `embedded` when it is in the
 * merged file, `url` (and `size`) for its separate file, or `error` when it is
 * neither.
 */
export interface SubtitleFileRequest {
  trackId: string;
  embedded?: true;
  url?: string;
  size?: number;
  error?: Text;
}

/** Everything the engine should be running: downloads and media jobs. */
export interface EngineWork {
  downloads: EngineTaskSpec[];
  media: MediaTaskSpec[];
}
