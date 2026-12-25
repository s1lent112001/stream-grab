import { memo, useCallback, useState, type ReactNode } from 'react';
import { DEFAULT_RESERVE_BYTES } from '@/core/download/storage-space';
import type { DownloadTask, TaskStatus } from '@/core/models/download-task';
import { describeError, formatPercent, t, textOf, tn, type MessageKey } from '@/shared/i18n/i18n';
import { sendToBackground } from '@/shared/messaging/client';
import { hostnameOf } from '@/shared/utils/url';
import { Badge, ProtocolBadge } from '../components/Badge';
import { InfoTip } from '../components/InfoTip';
import { ListClearedNote } from '../components/ListClearedNote';
import { BUTTON } from '../components/buttons';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { PosterTile } from '../components/PosterTile';
import { ProgressBar } from '../components/ProgressBar';
import {
  downloadStats,
  type DownloadStats,
  formatBytes,
  formatSpeed,
  mediaSummary,
  outputFileName,
  overallProgress,
  phaseView,
  processingLine,
  processingStageLabel,
  type StatusView,
  storageLine,
  taskMeta,
  taskPhase,
  taskProgressLine,
} from '../format';
import { useLocale } from '../hooks/useLocale';
import { useNow } from '../hooks/useNow';
import { taskPreview } from '../previews';
import { isPlayerRecording, recordingEndNote, recordingLine, recordingNotes, recordingQualityNote } from '../recording';
import { useSavedFiles } from '../hooks/useSavedFiles';
import { useSettings } from '../hooks/useSettings';
import { useShowInFolder } from '../hooks/useShowInFolder';
import { useStorageEstimate } from '../hooks/useStorageEstimate';

export type Action = 'cancel' | 'stop' | 'retry' | 'mkv' | 'remove' | 'show' | 'dismiss';

/** Which buttons a task offers. Retry would fail again for MP4-incompatible tracks: Save as MKV takes its place. */
function actionsFor(task: DownloadTask): Action[] {
  if (task.status === 'failed' && task.failureReason === 'mp4-unsupported') return ['mkv', 'remove'];
  switch (task.status) {
    case 'queued':
    case 'downloaded':
      return ['remove'];
    case 'downloading':
      // A recording keeps what it has when stopped; Cancel discards it.
      return isPlayerRecording(task) && task.progress?.recording?.state !== 'stopping' ? ['stop', 'cancel'] : ['cancel'];
    case 'processing':
      return ['cancel'];
    case 'completed':
      return ['show', 'dismiss'];
    case 'failed':
    case 'cancelled':
      return ['retry', 'remove'];
  }
}

const ACTION_LABELS: Record<Action, MessageKey> = {
  cancel: 'actionCancel',
  stop: 'actionStop',
  retry: 'actionRetry',
  mkv: 'actionSaveMkv',
  remove: 'actionRemove',
  show: 'actionShowInFolder',
  dismiss: 'actionClear',
};

/** Retry và Save as MKV là hành động chính (nền cam); Show in folder là nút tải viền cam; còn lại là nút viền. */
function actionClass(action: Action): string {
  if (action === 'retry' || action === 'mkv' || action === 'stop') return BUTTON.primary;
  if (action === 'show') return BUTTON.download;
  return BUTTON.secondary;
}

function Actions({ task, missing, onAction }: { task: DownloadTask; missing: boolean; onAction: (task: DownloadTask, action: Action) => void }) {
  // A file that is gone cannot be shown.
  const actions = actionsFor(task).filter((action) => action !== 'show' || !missing);
  return (
    <span className="ml-auto flex shrink-0 gap-1.5">
      {actions.map((action) => (
        <button
          key={action}
          type="button"
          onClick={() => {
            onAction(task, action);
          }}
          aria-label={t('actionAria', t(ACTION_LABELS[action]), task.source.title)}
          className={actionClass(action)}
        >
          {action === 'show' && <Icon name="download" />}
          {t(ACTION_LABELS[action])}
        </button>
      ))}
    </span>
  );
}

/** Một ô số liệu: nhãn mờ + giá trị. */
function Stat({ label, children, title }: { label?: string; children: ReactNode; title?: string | undefined }) {
  return (
    <span title={title}>
      {label && <span className="text-muted">{label} </span>}
      <span className="text-ink">{children}</span>
    </span>
  );
}

/** Nối các phần của dòng kỹ thuật bằng " · " (bỏ phần trống); chỉ xuống dòng giữa các phần. */
function joined(parts: ReactNode[]): ReactNode[] {
  return parts.filter(Boolean).flatMap((part, index) => {
    const item = (
      // Thứ tự các phần cố định: chỉ số làm key được.
      <span key={index} className="whitespace-nowrap">
        {part}
      </span>
    );
    return index === 0 ? [item] : [' · ', item];
  });
}

/**
 * Tiến độ tải mạng: thanh, rồi phần trăm + ETA + tốc độ, rồi dòng kỹ thuật (segment, dung lượng).
 * Không có `stats`: đang đọc danh sách segment, hoặc tiến độ mang từ lần chạy trước chưa được xác nhận.
 */
function DownloadBody({ task, stats, actions }: { task: DownloadTask; stats: DownloadStats | undefined; actions: ReactNode }) {
  if (!stats) {
    return (
      <div className="mt-1.5 flex items-center gap-2">
        <p className="min-w-0 flex-1 text-control text-muted">{taskProgressLine(task)}</p>
        {actions}
      </div>
    );
  }
  return (
    <>
      <div className="mt-2">
        <ProgressBar percent={stats.percent} kind={stats.stalled ? 'stalled' : 'download'} label={t('queueDownloadAria', task.source.title)} />
      </div>
      <div className="mt-1.5 flex items-center gap-2.5 text-control tabular-nums">
        <span className="text-percent text-ink">{formatPercent(stats.percent)}</span>
        <span className="min-w-0 flex-1 truncate" title={stats.note}>
          <Stat label={t('queueEta')}>{stats.eta ?? '—'}</Stat>
          <span className="text-muted"> · </span>
          {/* Đơn vị (MB/s) đã nói đây là tốc độ; nhãn chỉ dành cho trình đọc màn hình, để chừa chỗ. */}
          <span className="sr-only">{t('queueSpeed')} </span>
          <span className="text-muted">{stats.speed}</span>
        </span>
        {actions}
      </div>
      <p className="mt-1 text-tech text-muted tabular-nums">
        {joined([
          // A progressive file (0.3.0) has no segments to count.
          task.progressive ? undefined : stats.segments,
          stats.reused && (
            <span key="reused" title={t('queueReusedTip', stats.reused)}>
              {stats.reused}
            </span>
          ),
          <span key="size" title={stats.note}>
            {stats.size}
          </span>,
          stats.remaining && (
            <span key="remaining" title={stats.note}>
              {t('queueRemaining', stats.remaining)}
            </span>
          ),
          stats.retries && (
            <span key="retries" className="text-warning">
              {stats.retries}
            </span>
          ),
        ])}
      </p>
    </>
  );
}

/** A recording from the player (1.3.0): time and size recorded so far, Stop, and what the player is doing. */
function RecordingBody({ task, actions }: { task: DownloadTask; actions: ReactNode }) {
  const notes = recordingNotes(task);
  return (
    <>
      <div className="mt-1.5 flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-control text-ink tabular-nums">{recordingLine(task)}</p>
        {actions}
      </div>
      {notes.length > 0 && (
        <p className="mt-1 flex flex-wrap items-center gap-1.5">
          {notes.map((note) => (
            <span key={note.text} className="inline-flex items-center gap-0.5">
              <Badge tone={note.warn ? 'warning' : 'neutral'}>{note.text}</Badge>
              {note.info && <InfoTip label={t('recInfoLabel', note.text)} text={note.info} />}
            </span>
          ))}
        </p>
      )}
      <p className="mt-1 text-tech text-muted">
        {t('recKeepOpen')}
      </p>
    </>
  );
}

/** Xử lý FFmpeg, tách khỏi tiến độ tải: thanh riêng của FFmpeg, bước đang chạy, rồi "đã tải xong". */
function ProcessingBody({ task, actions }: { task: DownloadTask; actions: ReactNode }) {
  const progress = task.progress;
  const waiting = task.status === 'downloaded';
  const percent = waiting ? 0 : (task.processing?.percent ?? 0);
  return (
    <>
      <div className="mt-2">
        <ProgressBar percent={percent} kind="processing" label={t('queueProcessingAria', task.source.title)} />
      </div>
      <div className="mt-1.5 flex items-center gap-2.5 text-control">
        <span className="min-w-0 flex-1 truncate text-muted" title={processingLine(task.processing)}>
          {waiting ? t('stageWaiting') : processingStageLabel(task.processing)}
        </span>
        {/* Đứng trước trên màn hình, sau tên bước trong DOM ("Merging tracks, 63%"). */}
        {!waiting && task.processing && <span className="order-first text-percent text-ink tabular-nums">{percent}%</span>}
        {actions}
      </div>
      {progress && progress.segmentsTotal > 0 && (
        <p className="mt-1 flex items-center gap-1 text-tech text-muted tabular-nums">
          <Icon name="tick" className="size-3.5 text-success" />
          {t('queueDownloadedSegments', progress.segmentsTotal, formatBytes(progress.bytes))}
        </p>
      )}
      <p className="text-tech text-muted">
        {task.media ? <span title={task.media.containerReason === undefined ? undefined : textOf(task.media.containerReason)}>{mediaSummary(task.media)}</span> : <span>{processingLine(task.processing)}</span>}
      </p>
    </>
  );
}

/**
 * One task. Memoised (1.4.0): the popup keeps the object of a task that did not change (useTasks), so a
 * progress report re-renders only its own row. The one-second clock runs only in a row that is
 * downloading, to show it stalled when no report comes.
 */
interface TaskRowProps {
  task: DownloadTask;
  /** A finished task whose saved file is gone (1.6.2). */
  missing?: boolean;
  onAction: (task: DownloadTask, action: Action) => void;
}

const TaskRow = memo(function TaskRow({ task, missing = false, onAction }: TaskRowProps) {
  // Memoised: a switch of language must re-render it too (1.5.0).
  useLocale();
  const phase = taskPhase(task.status);
  const recording = isPlayerRecording(task);
  // Mỗi giây khi đang tải: nhận ra lượt tải đứng yên dù engine không báo gì.
  const now = useNow(1000, phase === 'downloading' && !recording);
  const actions = <Actions task={task} missing={missing} onAction={onAction} />;
  const tooltip = t('queueRowTip', task.source.title, outputFileName(task));
  const host = hostnameOf(task.source.pageUrl) || hostnameOf(task.source.manifestUrl);
  const meta = taskMeta(task);
  const progress = task.progress;
  const stats =
    phase === 'downloading' && progress?.segmentsTotal && !progress.stale ? downloadStats(progress, { now, reportedAt: task.updatedAt }) : undefined;
  // Trạng thái luôn có chữ (màu không bao giờ là tín hiệu duy nhất); đứng yên thì "Stalled".
  const view: StatusView & { title?: string } = missing
    ? { label: t('completedFileMissing'), tone: 'warning', title: t('completedFileMissingTip') }
    : stats?.stalled
    ? { label: t('statStalled'), tone: 'warning' }
    : recording && phase === 'downloading'
      ? { label: task.progress?.recording?.state === 'stopping' ? t('queueStoppingBadge') : t('queueRecordingBadge'), tone: 'progress' }
      : phaseView(phase);
  const attention = phase === 'failed' || phase === 'cancelled';

  let body: ReactNode;
  if (phase === 'downloading' && recording) body = <RecordingBody task={task} actions={actions} />;
  else if (phase === 'downloading') body = <DownloadBody task={task} stats={stats} actions={actions} />;
  else if (phase === 'processing') body = <ProcessingBody task={task} actions={actions} />;
  else if (attention) body = <div className="mt-2 flex justify-end">{actions}</div>;
  else {
    body = (
      <div className="mt-1.5 flex items-center gap-2">
        <p className="min-w-0 flex-1 text-control text-muted tabular-nums">{taskProgressLine(task)}</p>
        {actions}
      </div>
    );
  }

  return (
    <li className="flex gap-2.5 px-4 pt-2.5 pb-3">
      <PosterTile
        host={host}
        state={phase === 'failed' ? 'failed' : phase === 'completed' && !missing ? 'done' : 'play'}
        preview={taskPreview(task)}
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-title text-ink" title={tooltip}>
          {task.source.title}
        </p>
        <p className="mt-0.5 flex min-w-0 items-center gap-2 text-meta text-muted">
          <span className="min-w-0 flex-1 truncate">
            <ProtocolBadge protocol={task.source.protocol} container={(task.progressive ?? task.files?.video)?.container} />
            {meta && ` · ${meta}`}
          </span>
          <Badge tone={view.tone} title={view.title}>
            {view.label}
          </Badge>
        </p>
        {/* Lý do lỗi đứng ngay dưới dòng tên, trước Retry/Remove. */}
        {recording && phase === 'processing' && (recordingEndNote(task) || recordingQualityNote(task)) && (
          <p className="mt-1 text-meta text-muted">
            {recordingEndNote(task)}
            {recordingQualityNote(task) && (
              <>
                {' '}
                <InfoTip label={t('recInfoLabel', tn('recNoteQuality', 1))} text={recordingQualityNote(task)!} />
              </>
            )}
          </p>
        )}
        {attention && task.statusMessage && (
          <p className={`mt-2 rounded-field px-2.5 py-[7px] text-meta ${phase === 'failed' ? 'bg-danger-surface text-danger' : 'bg-surface text-muted'}`}>
            {textOf(task.statusMessage)}
          </p>
        )}
        {body}
        {!attention && task.statusMessage && phase !== 'processing' && <p className="mt-1.5 text-meta text-muted">{textOf(task.statusMessage)}</p>}
      </div>
    </li>
  );
});

/** Overall progress across running downloads: one line, the label, the bar, then the speed (1.4.1). */
function Summary({ tasks }: { tasks: DownloadTask[] }) {
  const { running, percent, bytesPerSecond } = overallProgress(tasks);
  if (running === 0) return null;
  return (
    <div className="mx-3 mt-2 mb-1.5 flex items-center gap-3.5 rounded-row bg-surface px-3.5 py-[11px] tabular-nums">
      <p className="min-w-0 truncate">
        <span className="font-bold text-ink">
          {tn('queueSummary', running)}
        </span>
        <span className="text-muted"> · {percent === undefined ? t('queuePreparing') : formatPercent(percent)}</span>
      </p>
      <ProgressBar percent={percent ?? 0} label={t('queueOverallAria')} className="min-w-18 flex-1 bg-bg" />
      <span className="shrink-0 text-muted">{formatSpeed(bytesPerSecond)}</span>
    </div>
  );
}

/** Disk use of the stored segments and the space left; warns before downloads stop for lack of space. */
function StorageFooter({ tasks }: { tasks: DownloadTask[] }) {
  // Measured again when a task changes status or stores another 32 MB, not on every progress report.
  const refreshKey = tasks.map((task) => `${task.status}:${Math.floor((task.progress?.bytes ?? 0) / 2 ** 25)}`).join(',');
  const estimate = useStorageEstimate(refreshKey);
  const line = estimate ? storageLine(estimate, DEFAULT_RESERVE_BYTES) : undefined;
  if (!line) return null;
  return (
    <p
      role={line.low ? 'alert' : undefined}
      className={`border-t border-line px-4 py-2 text-meta tabular-nums ${line.low ? 'bg-warning-surface text-warning' : 'text-muted'}`}
    >
      {line.text}
    </p>
  );
}

function SectionHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-[34px] items-center pt-2 pr-2 pl-4">
      <h2 className="font-bold text-muted">{title}</h2>
      {children}
    </div>
  );
}

const IN_QUEUE: readonly TaskStatus[] = ['processing', 'downloading', 'downloaded', 'queued'];
const ATTENTION: readonly TaskStatus[] = ['failed', 'cancelled'];

export function QueuePage({ tasks }: { tasks: DownloadTask[] | null }) {
  const [error, setError] = useState<string | null>(null);
  const { settings, error: settingsError } = useSettings();
  const exists = useSavedFiles((tasks ?? []).filter((task) => task.status === 'completed' && !task.dismissed));
  const { cleared, show } = useShowInFolder();
  const send = useCallback((action: Exclude<Action, 'show'>, taskIds: string[]) => {
    setError(null);
    const request =
      action === 'cancel'
        ? sendToBackground('downloads/cancel', { taskIds })
        : action === 'stop'
          ? sendToBackground('downloads/stop', { taskIds })
          : action === 'retry'
          ? sendToBackground('downloads/retry', { taskIds })
          : action === 'mkv'
            ? sendToBackground('downloads/save-as-mkv', { taskIds })
            : action === 'dismiss'
            ? sendToBackground('downloads/dismiss', { taskIds })
            : sendToBackground('downloads/remove', { taskIds });
    request.catch((cause: unknown) => {
      setError(describeError(cause));
    });
  }, []);
  // The same function on every render, so memoised rows are not re-rendered for it.
  const act = useCallback(
    (task: DownloadTask, action: Action) => {
      if (action === 'show') show(task);
      else send(action, [task.id]);
    },
    [send, show],
  );
  // 1.4.0: nothing until settings are read (or failed to be): "Remove finished tasks" decides
  // whether finished tasks are listed, so the list would flash "No downloads" first.
  if (tasks === null || (settings === null && settingsError === null)) return null;

  // Running first, then waiting; oldest first within each group (it is a queue).
  const inQueue = tasks
    .filter((task) => IN_QUEUE.includes(task.status))
    .sort((a, b) => IN_QUEUE.indexOf(a.status) - IN_QUEUE.indexOf(b.status) || a.createdAt - b.createdAt);
  const attention = tasks.filter((task) => ATTENTION.includes(task.status)).sort((a, b) => b.updatedAt - a.updatedAt);
  // Settings → "Remove finished tasks from the queue": completed videos are listed only under Completed.
  const finished =
    settings?.autoRemoveCompleted === false
      ? tasks.filter((task) => task.status === 'completed' && !task.dismissed).sort((a, b) => b.updatedAt - a.updatedAt)
      : [];

  const failed = attention.filter((task) => task.status === 'failed');

  const rows = (list: DownloadTask[]) => (
    <ul>
      {list.map((task) => (
        <TaskRow key={task.id} task={task} missing={exists.get(task.id) === false} onAction={act} />
      ))}
    </ul>
  );

  return (
    <div className="flex h-full flex-col">
      <Summary tasks={tasks} />
      {error && (
        <p role="alert" className="mx-3 mt-2 flex items-start gap-2 rounded-field bg-danger-surface py-2 pr-1.5 pl-3 text-meta text-danger">
          <span className="flex-1 py-0.5">{error}</span>
          <button
            type="button"
            onClick={() => {
              setError(null);
            }}
            aria-label={t('queueDismissAria')}
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-bg"
          >
            <Icon name="close" className="size-3.5" />
          </button>
        </p>
      )}
      {cleared !== null && <ListClearedNote body={cleared} />}
      {inQueue.length === 0 && attention.length === 0 && finished.length === 0 ? (
        <EmptyState title={t('queueEmptyTitle')} icon="queue">
          {t('queueEmptyBody')}
        </EmptyState>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-1">
          {rows(inQueue)}
          {attention.length > 0 && (
            <>
              <SectionHeader title={t('queueFailedHeading')}>
                {/* E.g. after freeing disk space: every failed download continues where it stopped. */}
                {failed.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      send('retry', failed.map((task) => task.id));
                    }}
                    className={`${BUTTON.link} ml-auto`}
                  >
                    {t('queueRetryAll', failed.length)}
                  </button>
                )}
              </SectionHeader>
              {rows(attention)}
            </>
          )}
          {finished.length > 0 && (
            <>
              <SectionHeader title={t('queueFinished')}>
                <button
                  type="button"
                  onClick={() => {
                    send('dismiss', finished.map((task) => task.id));
                  }}
                  className={`${BUTTON.link} ml-auto`}
                >
                  {t('queueClearAll')}
                </button>
              </SectionHeader>
              {rows(finished)}
            </>
          )}
        </div>
      )}
      <StorageFooter tasks={tasks} />
    </div>
  );
}
