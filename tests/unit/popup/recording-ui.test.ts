// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DownloadTask } from '@/core/models/download-task';
import type { RecordableVideo } from '@/core/recording/recordable-videos';
import { RecordSection } from '@/popup/components/RecordSection';
import { CompletedPage } from '@/popup/pages/CompletedPage';
import { QueuePage } from '@/popup/pages/QueuePage';
import { endReasonText, qualityChangeText, recordingLine, recordingNotes } from '@/popup/recording';
import { click, installPopupChrome, render } from '@tests/fakes/popup-dom';
import { makeTask } from '@tests/fakes/tasks';

const QUALITY_CHANGE_TEXT = qualityChangeText();
const END_REASON_TEXT = { stopped: endReasonText('stopped'), gone: endReasonText('gone'), limit: endReasonText('limit') };
/** Recordings from the player (1.3.0) in the popup: the Queue row, Completed note and "Record from the page". */

/** Moves the mouse onto (`over`) or off (`out`) an element, the way React's pointer enter/leave hear it. */
async function pointer(element: Element, type: 'pointerover' | 'pointerout', wait = 0): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
    await new Promise((resolve) => setTimeout(resolve, wait));
  });
}

const tipButton = (container: HTMLElement, name: string): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  if (!button) throw new Error(`no button "${name}"`);
  return button;
};

let unmount: (() => void) | undefined;
afterEach(() => {
  act(() => unmount?.());
  document.body.innerHTML = '';
});

const recordingTask = (id: string, overrides: Partial<DownloadTask> = {}): DownloadTask =>
  makeTask(id, {
    status: 'downloading',
    source: { protocol: 'player', manifestUrl: 'https://example.com/watch', pageUrl: 'https://example.com/watch', title: 'Live show', tabId: 3, streamId: 'recording:x' },
    recording: { frameId: 0, videoIndex: 0 },
    progress: {
      segmentsTotal: 0,
      segmentsDone: 0,
      bytes: 220 * 1024 ** 2,
      bytesPerSecond: 0,
      averageBytesPerSecond: 0,
      percent: 0,
      retries: 0,
      startedAt: 1,
      recording: { recordedSec: 754, state: 'recording' },
    },
    ...overrides,
  });

describe('a recording in the Queue tab', () => {
  it('shows time and size recorded, what the player is doing, and offers Stop and Cancel', async () => {
    const { sent } = await installPopupChrome();
    const task = recordingTask('rec');
    task.progress = { ...task.progress!, recording: { recordedSec: 754, state: 'recording', paused: true, qualityChanges: 2, rate: 2 } };
    const view = await render(QueuePage, { tasks: [task] });
    unmount = () => view.root.unmount();
    const text = view.container.textContent ?? '';
    expect(text).toContain('Recording · 12:34 · 220 MB');
    expect(text).toContain('Player paused');
    expect(text).toContain('Quality changed 2 times');
    // A quality change is a warning whose explanation opens only from its icon.
    expect(recordingNotes(task)).toContainEqual({ text: 'Quality changed 2 times', warn: true, info: QUALITY_CHANGE_TEXT });
    expect(text).not.toContain(QUALITY_CHANGE_TEXT);
    // A click does not open it; hovering does, and moving onto the panel keeps it open to copy its text.
    await click(view.container, 'Quality changed 2 times: what it means');
    expect(view.container.querySelector('[role="tooltip"]')).toBeNull();
    const icon = tipButton(view.container, 'Quality changed 2 times: what it means');
    await pointer(icon, 'pointerover');
    const tip = view.container.querySelector('[role="tooltip"]')!;
    expect(tip.textContent).toBe(QUALITY_CHANGE_TEXT);
    await pointer(tip, 'pointerover');
    await pointer(tip, 'pointerout', 300);
    expect(view.container.querySelector('[role="tooltip"]')).toBeNull();
    expect(text).toContain('Playing at 2×');
    // It has no percentage and is not part of the downloads total.
    expect(view.container.querySelector('[role="progressbar"]')).toBeNull();
    expect(text).not.toContain('Downloading 1 video');
    await click(view.container, 'Stop Live show');
    expect(sent).toEqual([{ type: 'downloads/stop', payload: { taskIds: ['rec'] } }]);
  });

  it('offers no second Stop while stopping, and says what a finished recording ended with', async () => {
    await installPopupChrome();
    const stopping = recordingTask('stopping');
    stopping.progress = { ...stopping.progress!, recording: { recordedSec: 60, state: 'stopping' } };
    const merging = recordingTask('merging', {
      status: 'processing',
      progress: { ...recordingTask('x').progress!, recording: { recordedSec: 90, state: 'finished', reason: 'gone' } },
    });
    const view = await render(QueuePage, { tasks: [stopping, merging] });
    unmount = () => view.root.unmount();
    const buttons = [...view.container.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'));
    expect(buttons).not.toContain('Stop Live show');
    expect(view.container.textContent).toContain('Stopping · 1:00');
    expect(view.container.textContent).toContain(END_REASON_TEXT.gone);
  });

  it('shows the end reason of a saved recording in the Completed tab', async () => {
    await installPopupChrome();
    const done = recordingTask('done', {
      status: 'completed',
      output: { baseName: 'Live show', format: 'auto', downloadId: 5, saved: { path: 'C:\\Downloads\\Live show.mp4', bytes: 1000, savedAt: 2 } },
      progress: { ...recordingTask('x').progress!, recording: { recordedSec: 90, state: 'finished', reason: 'limit' } },
    });
    const view = await render(CompletedPage, { tasks: [done] });
    unmount = () => view.root.unmount();
    expect(view.container.textContent).toContain(END_REASON_TEXT.limit);
    expect(view.container.textContent).not.toContain(QUALITY_CHANGE_TEXT);
  });

  it('puts a warning icon next to the end reason while merging and in the Completed tab after a quality change', async () => {
    await installPopupChrome();
    const changed = { ...recordingTask('x').progress!, recording: { recordedSec: 90, state: 'finished' as const, reason: 'stopped' as const, qualityChanges: 1 } };
    const merging = recordingTask('merging', { status: 'processing', progress: changed });
    const queue = await render(QueuePage, { tasks: [merging] });
    expect(queue.container.textContent).toContain(END_REASON_TEXT.stopped);
    expect(queue.container.textContent).not.toContain(QUALITY_CHANGE_TEXT);
    await pointer(tipButton(queue.container, 'Quality changed: what it means'), 'pointerover');
    expect(queue.container.textContent).toContain(QUALITY_CHANGE_TEXT);
    act(() => queue.root.unmount());
    const done = recordingTask('done', {
      status: 'completed',
      output: { baseName: 'Live show', format: 'auto', downloadId: 5, saved: { path: 'C:\\Downloads\\Live show.mp4', bytes: 1000, savedAt: 2 } },
      progress: changed,
    });
    const view = await render(CompletedPage, { tasks: [done] });
    unmount = () => view.root.unmount();
    expect(view.container.textContent).not.toContain(QUALITY_CHANGE_TEXT);
    await pointer(tipButton(view.container, 'Quality changed: what it means'), 'pointerover');
    expect(view.container.textContent).toContain(QUALITY_CHANGE_TEXT);
  });
});

describe('recording lines', () => {
  it('say what a recording waits for before the page reports', () => {
    expect(recordingLine(makeTask('q', { status: 'queued' }))).toBe('Waiting for the page to reload…');
    const started = recordingTask('s');
    delete started.progress;
    expect(recordingLine(started)).toBe('Waiting for the page to start the player…');
    expect(recordingNotes(started)).toEqual([]);
  });
});

describe('Record from the page', () => {
  const video = (overrides: Partial<RecordableVideo> = {}): RecordableVideo => ({
    frameId: 0,
    videoIndex: 1,
    isTopFrame: true,
    frameUrl: 'https://example.com/watch',
    title: 'Final',
    durationSec: 3725,
    width: 1280,
    height: 720,
    live: false,
    active: true,
    ...overrides,
  });

  it('lists the page videos only once opened, and records the chosen one at the chosen speed', async () => {
    const { sent } = await installPopupChrome({ answers: { 'recording/videos': { videos: [video(), { ...video({ frameId: 4, videoIndex: 0, title: 'Embed', live: true, isTopFrame: false }), durationSec: undefined }] } } });
    let started = 0;
    const view = await render(RecordSection, {
      tabId: 3,
      liveHint: false,
      onStarted: () => {
        started += 1;
      },
    });
    unmount = () => view.root.unmount();
    expect(sent).toEqual([]);
    await click(view.container, 'Record from the page · live streams and players that hide their video');
    expect(sent).toEqual([{ type: 'recording/videos', payload: { tabId: 3 } }]);
    expect(view.container.textContent).toContain('1:02:05 · 1280×720');
    expect(view.container.textContent).toContain('Live · 1280×720 · In a frame');
    const speed = view.container.querySelector<HTMLSelectElement>('select[aria-label="Recording speed"]')!;
    await act(async () => {
      speed.value = '4';
      speed.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await click(view.container, 'Record Final');
    await click(view.container, 'Record Embed');
    expect(sent.slice(1)).toEqual([
      { type: 'downloads/record', payload: { tabId: 3, frameId: 0, videoIndex: 1, fileName: 'Final', rate: 4 } },
      // A live stream is never played faster.
      { type: 'downloads/record', payload: { tabId: 3, frameId: 4, videoIndex: 0, fileName: 'Embed', live: true } },
    ]);
    expect(started).toBe(2);
  });

  it('treats the player as live when the page has a live manifest', async () => {
    await installPopupChrome({ answers: { 'recording/videos': { videos: [video()] } } });
    const view = await render(RecordSection, { tabId: 3, liveHint: true, onStarted: () => undefined });
    unmount = () => view.root.unmount();
    await click(view.container, 'Record from the page · live streams and players that hide their video');
    expect(view.container.textContent).toContain('Live · 1280×720');
  });
});
