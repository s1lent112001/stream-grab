import { describe, expect, it } from 'vitest';
import {
  detectionPagesKey,
  detectionStorageKey,
  parseStoredTabDetections,
  SessionDetectionStore,
  type StoredTabDetections,
} from '@/core/detection/detection-store';
import type { DetectedStream } from '@/core/models/detected-stream';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

const stream: DetectedStream = {
  id: 's1',
  tabId: 4,
  frameId: 0,
  protocol: 'dash',
  url: 'https://a.example/x.mpd',
  dedupeKey: 'https://a.example/x.mpd',
  evidence: ['extension', 'content-type'],
  status: 'ready',
  manifest: { role: 'presentation', live: false, drmSystems: [], encryption: 'none' },
  requestContext: { referer: 'https://site.example/' },
  title: 'A video',
  titleFrom: 'post',
  durationHint: 30,
  firstSeen: 1,
  lastSeen: 2,
  inspectedAt: 3,
};

const record: StoredTabDetections = { version: 1, tabId: 4, generation: 2, pageUrl: 'https://site.example/', streams: [stream], updatedAt: 9 };

describe('SessionDetectionStore', () => {
  it('keeps that a title is a guess (1.6.1)', async () => {
    const store = new SessionDetectionStore(new FakeStorageArea('session'));
    await store.save({ ...record, streams: [{ ...stream, titleFrom: 'guess' }] });
    expect((await store.load(4))?.streams[0]?.titleFrom).toBe('guess');
  });

  it('round-trips a tab record under a per-tab key', async () => {
    const area = new FakeStorageArea('session');
    const store = new SessionDetectionStore(area);
    await store.save(record);
    expect([...area.data.keys()]).toEqual([detectionStorageKey(4)]);
    await expect(store.load(4)).resolves.toEqual(record);
    await store.remove(4);
    await expect(store.load(4)).resolves.toBeNull();
  });

  it('keeps remembered pages under their own key, written only when asked, dropping unusable ones and the oldest beyond 8 (1.4.0)', async () => {
    const area = new FakeStorageArea('session');
    const store = new SessionDetectionStore(area);
    const page = (n: number) => ({ key: `https://site.example/watch/${n}`, streams: [stream] });
    await store.save({ ...record, pages: [page(1)] }, { pages: true });
    expect(area.data.get(detectionStorageKey(4))).not.toHaveProperty('pages');
    expect(area.data.get(detectionPagesKey(4))).toEqual({ version: 1, pages: [page(1)] });

    // A write of the record alone leaves the pages as they are.
    await store.save({ ...record, generation: 3, pages: [page(2)] });
    await expect(store.load(4)).resolves.toEqual({ ...record, generation: 3, pages: [page(1)] });

    area.data.set(detectionPagesKey(4), {
      version: 1,
      pages: [{ key: 7, streams: [] }, { key: 'https://site.example/x' }, ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(page)],
    });
    const loaded = await store.load(4);
    expect(loaded?.pages?.map((kept) => kept.key)).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `https://site.example/watch/${n}`));
    expect(loaded?.pages?.[0]?.streams).toEqual([stream]);
    // Read with the record in one call.
    expect(area.gets).toBe(2);

    await store.remove(4);
    expect(area.data.size).toBe(0);
  });

  it('reads the records of several tabs in one call, without their pages (1.4.0)', async () => {
    const area = new FakeStorageArea('session');
    const store = new SessionDetectionStore(area);
    await store.save({ ...record, pages: [{ key: 'https://site.example/', streams: [stream] }] }, { pages: true });
    await store.save({ ...record, tabId: 6 });
    area.data.set(detectionStorageKey(7), { version: 9 });
    const gets = area.gets;
    const loaded = await store.loadMany([4, 5, 6, 7]);
    expect(area.gets).toBe(gets + 1);
    expect(loaded.map((data) => data.tabId).sort()).toEqual([4, 6]);
    expect(loaded.every((data) => data.pages === undefined)).toBe(true);
    await expect(store.loadMany([])).resolves.toEqual([]);
  });
});

describe('parseStoredTabDetections', () => {
  it('keeps the list key (1.2.1)', () => {
    const parsed = parseStoredTabDetections({ ...record, listKey: 'https://site.example/watch/0', listStartedAt: 1_234.5 });
    expect(parsed?.listKey).toBe('https://site.example/watch/0');
    expect(parsed?.listStartedAt).toBe(1_234.5);
    expect(parseStoredTabDetections({ ...record, listStartedAt: 'soon' })?.listStartedAt).toBeUndefined();
  });

  it('rejects unusable records', () => {
    for (const raw of [undefined, null, 'x', { version: 2, tabId: 1, generation: 0, streams: [] }, { version: 1, streams: [] }]) {
      expect(parseStoredTabDetections(raw)).toBeNull();
    }
  });

  it('keeps progressive files with their container and validated details, and drops them without a container', () => {
    const { manifest: _manifest, ...base } = stream;
    const file = { ...base, id: 'p1', protocol: 'progressive', url: 'https://a.example/clip.webm', dedupeKey: 'https://a.example/clip.webm' };
    const parsed = parseStoredTabDetections({
      ...record,
      streams: [
        {
          ...file,
          hidden: 'short-clip',
          progressive: {
            container: 'webm',
            mimeType: 'video/webm',
            bytes: 52_428_800,
            acceptsRanges: true,
            needsContext: true,
            fileName: 'clip.webm',
            durationSec: 12.5,
            width: 640,
            height: 360,
            junk: 1,
          },
        },
        {
          ...file,
          id: 'p2',
          hidden: 'spam',
          progressive: { container: 'mp4', bytes: -5, acceptsRanges: 'yes', needsContext: 'yes', mimeType: 42, durationSec: 0, width: 1.5, height: '360' },
        },
        { ...file, id: 'p3', progressive: { container: 'mkv' } },
        { ...file, id: 'p4' },
      ],
    });
    expect(parsed?.streams.map((entry) => [entry.id, entry.hidden, entry.progressive])).toEqual([
      [
        'p1',
        'short-clip',
        { container: 'webm', mimeType: 'video/webm', bytes: 52_428_800, acceptsRanges: true, needsContext: true, fileName: 'clip.webm', durationSec: 12.5, width: 640, height: 360 },
      ],
      ['p2', undefined, { container: 'mp4' }],
    ]);
    // HLS/DASH streams are unchanged and carry no progressive details.
    expect(parseStoredTabDetections(record)?.streams[0]).toEqual(stream);
  });

  it('drops invalid streams and unknown enum values but keeps valid ones', () => {
    const parsed = parseStoredTabDetections({
      ...record,
      streams: [
        { ...stream, evidence: ['extension', 'telepathy'], manifest: { ...stream.manifest, drmSystems: ['widevine', 'x'] } },
        { ...stream, id: 's2', status: 'exploded' },
        { ...stream, id: 's3', protocol: 'smooth' },
        'garbage',
      ],
    });
    expect(parsed?.streams).toHaveLength(1);
    expect(parsed?.streams[0]?.evidence).toEqual(['extension']);
    expect(parsed?.streams[0]?.manifest?.drmSystems).toEqual(['widevine']);
  });

  it('validates the media summary', () => {
    const parsed = parseStoredTabDetections({
      ...record,
      streams: [
        {
          ...stream,
          media: {
            durationSec: 'long',
            variants: [{ id: 'video-0', height: 1080, width: -5, videoCodec: 'avc1.640028', audioOnly: 'no', audioTrackIds: ['audio-0', 7] }, { height: 720 }, null],
            audioTracks: [{ id: 'audio-0', name: 'English', language: 'en', isDefault: true }, { id: 'audio-1', language: 'fr' }],
          },
        },
      ],
    });
    expect(parsed?.streams[0]?.media).toEqual({
      variants: [{ id: 'video-0', height: 1080, videoCodec: 'avc1.640028', audioOnly: false, audioTrackIds: ['audio-0'] }],
      audioTracks: [{ id: 'audio-0', name: 'English', language: 'en', isDefault: true }],
    });
  });
});
