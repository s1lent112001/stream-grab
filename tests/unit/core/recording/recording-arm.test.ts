import { describe, expect, it } from 'vitest';
import type { DownloadTask } from '@/core/models/download-task';
import {
  armRecordingPage,
  parseRecordingStart,
  rearmRecordingPage,
  RECORDING_FRAME_MESSAGE,
  RECORDING_PAGE_LEFT_MESSAGE,
  RECORDING_RELOAD_MESSAGE,
  RECORDING_TAB_CLOSED_MESSAGE,
  startRecording,
  type StartRecordingDeps,
} from '@/core/recording/recording-arm';
import { englishOf } from '@/shared/i18n/i18n';

const PAGE = 'https://site.example/watch?v=1';

const task = (fields: Partial<DownloadTask> = {}): DownloadTask => ({
  id: 'r',
  createdAt: 1,
  updatedAt: 1,
  status: 'queued',
  source: { protocol: 'player', manifestUrl: PAGE, pageUrl: PAGE, title: 'Watch', tabId: 7, streamId: 'player:3:1' },
  selection: { variantId: 'recording', variantLabel: 'Recording', audioTrackIds: [], audioTrackNames: [] },
  output: { baseName: 'Watch', format: 'auto' },
  recording: { frameId: 3, videoIndex: 1, startSec: 10, rate: 4 },
  ...fields,
});

function deps(overrides: Partial<StartRecordingDeps> = {}) {
  const events: string[] = [];
  const all: StartRecordingDeps = {
    tabUrl: () => Promise.resolve(`${PAGE}#t=5`),
    sendMark: (tabId, frameId, request) => {
      events.push(`mark ${tabId}/${frameId} ${JSON.stringify(request)}`);
      return Promise.resolve();
    },
    reload: (tabId) => {
      events.push(`reload ${tabId}`);
      return Promise.resolve();
    },
    tab: () => Promise.resolve({ url: PAGE, title: 'Watch' }),
    record: (request) => {
      events.push(`record ${request.pageUrl} ${request.title}`);
      return Promise.resolve({ taskId: 'r', baseName: 'Watch' });
    },
    task: () => Promise.resolve(task()),
    remove: (ids) => {
      events.push(`remove ${ids.join()}`);
      return Promise.resolve();
    },
    cancel: (ids) => {
      events.push(`cancel ${ids.join()}`);
      return Promise.resolve();
    },
    start: () => {
      events.push('start');
      return Promise.resolve();
    },
    ...overrides,
  };
  return { all, events };
}

describe('arming a recording page (1.3.0 Phase 2c)', () => {
  it('writes the mark in the recorded frame and leaves the reload to the caller', async () => {
    const { all, events } = deps();
    const reload = await armRecordingPage(task(), all);
    expect(events).toEqual([`mark 7/3 ${JSON.stringify({ taskId: 'r', videoIndex: 1, startSec: 10, rate: 4 })}`]);
    await reload();
    expect(events.at(-1)).toBe('reload 7');
  });

  it('refuses a closed tab, a tab showing another page, and a frame without its content script', async () => {
    await expect(armRecordingPage(task(), deps({ tabUrl: () => Promise.resolve(undefined) }).all)).rejects.toThrow(englishOf(RECORDING_TAB_CLOSED_MESSAGE));
    await expect(armRecordingPage(task(), deps({ tabUrl: () => Promise.resolve('https://site.example/other') }).all)).rejects.toThrow(englishOf(RECORDING_PAGE_LEFT_MESSAGE));
    const unreachable = deps({ sendMark: () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.')) }).all;
    await expect(armRecordingPage(task(), unreachable)).rejects.toThrow(englishOf(RECORDING_RELOAD_MESSAGE));
    const gone = deps({ sendMark: () => Promise.reject(new Error('This video is no longer on the page.')) }).all;
    await expect(armRecordingPage(task(), gone)).rejects.toThrow('This video is no longer on the page.');
  });

  it('arms again for Retry only a player of the top frame (frame IDs change when the page reloads)', async () => {
    const { all, events } = deps();
    await expect(rearmRecordingPage(task(), all)).rejects.toThrow(englishOf(RECORDING_FRAME_MESSAGE));
    expect(events).toEqual([]);
    await rearmRecordingPage(task({ recording: { frameId: 0, videoIndex: 1 } }), all);
    expect(events).toEqual(['mark 7/0 {"taskId":"r","videoIndex":1}']);
  });

  it('starts a recording: task, mark, engine, then the reload', async () => {
    const { all, events } = deps();
    await expect(startRecording({ tabId: 7, frameId: 3, videoIndex: 1, startSec: 10, rate: 4 }, all)).resolves.toEqual({ taskId: 'r', baseName: 'Watch' });
    expect(events.map((event) => event.split(' ')[0])).toEqual(['record', 'mark', 'start', 'reload']);
    expect(events[0]).toBe(`record ${PAGE} Watch`);
  });

  it('leaves no task behind when the page cannot be armed', async () => {
    const { all, events } = deps({ sendMark: () => Promise.reject(new Error('Receiving end does not exist.')) });
    await expect(startRecording({ tabId: 7, frameId: 3, videoIndex: 1 }, all)).rejects.toThrow(englishOf(RECORDING_RELOAD_MESSAGE));
    expect(events).toEqual([`record ${PAGE} Watch`, 'cancel r', 'remove r']);
    await expect(startRecording({ tabId: 7, frameId: 3, videoIndex: 1 }, deps({ tab: () => Promise.resolve(undefined) }).all)).rejects.toThrow(englishOf(RECORDING_TAB_CLOSED_MESSAGE));
    await expect(startRecording({ tabId: -1 }, all)).rejects.toThrow('Invalid');
  });

  it('parses the popup request', () => {
    expect(parseRecordingStart({ tabId: 1, frameId: 0, videoIndex: 2, fileName: 'x', startSec: 5, endSec: 9, live: true, rate: 4, extra: 1 })).toEqual({
      tabId: 1,
      frameId: 0,
      videoIndex: 2,
      fileName: 'x',
      startSec: 5,
      endSec: 9,
      live: true,
    });
    expect(parseRecordingStart({ tabId: 1, frameId: 0, videoIndex: 2, rate: 3 })).toEqual({ tabId: 1, frameId: 0, videoIndex: 2 });
    for (const bad of [null, {}, { tabId: 1, frameId: 0, videoIndex: 1001 }, { tabId: 1.5, frameId: 0, videoIndex: 0 }]) expect(parseRecordingStart(bad)).toBeUndefined();
  });
});
