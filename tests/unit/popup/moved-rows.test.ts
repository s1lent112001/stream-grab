import { describe, expect, it } from 'vitest';
import { mediaOfFiles, streamIdFor } from '@/core/detection/video-files';
import { PROGRESSIVE_VARIANT_ID, type DetectedStream, type TrackFile } from '@/core/models/detected-stream';
import { choiceOfMovedRow, defaultChoice, movedRows, withCurrentName, withFileName, withVariant } from '@/popup/selection';

/** What the user already picked while the qualities a page names arrive (1.6.1). */

const file = (name: string, height: number, more: Partial<TrackFile> = {}, info: Partial<TrackFile['info']> = {}): TrackFile => ({
  key: `https://v.example.com/${name}.mp4`,
  frameId: 0,
  url: `https://v.example.com/${name}.mp4?s=1`,
  group: 'g',
  info: { container: 'mp4', acceptsRanges: true, bytes: height * 10_000, durationSec: 30, width: (height * 16) / 9, height, tracks: { video: 'avc1', audio: 'mp4a' }, ...info },
  requestContext: {},
  requestedAt: 1,
  firstSeen: 1,
  lastSeen: 1,
  ...more,
});
const row = (files: TrackFile[]): DetectedStream => ({
  id: streamIdFor(files[0]!.key),
  tabId: 1,
  frameId: 0,
  protocol: 'progressive',
  url: files[0]!.url,
  dedupeKey: files[0]!.key,
  childKeys: files.slice(1).map(({ key }) => key),
  evidence: ['script'],
  status: 'ready',
  requestContext: {},
  firstSeen: 1,
  lastSeen: 1,
  title: 'A video',
  files,
  progressive: files[0]!.info,
  media: mediaOfFiles(files),
});
const heightOf = (stream: DetectedStream, variantId: string) => stream.media?.variants.find(({ id }) => id === variantId)?.height;

const small = file('small', 360);
const large = file('large', 1080, { named: 'omit' });
const before = row([small]);
const after = row([small, large]);

describe('a choice made before the qualities arrive', () => {
  it('stays on the quality it was made for', () => {
    const made = withVariant(before, defaultChoice(before, 'highest')!, PROGRESSIVE_VARIANT_ID);
    const now = withCurrentName(after, made);
    expect(heightOf(after, now.variantId)).toBe(360);
    expect(withCurrentName(after, withFileName(made, 'mine')).fileName).toBe('mine');
    // Untouched, a row takes the best there is now.
    expect(heightOf(after, defaultChoice(after, 'highest')!.variantId)).toBe(1080);
  });

  it('stays on that quality when a better file is found for it', () => {
    const better = file('better', 360, { named: 'omit' }, { bytes: 90_000_000 });
    const now = row([small, large, better]);
    const made = withCurrentName(now, withVariant(after, defaultChoice(after, 'highest')!, PROGRESSIVE_VARIANT_ID));
    expect(heightOf(now, made.variantId)).toBe(360);
    expect(now.media?.variants).toHaveLength(2);
  });
});

describe('a row that became part of another', () => {
  const other = row([large]);

  it('is followed to the row its video is in now', () => {
    expect(movedRows([after], [other.id, after.id, 'unknown'])).toEqual(new Map([[other.id, after.id]]));
    // Nothing moved while it is still a row, or its video is gone.
    expect(movedRows([before, other], [other.id])).toEqual(new Map());
    expect(movedRows([before], [other.id])).toEqual(new Map());
  });

  it('keeps the quality picked in it', () => {
    const made = defaultChoice(other, 'highest')!;
    expect(made.variantId).toBe(PROGRESSIVE_VARIANT_ID);
    expect(heightOf(after, choiceOfMovedRow(after, other.id, made).variantId)).toBe(1080);
  });
});
