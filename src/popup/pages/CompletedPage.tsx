import { Fragment, useRef, useState } from 'react';
import type { DownloadTask } from '@/core/models/download-task';
import { describeError, t, textOf, tn } from '@/shared/i18n/i18n';
import { sendToBackground } from '@/shared/messaging/client';
import { hostnameOf } from '@/shared/utils/url';
import { Badge, ProtocolBadge } from '../components/Badge';
import { BUTTON } from '../components/buttons';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { InfoTip } from '../components/InfoTip';
import { Menu } from '../components/Menu';
import { PosterTile } from '../components/PosterTile';
import { completedFacts, completedSubtitles, completedSummary, completedTasks, formatBytes, formatCompletedDate, formatSavedAt, outputFileName } from '../format';
import { useSavedFiles } from '../hooks/useSavedFiles';
import { taskPreview } from '../previews';
import { recordingEndNote, recordingQualityNote } from '../recording';
import { showSavedFile } from './QueuePage';

function CompletedRow({ task, exists, onRemove }: { task: DownloadTask; exists: boolean | undefined; onRemove: (task: DownloadTask) => void }) {
  const saved = task.output.saved;
  const facts = completedFacts(task);
  const subtitles = completedSubtitles(task);
  const fileName = outputFileName(task);
  const missing = exists === false;
  const savedAt = saved?.savedAt ?? task.updatedAt;
  const host = hostnameOf(task.source.pageUrl) || hostnameOf(task.source.manifestUrl);
  return (
    <li className="flex gap-2.5 px-4 pt-2.5 pb-3">
      {/* File đã mất thì không có dấu tích "đã lưu"; chip "File missing" nói rõ. */}
      <PosterTile host={host} state={missing ? 'play' : 'done'} preview={taskPreview(task)} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-title text-ink" title={`${task.source.title}\n${saved?.path ?? fileName}`}>
          {task.source.title}
        </p>
        {facts.fileName && (
          <p className="mt-0.5 truncate text-meta text-muted" title={saved?.path}>
            {t('completedSavedAs', facts.fileName)}
          </p>
        )}
        <p className="mt-1 truncate text-control text-ink tabular-nums">
          <ProtocolBadge protocol={task.source.protocol} container={(task.progressive ?? task.files?.video)?.container} />
          {facts.primary.length > 0 && ` · ${facts.primary.join(' · ')}`}
        </p>
        {facts.secondary.length > 0 && (
          <p className="truncate text-tech text-muted" title={task.media?.containerReason === undefined ? undefined : textOf(task.media.containerReason)}>
            {facts.secondary.join(' · ')}
          </p>
        )}
        {(recordingEndNote(task) || recordingQualityNote(task)) && (
          <p className="text-tech text-muted">
            {recordingEndNote(task)}
            {recordingQualityNote(task) && (
              <>
                {' '}
                <InfoTip label={t('recInfoLabel', tn('recNoteQuality', 1))} text={recordingQualityNote(task)!} />
              </>
            )}
          </p>
        )}
        {subtitles.length > 0 && (
          <p
            className="truncate text-tech text-muted"
            title={subtitles.map((subtitle) => `${subtitle.name}: ${subtitle.where}${subtitle.error ? ` (${subtitle.error})` : ''}`).join('\n')}
          >
            {t('completedSubtitlesLabel')}{' '}
            {subtitles.map((subtitle, index) => (
              <Fragment key={`${subtitle.name}-${index}`}>
                {index > 0 && ', '}
                <span className={subtitle.error ? 'text-warning' : undefined}>
                  {subtitle.name} ({subtitle.where})
                </span>
              </Fragment>
            ))}
          </p>
        )}
        <div className="mt-1 flex items-center gap-2">
          <p className="flex min-w-0 flex-1 items-center gap-1.5 text-tech text-muted">
            <span className="truncate" title={formatSavedAt(savedAt)}>
              {formatCompletedDate(savedAt)}
            </span>
            {missing && (
              <Badge tone="warning" title={t('completedFileMissingTip')}>
                {t('completedFileMissing')}
              </Badge>
            )}
          </p>
          <span className="flex shrink-0 items-center gap-1">
            {!missing && task.output.downloadId !== undefined && (
              <button
                type="button"
                onClick={() => {
                  showSavedFile(task);
                }}
                aria-label={t('completedShowAria', fileName)}
                className={BUTTON.download}
              >
                <Icon name="download" />
                {t('actionShowInFolder')}
              </button>
            )}
            <Menu
              label={t('completedMoreAria', task.source.title)}
              items={[
                {
                  label: t('completedRemoveItem'),
                  title: t('completedRemoveItemTip'),
                  onSelect: () => {
                    onRemove(task);
                  },
                },
              ]}
            />
          </span>
        </div>
      </div>
    </li>
  );
}

/**
 * Saved videos: what each file is, its real size, and a way to find it.
 * Removing entries (one, those whose file is missing, or all after a
 * confirmation) never deletes a file.
 */
export function CompletedPage({ tasks }: { tasks: DownloadTask[] | null }) {
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const removeAllButton = useRef<HTMLButtonElement>(null);
  const completed = completedTasks(tasks ?? []);
  const saved = completed.filter((task) => task.output.downloadId !== undefined);
  const exists = useSavedFiles(
    saved.map((task) => task.output.downloadId ?? 0),
    saved.length === 0 ? undefined : Math.min(...saved.map((task) => task.createdAt)),
  );
  if (tasks === null) return null;
  if (completed.length === 0) {
    return (
      <EmptyState title={t('completedEmptyTitle')} icon="done">
        {t('completedEmptyBody')}
      </EmptyState>
    );
  }
  const summary = completedSummary(completed, exists);
  const remove = (taskIds: string[]) => {
    setError(null);
    sendToBackground('downloads/remove', { taskIds }).catch((cause: unknown) => {
      setError(describeError(cause));
    });
  };
  const missingIds = completed.flatMap((task) =>
    task.output.downloadId !== undefined && exists.get(task.output.downloadId) === false ? [task.id] : [],
  );
  const closeDialog = () => {
    setConfirming(false);
    removeAllButton.current?.focus();
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1.5 py-[9px] pr-2 pl-4 text-muted tabular-nums">
        <span className="font-bold text-ink">
          {tn('completedCount', summary.count)}
        </span>
        <span aria-hidden>·</span>
        <span title={t('completedTotalTip')}>{formatBytes(summary.bytes)}</span>
        <span className="ml-auto flex items-center gap-1">
          {missingIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                remove(missingIds);
              }}
              title={t('completedRemoveMissingTip')}
              className={BUTTON.ghost}
            >
              <span className="text-warning">{t('completedRemoveMissing', missingIds.length)}</span>
            </button>
          )}
          <button
            ref={removeAllButton}
            type="button"
            onClick={() => {
              setConfirming(true);
            }}
            title={t('completedRemoveAllTip')}
            className={BUTTON.ghost}
          >
            {t('completedRemoveAll')}
          </button>
        </span>
      </div>
      {error && (
        <p role="alert" className="mx-3 mb-1 rounded-field bg-danger-surface px-3 py-2 text-meta text-danger">
          {error}
        </p>
      )}
      <ul className="min-h-0 flex-1 overflow-y-auto pb-1">
        {completed.map((task) => (
          <CompletedRow
            key={task.id}
            task={task}
            exists={task.output.downloadId !== undefined ? exists.get(task.output.downloadId) : undefined}
            onRemove={(entry) => {
              remove([entry.id]);
            }}
          />
        ))}
      </ul>
      {confirming && (
        <ConfirmDialog
          title={t('completedConfirmTitle')}
          confirmLabel={t('completedRemoveAll')}
          onCancel={closeDialog}
          onConfirm={() => {
            setConfirming(false);
            remove(completed.map((task) => task.id));
          }}
        >
          {tn('completedConfirmBody', summary.count)}
        </ConfirmDialog>
      )}
    </div>
  );
}
