import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { isBlockedUrl } from '@/core/detection/blocked-sites';
import { listedStreams } from '@/core/detection/junk-filter';
import { extensionFor } from '@/core/download/file-name';
import type { DetectedStream } from '@/core/models/detected-stream';
import { describeError, currentLocaleTag, t, textOf, tn } from '@/shared/i18n/i18n';
import { sendToBackground } from '@/shared/messaging/client';
import { parseSubtitleLanguages } from '@/shared/settings/settings';
import { parseHttpUrl } from '@/shared/utils/url';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { RecordSection } from '../components/RecordSection';
import { SelectionBar } from '../components/SelectionBar';
import { StreamCard } from '../components/StreamCard';
import { useActiveTab } from '../hooks/useActiveTab';
import { useDetections } from '../hooks/useDetections';
import { useSettings } from '../hooks/useSettings';
import { useWatched, watchedFirst } from '../hooks/useWatched';
import { streamLabel } from '../format';
import {
  defaultChoice,
  downloadAvailability,
  selectAllState,
  toRequest,
  type StreamChoice,
  savedExtension,
  withCurrentName,
} from '../selection';

interface DetectedPageProps {
  onShowQueue: () => void;
  /**
   * "N hidden · Show" (1.1.0): the ads and previews are listed too. Kept by the popup (App) so it
   * lasts until the popup closes; without these props the page keeps it itself.
   */
  showHidden?: boolean;
  onShowHiddenChange?: (show: boolean) => void;
  /**
   * Gọi sau khi các video đã vào hàng đợi, với ô poster (đang thấy được) của chúng: điểm xuất phát
   * của hiệu ứng gắp. Gọi sau khi React đã vẽ lại để vị trí các ô là vị trí thật.
   */
  onQueued?: (tiles: HTMLElement[]) => void;
  /** Gọi ngay khi bấm Download, trước khi task xuất hiện: để giữ số đếm Queue lại. */
  onQueueing?: () => void;
  /** Gọi khi lượt Download không tạo được task nào (lỗi hoặc tất cả thất bại): thả số đếm. */
  onQueueAborted?: () => void;
}

interface Feedback {
  queued: number;
  failed: number;
}

/** The text with its number (as the language writes it) in bold; as it is when the number is not found. */
function withBoldCount(text: string, count: number): ReactNode {
  const number = new Intl.NumberFormat(currentLocaleTag()).format(count);
  const at = text.indexOf(number);
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <span className="font-semibold text-ink tabular-nums">{number}</span>
      {text.slice(at + number.length)}
    </>
  );
}

export function DetectedPage({ onShowQueue, onQueued, onQueueing, onQueueAborted, ...props }: DetectedPageProps) {
  const tab = useActiveTab();
  const tabId = tab.state === 'ready' ? tab.tabId : undefined;
  const detections = useDetections(tabId);
  const { settings, update } = useSettings();
  // With the filter on, the hidden ads and previews sit in their own folded section after the list
  // (1.2.2); "Select all" covers the list only.
  const filterOn = settings?.hideJunk ?? true;
  const watched = useWatched(tabId, detections.state === 'ready' ? listedStreams(detections.streams, filterOn) : undefined);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [choices, setChoices] = useState<Readonly<Record<string, StreamChoice>>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [ownShowHidden, setOwnShowHidden] = useState(false);
  const showHidden = props.showHidden ?? ownShowHidden;
  const setShowHidden = props.onShowHiddenChange ?? setOwnShowHidden;
  const list = useRef<HTMLDivElement>(null);
  /** Stream vừa vào hàng đợi, chờ lần vẽ tiếp theo để bay (thông báo phía trên làm các dòng dịch xuống). */
  const pendingGrab = useRef<readonly string[] | null>(null);
  useLayoutEffect(() => {
    const ids = pendingGrab.current;
    pendingGrab.current = null;
    const view = list.current;
    if (!ids || !view) return;
    const bounds = view.getBoundingClientRect();
    const tiles = [...view.querySelectorAll<HTMLElement>('[data-stream-id]')]
      .filter((row) => ids.includes(row.dataset.streamId ?? ''))
      .flatMap((row) => {
        const tile = row.querySelector<HTMLElement>('[data-poster]');
        return tile ? [tile] : [];
      })
      // Ô đã cuộn khỏi khung nhìn thì không bay; số đếm vẫn cập nhật.
      .filter((tile) => {
        const rect = tile.getBoundingClientRect();
        return rect.bottom > bounds.top && rect.top < bounds.bottom;
      });
    onQueued?.(tiles);
  });

  if (tab.state === 'unavailable') {
    return (
      <EmptyState title={t('detectedNoTab')} icon="off">
        {tab.error}
      </EmptyState>
    );
  }
  if (tab.state === 'loading' || detections.state === 'loading' || watched.waiting) return null;
  if (detections.state === 'error') {
    return (
      <EmptyState title={t('detectedReadError')} icon="error">
        {detections.error}
      </EmptyState>
    );
  }

  const mainStreams = watchedFirst(listedStreams(detections.streams, filterOn), watched.streamId);
  const hiddenStreams = filterOn ? detections.streams.filter((stream) => stream.hidden !== undefined) : [];
  const hiddenCount = hiddenStreams.length;
  const streams = showHidden ? [...mainStreams, ...hiddenStreams] : mainStreams;
  const preference = settings?.preferredResolution ?? 'highest';
  const extension = extensionFor(settings?.outputFormat ?? 'auto');
  const subtitles = {
    languages: parseSubtitleLanguages(settings?.subtitleLanguages ?? ''),
    mode: settings?.subtitleMode ?? 'file',
    format: settings?.subtitleFormat ?? 'srt',
  } as const;
  const availability = new Map(streams.map((stream) => [stream.id, downloadAvailability(stream)]));
  const selectableIds = streams.filter((stream) => availability.get(stream.id)?.ok).map((stream) => stream.id);
  const mainSelectableIds = mainStreams.filter((stream) => availability.get(stream.id)?.ok).map((stream) => stream.id);
  // Streams that disappeared or became unavailable drop out of the selection by themselves.
  const effectiveSelection = new Set(selectableIds.filter((id) => selected.has(id)));
  // Tiêu đề trùng nhau (vd. nhiều stream của cùng một trang): hiện tên file manifest để phân biệt.
  const labelCounts = new Map<string, number>();
  for (const stream of streams) labelCounts.set(streamLabel(stream), (labelCounts.get(streamLabel(stream)) ?? 0) + 1);
  const choiceOf = (stream: DetectedStream): StreamChoice | undefined => {
    const made = choices[stream.id];
    return made ? withCurrentName(stream, made) : defaultChoice(stream, preference, subtitles.languages);
  };

  const toggle = <T,>(set: ReadonlySet<T>, value: T, include: boolean): Set<T> => {
    const next = new Set(set);
    if (include) next.add(value);
    else next.delete(value);
    return next;
  };

  const startDownloads = (ids: readonly string[]) => {
    const requests = ids.flatMap((id) => {
      const stream = streams.find((candidate) => candidate.id === id);
      const choice = stream ? choiceOf(stream) : undefined;
      return stream && choice ? [toRequest(stream, choice)] : [];
    });
    if (requests.length === 0) return;
    setBusy(true);
    setFeedback(null);
    setActionError(null);
    onQueueing?.();
    sendToBackground('downloads/start', { requests })
      .then(
        (result) => {
          const queuedIds = new Set(result.created.map((entry) => entry.streamId));
          setFailures((previous) => {
            const next = { ...previous };
            for (const id of ids) delete next[id];
            for (const failure of result.failed) next[failure.streamId] = textOf(failure.message);
            return next;
          });
          setSelected((previous) => new Set([...previous].filter((id) => !queuedIds.has(id))));
          setExpanded((previous) => new Set([...previous].filter((id) => !queuedIds.has(id))));
          setFeedback({ queued: result.created.length, failed: result.failed.length });
          if (result.created.length > 0) pendingGrab.current = result.created.map((entry) => entry.streamId);
        },
        (error: unknown) => {
          setActionError(describeError(error));
        },
      )
      .finally(() => {
        setBusy(false);
        if (pendingGrab.current === null) onQueueAborted?.();
      });
  };

  const run = (action: Promise<unknown>) => {
    setActionError(null);
    action.catch((error: unknown) => {
      setActionError(describeError(error));
    });
  };
  const remove = (stream: DetectedStream) => {
    run(sendToBackground('detections/remove', { tabId: tab.tabId, streamId: stream.id }));
  };
  const clear = () => {
    setSelected(new Set());
    run(sendToBackground('detections/clear', { tabId: tab.tabId }));
  };

  const toggleHidden = () => {
    if (showHidden) {
      // Folded again: a hidden video ticked while shown must not come back ticked.
      const hiddenIds = new Set(hiddenStreams.map((stream) => stream.id));
      setSelected((previous) => new Set([...previous].filter((id) => !hiddenIds.has(id))));
    }
    setShowHidden(!showHidden);
  };

  const card = (stream: DetectedStream) => (
    <StreamCard
      key={stream.id}
      stream={stream}
      availability={availability.get(stream.id) ?? { ok: false, reason: '' }}
      selected={effectiveSelection.has(stream.id)}
      onSelect={(include) => {
        setSelected((previous) => toggle(previous, stream.id, include));
      }}
      choice={choiceOf(stream)}
      onChoiceChange={(choice) => {
        setChoices((previous) => ({ ...previous, [stream.id]: choice }));
      }}
      expanded={expanded.has(stream.id)}
      onToggleExpanded={() => {
        setExpanded((previous) => toggle(previous, stream.id, !previous.has(stream.id)));
      }}
      extension={savedExtension(stream, choiceOf(stream), extension)}
      subtitles={subtitles}
      onDownload={() => {
        startDownloads([stream.id]);
      }}
      busy={busy}
      error={failures[stream.id]}
      onRemove={remove}
      showSource={(labelCounts.get(streamLabel(stream)) ?? 0) > 1}
    />
  );

  const detectionOff = settings?.autoDetect === false;
  const httpPage = tab.url === undefined || parseHttpUrl(tab.url) !== null;
  const blockedPage = isBlockedUrl(tab.url);

  return (
    <div className="flex h-full flex-col">
      {detectionOff && !blockedPage && (
        <div className="mx-3 mt-2 flex items-center gap-3 rounded-field bg-warning-surface px-3 py-2 text-meta text-warning">
          <span className="flex-1">{t('detectedAutoOff')}</span>
          <button
            type="button"
            onClick={() => {
              update({ autoDetect: true });
            }}
            className="cursor-pointer font-semibold underline-offset-2 hover:underline"
          >
            {t('detectedTurnOn')}
          </button>
        </div>
      )}
      {actionError && (
        <p role="alert" className="mx-3 mt-2 rounded-field bg-danger-surface px-3 py-2 text-meta text-danger">
          {actionError}
        </p>
      )}
      {feedback && (
        <div
          role="status"
          className="mx-3 mt-2 flex items-center gap-3 rounded-field bg-success-surface px-3 py-2 text-meta text-success"
        >
          <span className="flex-1">
            {feedback.queued > 0 && tn('detectedQueued', feedback.queued)}
            {feedback.failed > 0 && ` ${tn('detectedNotQueued', feedback.failed)}`}
          </span>
          {feedback.queued > 0 && (
            <button type="button" onClick={onShowQueue} className="cursor-pointer font-semibold underline-offset-2 hover:underline">
              {t('detectedViewQueue')}
            </button>
          )}
        </div>
      )}

      {blockedPage ? (
        <EmptyState title={t('detectedBlockedTitle')} icon="off">
          {t('detectedBlockedBody')}
        </EmptyState>
      ) : mainStreams.length === 0 && hiddenCount === 0 ? (
        httpPage ? (
          <EmptyState title={t('detectedEmptyTitle')} icon="search">
            {t('detectedEmptyBody')}
          </EmptyState>
        ) : (
          <EmptyState title={t('detectedNothingTitle')} icon="off">
            {t('detectedNothingBody')}
          </EmptyState>
        )
      ) : (
        <>
          <SelectionBar
            total={mainStreams.length}
            selectable={selectableIds.length}
            selected={effectiveSelection.size}
            state={selectAllState(mainSelectableIds, effectiveSelection)}
            onSelectAll={(select) => {
              setSelected((previous) => {
                const next = new Set([...previous].filter((id) => !mainSelectableIds.includes(id)));
                if (select) for (const id of mainSelectableIds) next.add(id);
                return next;
              });
            }}
            onDownload={() => {
              startDownloads([...effectiveSelection]);
            }}
            onClear={clear}
            busy={busy}
          />
          <div ref={list} onPointerMove={watched.hold} onKeyDown={watched.hold} className="min-h-0 flex-1 overflow-y-auto pb-2">
            {mainStreams.length > 0 ? (
              <ul className="space-y-0.5">{mainStreams.map(card)}</ul>
            ) : (
              <p className="mx-4 mt-1 mb-2 text-ui leading-normal text-muted">
                {t('detectedOnlyJunk')}
              </p>
            )}
            {hiddenCount > 0 && (
              <section aria-labelledby="hidden-streams-toggle" className="mt-2 border-t border-line pt-2">
                <button
                  id="hidden-streams-toggle"
                  type="button"
                  aria-expanded={showHidden}
                  aria-controls="hidden-streams"
                  onClick={toggleHidden}
                  className="mx-3 flex w-[calc(100%-1.5rem)] cursor-pointer items-center gap-2 rounded-field px-2 py-2 text-left text-meta text-muted transition-colors duration-120 ease-out hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-strong"
                >
                  <Icon
                    name="chevron"
                    className={`size-[13px] shrink-0 transition-transform duration-150 motion-reduce:transition-none ${showHidden ? '' : '-rotate-90'}`}
                  />
                  <span className="flex-1">
                    {withBoldCount(tn('detectedHidden', hiddenCount), hiddenCount)}
                  </span>
                </button>
                <ul id="hidden-streams" hidden={!showHidden} className="mt-1 space-y-0.5">
                  {showHidden && hiddenStreams.map(card)}
                </ul>
              </section>
            )}
          </div>
        </>
      )}
      {!blockedPage && httpPage && tab.url !== undefined && (
        <RecordSection
          tabId={tab.tabId}
          liveHint={detections.streams.some((stream) => stream.manifest?.live === true)}
          onStarted={onShowQueue}
        />
      )}
    </div>
  );
}
