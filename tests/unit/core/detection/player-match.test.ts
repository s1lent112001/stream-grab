import { describe, expect, it } from 'vitest';
import { lengthApart } from '@/core/detection/player-match';
import type { DetectedStream, VariantSummary } from '@/core/models/detected-stream';

const stream = (durationSec: number | undefined, sizes: [number, number][] = [], extra: Partial<DetectedStream> = {}): DetectedStream => ({
  id: 's',
  tabId: 1,
  frameId: 0,
  protocol: 'hls',
  url: 'https://cdn.example/v',
  dedupeKey: 'v',
  evidence: ['script'],
  status: 'ready',
  requestContext: {},
  firstSeen: 0,
  lastSeen: 0,
  media: {
    ...(durationSec === undefined ? {} : { durationSec }),
    audioTracks: [],
    variants: sizes.map(([width, height], n): VariantSummary => ({ id: `${n}`, width, height, audioOnly: false, audioTrackIds: [] })),
  },
  ...extra,
});

describe('lengthApart (1.6.0)', () => {
  it('accepts a player a little longer than the file, showing any of the qualities', () => {
    const video = stream(245.9, [[1080, 1920], [576, 1024]]);
    expect(lengthApart(video, { durationSec: 246.036, width: 576, height: 1024 })).toBeCloseTo(0.136);
    expect(lengthApart(video, { durationSec: 246.2, width: 576, height: 1024 })).toBeUndefined();
    expect(lengthApart(video, { durationSec: 245.9, width: 720, height: 1280 })).toBeUndefined();
  });

  it('goes by the length alone when a size is not known, and never without a length', () => {
    expect(lengthApart(stream(30, [[576, 1024]]), { durationSec: 30 })).toBe(0);
    expect(lengthApart(stream(30), { durationSec: 30, width: 576, height: 1024 })).toBe(0);
    expect(lengthApart(stream(undefined), { durationSec: 30 })).toBeUndefined();
    const { media: _media, ...file } = stream(undefined);
    expect(lengthApart({ ...file, progressive: { container: 'mp4', durationSec: 8, width: 10, height: 20 } }, { durationSec: 8.1, width: 10, height: 21 })).toBeUndefined();
  });
});
