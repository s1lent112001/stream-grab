import { describe, expect, it } from 'vitest';
import { hasUnfinishedDownload } from '@/core/detection/eviction';
import { isFeed, splitList } from '@/core/detection/feed';
import type { DetectedStream } from '@/core/models/detected-stream';
import { makeTask } from '@tests/fakes/tasks';

const at = (id: string, firstSeen: number) => ({ id, firstSeen });
/** `count` videos, one every `gapMs`. */
const arrived = (count: number, gapMs: number) => Array.from({ length: count }, (_, i) => at(`v${i + 1}`, i * gapMs));
const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id);

describe('a long feed (1.6.1)', () => {
  it('is a list whose videos kept arriving, not one loaded at once', () => {
    expect(isFeed(arrived(30, 4_000))).toBe(true);
    // Scrolled fast: less than the gap apart, but over a long time.
    expect(isFeed(arrived(30, 900))).toBe(true);
    expect(isFeed(arrived(30, 100))).toBe(false);
    expect(isFeed(arrived(3, 60_000))).toBe(false);
    expect(isFeed([])).toBe(false);
  });

  it('shows the watched video and the 10 newest, newest first; the others are older', () => {
    const { open, older } = splitList(arrived(25, 4_000), 'v3');
    expect(ids(open)).toEqual(['v3', 'v25', 'v24', 'v23', 'v22', 'v21', 'v20', 'v19', 'v18', 'v17', 'v16']);
    expect(ids(older).slice(0, 3)).toEqual(['v15', 'v14', 'v13']);
    expect(older).toHaveLength(14);
    expect(ids(older)).not.toContain('v3');
  });

  it('moves no row once the user is at the list: new ones go after the open ones', () => {
    const before = splitList(arrived(25, 4_000), 'v3');
    const shown = { open: ids(before.open), older: ids(before.older) };
    const { open, older } = splitList(arrived(27, 4_000).filter(({ id }) => id !== 'v24'), 'v3', shown);
    expect(ids(open)).toEqual(['v3', 'v25', 'v23', 'v22', 'v21', 'v20', 'v19', 'v18', 'v17', 'v16', 'v26', 'v27']);
    expect(ids(older)).toEqual(shown.older);
  });

  it('leaves the list of any other page as it is, the watched video first', () => {
    const { open, older } = splitList(arrived(25, 10), 'v3');
    expect(ids(open).slice(0, 3)).toEqual(['v3', 'v1', 'v2']);
    expect(open).toHaveLength(25);
    expect(older).toEqual([]);
  });
});

describe('a video with an unfinished download (1.6.1)', () => {
  const stream: DetectedStream = {
    id: 's1',
    tabId: 1,
    frameId: 0,
    protocol: 'hls',
    url: 'https://cdn.example.com/v/index.m3u8?token=new',
    dedupeKey: 'https://cdn.example.com/v/index.m3u8',
    evidence: ['extension'],
    status: 'ready',
    requestContext: {},
    firstSeen: 1,
    lastSeen: 1,
  };
  const task = (status: 'completed' | 'failed' | 'queued' | 'cancelled', streamId: string, manifestUrl: string) => {
    const made = makeTask('t1', { status });
    return { ...made, source: { ...made.source, streamId, manifestUrl } };
  };

  it('is one waiting, failed or cancelled, by the stream or by its link', () => {
    for (const status of ['queued', 'failed', 'cancelled'] as const) expect(hasUnfinishedDownload(stream, [task(status, 's1', 'https://else.example/x.m3u8')])).toBe(true);
    expect(hasUnfinishedDownload(stream, [task('failed', 'other', 'https://cdn.example.com/v/index.m3u8?token=old')])).toBe(true);
  });

  it('is not one whose download is complete, or of another video', () => {
    expect(hasUnfinishedDownload(stream, [task('completed', 's1', stream.url)])).toBe(false);
    expect(hasUnfinishedDownload(stream, [task('failed', 'other', 'https://cdn.example.com/w/index.m3u8')])).toBe(false);
    expect(hasUnfinishedDownload(stream, [])).toBe(false);
  });
});
