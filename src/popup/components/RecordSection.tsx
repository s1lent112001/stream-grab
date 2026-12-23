import { useEffect, useState } from 'react';
import { defaultBaseName } from '@/core/download/file-name';
import type { RecordableVideo } from '@/core/recording/recordable-videos';
import { describeError, t } from '@/shared/i18n/i18n';
import { sendToBackground } from '@/shared/messaging/client';
import { formatDuration } from '../format';
import { BUTTON } from './buttons';
import { Icon } from './Icon';
import { Select } from './Select';

interface RecordSectionProps {
  tabId: number;
  /** A live manifest was detected on the page: players that keep a finite length are recorded as live too. */
  liveHint: boolean;
  /** A recording was queued: show the Queue. */
  onStarted: () => void;
}

type Speed = '1' | '2' | '4';

type Loaded = { state: 'loading' } | { state: 'ready'; videos: RecordableVideo[] } | { state: 'error'; error: string };

const rowKey = (video: RecordableVideo) => `${video.frameId}:${video.videoIndex}`;

/** "12:14 · 1280×720" or "Live · 1280×720": what tells two players of a page apart. */
function videoFacts(video: RecordableVideo, live: boolean): string {
  return [
    live ? t('tagLive') : video.durationSec === undefined ? undefined : formatDuration(video.durationSec),
    video.width && video.height ? `${video.width}×${video.height}` : undefined,
    video.isTopFrame ? undefined : t('recVideoInFrame'),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * "Record from the page" (1.3.0): records what a page's own player receives, for live streams and
 * players that hide their segments. Folded under the Detected list; the page reloads for it.
 */
export function RecordSection({ tabId, liveHint, onStarted }: RecordSectionProps) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [speed, setSpeed] = useState<Speed>('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    sendToBackground('recording/videos', { tabId }).then(
      (result) => {
        if (active) setLoaded({ state: 'ready', videos: result.videos });
      },
      (cause: unknown) => {
        if (active) setLoaded({ state: 'error', error: describeError(cause) });
      },
    );
    return () => {
      active = false;
    };
  }, [open, tabId]);

  const record = (video: RecordableVideo, live: boolean) => {
    setBusy(true);
    setError(null);
    sendToBackground('downloads/record', {
      tabId,
      frameId: video.frameId,
      videoIndex: video.videoIndex,
      ...(video.title ? { fileName: defaultBaseName(video.title) } : {}),
      ...(live ? { live: true } : speed === '1' ? {} : { rate: Number(speed) }),
    }).then(
      () => {
        setBusy(false);
        onStarted();
      },
      (cause: unknown) => {
        setBusy(false);
        setError(describeError(cause));
      },
    );
  };

  return (
    <section aria-labelledby="record-toggle" className="border-t border-line pt-1 pb-1.5">
      <button
        id="record-toggle"
        type="button"
        aria-expanded={open}
        aria-controls="record-panel"
        onClick={() => {
          // The list is read again each time the section opens.
          if (!open) setLoaded({ state: 'loading' });
          setOpen(!open);
        }}
        className="mx-3 flex w-[calc(100%-1.5rem)] cursor-pointer items-center gap-2 rounded-field px-2 py-2 text-left text-meta text-muted transition-colors duration-120 ease-out hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-strong"
      >
        <Icon name="chevron" className={`size-[13px] shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? '' : '-rotate-90'}`} />
        {/* One line in every language: a hint too long for the row ends in an ellipsis (full text on hover). */}
        <span className="flex min-w-0 flex-1 whitespace-nowrap">
          <span className="shrink-0 font-semibold text-ink">{t('recToggle')}</span>
          <span className="shrink-0 whitespace-pre"> · </span>
          <span className="min-w-0 truncate" title={t('recToggleHint')}>
            {t('recToggleHint')}
          </span>
        </span>
      </button>
      <div id="record-panel" hidden={!open} className="max-h-40 overflow-y-auto px-4 pt-1">
        {open && (
          <>
            <p className="text-meta leading-normal text-muted">
              {t('recIntro')}
            </p>
            {loaded.state === 'loading' && <p className="mt-2 text-meta text-muted">{t('recLooking')}</p>}
            {loaded.state === 'error' && (
              <p role="alert" className="mt-2 rounded-field bg-danger-surface px-2.5 py-[7px] text-meta text-danger">
                {loaded.error}
              </p>
            )}
            {loaded.state === 'ready' && loaded.videos.length === 0 && (
              <p className="mt-2 text-meta text-muted">{t('recNone')}</p>
            )}
            {loaded.state === 'ready' && loaded.videos.length > 0 && (
              <>
                {/* Not a label: a click on it would focus the select and show its ring (SettingRow). */}
                <div className="mt-2 flex items-center gap-2 text-meta text-muted">
                  {t('recSpeed')}
                  <Select
                    aria-label={t('recSpeedAria')}
                    value={speed}
                    onChange={(event) => {
                      setSpeed(event.currentTarget.value as Speed);
                    }}
                    className="w-32"
                  >
                    <option value="1">{t('recSpeedNormal')}</option>
                    <option value="2">{t('recSpeedFaster', 2)}</option>
                    <option value="4">{t('recSpeedFaster', 4)}</option>
                  </Select>
                  <span className="min-w-0 flex-1 truncate text-tech">{t('recNotLive')}</span>
                </div>
                <ul className="mt-1.5 space-y-1.5">
                  {loaded.videos.map((video) => {
                    const live = video.live || liveHint;
                    const label = video.title || t('recVideoDefault');
                    return (
                      <li key={rowKey(video)} className="flex items-center gap-2.5">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-control text-ink" title={label}>
                            {label}
                          </span>
                          <span className="block truncate text-tech text-muted tabular-nums">{videoFacts(video, live)}</span>
                        </span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            record(video, live);
                          }}
                          aria-label={t('recRecordAria', label)}
                          className={BUTTON.download}
                        >
                          {t('recRecordButton')}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {error && (
              <p role="alert" className="mt-2 rounded-field bg-danger-surface px-2.5 py-[7px] text-meta text-danger">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
