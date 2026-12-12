import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { IndexedDbSegmentStorage } from '@/core/download/download-storage';
import type * as FfmpegJobModule from '@/core/media/ffmpeg-job';
import type { FfmpegJob, FfmpegResult } from '@/core/media/ffmpeg-job';
import { MediaManager } from '@/core/media/media-manager';
import type { MediaReport } from '@/core/models/download-task';
import { englishOf } from '@/shared/i18n/i18n';
import { probeResult, ScriptedRunner } from '@tests/fakes/fake-ffmpeg';
import { storeSegments } from '@tests/fakes/stored-media';

// A cap of 4 inputs stands for FFmpeg's 8192, so the test needs a few runs, not thousands.
vi.mock('@/core/media/ffmpeg-job', async (importOriginal) => ({ ...(await importOriginal<typeof FfmpegJobModule>()), MAX_INPUTS: 4 }));

const VIDEO = { codec_type: 'video', codec_name: 'h264', width: 320, height: 180 };
const merged = (job: FfmpegJob): FfmpegResult => ({ ...probeResult([]), exitCode: 0, stdout: '', outputs: [{ name: job.outputs[0] ?? '', data: new Blob(['merged']) }] });

async function process(runs: number) {
  const storage = new IndexedDbSegmentStorage(new IDBFactory());
  const runner = new ScriptedRunner((job) => Promise.resolve(job.tool === 'ffmpeg' ? merged(job) : probeResult([VIDEO])));
  const reports: MediaReport[] = [];
  const manager = new MediaManager({
    storage,
    ffmpeg: runner,
    report: (report) => reports.push(report),
    save: () => Promise.resolve(true),
    createUrl: () => 'blob:test/1',
    revokeUrl: () => undefined,
    reportIntervalMs: 0,
  });
  // Each segment after a discontinuity of its own: one run, one FFmpeg input, per segment.
  const segments = Array.from({ length: runs }, (_, i) => ({ body: new Uint8Array([0x47, i, 0, 0]), duration: 4, discontinuity: i }));
  await storeSegments(storage, 't', [{ trackId: 'main', trackType: 'main', container: 'mpeg-ts', segments }]);
  manager.sync([{ taskId: 't', job: 'process', format: 'auto', title: 'Video' }]);
  await manager.idle();
  manager.sync([]);
  await manager.idle();
  return { outcome: reports.find((report) => report.outcome)?.outcome, merges: runner.jobs.filter((job) => job.tool === 'ffmpeg').length, storage };
}

describe('mergeTask: more runs than FFmpeg can open (1.4.0)', () => {
  it('fails with a clear message before FFmpeg runs, keeping the data', async () => {
    const { outcome, merges, storage } = await process(5); // 5 runs + the concat list = 6 inputs
    expect(outcome && 'message' in outcome ? { ...outcome, message: englishOf(outcome.message) } : outcome).toEqual({
      status: 'failed',
      message:
        'This video cannot be merged into one file: its timestamps start over in many segments, so it would be joined from 6 pieces, more than the 4 FFmpeg can open at once. Retry would fail the same way; the downloaded segments are kept.',
    });
    expect(merges).toBe(0);
    expect(await storage.taskIds()).toEqual(['t']);
  });

  it('merges as before within the cap', async () => {
    const { outcome, merges } = await process(3); // 3 runs + the list = 4 inputs
    expect(outcome).toBeUndefined(); // success is handed over as a save, not an outcome
    expect(merges).toBe(1);
  });
});
