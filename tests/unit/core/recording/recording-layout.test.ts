import { describe, expect, it } from 'vitest';
import { parseLayout } from '@/core/download/track-layout';
import { trackRuns } from '@/core/media/merge-plan';
import { parseRecordingEntry, parseRecordingPlan, type RecordingEntry, type RecordingPlanInfo } from '@/core/recording/recording-journal';
import { recordingLayout, type RecordedMarker } from '@/core/recording/recording-layout';

const VIDEO_MIME = 'video/mp4; codecs="avc1.42c01e"';
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"';

const info = (window: { startSec?: number; endSec?: number } = {}): RecordingPlanInfo => ({
  startedAt: 0,
  tracks: [
    { trackId: 'main', trackType: 'main', mime: VIDEO_MIME, container: 'fmp4' },
    { trackId: 'audio', trackType: 'audio', mime: AUDIO_MIME, container: 'fmp4' },
  ],
  ...window,
});

/** One track's appends in append order: 'i' an init segment, a number a media append at that time, null an untimed piece. */
function appends(trackId: string, items: readonly (number | 'i' | null)[], source = 0, from = 0): RecordedMarker[] {
  return items.map((item, at) => {
    const recording: RecordingEntry = { source };
    if (item === 'i') recording.init = true;
    else if (item !== null) recording.time = item;
    return { trackId, index: from + at, recording };
  });
}

const times = (from: number, to: number, step = 2): number[] => Array.from({ length: (to - from) / step }, (_, at) => from + at * step);

describe('recordingLayout', () => {
  it('puts appends in time order: a resume fragment appended before the held seek joins its place', () => {
    // hls.js startPosition 24: the 24 s fragment first, then 0, 2, 4…; 24 is appended again when reached.
    const [main] = recordingLayout(info(), appends('main', ['i', 24, ...times(0, 30)]));
    expect(main?.runs).toHaveLength(1);
    // Positions: init 0, the early 24 at 1, then 0 s at 2 … 24 s at 14 (wins: appended last), 26 at 15, 28 at 16.
    expect(main?.runs?.[0]).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(main?.runStartsSec).toEqual([0]);
    expect(main?.endSec).toBe(30);
    expect(main?.durationSec).toBe(30);
  });

  it('keeps the quality appended last where a switch appended the same times again, each quality a run of its own', () => {
    // 360p 0–6 s, then the 180p init and 4–10 s (4 and 6 flushed and fetched again at 180p).
    const [main] = recordingLayout(info(), appends('main', ['i', 0, 2, 4, 6, 'i', 4, 6, 8, 10]));
    expect(main?.runs).toEqual([
      [0, 1, 2],
      [5, 6, 7, 8, 9],
    ]);
    expect(main?.initIndexes).toEqual([0, 5]);
    expect(main?.runStartsSec).toEqual([0, 4]);
    expect(main?.endSec).toBe(12);
  });

  it('leaves out media before the chosen start and from the chosen end on', () => {
    const markers = [...appends('main', ['i', ...times(0, 20)]), ...appends('audio', ['i', ...times(0, 20)])];
    const [main, audio] = recordingLayout(info({ startSec: 9, endSec: 15 }), markers);
    // 8 s holds 9 s; 14 s starts before 15 s.
    expect(main?.runs).toEqual([[0, 5, 6, 7, 8]]);
    expect(main?.runStartsSec).toEqual([8]);
    expect(main?.endSec).toBe(16);
    expect(audio?.runStartsSec).toEqual([8]);
  });

  it('never takes a seek for the length of an append: one fragment kept after a jump ends a typical append later (2c)', () => {
    // The player fetched 0 s, then the chosen start 40 s; Stop came after one fragment there.
    const markers = [...appends('main', ['i', 0, 40]), ...appends('audio', ['i', 0, 40])];
    const [main] = recordingLayout(info({ startSec: 40 }), markers);
    expect(main?.runStartsSec).toEqual([40]);
    expect(main?.endSec).toBe(42);
    expect(main?.durationSec).toBe(2);
  });

  it('takes long segments (20 s) for the typical append when every step is long', () => {
    const [main] = recordingLayout(info(), appends('main', ['i', 0, 20, 40, 60]));
    expect(main?.runStartsSec).toEqual([0]);
    expect(main?.endSec).toBe(80);
  });

  it('starts a run at a jump forward, a new timestampOffset and a new MediaSource; places MediaSources one after the other', () => {
    const markers: RecordedMarker[] = [
      ...appends('main', ['i', 10, 12, 14, 30, 32]),
      { trackId: 'main', index: 6, recording: { source: 0, time: 34, offset: 100 } },
      ...appends('main', ['i', 0, 2], 1, 7),
      ...appends('audio', ['i', 10, 12]),
    ];
    const [main, audio] = recordingLayout(info(), markers);
    expect(main?.runs).toEqual([
      [0, 1, 2, 3],
      [0, 4, 5],
      [0, 6],
      [7, 8, 9],
    ]);
    // MediaSource 0 spans 10 → 36, so MediaSource 1 starts at 36.
    expect(main?.runStartsSec).toEqual([10, 30, 34, 36]);
    expect(main?.endSec).toBe(40);
    expect(audio?.runStartsSec).toEqual([10]);
    expect(audio?.endSec).toBe(14);
  });

  it('keeps an untimed piece with the fragment before it', () => {
    const [main] = recordingLayout(info(), appends('main', ['i', 2, null, 0, null]));
    expect(main?.runs).toEqual([[0, 3, 4, 1, 2]]);
    expect(main?.runStartsSec).toEqual([0]);
  });

  it('keeps append order and anchors nothing when a track has an append without a time', () => {
    // A piece with no time and no fragment before it.
    const markers = [...appends('main', ['i', null, 2, 0]), ...appends('audio', ['i', 0, 2])];
    const layout = recordingLayout(info(), markers);
    expect(layout[0]?.runs).toEqual([[0, 1, 2, 3]]);
    expect(layout.every((track) => track.runStartsSec === undefined)).toBe(true);
  });

  it('leaves out media appended before any init segment, tracks without media, and makes an audio-only recording the main track', () => {
    expect(recordingLayout(info(), [...appends('main', [0, 'i']), ...appends('audio', ['i', 0, 2])]).map((track) => [track.trackId, track.trackType])).toEqual([
      ['audio', 'main'],
    ]);
    // MPEG-TS has no init segments.
    const ts: RecordingPlanInfo = { startedAt: 0, tracks: [{ trackId: 'main', trackType: 'main', mime: 'video/mp2t', container: 'mpeg-ts' }] };
    expect(recordingLayout(ts, appends('main', [1.4, 3.4]))[0]?.runs).toEqual([[0, 1]]);
    expect(recordingLayout(info(), [])).toEqual([]);
  });

  it('keeps small chunks appended one after the other (low-latency parts, one frame each)', () => {
    const frames = Array.from({ length: 300 }, (_, at) => at / 30);
    const [main] = recordingLayout(info(), appends('main', ['i', ...frames]));
    expect(main?.runs?.[0]).toHaveLength(301);
    expect(main?.durationSec).toBeCloseTo(10, 1);
    // Irregular parts: 1.04 s follows 1.0 s and is not the same media again.
    const [parts] = recordingLayout(info(), appends('main', ['i', 0, 0.5, 1, 1.04, 2, 2.5, 3, 3.04]));
    expect(parts?.runs?.[0]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('counts a run of re-appended media once even when the times drift a little', () => {
    // 4 s appended three times at slightly different times, apart from each other: one unit, the last append.
    const [main] = recordingLayout(info(), appends('main', ['i', 0, 2, 4, 6, 4.02, 8, 4.04, 10]));
    expect(main?.runs?.[0]).toEqual([0, 1, 2, 7, 4, 6, 8]);
  });

  it('records where each run starts in its own bytes, before timestampOffset', () => {
    const markers: RecordedMarker[] = [
      { trackId: 'main', index: 0, recording: { source: 0, init: true } },
      { trackId: 'main', index: 1, recording: { source: 0, time: 110, offset: 100 } },
      { trackId: 'main', index: 2, recording: { source: 0, time: 112, offset: 100 } },
    ];
    const [main] = recordingLayout(info(), markers);
    expect(main?.runStartsSec).toEqual([110]);
    expect(main?.runMediaStartsSec).toEqual([10]);
  });

  it('applies the chosen times to the first MediaSource only, and to no track when one is not timed', () => {
    const markers = [...appends('main', ['i', ...times(100, 120)]), ...appends('main', ['i', ...times(0, 10)], 1, 11)];
    const [main] = recordingLayout(info({ startSec: 110, endSec: 116 }), markers);
    // 110–116 of the first; all of the second (the player started over).
    expect(main?.runs).toEqual([
      [0, 6, 7, 8],
      [11, 12, 13, 14, 15, 16],
    ]);
    expect(main?.runStartsSec).toEqual([110, 116]);
    const mixed = recordingLayout(info({ startSec: 4 }), [...appends('main', ['i', 0, 2, 4, 6]), ...appends('audio', ['i', null, 2, 4])]);
    expect(mixed[0]?.runs).toEqual([[0, 1, 2, 3, 4]]);
    expect(mixed.every((track) => track.runStartsSec === undefined)).toBe(true);
  });

  it('never gives a negative length in append order, so the layout survives storage', () => {
    const webm: RecordingPlanInfo = { startedAt: 0, tracks: [{ trackId: 'main', trackType: 'main', mime: 'video/webm', container: 'webm' }] };
    const layout = recordingLayout(webm, [...appends('main', ['i', 24, 0, 2]), ...appends('main', ['i', null], 1, 4)]);
    expect(layout[0]?.durationSec).toBeGreaterThan(0);
    expect(parseLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
  });

  it('gives runs that trackRuns returns and that survive storage', () => {
    const layout = recordingLayout(info(), appends('main', ['i', 0, 2, 'i', 2, 4]));
    expect(parseLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    expect(layout[0] ? trackRuns(layout[0]) : []).toEqual([
      [0, 1],
      [3, 4, 5],
    ]);
    // A damaged run list or timeline: the layout is refused.
    expect(parseLayout([{ ...layout[0], runs: [[0, 99]] }])).toBeNull();
    expect(parseLayout([{ ...layout[0], endSec: 'end' }])).toBeNull();
  });
});

describe('recording journal', () => {
  it('reads entries and plans back, refusing damaged ones', () => {
    expect(parseRecordingEntry({ source: 1, init: true, time: 2.5, offset: -1 })).toEqual({ source: 1, init: true, time: 2.5, offset: -1 });
    expect(parseRecordingEntry({ source: -1 })).toBeUndefined();
    const plan = { ...info({ startSec: 5, endSec: 60 }), endReason: 'stopped' };
    expect(parseRecordingPlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    expect(parseRecordingPlan({ ...plan, endSec: 4, endReason: 'nope' })).toEqual(info({ startSec: 5 }));
    expect(parseRecordingPlan({ ...plan, tracks: [{ trackId: 'x', trackType: 'subtitle', mime: '', container: 'fmp4' }] })).toBeUndefined();
  });
});
