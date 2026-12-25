import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { isBlockedUrl } from '@/core/detection/blocked-sites';
import { listedStreams } from '@/core/detection/junk-filter';
import { splitList, type Shown } from '@/core/detection/feed';
import { extensionFor } from '@/core/download/file-name';
import { streamIdFor } from '@/core/detection/video-files';
import type { DetectedStream } from '@/core/models/detected-stream';
import { describeError, currentLocaleTag, formatNumber, t, textOf, tn } from '@/shared/i18n/i18n';
import { sendToBackground } from '@/shared/messaging/client';
import { parseSubtitleLanguages } from '@/shared/settings/settings';
import { EmptyState } from '../components/EmptyState';
import { FoldedSection } from '../components/FoldedSection';
import { RecordSection } from '../components/RecordSection';
import { SelectionBar } from '../components/SelectionBar';
import { StreamCard } from '../components/StreamCard';
import { useActiveTab } from '../hooks/useActiveTab';
import { useDetections } from '../hooks/useDetections';
import { useSettings } from '../hooks/useSettings';
import { useWatched } from '../hooks/useWatched';
import { streamLabel } from '../format';
import {
  choiceOfMovedRow,
  defaultChoice,
  downloadAvailability,
  movedRows,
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
  /** "Videos scrolled past" of a feed (1.6.1) opened; kept like `showHidden`. */
  showOlder?: boolean;
  onShowOlderChange?: (show: boolean) => void;
  /** What the last actions said (1.6.2): a Download may be answered after the user went to another tab. Kept like `showHidden`. */
  reply?: DownloadReply;
  onReplyChange?: Dispatch<SetStateAction<DownloadReply>>;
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

export interface DownloadReply {
  /** The tab and the list they were said on: they are shown nowhere else. */
  page: string;
  failures: Readonly<Record<string, string>>;
  feedback: Feedback | null;
  actionError: string | null;
}

export const NO_REPLY: DownloadReply = { page: '', failures: {}, feedback: null, actionError: null };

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

  // Once per opening (1.6.1): what the page keeps beside the videos on the screen. No answer changes nothing.
  useEffect(() => {
    if (tabId !== undefined) sendToBackground('detections/readPage', { tabId }).catch(() => undefined);
  }, [tabId]);

  const [ticked, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [choices, setChoices] = useState<Readonly<Record<string, StreamChoice>>>({});
  const [opened, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [ownReply, setOwnReply] = useState(NO_REPLY);
  const reply = props.reply ?? ownReply;
  const setReply = props.onReplyChange ?? setOwnReply;
  const [ownShowHidden, setOwnShowHidden] = useState(false);
  const showHidden = props.showHidden ?? ownShowHidden;
  const setShowHidden = props.onShowHiddenChange ?? setOwnShowHidden;
  const [ownShowOlder, setOwnShowOlder] = useState(false);
  const showOlder = props.showOlder ?? ownShowOlder;
  const setShowOlder = props.onShowOlderChange ?? setOwnShowOlder;
  /** The rows as they were when the user came to the list (1.6.1): newer videos of a feed move none. */
  const [shown, setShown] = useState<Shown>();
  const list = useRef<HTMLDivElement>(null);
  /** The newest list, for a reply that comes after some of its videos folded into others (1.6.2). */
  const streamsNow = useRef<readonly DetectedStream[]>([]);
  useLayoutEffect(() => {
    if (detections.state === 'ready') streamsNow.current = detections.streams;
  }, [detections]);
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

  // Not the address, which some players rewrite every second: a new list starts only with another page.
  const page = `${tab.tabId} ${detections.listStartedAt ?? ''}`;
  const { failures, feedback, actionError } = reply.page === page ? reply : NO_REPLY;
  const say = (change: (said: DownloadReply) => Partial<DownloadReply>) => {
    setReply((previous) => {
      const said = previous.page === page ? previous : { ...NO_REPLY, page };
      return { ...said, ...change(said) };
    });
  };
  const listed = listedStreams(detections.streams, filterOn);
  // A row that became part of another (1.6.1) keeps what the user did with it.
  const moved = movedRows(detections.streams, [...ticked, ...opened, ...Object.keys(choices), ...Object.keys(failures), ...(shown?.open ?? []), ...(shown?.older ?? [])]);
  const follow = (ids: ReadonlySet<string>): ReadonlySet<string> => (moved.size === 0 ? ids : new Set([...ids].map((id) => moved.get(id) ?? id)));
  const [selected, expanded] = [follow(ticked), follow(opened)];
  // The held order follows too, or a ticked row could drop into the folded section; open wins.
  const heldOpen = follow(new Set(shown?.open));
  const held = shown && { open: [...heldOpen], older: [...follow(new Set(shown.older))].filter((id) => !heldOpen.has(id)) };
  const { open: mainStreams, older: olderStreams } = splitList(listed, watched.streamId, held);
  const hiddenStreams = filterOn ? detections.streams.filter((stream) => stream.hidden !== undefined) : [];
  const hiddenCount = hiddenStreams.length;
  const streams = [...mainStreams, ...(showOlder ? olderStreams : []), ...(showHidden ? hiddenStreams : [])];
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
    const former = [...moved].find(([id, now]) => now === stream.id && choices[id] !== undefined)?.[0];
    const own = former === undefined ? undefined : choices[former];
    const made = choices[stream.id] ?? (former !== undefined && own ? choiceOfMovedRow(stream, former, own) : undefined);
    return made ? withCurrentName(stream, made) : defaultChoice(stream, preference, subtitles.languages);
  };

  /** Why a download did not start; its row may have become part of another while it waited for the sound (1.6.2). */
  const failureOf = (id: string): string | undefined => failures[id] ?? [...moved].flatMap(([former, now]) => (now === id ? (failures[former] ?? []) : []))[0];

  const toggle = <T,>(set: ReadonlySet<T>, value: T, include: boolean): Set<T> => {
    const next = new Set(set);
    if (include) next.add(value);
    else next.delete(value);
    return next;
  };

  /** The user is at the list: its order and what is folded stay until the popup closes. */
  const hold = () => {
    watched.hold();
    if (shown === undefined && mainStreams.length > 0) setShown({ open: mainStreams.map((stream) => stream.id), older: olderStreams.map((stream) => stream.id) });
  };

  const startDownloads = (ids: readonly string[]) => {
    const requests = ids.flatMap((id) => {
      const stream = streams.find((candidate) => candidate.id === id);
      const choice = stream ? choiceOf(stream) : undefined;
      return stream && choice ? [toRequest(stream, choice)] : [];
    });
    if (requests.length === 0) return;
    setBusy(true);
    say(() => ({ feedback: null, actionError: null }));
    onQueueing?.();
    sendToBackground('downloads/start', { requests })
      .then(
        (result) => {
          // The rows of now, not of the press: one of these videos may have become part of another.
          const moves = movedRows(streamsNow.current, ids);
          const rowOf = (id: string) => moves.get(id) ?? id;
          const asked = ids.map(rowOf);
          const queuedIds = new Set(result.created.map((entry) => rowOf(entry.streamId)));
          say((said) => {
            const next = { ...said.failures };
            for (const [former, now] of movedRows(streamsNow.current, Object.keys(next))) if (asked.includes(now)) delete next[former];
            for (const id of [...ids, ...asked]) delete next[id];
            for (const failure of result.failed) next[failure.streamId] = textOf(failure.message);
            return { failures: next, feedback: { queued: result.created.length, failed: result.failed.length } };
          });
          // A tick may be under an id that folded before the press.
          const stillWanted = (previous: ReadonlySet<string>) => {
            const now = movedRows(streamsNow.current, previous);
            return new Set([...previous].map((id) => now.get(id) ?? id).filter((id) => !queuedIds.has(id)));
          };
          setSelected(stillWanted);
          setExpanded(stillWanted);
          if (queuedIds.size > 0) pendingGrab.current = [...queuedIds];
        },
        (error: unknown) => {
          say(() => ({ actionError: describeError(error) }));
        },
      )
      .finally(() => {
        setBusy(false);
        if (pendingGrab.current === null) onQueueAborted?.();
      });
  };

  const run = (action: Promise<unknown>) => {
    say(() => ({ actionError: null }));
    action.catch((error: unknown) => {
      say(() => ({ actionError: describeError(error) }));
    });
  };
  /** Another video may be listed later under the id of a removed row: nothing of the old one stays. */
  const forget = (gone: (id: string) => boolean) => {
    const kept = (previous: ReadonlySet<string>) => new Set([...previous].filter((id) => !gone(id)));
    const keptOf = <T,>(previous: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(previous).filter(([id]) => !gone(id)));
    setSelected(kept);
    setExpanded(kept);
    setChoices(keptOf);
    say((said) => ({ failures: keptOf(said.failures) }));
  };
  const remove = (stream: DetectedStream) => {
    const ids = new Set([stream.id, ...(stream.childKeys ?? []).map(streamIdFor)]);
    forget((id) => ids.has(id));
    run(sendToBackground('detections/remove', { tabId: tab.tabId, streamId: stream.id }));
  };
  const clear = () => {
    forget(() => true);
    run(sendToBackground('detections/clear', { tabId: tab.tabId }));
  };

  /** Folded again: a video ticked while its section was open must not come back ticked. */
  const untick = (folded: readonly DetectedStream[]) => {
    const ids = new Set(folded.map((stream) => stream.id));
    setSelected((previous) => new Set([...follow(previous)].filter((id) => !ids.has(id))));
  };

  const card = (stream: DetectedStream) => (
    <StreamCard
      key={stream.id}
      stream={stream}
      availability={availability.get(stream.id) ?? { ok: false, reason: '' }}
      selected={effectiveSelection.has(stream.id)}
      onSelect={(include) => {
        setSelected((previous) => toggle(follow(previous), stream.id, include));
      }}
      choice={choiceOf(stream)}
      onChoiceChange={(choice) => {
        setChoices((previous) => ({ ...previous, [stream.id]: choice }));
      }}
      expanded={expanded.has(stream.id)}
      onToggleExpanded={() => {
        setExpanded((previous) => toggle(follow(previous), stream.id, !follow(previous).has(stream.id)));
      }}
      extension={savedExtension(stream, choiceOf(stream), extension)}
      subtitles={subtitles}
      onDownload={() => {
        startDownloads([stream.id]);
      }}
      busy={busy}
      error={failureOf(stream.id)}
      onRemove={remove}
      showSource={(labelCounts.get(streamLabel(stream)) ?? 0) > 1}
    />
  );

  const detectionOff = settings?.autoDetect === false;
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
      ) : listed.length === 0 && hiddenCount === 0 ? (
        !tab.notWeb ? (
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
            total={listed.length}
            selectable={selectableIds.length}
            selected={effectiveSelection.size}
            state={selectAllState(mainSelectableIds, effectiveSelection)}
            onSelectAll={(select) => {
              hold();
              setSelected((previous) => {
                const next = new Set([...follow(previous)].filter((id) => !mainSelectableIds.includes(id)));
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
          <div ref={list} onPointerMove={hold} onPointerDown={hold} onKeyDown={hold} className="min-h-0 flex-1 overflow-y-auto pb-2">
            {listed.length > 0 ? (
              <ul className="space-y-0.5">{mainStreams.map(card)}</ul>
            ) : (
              <p className="mx-4 mt-1 mb-2 text-ui leading-normal text-muted">
                {t('detectedOnlyJunk')}
              </p>
            )}
            {olderStreams.length > 0 && (
              <FoldedSection
                id="older-streams"
                open={showOlder}
                onToggle={() => {
                  if (showOlder) untick(olderStreams);
                  setShowOlder(!showOlder);
                }}
                label={withBoldCount(t('detectedScrolledPast', formatNumber(olderStreams.length)), olderStreams.length)}
              >
                {() => olderStreams.map(card)}
              </FoldedSection>
            )}
            {hiddenCount > 0 && (
              <FoldedSection
                id="hidden-streams"
                open={showHidden}
                onToggle={() => {
                  if (showHidden) untick(hiddenStreams);
                  setShowHidden(!showHidden);
                }}
                label={withBoldCount(tn('detectedHidden', hiddenCount), hiddenCount)}
              >
                {() => hiddenStreams.map(card)}
              </FoldedSection>
            )}
          </div>
        </>
      )}
      {!blockedPage && !tab.notWeb && tab.url !== undefined && (
        <RecordSection
          tabId={tab.tabId}
          liveHint={detections.streams.some((stream) => stream.manifest?.live === true)}
          onStarted={onShowQueue}
        />
      )}
    </div>
  );
}
