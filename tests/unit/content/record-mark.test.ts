// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { armRecording } from '@/content/recording/arm-recording';
import { markFrame, parseRecordMark, RECORD_MARK_KEY, RECORD_MARK_TTL_MS, takeRecordMark } from '@/content/recording/record-mark';

const FRAME = 'https://site.example/watch';
const mark = (fields: Record<string, unknown> = {}) => JSON.stringify({ at: 1000, taskId: 'task-1', frame: FRAME, index: 1, ...fields });

describe('the record mark (1.3.0)', () => {
  beforeEach(() => {
    sessionStorage.clear();
    document.body.replaceChildren();
  });

  it('parses a valid mark and drops what it does not know or allow', () => {
    expect(parseRecordMark(mark({ start: 10, end: 30, rate: 4, extra: 'x' }))).toEqual({ at: 1000, taskId: 'task-1', frame: FRAME, index: 1, start: 10, end: 30, rate: 4 });
    // Live: never faster. An end before the start is dropped, so is a rate other than 2 or 4.
    expect(parseRecordMark(mark({ live: true, rate: 4, start: 10, end: 5 }))).toEqual({ at: 1000, taskId: 'task-1', frame: FRAME, index: 1, start: 10, live: true });
    expect(parseRecordMark(mark({ rate: 3 }))).not.toHaveProperty('rate');
    for (const bad of ['not json', 'null', mark({ taskId: '../x' }), mark({ index: -1 }), mark({ at: 'now' })]) expect(parseRecordMark(bad)).toBeUndefined();
  });

  it('is taken once by its own frame, left for another frame of the origin, dropped when stale or malformed', () => {
    sessionStorage.setItem(RECORD_MARK_KEY, mark());
    // Another frame of the same origin shares the storage: it leaves a fresh mark alone.
    expect(takeRecordMark(sessionStorage, 'https://site.example/other', 2000)).toBeUndefined();
    expect(sessionStorage.getItem(RECORD_MARK_KEY)).not.toBeNull();
    expect(takeRecordMark(sessionStorage, FRAME, 2000)).toMatchObject({ taskId: 'task-1', index: 1 });
    // Removed when read: the next load sleeps again.
    expect(sessionStorage.getItem(RECORD_MARK_KEY)).toBeNull();
    expect(takeRecordMark(sessionStorage, FRAME, 2000)).toBeUndefined();

    sessionStorage.setItem(RECORD_MARK_KEY, mark());
    expect(takeRecordMark(sessionStorage, 'https://site.example/other', 1000 + RECORD_MARK_TTL_MS)).toBeUndefined();
    expect(sessionStorage.getItem(RECORD_MARK_KEY)).toBeNull();
    sessionStorage.setItem(RECORD_MARK_KEY, '{broken');
    expect(takeRecordMark(sessionStorage, FRAME, 2000)).toBeUndefined();
    expect(sessionStorage.getItem(RECORD_MARK_KEY)).toBeNull();
  });

  it('is tied to the query of its frame too: embeds of one provider differ by it only', () => {
    const embed = (search: string) => markFrame({ origin: 'https://player.example', pathname: '/embed', search });
    sessionStorage.setItem(RECORD_MARK_KEY, mark({ frame: embed('?id=2') }));
    expect(takeRecordMark(sessionStorage, embed('?id=1'), 2000)).toBeUndefined();
    expect(takeRecordMark(sessionStorage, embed('?id=2'), 2000)).toMatchObject({ taskId: 'task-1' });
  });

  it('is written by the content script for a <video> still on the page', () => {
    document.body.append(document.createElement('video'), document.createElement('video'));
    expect(armRecording(document, window, { taskId: 'task-2', videoIndex: 1, startSec: 12, rate: 2 }, 5000)).toEqual({ armed: true });
    const written = JSON.parse(sessionStorage.getItem(RECORD_MARK_KEY) ?? '{}') as Record<string, unknown>;
    expect(written).toEqual({ at: 5000, taskId: 'task-2', frame: markFrame(location), index: 1, start: 12, rate: 2 });
    expect(takeRecordMark(sessionStorage, markFrame(location), 6000)).toMatchObject({ taskId: 'task-2', start: 12 });
    expect(() => armRecording(document, window, { taskId: 'task-2', videoIndex: 2 })).toThrow('no longer on the page');
    expect(() => armRecording(document, window, { taskId: 'bad id', videoIndex: 0 })).toThrow('Invalid');
  });
});
