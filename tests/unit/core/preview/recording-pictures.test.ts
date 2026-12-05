import { describe, expect, it } from 'vitest';
import type { DownloadTask, EngineReport, RecordingProgress } from '@/core/models/download-task';
import { keysToDrop, type PreviewCache, type PreviewRecord } from '@/core/preview/preview-cache';
import { RECORDING_PICTURE_TIMES_MS, RecordingPictures, type RecordingFrame } from '@/core/preview/recording-pictures';
import type { PlayerFrameRequest } from '@/shared/types/page-metadata';
import { makeTask } from '@tests/fakes/tasks';

/**
 * Pictures of recordings (1.3.1): asked of the frame the page records from, the
 * `<video>` found by position only, a black picture asked again later, stored
 * under the task's stream id and marked on the task.
 */

const WEBP_BYTES = Uint8Array.from([...'RIFF\0\0\0\0WEBPVP8 '].map((char) => char.charCodeAt(0)));
const WEBP = `data:image/webp;base64,${btoa(String.fromCharCode(...WEBP_BYTES))}`;

class MemoryCache implements PreviewCache {
  readonly records = new Map<string, PreviewRecord>();
  get(key: string) {
    return Promise.resolve(this.records.get(key));
  }
  put(record: PreviewRecord) {
    this.records.set(record.key, record);
    return Promise.resolve();
  }
  delete(key: string) {
    this.records.delete(key);
    return Promise.resolve();
  }
  prune(keep: ReadonlySet<string>) {
    return Promise.resolve(keysToDrop([...this.records.values()], keep).length);
  }
}

const recordingTask = (id = 'r', streamId = `player:${id}`): DownloadTask =>
  makeTask(id, {
    status: 'downloading',
    source: { protocol: 'player', manifestUrl: 'https://site.example/watch', title: 'Watch', tabId: 7, streamId },
    recording: { frameId: 2, videoIndex: 1 },
  });

const report = (taskId: string, recording: Partial<RecordingProgress> = { frameId: 9 }, segmentsDone = 1): EngineReport => ({
  taskId,
  progress: { segmentsTotal: segmentsDone, segmentsDone, bytes: 100, bytesPerSecond: 0, percent: 0, retries: 0, startedAt: 1, recording: { recordedSec: 0, state: 'recording', ...recording } },
});

/** `answers`: what the page answers to each request in turn (an Error: it does not answer; a function: called for the answer). */
function setup(task: DownloadTask | undefined, answers: unknown[] = []) {
  let current = task;
  const cache = new MemoryCache();
  const asked: { tabId: number; frame: RecordingFrame; request: PlayerFrameRequest }[] = [];
  const delays: number[] = [];
  const stored: { taskId: string; at: number }[] = [];
  const pictures = new RecordingPictures({
    cache,
    task: () => Promise.resolve(current),
    playerFrame: (tabId, frame, request) => {
      asked.push({ tabId, frame, request });
      const next = answers.shift();
      const answer: unknown = typeof next === 'function' ? (next as () => unknown)() : (next ?? { failure: 'no-picture' });
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    stored: (taskId, at) => {
      stored.push({ taskId, at });
      if (current?.recording) current = { ...current, recording: { ...current.recording, previewAt: at } };
      return Promise.resolve();
    },
    delay: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    now: () => 5000,
  });
  return {
    pictures,
    cache,
    asked,
    delays,
    stored,
    remove: () => {
      current = undefined;
    },
  };
}

describe('RecordingPictures', () => {
  it("asks the recording frame's video by position, stores the picture under the task's stream id and marks the task", async () => {
    const { pictures, cache, asked, stored } = setup(recordingTask(), [{ dataUrl: WEBP }]);
    pictures.report(report('r'));
    await pictures.idle();
    // The port's frame (9), not the one the task was created with (2): the page reloaded.
    expect(asked).toEqual([{ tabId: 7, frame: { frameId: 9 }, request: { index: 1, byPosition: true, rejectBlank: true } }]);
    expect(cache.records.get('player:r')).toMatchObject({ key: 'player:r', status: 'ready', type: 'image/webp', source: 'player', savedAt: 5000 });
    expect(stored).toEqual([{ taskId: 'r', at: 5000 }]);
  });

  it("asks that frame's document only, when the port told it (a page the tab went on to never answers)", async () => {
    const { pictures, asked } = setup(recordingTask(), [{ dataUrl: WEBP }]);
    pictures.report(report('r', { frameId: 9, documentId: 'ABCDEF0123456789' }));
    await pictures.idle();
    expect(asked.map((entry) => entry.frame)).toEqual([{ frameId: 9, documentId: 'ABCDEF0123456789' }]);
  });

  it('stops once the task is removed between two attempts', async () => {
    const context = setup(recordingTask(), [
      () => {
        context.remove();
        return { failure: 'no-picture' };
      },
      { dataUrl: WEBP },
    ]);
    context.pictures.report(report('r'));
    await context.pictures.idle();
    expect(context.asked).toHaveLength(1);
    expect(context.cache.records.size).toBe(0);
    expect(context.stored).toEqual([]);
  });

  it('seeks again for a new run of the task (Retry of a recording that kept nothing)', async () => {
    const { pictures, asked } = setup(recordingTask(), [{ failure: 'locked' }, { dataUrl: WEBP }]);
    pictures.report(report('r'));
    await pictures.idle();
    pictures.report({ ...report('r'), progress: { ...report('r').progress, startedAt: 2 } });
    await pictures.idle();
    expect(asked).toHaveLength(2);
  });

  it('asks again later while the picture is blank or the page does not answer, then keeps the icon', async () => {
    const blank = setup(recordingTask(), [{ failure: 'no-picture' }, new Error('The page did not answer'), { dataUrl: WEBP }]);
    blank.pictures.report(report('r'));
    await blank.pictures.idle();
    expect(blank.asked).toHaveLength(3);
    expect(blank.delays).toEqual([1000, 2000, 4000]);
    expect(blank.stored).toHaveLength(1);

    const never = setup(recordingTask());
    never.pictures.report(report('r'));
    await never.pictures.idle();
    expect(never.asked).toHaveLength(RECORDING_PICTURE_TIMES_MS.length);
    expect(never.delays.reduce((sum, ms) => sum + ms, 0)).toBe(RECORDING_PICTURE_TIMES_MS.at(-1));
    expect(never.cache.records.size).toBe(0);
    expect(never.stored).toEqual([]);
  });

  it('stops at a locked canvas (DRM, another site without CORS) or an invalid answer', async () => {
    for (const answer of [{ failure: 'locked' }, { dataUrl: 'data:image/png;base64,iVBOR' }]) {
      const { pictures, asked, cache } = setup(recordingTask(), [answer]);
      pictures.report(report('r'));
      await pictures.idle();
      expect(asked).toHaveLength(1);
      expect(cache.records.size).toBe(0);
    }
  });

  it('waits for stored media and the frame, and seeks once per task', async () => {
    const { pictures, asked } = setup(recordingTask(), [{ dataUrl: WEBP }]);
    pictures.report(report('r', {}, 1)); // the page has not connected yet
    pictures.report(report('r', { frameId: 9 }, 0)); // connected, nothing stored yet
    await pictures.idle();
    expect(asked).toEqual([]);
    pictures.report(report('r'));
    pictures.report(report('r'));
    await pictures.idle();
    expect(asked).toHaveLength(1);
    pictures.report(report('r'));
    await pictures.idle();
    expect(asked).toHaveLength(1);
  });

  it('leaves tasks of 1.3.0 (a shared stream id), tasks with a picture, and tasks removed meanwhile', async () => {
    const old = setup(recordingTask('r', 'player:0:1'), [{ dataUrl: WEBP }]);
    old.pictures.report(report('r'));
    await old.pictures.idle();
    expect(old.asked).toEqual([]);

    const task = recordingTask();
    const marked = setup({ ...task, recording: { ...task.recording!, previewAt: 3 } }, [{ dataUrl: WEBP }]);
    marked.pictures.report(report('r'));
    await marked.pictures.idle();
    expect(marked.asked).toEqual([]);

    const removed = setup(recordingTask(), [{ dataUrl: WEBP }]);
    removed.remove();
    removed.pictures.report(report('r'));
    await removed.pictures.idle();
    expect(removed.asked).toEqual([]);
  });

  it('marks the task when an earlier worker stored the picture but stopped before marking it', async () => {
    const { pictures, cache, asked, stored } = setup(recordingTask());
    await cache.put({ key: 'player:r', status: 'ready', type: 'image/webp', bytes: WEBP_BYTES.slice().buffer, source: 'player', savedAt: 1 });
    pictures.report(report('r'));
    await pictures.idle();
    expect(asked).toEqual([]);
    expect(stored).toEqual([{ taskId: 'r', at: 5000 }]);
  });
});
