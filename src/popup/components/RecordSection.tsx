import { useEffect, useState } from 'react';
import type { RecordableVideo } from '@/core/recording/recordable-videos';
import { sendToBackground } from '@/shared/messaging/client';
import { errorMessage } from '@/shared/utils/errors';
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
    live ? 'Live' : video.durationSec === undefined ? undefined : formatDuration(video.durationSec),
    video.width && video.height ? `${video.width}×${video.height}` : undefined,
    video.isTopFrame ? undefined : 'In a frame',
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
        if (active) setLoaded({ state: 'error', error: errorMessage(cause) });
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
      ...(video.title ? { fileName: video.title } : {}),
      ...(live ? { live: true } : speed === '1' ? {} : { rate: Number(speed) }),
    }).then(
      () => {
        setBusy(false);
        onStarted();
      },
      (cause: unknown) => {
        setBusy(false);
        setError(errorMessage(cause));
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
        <span className="flex-1">
          <span className="font-semibold text-ink">Record from the page</span> · live streams and players that hide their video
        </span>
      </button>
      <div id="record-panel" hidden={!open} className="max-h-40 overflow-y-auto px-4 pt-1">
        {open && (
          <>
            <p className="text-meta leading-normal text-muted">
              Saves what the player receives, as an MP4. The page reloads, then the recording starts; keep the tab open and the video
              playing, with the sound on or the window visible.
            </p>
            {loaded.state === 'loading' && <p className="mt-2 text-meta text-muted">Looking for videos on the page…</p>}
            {loaded.state === 'error' && (
              <p role="alert" className="mt-2 rounded-field bg-danger-surface px-2.5 py-[7px] text-meta text-danger">
                {loaded.error}
              </p>
            )}
            {loaded.state === 'ready' && loaded.videos.length === 0 && (
              <p className="mt-2 text-meta text-muted">No video player found on this page yet. Start the video, then open this again.</p>
            )}
            {loaded.state === 'ready' && loaded.videos.length > 0 && (
              <>
                <label className="mt-2 flex items-center gap-2 text-meta text-muted">
                  Speed
                  <Select
                    aria-label="Recording speed"
                    value={speed}
                    onChange={(event) => {
                      setSpeed(event.currentTarget.value as Speed);
                    }}
                    className="w-32"
                  >
                    <option value="1">Normal (1×)</option>
                    <option value="2">Faster (2×)</option>
                    <option value="4">Faster (4×)</option>
                  </Select>
                  <span className="min-w-0 flex-1 truncate text-tech">Not for live streams</span>
                </label>
                <ul className="mt-1.5 space-y-1.5">
                  {loaded.videos.map((video) => {
                    const live = video.live || liveHint;
                    const label = video.title || 'Video on this page';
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
                          aria-label={`Record ${label}`}
                          className={BUTTON.download}
                        >
                          Record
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
