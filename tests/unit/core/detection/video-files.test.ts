import { describe, expect, it } from 'vitest';
import { folderOfFile, groupVideoFiles, isLikelyHalfOf, mediaOfFiles, type UnknownFile } from '@/core/detection/video-files';
import type { FileTracks, ProgressiveInfo, TrackFile } from '@/core/models/detected-stream';

/** Which files loaded by script are one video, by the signs of 1.6.1 (the others: script-files.test.ts). */
const PICTURE: FileTracks = { video: 'hvc1' };
const SOUND: FileTracks = { audio: 'mp4a' };
const BOTH: FileTracks = { video: 'avc1', audio: 'mp4a' };
const HOST = 'https://cdn.example/tos';

function file(path: string, tracks: FileTracks, requestedAt: number, info: Partial<ProgressiveInfo> = {}, frameId = 0): TrackFile {
  const size = tracks.video === undefined ? {} : { width: 1920, height: 1080 };
  return {
    key: path,
    url: `${HOST}/${path}`,
    frameId,
    requestedAt,
    firstSeen: requestedAt,
    lastSeen: requestedAt,
    requestContext: {},
    info: { container: 'mp4', bytes: 1_000_000, durationSec: 60, tracks, ...size, ...info },
  };
}

/** A file whose tracks are not known, asked for at `at`. */
const unknown = (at: number, path = 'elsewhere', checking = false): UnknownFile => ({ url: `${HOST}/${path}`, frameId: 0, at, checking });

/** The videos as lists of paths; `!` after one without sound. */
const videos = (files: TrackFile[], others: UnknownFile[] = []): string[] =>
  groupVideoFiles(files, others).videos.map(
    (video) => video.files.map((own) => own.key).join(' + ') + (mediaOfFiles(video.files).variants.some((variant) => variant.silent) ? ' !' : ''),
  );

const A = 'o8R5PmAeRI';
const B = 'q1fPQD77xK';

describe('a picture and a sound file in one folder named like an id (1.6.1)', () => {
  it('are one video at any moment, also next to files that are not known', () => {
    const picture = file(`${A}/media-video-1/`, PICTURE, 1_000);
    const sound = file(`${A}/media-audio-1/`, SOUND, 9_000, { durationSec: 60.04 });
    const pair = [`${A}/media-video-1/ + ${A}/media-audio-1/`];
    expect(videos([picture, sound])).toEqual(pair);
    expect(videos([sound, picture], [unknown(1_000), unknown(9_000), unknown(20_000, `${A}/other`)])).toEqual(pair);
  });

  it('take nothing from another folder of the same moment and length', () => {
    const pair = (id: string) => [file(`${id}/v`, PICTURE, 1_000), file(`${id}/a`, SOUND, 1_000)];
    expect(videos([...pair(A), ...pair(B)])).toEqual([`${A}/v + ${A}/a`, `${B}/v + ${B}/a`]);
    // Once a folder's pair is known, what is left of the moment is clear too.
    expect(videos([...pair(A), file(`${B}/v`, PICTURE, 1_000), file('c3/a', SOUND, 1_001)])).toEqual([`${A}/v + ${A}/a`, `${B}/v + c3/a`]);
  });

  it('are no pair with two candidates, another length, or in a folder of many videos', () => {
    const [v, a] = [file(`${A}/v`, PICTURE, 1_000), file(`${A}/a`, SOUND, 5_000)];
    const alone = `${A}/v !`;
    expect(videos([v, a, file(`${A}/b`, SOUND, 9_000)])).toEqual([alone]);
    expect(videos([v, a, file(`${A}/w`, PICTURE, 5_400)])).toEqual([alone, `${A}/w !`]);
    expect(videos([v, file(`${A}/a`, SOUND, 5_000, { durationSec: 60.4 })])).toEqual([alone]);
    expect(videos([v, a, file(`${A}/other`, BOTH, 7_000, { durationSec: 90 })])).toEqual([alone, `${A}/other`]);
    // A folder of the whole site, or none.
    for (const folder of ['videos/', '2024/', '20251224/', '2025-12-24/', 'videos-2024/', 'tos-eu-pv-0037/', '']) {
      expect(videos([file(`${folder}v1`, PICTURE, 1_000), file(`${folder}a2`, SOUND, 9_000)])).toEqual([`${folder}v1 !`]);
    }
  });
});

it('knows folders named like an id', () => {
  const inFolder = (name: string) => folderOfFile(`${HOST}/${name}/media-video-1/`) !== undefined;
  for (const id of ['oAEGJDRgcoAFaEOKBfRRyKfqAvD0BBAAUAcrGS', 'o8R5PmAeRI', '550e8400-e29b-41d4-a716-446655440000', '7412345678901234567', '9f86d081884c7d65']) expect(inFolder(id)).toBe(true);
});

describe('a quality chosen later (1.6.1)', () => {
  const small = { width: 960, height: 540 };
  const pair = [file('a/v', PICTURE, 1_000, small), file('b/a', SOUND, 1_001)];

  it('joins the one paired video of its frame, length and shape', () => {
    expect(videos([...pair, file('c/v', PICTURE, 30_000)])).toEqual(['a/v + b/a + c/v']);
    expect(videos([file('c/v', PICTURE, 30_000), file('d/v', PICTURE, 60_000, { width: 1280, height: 720 }), ...pair])).toEqual(['a/v + b/a + c/v + d/v']);
    // Sizes are rounded: 404 x 720 and 1080 x 1920 are one shape.
    const upright = [file('a/v', PICTURE, 1_000, { width: 404, height: 720 }), file('b/a', SOUND, 1_001)];
    expect(videos([...upright, file('c/v', PICTURE, 30_000, { width: 1080, height: 1920 })])).toEqual(['a/v + b/a + c/v']);
  });

  it('joins nothing of another length, shape or frame, nor what was asked for before', () => {
    expect(videos([...pair, file('c/v', PICTURE, 30_000, { durationSec: 60.3 })])).toEqual(['a/v + b/a', 'c/v !']);
    expect(videos([...pair, file('c/v', PICTURE, 30_000, { width: 1080, height: 1920 })])).toEqual(['a/v + b/a', 'c/v !']);
    expect(videos([...pair, file('c/v', PICTURE, 30_000, {}, 4)])).toEqual(['a/v + b/a', 'c/v !']);
    expect(videos([...pair, file('c/v', PICTURE, 100)])).toEqual(['c/v !', 'a/v + b/a']);
  });

  it('joins nothing when another video would do as well: paired, whole or without sound', () => {
    const late = file('c/v', PICTURE, 30_000);
    expect(videos([...pair, file('d/v', PICTURE, 9_000), file('e/a', SOUND, 9_001), late])).toEqual(['a/v + b/a', 'd/v + e/a', 'c/v !']);
    expect(videos([...pair, file('w/w', BOTH, 9_000), late])).toEqual(['a/v + b/a', 'w/w', 'c/v !']);
    expect(videos([file('d/v', PICTURE, 100), ...pair, late])).toEqual(['d/v !', 'a/v + b/a', 'c/v !']);
  });

  it('joins no clip of a feed cut to one length and one size', () => {
    expect(videos([...pair, file('c/v', PICTURE, 30_000, small)])).toEqual(['a/v + b/a', 'c/v !']);
    expect(videos([...pair, file('c/v', PICTURE, 30_000), file('d/v', PICTURE, 60_000)])).toEqual(['a/v + b/a', 'c/v !', 'd/v !']);
  });

  it('joins nothing while its own sound may be among the files not known, or be one of two', () => {
    expect(videos([...pair, file('c/v', PICTURE, 30_000)], [unknown(30_001)])).toEqual(['a/v + b/a', 'c/v !']);
    expect(videos([...pair, file(`${A}/v`, PICTURE, 30_000)], [unknown(50_000, `${A}/a`)])).toEqual(['a/v + b/a', `${A}/v !`]);
    const sounds = [file('d/a', SOUND, 30_000), file('e/a', SOUND, 30_001)];
    expect(videos([...pair, file('c/v', PICTURE, 30_000), ...sounds])).toEqual(['a/v + b/a', 'c/v !']);
  });
});

describe('a file nearby whose tracks are not known (1.6.1)', () => {
  const [picture, sound] = [file('a/v', PICTURE, 1_000), file('b/a', SOUND, 1_003)];

  it('breaks no pair of one instant without other candidates', () => {
    expect(videos([picture, sound], [unknown(1_001), unknown(1_250), unknown(1_200, 'x', true)])).toEqual(['a/v + b/a']);
  });

  it('still breaks one further apart, or with another candidate, also one still being checked', () => {
    expect(videos([picture, sound], [unknown(1_005, 'x', true)])).toEqual(['a/v !']);
    expect(videos([picture, file('b/a', SOUND, 1_100)], [unknown(1_001)])).toEqual(['a/v !']);
    expect(videos([picture, sound, file('c/a', SOUND, 1_200)], [unknown(1_001)])).toEqual(['a/v !']);
    expect(videos([picture, sound, file('c/v', PICTURE, 1_200)], [unknown(1_001)])).toEqual(['a/v !', 'c/v !']);
  });
});

it('knows a request that was likely for the other half of a picture file', () => {
  const picture = file('p1/media-video-1/', PICTURE, 1_000);
  const asked = (path: string, at = 1_003, frameId = 0) => ({ url: `${HOST}/${path}`, at, frameId });
  expect(isLikelyHalfOf(picture, asked('q7/media-audio-1/'))).toBe(true);
  expect(isLikelyHalfOf(picture, asked('q7/media-audio-1/', 1_200))).toBe(false);
  expect(isLikelyHalfOf(picture, asked('q7/media-audio-1/', 1_003, 2))).toBe(false);
  for (const path of ['report', 'q7/list.json', 'q7/seg-1.m4s', 'q7/media-audio-1/?range=0-900']) expect(isLikelyHalfOf(picture, asked(path))).toBe(false);
  for (const url of ['https://cdn.example/api/q7/list/', 'https://api.example/tos/q7/list/']) expect(isLikelyHalfOf(picture, { url, at: 1_000, frameId: 0 })).toBe(false);
});
