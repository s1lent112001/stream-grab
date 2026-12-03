import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeAll, describe, expect, it } from 'vitest';
import { IndexedDbSegmentStorage } from '@/core/download/download-storage';
import { MediaManager } from '@/core/media/media-manager';
import { parseProbeOutput, probeJob } from '@/core/media/probe';
import type { MediaReport, MediaTaskSpec, SaveRequest } from '@/core/models/download-task';
import { recordingSignature, type RecordingEntry, type RecordingPlanInfo } from '@/core/recording/recording-journal';
import { recordingLayout, type RecordedMarker } from '@/core/recording/recording-layout';
import { containerOfMime, isInitSegment, mediaStart, readInit, type InitInfo } from '@/core/recording/recording-times';
import { NodeFfmpegRunner } from '@tests/fakes/ffmpeg-node';
import { syntheticMedia, type Rendition, type SyntheticMedia } from '@tests/fixtures/media/synthetic-media';

/**
 * Recordings from the player (1.3.0) merged by the real FFmpeg core: appends
 * as players make them (out of order, again, at another quality, with gaps),
 * timed from their own bytes (recording-times.ts), laid out from the journal
 * (recording-layout.ts) and merged by the media pipeline with anchored runs.
 */

const VIDEO_MIME = 'video/mp4; codecs="avc1.42c01e"';
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"';
const ffmpeg = new NodeFfmpegRunner();

let media: SyntheticMedia;
/** The same clip in 4 s segments: fragment boundaries that differ from the 2 s levels. */
let long: SyntheticMedia;
beforeAll(async () => {
  long = await syntheticMedia({ segmentSeconds: 4, segments: 5, fps: 25, video: [{ name: 'v360', width: 640, height: 360 }] });
  // 20 s of 2 s segments, two video levels and separate audio, 25 fps (50 frames per segment).
  media = await syntheticMedia({
    segmentSeconds: 2,
    segments: 10,
    fps: 25,
    video: [
      { name: 'v360', width: 640, height: 360 },
      { name: 'v180', width: 320, height: 180 },
    ],
  });
}, 120_000);

const v360 = (): Rendition => media.fmp4.video['v360'] as Rendition;
const v180 = (): Rendition => media.fmp4.video['v180'] as Rendition;
const sound = (): Rendition => media.fmp4.audio;

interface Append {
  trackId: 'main' | 'audio';
  bytes: Uint8Array<ArrayBuffer>;
}

/** A level's init segment, then its segments `from` … `to − 1` (or the listed ones). */
function level(trackId: Append['trackId'], rendition: Rendition, segments: readonly number[]): Append[] {
  return [
    { trackId, bytes: rendition.init as Uint8Array<ArrayBuffer> },
    ...segments.map((at) => ({ trackId, bytes: rendition.segments[at] as Uint8Array<ArrayBuffer> })),
  ];
}
const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, at) => from + at);

/** Stores appends as a recording leaves them: each one a segment with its journal entry, then the plan and its layout. */
async function record(storage: IndexedDbSegmentStorage, taskId: string, appends: readonly Append[], window: { startSec?: number; endSec?: number } = {}) {
  const info: RecordingPlanInfo = {
    startedAt: 1,
    tracks: [
      { trackId: 'main', trackType: 'main', mime: VIDEO_MIME, container: containerOfMime(VIDEO_MIME) },
      { trackId: 'audio', trackType: 'audio', mime: AUDIO_MIME, container: containerOfMime(AUDIO_MIME) },
    ],
    ...window,
  };
  const inits = new Map<string, InitInfo>();
  const next = new Map<string, number>();
  const markers: RecordedMarker[] = [];
  for (const { trackId, bytes } of appends) {
    const index = next.get(trackId) ?? 0;
    next.set(trackId, index + 1);
    const recording: RecordingEntry = { source: 0 };
    if (isInitSegment(bytes)) {
      recording.init = true;
      inits.set(trackId, readInit(bytes, 'fmp4'));
    } else {
      const time = mediaStart(bytes, 'fmp4', inits.get(trackId));
      if (time !== undefined) recording.time = time;
    }
    await storage.put({ taskId, trackId, index, part: 0 }, new Blob([bytes]));
    await storage.completeSegment({ taskId, trackId, index, bytes: bytes.length, parts: 1 });
    markers.push({ trackId, index, recording });
  }
  const layout = recordingLayout(info, markers);
  const total = [...next.values()].reduce((sum, count) => sum + count, 0);
  await storage.savePlan({ taskId, signature: recordingSignature(taskId), segmentsTotal: total, updatedAt: 1, layout });
  return layout;
}

/** Merges the stored recording; returns the saved file's length, streams and video frames by width. */
async function merge(appends: readonly Append[], window: { startSec?: number; endSec?: number } = {}) {
  const storage = new IndexedDbSegmentStorage(new IDBFactory());
  const layout = await record(storage, 'r', appends, window);
  const reports: MediaReport[] = [];
  const saves: SaveRequest[] = [];
  const blobs = new Map<string, Blob>();
  const manager = new MediaManager({
    storage,
    ffmpeg,
    report: (report) => reports.push(report),
    save: (request) => {
      saves.push(request);
      return Promise.resolve(true);
    },
    createUrl: (blob) => {
      const url = `blob:test/${blobs.size}`;
      blobs.set(url, blob);
      return url;
    },
    revokeUrl: () => undefined,
    reportIntervalMs: 0,
  });
  const spec: MediaTaskSpec = { taskId: 'r', job: 'process', format: 'auto', title: 'Recording' };
  manager.sync([spec]);
  await manager.idle();
  const failure = reports.find((report) => report.outcome)?.outcome;
  const saved = blobs.get(saves[0]?.url ?? '');
  if (!saved) return { layout, failure };
  const probe = parseProbeOutput((await ffmpeg.run(probeJob('out.mp4', saved))).stdout);
  const frames = await ffmpeg.run({
    tool: 'ffprobe',
    args: ['-hide_banner', '-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=width', '-of', 'csv=p=0', '/in/out.mp4'],
    inputs: [{ name: 'out.mp4', data: saved }],
    outputs: [],
  });
  const widths: Record<string, number> = {};
  // One line per frame ("640", or "640," with side data), then the stream and format lines.
  for (const line of frames.stdout.split('\n')) {
    const width = /^(\d+),?$/.exec(line.trim())?.[1];
    if (width !== undefined) widths[width] = (widths[width] ?? 0) + 1;
  }
  return { layout, failure, durationSec: probe?.durationSec, kinds: probe?.streams.map((stream) => stream.kind).sort(), widths, container: saves[0]?.container };
}

describe('a recording from the player merged (real FFmpeg)', () => {
  it('puts a resume fragment appended before the held seek at its place: one 20 s MP4', { timeout: 120_000 }, async () => {
    // hls.js startPosition 12: the 12 s fragment first, then everything from 0 (12 s appended again).
    const result = await merge([...level('main', v360(), [6, ...range(0, 10)]), ...level('audio', sound(), [6, ...range(0, 10)])]);
    expect(result.failure).toBeUndefined();
    expect(result.container).toBe('mp4');
    expect(result.kinds).toEqual(['audio', 'video']);
    expect(result.durationSec).toBeGreaterThan(19.5);
    expect(result.durationSec).toBeLessThan(20.6);
    expect(result.widths).toEqual({ '640': 500 });
  });

  it('keeps the quality appended last across a switch that fetched the same times again, in sync', { timeout: 120_000 }, async () => {
    // 360p 0–8 s, then 180p from 4 s (4–8 s flushed and fetched again at 180p).
    const result = await merge([...level('main', v360(), range(0, 4)), ...level('main', v180(), range(2, 10)), ...level('audio', sound(), range(0, 10))]);
    expect(result.failure).toBeUndefined();
    expect(result.layout[0]?.runStartsSec).toEqual([0, 4]);
    expect(result.durationSec).toBeGreaterThan(19.5);
    expect(result.durationSec).toBeLessThan(20.6);
    // The anchored run boundary may cost the last 360p frame.
    expect(result.widths?.['640']).toBeGreaterThanOrEqual(99);
    expect(result.widths?.['640']).toBeLessThanOrEqual(100);
    expect(result.widths?.['320']).toBe(400);
  });

  it('cuts the old quality where the new one is placed when their fragments end at other times', { timeout: 120_000 }, async () => {
    // 360p in 4 s fragments 0–8 s, then 180p in 2 s fragments from 6 s: the 4–8 s fragment reaches past 6 s.
    const result = await merge([
      ...level('main', long.fmp4.video['v360'] as Rendition, [0, 1]),
      ...level('main', v180(), range(3, 10)),
      ...level('audio', sound(), range(0, 10)),
    ]);
    expect(result.failure).toBeUndefined();
    expect(result.layout[0]?.runStartsSec).toEqual([0, 6]);
    expect(result.durationSec).toBeGreaterThan(19.5);
    expect(result.durationSec).toBeLessThan(20.6);
    // 0–6 s at 360p, 6–20 s at 180p: nothing squeezed in between.
    expect(result.widths?.['640']).toBeGreaterThanOrEqual(149);
    expect(result.widths?.['640']).toBeLessThanOrEqual(151);
    expect(result.widths?.['320']).toBe(350);
  });

  it('records from a chosen start to a chosen end, from the fragments that hold them', { timeout: 120_000 }, async () => {
    const result = await merge([...level('main', v360(), range(0, 10)), ...level('audio', sound(), range(0, 10))], { startSec: 9, endSec: 15 });
    expect(result.failure).toBeUndefined();
    // Fragments 8–10, 10–12, 12–14 and 14–16 s.
    expect(result.durationSec).toBeGreaterThan(7.5);
    expect(result.durationSec).toBeLessThan(8.6);
    expect(result.widths).toEqual({ '640': 200 });
  });

  it('keeps a seek forward as a gap of the same length', { timeout: 120_000 }, async () => {
    const result = await merge([...level('main', v360(), [0, 1, 2, 7, 8, 9]), ...level('audio', sound(), [0, 1, 2, 7, 8, 9])]);
    expect(result.failure).toBeUndefined();
    expect(result.layout[0]?.runStartsSec).toEqual([0, 14]);
    expect(result.durationSec).toBeGreaterThan(19.5);
    expect(result.durationSec).toBeLessThan(20.6);
    expect(result.widths).toEqual({ '640': 300 });
  });
});
