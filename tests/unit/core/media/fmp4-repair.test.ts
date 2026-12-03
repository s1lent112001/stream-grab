import { beforeAll, describe, expect, it } from 'vitest';
import type { FfmpegSession } from '@/core/media/ffmpeg-session';
import { dropEmptySamples } from '@/core/media/fmp4-repair';
import { parseProbeOutput, probeError, probeJob } from '@/core/media/probe';
import { prepareTrack } from '@/core/media/track-data';
import { loadNodeSession, syncBlob } from '@tests/fakes/ffmpeg-node';
import { syntheticMedia, type Rendition, type SyntheticMedia } from '@tests/fixtures/media/synthetic-media';

/**
 * Empty samples (trun sample size 0) in fragmented MP4: FFmpeg's demuxer
 * refuses the whole input with "Invalid data found when processing input"
 * (a 1.6 GB live capture failed on one such sample); fmp4-repair.ts drops
 * them from a segment's head and fixes the sizes and offsets around them.
 */

// ---- Hand-built boxes ----

const u32 = (value: number): number[] => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
const u64 = (value: number): number[] => [...u32(Math.floor(value / 2 ** 32)), ...u32(value >>> 0)];
const box = (type: string, ...payload: number[][]): number[] => {
  const body = payload.flat();
  return [...u32(body.length + 8), ...[...type].map((char) => char.charCodeAt(0)), ...body];
};
const full = (version: number, flags: number): number[] => [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff];

interface Sample {
  duration: number;
  size: number;
}

/** traf with tfhd (default-base-is-moof unless `tfhdFlags` says otherwise), tfdt v1 and one trun (duration + size per sample). */
const traf = (id: number, tfdt: number, samples: readonly Sample[], dataOffset: number, tfhdFlags = 0x20000): number[] =>
  box(
    'traf',
    box('tfhd', full(0, tfhdFlags), u32(id), tfhdFlags & 1 ? u64(0) : []),
    box('tfdt', full(1, 0), u64(tfdt)),
    box('trun', full(0, 0x301), u32(samples.length), u32(dataOffset), samples.flatMap((sample) => [...u32(sample.duration), ...u32(sample.size)])),
  );

/** sidx v1 for one track, one reference of `size` bytes starting right after it. */
const sidx = (id: number, size: number): number[] => box('sidx', full(1, 0), u32(id), u32(90_000), u64(0), u64(0), [0, 0, 0, 1], u32(size), u32(45_000), u32(0x90000000));

/** A segment as live packagers send it: sidx, moof (video traf, audio traf), mdat; data offsets and sidx sizes consistent. */
function segment(video: readonly Sample[], audio: readonly Sample[], tfhdFlags = 0x20000): Uint8Array {
  const mdatBody = [...video, ...audio].reduce((sum, sample) => sum + sample.size, 0);
  // Two passes: the moof's size decides the data offsets.
  const videoBytes = video.reduce((sum, sample) => sum + sample.size, 0);
  const build = (moofSize: number): number[] =>
    box('moof', box('mfhd', full(0, 0), u32(7)), traf(1, 900_000, video, moofSize + 8, tfhdFlags), traf(2, 480_000, audio, moofSize + 8 + videoBytes));
  const moof = build(build(0).length);
  const mdat = box('mdat', Array.from({ length: mdatBody }, (_, index) => index & 0xff));
  const referenced = moof.length + mdat.length;
  return new Uint8Array([...sidx(1, referenced), ...sidx(2, referenced), ...moof, ...mdat]);
}

/** Reads the fields the repair changes. */
function inspect(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (at: number) => String.fromCharCode(...bytes.subarray(at + 4, at + 8));
  const sidxSizes = [0, 52].map((at) => view.getUint32(at + 40) & 0x7fffffff);
  const moofAt = 104;
  const moofSize = view.getUint32(moofAt);
  const trafs: { size: number; tfdt: number; dataOffset: number; samples: Sample[] }[] = [];
  let at = moofAt + 8 + 16; // after mfhd
  while (at < moofAt + moofSize) {
    const size = view.getUint32(at);
    let inner = at + 8;
    let tfdt = 0;
    let dataOffset = 0;
    const samples: Sample[] = [];
    while (inner < at + size) {
      const innerSize = view.getUint32(inner);
      if (type(inner) === 'tfdt') tfdt = Number(view.getBigUint64(inner + 12));
      if (type(inner) === 'trun') {
        const count = view.getUint32(inner + 12);
        dataOffset = view.getInt32(inner + 16);
        for (let sample = 0; sample < count; sample++) samples.push({ duration: view.getUint32(inner + 20 + sample * 8), size: view.getUint32(inner + 24 + sample * 8) });
      }
      inner += innerSize;
    }
    trafs.push({ size, tfdt, dataOffset, samples });
    at += size;
  }
  const mdatAt = moofAt + moofSize;
  return { sidxSizes, moofSize, trafs, mdatType: type(mdatAt), mdatAt, length: bytes.length };
}

const V = (duration: number, size: number): Sample => ({ duration, size });

describe('dropEmptySamples', () => {
  it('leaves a segment without empty samples alone', () => {
    expect(dropEmptySamples(segment([V(1500, 10), V(1500, 20)], [V(1024, 5)]))).toBeUndefined();
  });

  it('drops an empty sample, gives its duration to the sample before it, and fixes sizes and offsets', () => {
    const before = segment([V(1500, 10), V(1500, 20), V(15_000, 0), V(1500, 30)], [V(1024, 5), V(1024, 6)]);
    const was = inspect(before);
    const after = dropEmptySamples(before);
    expect(after).toBeDefined();
    const now = inspect(after as Uint8Array);
    expect(now.length).toBe(was.length - 8);
    expect(now.moofSize).toBe(was.moofSize - 8);
    expect(now.sidxSizes).toEqual(was.sidxSizes.map((size) => size - 8));
    expect(now.trafs[0]?.size).toBe((was.trafs[0]?.size ?? 0) - 8);
    expect(now.trafs[0]?.samples).toEqual([V(1500, 10), V(16_500, 20), V(1500, 30)]);
    expect(now.trafs[0]?.tfdt).toBe(900_000);
    // Both trafs count from the moof, which is 8 bytes shorter: each data offset still points at its bytes.
    expect(now.trafs.map((t) => t.dataOffset)).toEqual(was.trafs.map((t) => t.dataOffset - 8));
    expect(now.trafs[0]?.dataOffset).toBe(now.moofSize + 8);
    expect(now.trafs[1]?.samples).toEqual(was.trafs[1]?.samples);
    expect(now.mdatType).toBe('mdat');
    // The media bytes are untouched.
    expect([...(after as Uint8Array).subarray(now.mdatAt)]).toEqual([...before.subarray(was.mdatAt)]);
  });

  it('moves the fragment start (tfdt) past leading empty samples', () => {
    const after = dropEmptySamples(segment([V(3000, 0), V(1500, 0), V(1500, 10), V(1500, 20)], [V(1024, 5)]));
    const now = inspect(after as Uint8Array);
    expect(now.trafs[0]?.tfdt).toBe(904_500);
    expect(now.trafs[0]?.samples).toEqual([V(1500, 10), V(1500, 20)]);
    expect(now.trafs[1]?.dataOffset).toBe(now.moofSize + 8 + 10 + 20);
  });

  it('leaves layouts it cannot rewrite safely alone', () => {
    // Nothing but empty samples.
    expect(dropEmptySamples(segment([V(1500, 0)], [V(1024, 5)]))).toBeUndefined();
    // An explicit base data offset (absolute positions in the original file).
    expect(dropEmptySamples(segment([V(1500, 10), V(1500, 0)], [V(1024, 5)], 0x1))).toBeUndefined();
    // A moof cut off by the end of the head.
    const whole = segment([V(1500, 10), V(1500, 0)], [V(1024, 5)]);
    expect(dropEmptySamples(whole.subarray(0, 150))).toBeUndefined();
  });
});

// ---- FFmpeg ----

let media: SyntheticMedia;
let session: FfmpegSession;

beforeAll(async () => {
  media = await syntheticMedia();
  session = await loadNodeSession();
}, 60_000);

/** An FFmpeg-written fragment with an empty sample added after its first sample (sizes and offsets kept consistent). */
function withEmptySample(fragment: Uint8Array): Uint8Array {
  const view = new DataView(fragment.buffer, fragment.byteOffset, fragment.byteLength);
  const type = (at: number) => String.fromCharCode(...fragment.subarray(at + 4, at + 8));
  const find = (from: number, to: number, wanted: string): number => {
    for (let at = from; at < to; at += view.getUint32(at)) if (type(at) === wanted) return at;
    throw new Error(`no ${wanted}`);
  };
  const moof = find(0, fragment.length, 'moof');
  const trafAt = find(moof + 8, moof + view.getUint32(moof), 'traf');
  const trun = find(trafAt + 8, trafAt + view.getUint32(trafAt), 'trun');
  const flags = view.getUint32(trun + 8) & 0xffffff;
  expect(flags & 0x201).toBe(0x201); // data offset and sample sizes
  const stride = [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length * 4;
  const entries = trun + 20 + (flags & 0x4 ? 4 : 0);
  const sizeAt = flags & 0x100 ? 4 : 0;
  const entry = fragment.slice(entries, entries + stride);
  new DataView(entry.buffer).setUint32(sizeAt, 0);
  const out = new Uint8Array([...fragment.subarray(0, entries + stride), ...entry, ...fragment.subarray(entries + stride)]);
  const edit = new DataView(out.buffer);
  for (const at of [moof, trafAt, trun]) edit.setUint32(at, view.getUint32(at) + stride);
  // sidx boxes in front of the moof: their one reference covers it.
  for (let at = 0; at < moof; at += view.getUint32(at)) {
    if (type(at) !== 'sidx') continue;
    expect(view.getUint16(at + (view.getUint8(at + 8) === 0 ? 30 : 38))).toBe(1);
    const reference = at + (view.getUint8(at + 8) === 0 ? 32 : 40);
    edit.setUint32(reference, view.getUint32(reference) + stride);
  }
  edit.setUint32(trun + 12, view.getUint32(trun + 12) + 1);
  edit.setInt32(trun + 16, view.getInt32(trun + 16) + stride);
  return out;
}

async function probe(init: Uint8Array, fragments: readonly Uint8Array[]) {
  const result = await session.run(probeJob('track.mp4', await syncBlob(new Blob([init, ...fragments] as BlobPart[]))));
  return { probe: parseProbeOutput(result.stdout), error: probeError(result.stderrTail) };
}

describe('empty samples and FFmpeg', () => {
  it('an empty sample makes FFmpeg refuse the track; prepareTrack drops it and FFmpeg reads it again', async () => {
    const video = media.fmp4.video['v180'] as Rendition;
    const init = video.init as Uint8Array;
    const fragments = video.segments.map((fragment, index) => (index === 2 ? withEmptySample(fragment) : fragment));

    const broken = await probe(init, fragments);
    expect(broken.probe).toBeNull();
    expect(broken.error).toMatch(/Invalid data found/);

    const layout = { trackId: 'main', trackType: 'main' as const, segments: fragments.length + 1, initIndexes: [0], discontinuityIndexes: [], container: 'fmp4' as const, durationSec: 8 };
    const parts = [init, ...fragments].map((bytes, index) => ({ taskId: 't', trackId: 'main', index, part: 0, data: new Blob([bytes as BlobPart]) }));
    const prepared = await prepareTrack(layout, parts);
    expect(prepared.emptied).toBe(1);
    const repaired = await Promise.all(
      Array.from({ length: fragments.length }, async (_, index) => new Uint8Array(await new Blob(prepared.bySegment.get(index + 1)).arrayBuffer())),
    );
    expect(repaired[2]).toEqual(video.segments[2]);

    const fixed = await probe(init, repaired);
    expect(fixed.probe?.streams.map((stream) => stream.kind)).toEqual(['video']);
    expect(fixed.probe?.durationSec).toBeCloseTo(8, 0);
  });
});
