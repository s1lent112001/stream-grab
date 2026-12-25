import { estimateDownload, estimateSize, MIN_SEGMENT_SAMPLES, type SizeEstimate } from '@/core/download/estimate';
import { extensionFor, plainText } from '@/core/download/file-name';
import { formatBitrate, variantLabel as coreVariantLabel, type QualityLike } from '@/core/download/labels';
import { freeBytesOf, type StorageEstimateLike } from '@/core/download/storage-space';
import { codecLabel, containerExtension } from '@/core/media/containers';
import type { DetectedStream, EncryptionKind, TaskProtocol, VariantSummary } from '@/core/models/detected-stream';
import type { DownloadTask, MediaProgress, TaskProgress, TaskStatus } from '@/core/models/download-task';
import type { MediaAnalysis, MediaStreamInfo } from '@/core/models/media-info';
import { codecDisplayName } from '@/core/protocols/codecs';
import { currentLocaleTag, formatPercent, joinNames, t, textOf, tn } from '@/shared/i18n/i18n';
import type { SubtitleFormat, SubtitleMode } from '@/shared/settings/settings';
// Sizes in the popup use the decimal mark of the language in effect.
import { formatSize as formatBytes } from '@/shared/i18n/i18n';
import { fileNameOf, hostnameOf } from '@/shared/utils/url';

export { formatBitrate, formatBytes };

/** True for a quality that names nothing ("Single quality"): no resolution, no bitrate, not audio only. */
function isUnnamedQuality(variant: QualityLike): boolean {
  return !variant.audioOnly && variant.height === undefined && variant.bandwidth === undefined;
}

/** "1080p", "720p60", "Audio only", the bitrate, or "Single quality", in the language in effect. */
export function variantLabel(variant: QualityLike): string {
  if (variant.audioOnly) return t('qualityAudioOnly');
  if (isUnnamedQuality(variant)) return t('qualitySingle');
  return coreVariantLabel(variant);
}

/** Title, or the manifest file name, or its host: some identifier is always shown. */
export function streamLabel(stream: DetectedStream): string {
  return stream.title ?? (fileNameOf(stream.url) || hostnameOf(stream.url) || t('streamUntitled'));
}

/** 75 → "1:15", 3725 → "1:02:05". */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/**
 * The line under a queue entry: what it waits for, or how far it got. Stored
 * segments are reported as they are: a retried or interrupted download shows
 * what it keeps before it resumes, and segments reused from an earlier run
 * count as done but not as speed.
 */
export function taskProgressLine(task: DownloadTask): string | undefined {
  if (task.status === 'processing') return processingLine(task.processing);
  if (task.status === 'completed') return task.output.saved ? t('taskSavedSize', formatBytes(task.output.saved.bytes)) : t('taskSaved');
  const progress = task.progress;
  // A progressive file (0.3.0) is one file: its progress is in bytes, never in segments.
  const file = task.progressive !== undefined;
  const kept =
    !file && progress && progress.segmentsDone > 0 ? t('taskSegmentsKept', progress.segmentsDone, progress.segmentsTotal) : undefined;
  if (task.status === 'queued') return [t('taskWaitingSlot'), kept].filter(Boolean).join(' · ');
  if (task.status === 'downloading') {
    if (file && !progress) return t('taskStarting');
    // Carried over from an earlier run: the engine has not confirmed it yet.
    if (progress?.stale) return kept ? t('taskResuming', kept) : t('taskPreparing');
    // Started, but the segment list is still being read.
    if (!progress?.segmentsTotal) return t('taskPreparing');
  }
  if (!progress) return undefined;
  let segments = t('taskSegments', progress.segmentsDone, progress.segmentsTotal);
  if (task.status === 'failed' && progress.segmentsDone > 0) segments = t('taskSegmentsKeptFailed', progress.segmentsDone, progress.segmentsTotal);
  else if (progress.resumedSegments) segments = t('taskSegmentsReused', progress.segmentsDone, progress.segmentsTotal, progress.resumedSegments);
  const parts = [formatPercent(progress.percent), ...(file ? [] : [segments]), formatBytes(progress.bytes)];
  if (task.status === 'downloading') parts.push(formatSpeed(progress.bytesPerSecond));
  if (progress.retries > 0) parts.push(tn('retryCount', progress.retries));
  return parts.join(' · ');
}

/** What FFmpeg is doing for a `processing` task. */
export function processingLine(processing: MediaProgress | undefined): string {
  switch (processing?.stage) {
    case undefined:
    case 'waiting':
      return t('processWaiting');
    case 'preparing':
      return t('processReading');
    case 'loading':
      return t('processLoading');
    case 'analysing': {
      const steps = processing.steps > 1;
      if (processing.detail) return steps ? t('processCheckNamedStep', processing.detail, processing.step, processing.steps) : t('processCheckNamed', processing.detail);
      if (processing.step === 1) return steps ? t('processCheckVideoStep', processing.step, processing.steps) : t('processCheckVideo');
      return steps ? t('processCheckAudioStep', processing.step, processing.steps) : t('processCheckAudio');
    }
    case 'merging':
      return t('processMerging', processing.percent);
    case 'verifying':
      return t('processVerifying');
    case 'saving':
      return t('processSaving');
  }
}

/** "C:\Users\me\Downloads\Movie (1).mp4" → "Movie (1).mp4". */
export function pathFileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** The output file name: as saved once completed, else as planned. */
export function outputFileName(task: DownloadTask): string {
  return task.output.saved ? pathFileName(task.output.saved.path) : `${task.output.baseName}${outputExtension(task)}`;
}

/** "6 Nov, 14:05" in the user's locale. */
export function formatSavedAt(epochMs: number, locale: string = currentLocaleTag()): string {
  return new Date(epochMs).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Completed tasks, most recently saved first. */
export function completedTasks(tasks: readonly DownloadTask[]): DownloadTask[] {
  return tasks
    .filter((task) => task.status === 'completed')
    .sort((a, b) => (b.output.saved?.savedAt ?? b.updatedAt) - (a.output.saved?.savedAt ?? a.updatedAt));
}

/** "Mono", "Stereo", "5.1", "7.1" or "4 ch". */
function channelLayout(channels: number): string {
  switch (channels) {
    case 1:
      return t('channelMono');
    case 2:
      return t('channelStereo');
    case 6:
      return '5.1';
    case 8:
      return '7.1';
    default:
      return t('channelCount', channels);
  }
}

function mediaStreamLabel(stream: MediaStreamInfo): string {
  const codec = codecLabel(stream.codec);
  if (stream.kind === 'video') {
    return stream.width !== undefined && stream.height !== undefined ? `${codec} ${stream.width}×${stream.height}` : codec;
  }
  if (stream.channels === undefined) return codec;
  // The names read as lower case inside the line ("AAC stereo").
  const layout = channelLayout(stream.channels);
  return `${codec} ${stream.channels === 1 || stream.channels === 2 ? layout.toLocaleLowerCase(currentLocaleTag()) : layout}`;
}

/**
 * One line of what FFmpeg found and what the merge will write:
 * "H.264 1280×720 · AAC stereo · English: AAC 5.1 → MP4".
 */
export function mediaSummary(media: MediaAnalysis): string {
  const parts: string[] = [];
  for (const track of media.tracks) {
    const streams = track.streams.filter((stream) => stream.kind === 'video' || stream.kind === 'audio').map(mediaStreamLabel);
    if (streams.length === 0) continue;
    const label = streams.join(' · ');
    parts.push(track.trackType === 'audio' && track.name ? `${track.name}: ${label}` : label);
  }
  return `${parts.join(' · ')} → ${media.container.toUpperCase()}`;
}

/**
 * Extension of the file the task will produce: a progressive file keeps its own container; otherwise the
 * analysed container once known, else the one its format implies.
 */
export function outputExtension(task: DownloadTask): string {
  if (task.progressive) return `.${task.progressive.container}`;
  return task.media ? containerExtension(task.media.container) : extensionFor(task.output.format);
}

export interface StorageLine {
  text: string;
  /** Less than twice the reserve is free: downloads will stop soon. */
  low: boolean;
}

/** Disk use of the downloaded segments and the space left, from navigator.storage.estimate(). */
export function storageLine(estimate: StorageEstimateLike, reserveBytes: number): StorageLine | undefined {
  const free = freeBytesOf(estimate);
  if (free === undefined) return undefined;
  if (free < reserveBytes * 2) {
    return {
      text: t('storageLow', formatBytes(free), formatBytes(reserveBytes)),
      low: true,
    };
  }
  return { text: t('storageUsage', formatBytes(estimate.usage ?? 0), formatBytes(free)), low: false };
}

export interface OverallProgress {
  running: number;
  /** Undefined while the size of no running download is known, not even as an estimate. */
  percent: number | undefined;
  bytesPerSecond: number;
}

/**
 * The total bytes of a running download for the overall bar: an estimate, the declared size, or
 * bitrate x length. An estimate without the picture's size would overstate the percentage: not used.
 */
function totalBytesOf({ progress, progressive, selection }: DownloadTask): number | undefined {
  const estimate = progress && estimateSize(progress);
  // A partial estimate is a lower bound. Without samples of the picture it is far too low; without
  // those of the sound alone it is close, as it stays for the whole of many streams' picture.
  const main = progress?.tracks?.find((track) => track.trackId === 'main');
  const usable = estimate?.partial !== true || (main !== undefined && (main.declaredBytes !== undefined || main.segmentsDone >= MIN_SEGMENT_SAMPLES));
  const known = (usable ? estimate?.total : undefined) ?? progressive?.bytes;
  if (known !== undefined && known > 0) return known;
  const { bandwidth, durationSec } = selection;
  const guess = bandwidth !== undefined && durationSec !== undefined ? (bandwidth / 8) * durationSec : 0;
  // Already past the guess: it says nothing any more.
  return guess > (progress?.bytes ?? 0) ? guess : undefined;
}

/** Whether everything of a running download is in. */
const isAllIn = ({ progress }: DownloadTask): boolean => progress !== undefined && progress.segmentsTotal > 0 && progress.segmentsDone >= progress.segmentsTotal;

/**
 * Combined progress of the running downloads: bytes received of all their bytes (1.6.1), so a large
 * video counts for more than a small one. One without any idea of its size is left out of both. A
 * single download shows the percentage of its row.
 */
export function overallProgress(tasks: readonly DownloadTask[]): OverallProgress {
  // A recording from the player (1.3.0) has no percentage: it has its own row, not a place in this total.
  const running = tasks.filter((task) => task.status === 'downloading' && task.source.protocol !== 'player');
  const bytesPerSecond = running.reduce((sum, task) => sum + (task.progress?.bytesPerSecond ?? 0), 0);
  const [only] = running;
  if (only && running.length === 1) {
    const { progress } = only;
    // As in the row: nothing before the segments are counted, nor while the progress is that of an earlier run.
    return { running: 1, percent: progress && progress.segmentsTotal > 0 && !progress.stale ? progress.percent : undefined, bytesPerSecond };
  }
  let received = 0;
  let total = 0;
  for (const task of running) {
    const size = totalBytesOf(task);
    if (size === undefined) continue;
    received += Math.min(task.progress?.bytes ?? 0, size);
    total += size;
  }
  if (total === 0) return { running: running.length, percent: undefined, bytesPerSecond };
  // Floored like each task's own percentage; 100% only once everything is in, also what is left out here.
  const percent = running.every(isAllIn) ? 100 : Math.min(99.9, Math.floor((received / total) * 1000) / 10);
  return { running: running.length, percent, bytesPerSecond };
}

export type Tone = 'neutral' | 'progress' | 'accent' | 'success' | 'warning' | 'danger';

export interface StatusView {
  label: string;
  tone: Tone;
}

export function statusView(stream: DetectedStream): StatusView {
  switch (stream.status) {
    case 'pending':
      return { label: t('statusInspecting'), tone: 'progress' };
    case 'ready':
      return { label: t('statusReady'), tone: 'success' };
    case 'drm':
      return { label: t('statusDrm'), tone: 'danger' };
    case 'error':
      return { label: t('statusUnavailable'), tone: 'warning' };
  }
}

function encryptionLabel(kind: Exclude<EncryptionKind, 'none'>): string {
  switch (kind) {
    case 'aes-128':
      return 'AES-128';
    case 'sample-aes':
      return 'SAMPLE-AES';
    case 'cenc':
      return t('tagEncrypted');
  }
}

export interface MediaFacts {
  qualities?: string;
  codecs?: string;
  audio?: string;
  durationSec?: number;
}

const MAX_QUALITY_LABELS = 6;

function unique(values: readonly (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => value !== undefined))];
}

/** One-line facts about a parsed stream: qualities, codecs, audio tracks, duration. */
export function mediaFacts(stream: DetectedStream): MediaFacts {
  const facts: MediaFacts = {};
  const duration = stream.media?.durationSec ?? stream.durationHint;
  if (duration !== undefined && duration > 0) facts.durationSec = duration;
  const media = stream.media;
  if (!media) return facts;

  const labels = unique(media.variants.map(variantLabel));
  // A lone quality that names nothing says nothing: no line.
  const onlyUnnamed = media.variants.length > 0 && media.variants.every(isUnnamedQuality);
  if (labels.length > 0 && !onlyUnnamed) {
    const shown = labels.slice(0, MAX_QUALITY_LABELS);
    const more = labels.length - shown.length;
    facts.qualities = shown.join(' · ') + (more > 0 ? ` +${more}` : '');
  }
  const codecs = unique([
    ...media.variants.map((variant) => (variant.videoCodec ? codecDisplayName(variant.videoCodec) : undefined)),
    ...media.variants.map((variant) => (variant.audioCodec ? codecDisplayName(variant.audioCodec) : undefined)),
    // DASH declares audio codecs per audio track rather than per variant.
    ...media.audioTracks.map((track) => (track.codec ? codecDisplayName(track.codec) : undefined)),
  ]);
  if (codecs.length > 0) facts.codecs = codecs.join(' · ');
  if (media.audioTracks.length > 0) {
    // The same rendition is often listed once per bitrate group; show each name once.
    const names = unique(media.audioTracks.map((track) => track.name));
    // Names may contain commas ("Français, stéréo"), so separate them with slashes.
    facts.audio = tn('audioTrackNames', names.length, names.join(' / '));
  }
  return facts;
}

/** Secondary facts shown as small badges. */
export function streamTags(stream: DetectedStream): string[] {
  const tags: string[] = [];
  const manifest = stream.manifest;
  // Once qualities are listed, "Multi-quality" says nothing new.
  if (manifest?.role === 'master' && !stream.media) tags.push(t('tagMultiQuality'));
  if (manifest?.live) tags.push(t('tagLive'));
  if (manifest && manifest.encryption !== 'none' && stream.status !== 'drm') {
    tags.push(encryptionLabel(manifest.encryption));
  }
  // Shown only when the hidden ones are (1.1.0): why the junk filter hid it.
  if (stream.hidden !== undefined) tags.push(stream.hidden === 'ad-host' ? t('tagLikelyAd') : t('tagLikelyPreview'));
  return tags;
}

// ---------------------------------------------------------------------------
// v0.2.0: tiến độ chi tiết trong Queue, mục gọn trong Completed.
// ---------------------------------------------------------------------------

/** 19 → "~19 seconds", 290 → "~5 min", 4000 → "~1 h 7 min". */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 1.5) return tn('etaSeconds', 1);
  if (seconds < 59.5) return tn('etaSeconds', Math.round(seconds));
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return t('etaMinutes', minutes);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? t('etaHours', h) : t('etaHoursMinutes', h, m);
}

/** Kích thước kèm dấu hiệu ước lượng: "181 MB", "~181 MB", "~181 MB+" (cận dưới). */
export function formatEstimatedBytes(bytes: number, estimate: Pick<SizeEstimate, 'exact' | 'partial'>): string {
  return `${estimate.exact ? '' : '~'}${formatBytes(bytes)}${estimate.partial ? '+' : ''}`;
}

/** Sáu trạng thái người dùng thấy; `downloaded` (chờ FFmpeg) thuộc giai đoạn xử lý. */
export type TaskPhase = 'pending' | 'downloading' | 'processing' | 'completed' | 'failed' | 'cancelled';

export function taskPhase(status: TaskStatus): TaskPhase {
  switch (status) {
    case 'queued':
      return 'pending';
    case 'downloading':
      return 'downloading';
    case 'downloaded':
    case 'processing':
      return 'processing';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
  }
}

/** Label and tone of a phase's badge, in the language in effect. */
export function phaseView(phase: TaskPhase): StatusView {
  switch (phase) {
    case 'pending':
      return { label: t('phasePending'), tone: 'neutral' };
    case 'downloading':
      return { label: t('phaseDownloading'), tone: 'progress' };
    case 'processing':
      return { label: t('phaseProcessing'), tone: 'accent' };
    case 'completed':
      return { label: t('phaseCompleted'), tone: 'success' };
    case 'failed':
      return { label: t('phaseFailed'), tone: 'danger' };
    case 'cancelled':
      return { label: t('phaseCancelled'), tone: 'warning' };
  }
}

/** Các con số hiển thị cho một lượt tải mạng. */
export interface DownloadStats {
  /** 0–100 theo số segment (như engine báo). */
  percent: number;
  /** "74 / 368 segments". */
  segments: string;
  /** "36.4 MB / ~181 MB" — hoặc chỉ "36.4 MB" khi chưa ước lượng được. */
  size: string;
  /** "~145 MB"; không có khi chưa ước lượng được hoặc đã xong. */
  remaining?: string;
  /** "7.4 MB/s"; "Stalled" khi không nhận được dữ liệu. */
  speed: string;
  /** "~19 seconds"; chỉ khi đủ dữ liệu. */
  eta?: string;
  retries?: string;
  /** "40 reused": segment của lần chạy trước được dùng lại. */
  reused?: string;
  /** Giải thích khi tổng là cận dưới. */
  note?: string;
  stalled: boolean;
}

/**
 * Thông số tải của một task đang chạy. `now`: thời điểm hiển thị (popup
 * cập nhật mỗi giây); `reportedAt`: thời điểm báo cáo cuối (task.updatedAt).
 */
export function downloadStats(progress: TaskProgress, timing: { now: number; reportedAt: number }): DownloadStats {
  const estimate = estimateDownload(progress, timing);
  const size = estimate.size;
  const stats: DownloadStats = {
    percent: progress.percent,
    segments: t('taskSegments', progress.segmentsDone, progress.segmentsTotal),
    size: size && size.remaining > 0 ? `${formatBytes(progress.bytes)} / ${formatEstimatedBytes(size.total, size)}` : formatBytes(progress.bytes),
    speed: estimate.stalled ? t('statStalled') : formatSpeed(estimate.bytesPerSecond),
    stalled: estimate.stalled,
  };
  if (size && size.remaining > 0) stats.remaining = formatEstimatedBytes(size.remaining, size);
  if (size?.partial) stats.note = t('estimatePartialNote');
  if (estimate.etaSec !== undefined) stats.eta = `${formatEta(estimate.etaSec)}${size?.partial ? '+' : ''}`;
  if (progress.retries > 0) stats.retries = tn('retryCount', progress.retries);
  if (progress.resumedSegments) stats.reused = t('reusedCount', progress.resumedSegments);
  return stats;
}

/**
 * Nhãn gọn cho ô chọn chất lượng: "1080p", "720p60"; bitrate chỉ thêm khi
 * hai chất lượng trùng nhãn (vd. hai bản 720p) để vẫn phân biệt được. Bản không có tiếng ghi rõ
 * "1080p · no sound" (1.6.1), trừ khi còn đang kiểm tra (`soundPending`).
 */
export function qualityOptions(variants: readonly VariantSummary[], soundPending = false): { id: string; label: string }[] {
  const labels = variants.map(variantLabel);
  return variants.map((variant, index) => {
    const label = labels[index] ?? '';
    const shared = labels.filter((other) => other === label).length > 1;
    const name = shared && variant.bandwidth !== undefined && !variant.audioOnly ? `${label} · ${formatBitrate(variant.bandwidth)}` : label;
    return { id: variant.id, label: variant.silent === true && !soundPending ? t('qualityNoSound', name) : name };
  });
}

/** Tên bước FFmpeg, ngắn gọn, cho nhãn của thanh xử lý. */
export function processingStageLabel(processing: MediaProgress | undefined): string {
  switch (processing?.stage) {
    case undefined:
    case 'waiting':
      return t('stageWaiting');
    case 'preparing':
      return t('stageReading');
    case 'loading':
      return t('stageLoading');
    case 'analysing':
      return processing.steps > 1 ? t('stageAnalysingTrack', processing.step, processing.steps) : t('stageAnalysing');
    case 'merging':
      return t('stageMerging');
    case 'verifying':
      return t('stageVerifying');
    case 'saving':
      return t('stageSaving');
  }
}

/** "1080p · English · 12:14" của một task (đi sau nhãn giao thức). */
export function taskMeta(task: DownloadTask): string {
  return [
    task.selection.variantLabel,
    ...task.selection.audioTrackNames,
    task.selection.durationSec ? formatDuration(task.selection.durationSec) : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Nov 6, 2026" theo locale của trình duyệt. */
export function formatCompletedDate(epochMs: number, locale: string = currentLocaleTag()): string {
  return new Date(epochMs).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Chuẩn hoá để so sánh tiêu đề với tên file: bỏ phần mở rộng, hậu tố " (1)", ký tự không phải chữ/số. */
function comparable(text: string): string {
  return plainText(text.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/\s*\(\d+\)$/, ''))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Tên tự sinh bị cắt ở khoảng 80 ký tự: dài từ chừng này mà vẫn là phần đầu của tiêu đề thì chính là nó. */
const CUT_NAME_LENGTH = 40;

/** Tên file có nói thêm điều gì ngoài tiêu đề không (tên tự sinh = tiêu đề + chất lượng). */
export function fileNameAddsInfo(title: string, fileName: string): boolean {
  const name = comparable(fileName);
  const heading = comparable(title);
  const cut = name.replace(/\d{3,4}p\d*$/, '');
  if (cut.length >= CUT_NAME_LENGTH && heading.startsWith(cut)) return false;
  return name.length > 0 && !(heading.length > 0 && name.startsWith(heading));
}

export interface CompletedFacts {
  /** Dòng chính: độ phân giải · thời lượng · dung lượng file thật. */
  primary: string[];
  /** Dòng phụ: codec video · codec audio · container. */
  secondary: string[];
  /** Tên file khi nó khác tiêu đề (người dùng đặt tên riêng). */
  fileName?: string;
}

/**
 * Thông tin gọn của một video đã lưu. Độ phân giải, thời lượng và codec lấy
 * từ phân tích FFmpeg của chính dữ liệu đã tải; dung lượng là kích thước
 * file Chrome đã ghi (output.saved.bytes), không phải tổng byte segment.
 */
export function completedFacts(task: DownloadTask): CompletedFacts {
  const media = task.media;
  const streams = media?.tracks.flatMap((track) => track.streams) ?? [];
  const video = streams.find((stream) => stream.kind === 'video');
  const audioTracks = media?.tracks.filter((track) => track.streams.some((stream) => stream.kind === 'audio')) ?? [];
  const audio = audioTracks[0]?.streams.find((stream) => stream.kind === 'audio');

  let resolution = task.selection.variantLabel;
  if (video?.height !== undefined) {
    // An upright video saved before 1.6.1 goes by its height, as it was named then (its file too).
    const byHeight = task.selection.variantLabel.startsWith(`${video.height}p`);
    resolution = variantLabel({ width: byHeight ? undefined : video.width, height: video.height, frameRate: video.frameRate, audioOnly: false });
  }
  else if (media && !video && audio) resolution = t('qualityAudioOnly');
  const durations = media?.tracks.map((track) => track.durationSec ?? 0).filter((value) => value > 0) ?? [];
  const duration = durations.length > 0 ? Math.max(...durations) : task.selection.durationSec;

  const primary = [resolution];
  if (duration !== undefined && duration > 0) primary.push(formatDuration(duration));
  if (task.output.saved) primary.push(formatBytes(task.output.saved.bytes));

  const secondary: string[] = [];
  if (video) secondary.push(codecLabel(video.codec));
  if (audio) {
    const layout = audio.channels !== undefined ? channelLayout(audio.channels) : undefined;
    secondary.push([codecLabel(audio.codec), layout].filter(Boolean).join(' '));
  }
  if (audioTracks.length > 1) secondary.push(tn('completedAudioTracks', audioTracks.length));
  secondary.push(outputExtension(task).replace('.', '').toUpperCase());

  const facts: CompletedFacts = { primary, secondary };
  const fileName = outputFileName(task);
  if (fileNameAddsInfo(task.source.title, fileName)) facts.fileName = fileName;
  return facts;
}

/** Where a stream's chosen subtitles go, from Settings (0.7.0). A progressive file is never merged: always files. */
export function subtitleDestination(protocol: TaskProtocol, mode: SubtitleMode, format: SubtitleFormat): string {
  const name = format === 'srt' ? 'SRT' : 'WebVTT';
  if (protocol === 'progressive' || mode === 'file') return t('subtitlesSaved', name);
  if (mode === 'embed') return t('subtitlesEmbedded');
  return t('subtitlesBoth', name);
}

/** A subtitle track of a saved video, for the Completed tab (0.7.0). */
export interface CompletedSubtitle {
  name: string;
  /** "in video", ".srt", "in video, .srt", "saving…" or "not saved" (in the language in effect). */
  where: string;
  /** Why its file was not saved. */
  error?: string;
}

/** The subtitles of a saved video: in the video file, saved next to it, or why not. */
export function completedSubtitles(task: DownloadTask): CompletedSubtitle[] {
  const chosen = task.selection.subtitles ?? [];
  return (task.output.subtitles ?? []).flatMap((entry) => {
    const track = chosen.find((candidate) => candidate.id === entry.trackId);
    let name = track?.name ?? entry.trackId;
    if (track?.forced === true && !/forced/i.test(name)) name += ` ${t('subtitleForced')}`;
    const extension = entry.saved ? /\.(\w+)$/.exec(entry.saved.path)?.[1] : undefined;
    const places = [entry.embedded ? t('subtitleWhereVideo') : '', entry.saved ? `.${extension ?? task.output.subtitleFormat ?? 'srt'}` : ''].filter(Boolean);
    if (entry.error !== undefined) {
      places.push(places.length > 0 ? t('subtitleFileNotSaved') : t('subtitleNotSaved'));
      return [{ name, where: joinNames(places), error: textOf(entry.error) }];
    }
    // A file still to come: a progressive file's subtitles are saved after the task completes.
    if (!entry.saved && (!entry.embedded || entry.url !== undefined || entry.downloadId !== undefined)) places.push(t('subtitleSaving'));
    return places.length > 0 ? [{ name, where: joinNames(places) }] : [];
  });
}

export interface CompletedSummary {
  count: number;
  /** Tổng dung lượng các file đã lưu (kích thước thật). */
  bytes: number;
  /** File không còn ở chỗ Chrome đã lưu. */
  missing: number;
}

/** Tóm tắt tab Completed. `exists`: downloadId → file còn tồn tại (từ chrome.downloads.search). */
export function completedSummary(tasks: readonly DownloadTask[], exists: ReadonlyMap<number, boolean>): CompletedSummary {
  let bytes = 0;
  let missing = 0;
  for (const task of tasks) {
    bytes += task.output.saved?.bytes ?? 0;
    if (task.output.downloadId !== undefined && exists.get(task.output.downloadId) === false) missing += 1;
  }
  return { count: tasks.length, bytes, missing };
}
