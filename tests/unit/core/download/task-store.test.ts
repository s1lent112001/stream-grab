import { describe, expect, it, vi } from 'vitest';
import { parseTask, MAX_STORED_TASKS, mergeStoredTasks, parseStoredTasks, StoredTasksMerger, TaskStore } from '@/core/download/task-store';
import { STORAGE_KEYS } from '@/shared/constants';
import type { DownloadTask } from '@/core/models/download-task';
import { FakeStorageArea } from '@tests/fakes/fake-storage';
import { ANALYSED_MEDIA, makeTask } from '@tests/fakes/tasks';

function setup() {
  const local = new FakeStorageArea('local');
  const session = new FakeStorageArea('session');
  return { local, session, store: new TaskStore(local, session) };
}

describe('TaskStore', () => {
  it('stores tasks in local storage and their request context only in session storage', async () => {
    const { local, session, store } = setup();
    await store.add([{ task: makeTask('t1'), context: { referer: 'https://site.example/watch' } }]);
    expect(await store.list()).toEqual([makeTask('t1')]);
    expect(JSON.stringify(local.data.get(STORAGE_KEYS.tasks))).not.toContain('site.example');
    expect(session.data.get(STORAGE_KEYS.taskContexts)).toEqual({ t1: { referer: 'https://site.example/watch' } });
    expect(await store.getContext('t1')).toEqual({ referer: 'https://site.example/watch' });
    expect(await store.getContext('unknown')).toEqual({});
  });

  it('tells a context lost with the browser session apart from an empty one', async () => {
    const { local, store } = setup();
    await store.add([{ task: makeTask('t1'), context: {} }]);
    expect(await store.findContext('t1')).toEqual({});
    // After a browser restart: same local area, empty session area.
    const restarted = new TaskStore(local, new FakeStorageArea('session'));
    expect(await restarted.findContext('t1')).toBeUndefined();
    expect(await restarted.getContext('t1')).toEqual({});
  });

  it('keeps the resume details of a task\'s progress', async () => {
    const { store } = setup();
    const progress = { segmentsTotal: 10, segmentsDone: 4, bytes: 400, bytesPerSecond: 0, percent: 40, retries: 0, startedAt: 1 };
    await store.add([
      { task: makeTask('carried', { progress: { ...progress, stale: true } }), context: {} },
      { task: makeTask('resumed', { status: 'downloading', progress: { ...progress, resumedSegments: 3 } }), context: {} },
    ]);
    const [carried, resumed] = await store.list();
    expect(carried?.progress).toEqual({ ...progress, stale: true });
    expect(resumed?.progress).toEqual({ ...progress, resumedSegments: 3 });
  });

  it('keeps the per-track figures and average speed of v0.2.0, and still reads v0.1.0 progress without them', async () => {
    const { store, local } = setup();
    const v010 = { segmentsTotal: 10, segmentsDone: 4, bytes: 400, bytesPerSecond: 50, percent: 40, retries: 0, startedAt: 1 };
    const tracks = [
      { trackId: 'main', segmentsTotal: 5, segmentsDone: 3, bytes: 390, declaredBytes: 650 },
      { trackId: 'audio-0', segmentsTotal: 5, segmentsDone: 1, bytes: 10 },
    ];
    await store.add([
      { task: makeTask('old', { status: 'failed', progress: v010 }), context: {} },
      { task: makeTask('new', { status: 'downloading', progress: { ...v010, averageBytesPerSecond: 40, tracks } }), context: {} },
    ]);
    const [old, next] = await store.list();
    expect(old?.progress).toEqual(v010);
    expect(next?.progress).toEqual({ ...v010, averageBytesPerSecond: 40, tracks });

    // Damaged per-track figures are dropped, the rest of the progress stays.
    await local.set({
      [STORAGE_KEYS.taskProgress]: { new: { progress: { ...v010, averageBytesPerSecond: -1, tracks: [{ trackId: 'main', segmentsTotal: 'x' }] }, updatedAt: 5 } },
    });
    expect((await new TaskStore(local, new FakeStorageArea('session')).list()).find((task) => task.id === 'new')?.progress).toEqual(v010);
  });

  it('updates and removes tasks (with their contexts)', async () => {
    const { session, store } = setup();
    await store.add([
      { task: makeTask('t1'), context: {} },
      { task: makeTask('t2'), context: { origin: 'https://site.example' } },
    ]);
    const updated = await store.update('t1', (task) => ({ ...task, status: 'cancelled', updatedAt: 5 }));
    expect(updated).toMatchObject({ status: 'cancelled', updatedAt: 5 });
    await expect(store.update('missing', (task) => task)).resolves.toBeUndefined();
    await expect(store.remove(['t2', 'missing'])).resolves.toBe(1);
    expect((await store.list()).map((task) => task.id)).toEqual(['t1']);
    expect(session.data.get(STORAGE_KEYS.taskContexts)).toEqual({ t1: {} });
  });

  it('serialises concurrent writes so no task is lost', async () => {
    const { store } = setup();
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => store.add([{ task: makeTask(id), context: {} }])));
    expect((await store.list()).map((task) => task.id).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('drops the oldest finished tasks beyond the cap, never active ones', async () => {
    const { store } = setup();
    const finished = Array.from({ length: MAX_STORED_TASKS }, (_, i) => ({
      task: makeTask(`done-${i}`, { status: 'completed' }),
      context: {},
    }));
    await store.add(finished);
    await store.add([{ task: makeTask('new'), context: {} }]);
    const ids = (await store.list()).map((task) => task.id);
    expect(ids).toHaveLength(MAX_STORED_TASKS);
    expect(ids).not.toContain('done-0');
    expect(ids).toContain('new');
  });
});

describe('parseStoredTasks', () => {
  it('drops malformed tasks and unknown values', () => {
    const tasks = parseStoredTasks({
      version: 1,
      tasks: [makeTask('ok'), { ...makeTask('bad-status'), status: 'exploded' }, { ...makeTask('no-source'), source: null }, 7],
    });
    expect(tasks.map((task) => task.id)).toEqual(['ok']);
    expect(parseStoredTasks({ version: 2, tasks: [] })).toEqual([]);
    expect(parseStoredTasks(undefined)).toEqual([]);
  });

  it('keeps progressive tasks with their container and route, and drops those without (0.3.0)', () => {
    const file = makeTask('file', {
      source: { protocol: 'progressive', manifestUrl: 'https://cdn.example.com/clip.webm', title: 'Clip', tabId: 3, streamId: 's9' },
      selection: { variantId: 'file', variantLabel: 'Single quality', audioTrackIds: [], audioTrackNames: [] },
      progressive: { container: 'webm', fetch: 'browser', bytes: 2048, resumeId: 12 },
    });
    const tasks = parseStoredTasks({
      version: 1,
      tasks: [
        file,
        { ...file, id: 'damaged', progressive: { container: 'webm', fetch: 'browser', bytes: -1, resumeId: 'x' } },
        { ...file, id: 'mkv', progressive: { container: 'mkv', fetch: 'browser' } },
        { ...file, id: 'teleport', progressive: { container: 'mp4', fetch: 'teleport' } },
        { ...file, id: 'none', progressive: undefined },
        makeTask('hls'),
      ],
    });
    expect(tasks.map((task) => [task.id, task.progressive])).toEqual([
      ['file', { container: 'webm', fetch: 'browser', bytes: 2048, resumeId: 12 }],
      ['damaged', { container: 'webm', fetch: 'browser' }],
      ['hls', undefined],
    ]);
    expect(tasks[0]).toEqual(file);
  });

  it('keeps the two files of a video, and drops such a task without them (1.6.0)', () => {
    const file = (name: string) => ({ key: `https://a.example/${name}`, url: `https://a.example/${name}?t=1`, container: 'mp4' as const });
    const task = makeTask('pair', { source: { ...makeTask('x').source, protocol: 'files' }, files: { video: file('v'), audio: file('a'), durationSec: 9 } });
    expect(parseTask(JSON.parse(JSON.stringify(task)))).toEqual(task);
    const { files: _files, ...without } = task;
    expect(parseTask(without)).toBeNull();
  });

  it('keeps media processing progress and analyses, and drops damaged ones', async () => {
    const { local, store } = setup();
    const processing = { stage: 'analysing' as const, step: 2, steps: 2, percent: 50, startedAt: 1, detail: 'English' };
    await store.add([
      { task: makeTask('p', { status: 'processing', processing }), context: {} },
      { task: makeTask('d', { status: 'downloaded', media: ANALYSED_MEDIA }), context: {} },
    ]);
    expect(await store.list()).toEqual([
      makeTask('p', { status: 'processing', processing }),
      makeTask('d', { status: 'downloaded', media: ANALYSED_MEDIA }),
    ]);
    const stored = local.data.get(STORAGE_KEYS.tasks) as { tasks: Record<string, unknown>[] };
    stored.tasks[1] = { ...stored.tasks[1], media: { ...ANALYSED_MEDIA, container: 'avi' } };
    // Read back as a new worker would (the store keeps its list in memory).
    expect((await new TaskStore(local, new FakeStorageArea('session')).list())[1]?.media).toBeUndefined();
  });

  it('keeps where a completed video was saved, and whether it was cleared from the queue', async () => {
    const { store } = setup();
    const task = makeTask('c', {
      status: 'completed',
      dismissed: true,
      output: { baseName: 'Movie', format: 'mkv', downloadId: 7, saved: { path: '/Downloads/Movie.mkv', bytes: 1234, savedAt: 9 } },
    });
    await store.add([{ task, context: {} }]);
    expect(await store.list()).toEqual([task]);
  });

  it('writes only the small progress key while a task reports progress', async () => {
    const { local, store } = setup();
    const done = Array.from({ length: 300 }, (_, i) => makeTask(`done-${i}`, { status: 'completed', media: ANALYSED_MEDIA }));
    await store.add([...done.map((task) => ({ task, context: {} })), { task: makeTask('run', { status: 'downloading' }), context: {} }]);
    local.writeCount = 0;
    local.bytesWritten = 0;
    const progress = { segmentsTotal: 100, segmentsDone: 1, bytes: 1, bytesPerSecond: 1, percent: 1, retries: 0, startedAt: 1 };
    for (let i = 1; i <= 10; i++) await store.update('run', (task) => ({ ...task, progress: { ...progress, segmentsDone: i }, updatedAt: 100 + i }));
    expect(local.writeCount).toBe(10);
    // 300 tasks with media details are hundreds of KB; a progress write is a few hundred bytes.
    expect(local.bytesWritten / local.writeCount).toBeLessThan(1024);
    const run = (await store.list()).find((task) => task.id === 'run');
    expect(run).toMatchObject({ progress: { segmentsDone: 10 }, updatedAt: 110 });

    // A status change rewrites the list. A finished task's progress no longer changes: it moves into the
    // list, and the progress key keeps only active tasks (1.4.0).
    await store.update('run', (task) => ({ ...task, status: 'failed', statusMessage: 'x' }));
    expect(local.bytesWritten / local.writeCount).toBeGreaterThan(1024);
    expect(JSON.stringify(local.data.get(STORAGE_KEYS.tasks))).toContain('segmentsDone');
    expect(local.data.get(STORAGE_KEYS.taskProgress)).toEqual({});
    expect((await store.list()).find((task) => task.id === 'run')).toMatchObject({ status: 'failed', progress: { segmentsDone: 10 } });

    // Retried: active again, its progress goes back under the progress key.
    await store.update('run', (task) => ({ ...task, status: 'downloading' }));
    expect(JSON.stringify(local.data.get(STORAGE_KEYS.tasks))).not.toContain('segmentsDone');
    expect(Object.keys(local.data.get(STORAGE_KEYS.taskProgress) as object)).toEqual(['run']);
    expect((await store.list()).find((task) => task.id === 'run')).toMatchObject({ status: 'downloading', progress: { segmentsDone: 10 } });
  });

  it('writes the list when a finished task\'s progress changes, since only the list holds it', async () => {
    const { store } = setup();
    const progress = { segmentsTotal: 10, segmentsDone: 4, bytes: 4, bytesPerSecond: 0, percent: 40, retries: 0, startedAt: 1 };
    await store.add([{ task: makeTask('done', { status: 'failed', progress }), context: {} }]);
    await store.update('done', (task) => ({ ...task, progress: { ...progress, segmentsDone: 5 } }));
    expect((await store.list())[0]?.progress?.segmentsDone).toBe(5);
  });

  it('reads tasks stored with their progress inline, before progress had its own key', async () => {
    const { local, store } = setup();
    const progress = { segmentsTotal: 10, segmentsDone: 4, bytes: 4, bytesPerSecond: 0, percent: 40, retries: 0, startedAt: 1 };
    await local.set({ [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('old', { status: 'failed', progress })] } });
    expect((await store.list())[0]?.progress).toEqual(progress);
    await store.update('old', (task) => ({ ...task, statusMessage: 'moved' }));
    expect((await store.list())[0]).toMatchObject({ statusMessage: 'moved', progress });
  });

  it('moves a finished task\'s progress stored under the progress key (before 1.4.0) into the list', async () => {
    const { local, store } = setup();
    const progress = { segmentsTotal: 10, segmentsDone: 4, bytes: 4, bytesPerSecond: 0, percent: 40, retries: 0, startedAt: 1 };
    await local.set({
      [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('old', { status: 'failed' })] },
      [STORAGE_KEYS.taskProgress]: { old: { progress, updatedAt: 5 } },
    });
    expect((await store.list())[0]?.progress).toEqual(progress);
    await store.update('old', (task) => ({ ...task, statusMessage: 'moved' }));
    expect(local.data.get(STORAGE_KEYS.taskProgress)).toEqual({});
    expect((await store.list())[0]).toMatchObject({ statusMessage: 'moved', progress });
  });

  it('keeps such a finished task\'s progress when the first write after the update only reports another task\'s progress', async () => {
    const { local, store } = setup();
    const progress = { segmentsTotal: 10, segmentsDone: 4, bytes: 4, bytesPerSecond: 0, percent: 40, retries: 0, startedAt: 1 };
    await local.set({
      [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('old', { status: 'completed' }), makeTask('run', { status: 'downloading' })] },
      [STORAGE_KEYS.taskProgress]: { old: { progress, updatedAt: 5 } },
    });
    await store.update('run', (task) => ({ ...task, progress: { ...progress, segmentsDone: 1 }, updatedAt: 9 }));
    await store.update('run', (task) => ({ ...task, progress: { ...progress, segmentsDone: 2 }, updatedAt: 10 }));
    const tasks = await store.list();
    expect(tasks.find((task) => task.id === 'old')?.progress).toEqual(progress);
    expect(tasks.find((task) => task.id === 'run')?.progress?.segmentsDone).toBe(2);
    expect(Object.keys(local.data.get(STORAGE_KEYS.taskProgress) as object)).toEqual(['run']);
  });

  it('keeps a known failure reason and drops an unknown one', async () => {
    const { local, store } = setup();
    await local.set({
      [STORAGE_KEYS.tasks]: {
        version: 1,
        tasks: [makeTask('a', { status: 'failed', failureReason: 'mp4-unsupported' }), { ...makeTask('b', { status: 'failed' }), failureReason: 'bogus' }],
      },
    });
    const [a, b] = await store.list();
    expect(a?.failureReason).toBe('mp4-unsupported');
    expect(b?.failureReason).toBeUndefined();
  });
});

describe('TaskStore in memory (1.4.0)', () => {
  const progress = { segmentsTotal: 10, segmentsDone: 0, bytes: 0, bytesPerSecond: 0, percent: 0, retries: 0, startedAt: 1 };

  it('reads storage once per worker start, not on every list or progress report', async () => {
    const { local, store } = setup();
    await local.set({ [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('run', { status: 'downloading' })] } });
    const get = vi.spyOn(local, 'get');
    for (let i = 1; i <= 5; i++) await store.update('run', (task) => ({ ...task, progress: { ...progress, segmentsDone: i }, updatedAt: 10 + i }));
    await store.add([{ task: makeTask('next'), context: {} }]);
    await store.list();
    expect(get.mock.calls.filter(([key]) => key === STORAGE_KEYS.tasks)).toHaveLength(1);
    expect((await store.list()).map((task) => [task.id, task.progress?.segmentsDone])).toEqual([['run', 5], ['next', undefined]]);
    // What a new worker reads back is the same list.
    expect(await new TaskStore(local, new FakeStorageArea('session')).list()).toEqual(await store.list());
  });

  it('shares the first read between callers, and a write queued behind it is seen once it is done', async () => {
    const { local, store } = setup();
    await local.set({ [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('t1')] } });
    const [first, , second] = await Promise.all([
      store.list(),
      store.update('t1', (task) => ({ ...task, status: 'cancelled', updatedAt: 5 })),
      store.list(),
    ]);
    expect(first.map((task) => task.status)).toEqual(['queued']);
    expect(second.map((task) => task.status)).toEqual(['queued']);
    expect((await store.list()).map((task) => task.status)).toEqual(['cancelled']);
  });

  it('keeps the list as it was when a write fails', async () => {
    const { local, store } = setup();
    await store.add([{ task: makeTask('t1'), context: {} }]);
    local.failWrites = true;
    await expect(store.update('t1', (task) => ({ ...task, status: 'cancelled', updatedAt: 5 }))).rejects.toThrow('quota');
    await expect(store.add([{ task: makeTask('t2'), context: {} }])).rejects.toThrow('quota');
    expect((await store.list()).map((task) => [task.id, task.status])).toEqual([['t1', 'queued']]);
    local.failWrites = false;
    await store.update('t1', (task) => ({ ...task, status: 'cancelled', updatedAt: 6 }));
    expect((await store.list()).map((task) => task.status)).toEqual(['cancelled']);
  });

  it('drops a task that an update made unreadable, from memory and from storage alike', async () => {
    const { local, store } = setup();
    await store.add([{ task: makeTask('t1'), context: {} }, { task: makeTask('t2'), context: {} }]);
    const writes = local.writeCount;
    await store.update('t1', (task) => ({ ...task, source: { ...task.source, title: '' } }));
    expect(local.writeCount).toBe(writes + 1);
    expect((local.data.get(STORAGE_KEYS.tasks) as { tasks: unknown[] }).tasks).toHaveLength(1);
    expect((await store.list()).map((task) => task.id)).toEqual(['t2']);
    expect((await new TaskStore(local, new FakeStorageArea('session')).list()).map((task) => task.id)).toEqual(['t2']);
  });

  it('keeps its own copy of each task, as storage would give it back', async () => {
    const { store } = setup();
    const task = makeTask('t1');
    await store.add([{ task: { ...task, unknown: 'dropped' } as DownloadTask, context: {} }]);
    task.source.title = 'Changed by the caller';
    const updated = await store.update('t1', (current) => ({ ...current, statusMessage: undefined, updatedAt: 2 }) as unknown as DownloadTask);
    expect(updated).toHaveProperty('statusMessage');
    const [kept] = await store.list();
    expect(kept).toEqual({ ...makeTask('t1'), updatedAt: 2 });
    expect(kept).not.toHaveProperty('unknown');
    expect(kept).not.toHaveProperty('statusMessage');
    // Tests run a development build: the kept tasks are frozen, so a caller that changes one fails here.
    expect(() => {
      (kept as { status: string }).status = 'failed';
    }).toThrow(TypeError);
    expect(() => {
      kept?.selection.audioTrackIds.push('a');
    }).toThrow(TypeError);
  });
});

describe('StoredTasksMerger', () => {
  const progress = { segmentsTotal: 10, segmentsDone: 1, bytes: 1, bytesPerSecond: 0, percent: 10, retries: 0, startedAt: 1 };
  const list = (...tasks: DownloadTask[]) => ({ version: 1, tasks: structuredClone(tasks) });

  it('merges like mergeStoredTasks, keeping the object of each task that did not change', () => {
    const merger = new StoredTasksMerger();
    const tasks = list(makeTask('a', { status: 'downloading' }), makeTask('b', { status: 'downloading' }), makeTask('c', { status: 'completed' }));
    const first = merger.merge(tasks, { a: { progress, updatedAt: 5 }, b: { progress, updatedAt: 5 } });
    expect(first).toEqual(mergeStoredTasks(tasks, { a: { progress, updatedAt: 5 }, b: { progress, updatedAt: 5 } }));

    // A progress report of `a` (a new progress value, the same list value).
    const reported = { a: { progress: { ...progress, segmentsDone: 2 }, updatedAt: 6 }, b: { progress, updatedAt: 5 } };
    const second = merger.merge(tasks, reported);
    expect(second).toEqual(mergeStoredTasks(tasks, reported));
    expect(second[0]).not.toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);

    // The same values again (a new object with the same content): the same array.
    expect(merger.merge(tasks, structuredClone(reported))).toBe(second);
  });

  it('parses a new list value again but keeps the tasks whose stored data is the same', () => {
    const merger = new StoredTasksMerger();
    const first = merger.merge(list(makeTask('a'), makeTask('b')), {});
    const next = list(makeTask('a'), makeTask('b', { status: 'cancelled' }), makeTask('c'));
    const second = merger.merge(next, {});
    expect(second).toEqual(mergeStoredTasks(next, {}));
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    // A task whose entry went away (it finished) gets its inline progress back.
    const done = list(makeTask('a', { status: 'completed', progress }));
    const withEntry = merger.merge(list(makeTask('a', { status: 'downloading' })), { a: { progress, updatedAt: 9 } });
    expect(withEntry[0]?.progress).toEqual(progress);
    expect(merger.merge(done, {})).toEqual(mergeStoredTasks(done, {}));
    expect(merger.merge(undefined, undefined)).toEqual([]);
  });
});
