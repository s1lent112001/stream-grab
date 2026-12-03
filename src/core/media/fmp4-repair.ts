/**
 * Empty samples in fragmented MP4: a `trun` entry whose sample size is 0.
 * Some live packagers write one where the encoder dropped frames (a long
 * duration, no bytes). Chrome's MSE plays over it; FFmpeg's MP4 demuxer stops
 * at it with "error reading header" ("Invalid data found when processing
 * input"), and because FFmpeg scans every fragment of a seekable fragmented
 * file while opening it, one such sample anywhere makes the whole track
 * unreadable (a 1.6 GB live capture failed on one sample of segment 2092).
 *
 * Pure: rewrites the head of a segment (its first bytes, as read for
 * timestamps.ts) without the empty samples. Each removed sample's duration
 * goes to the sample before it (to the track fragment's `tfdt` when it was
 * the first one), so later samples keep their times; then the `trun`,
 * `traf` and `moof` sizes, the `trun` data offsets measured from the `moof`,
 * and the `sidx` references covering the `moof` are reduced by the bytes
 * removed. Only boxes wholly inside the head are touched; a moof after it
 * (a chunked segment's later chunks) is left as it is.
 *
 * Left untouched (undefined): no empty sample, encrypted fragments
 * (`senc`/`saiz`/`saio`), a `tfhd` with an explicit base data offset, a
 * `trun` without a data offset, a moof whose boxes do not add up, or a
 * `trun` of nothing but empty samples.
 */

const TRUN_DATA_OFFSET = 0x1;
const TRUN_FIRST_SAMPLE_FLAGS = 0x4;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;
const TRUN_FLAGS = 0x400;
const TRUN_CTS = 0x800;
const TFHD_BASE_DATA_OFFSET = 0x1;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x20000;
/** Boxes inside a traf that describe sample positions this repair does not rewrite. */
const UNSUPPORTED_TRAF_BOXES = new Set(['senc', 'saiz', 'saio']);

interface Box {
  type: string;
  at: number;
  size: number;
}

/**
 * The boxes in bytes[from, to) that lie wholly inside it, up to the first that does not (or has a 64-bit or
 * to-the-end size). `whole`: they fill the range exactly (required inside a moof or traf).
 */
function boxes(bytes: Uint8Array, view: DataView, from: number, to: number, whole = false): Box[] | undefined {
  const list: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const size = view.getUint32(at);
    if (size < 8 || at + size > to) break;
    list.push({ type: String.fromCharCode(bytes[at + 4] ?? 0, bytes[at + 5] ?? 0, bytes[at + 6] ?? 0, bytes[at + 7] ?? 0), at, size });
    at += size;
  }
  return whole && at !== to ? undefined : list;
}

const flagsOf = (view: DataView, box: Box): number => view.getUint32(box.at + 8) & 0xffffff;

/** A byte range to remove from the head, and the edits to apply to what stays. */
interface Plan {
  removed: { at: number; length: number }[];
  /** Absolute position → new 32-bit value. */
  writes32: Map<number, number>;
  /** Absolute position → new 64-bit value (tfdt version 1). */
  writes64: Map<number, bigint>;
}

/** Plans one trun; returns the bytes it removes, 0 for none, undefined when unsupported. */
function planTrun(view: DataView, trun: Box, tfdt: Box | undefined, firstTrun: boolean, plan: Plan): number | undefined {
  const flags = flagsOf(view, trun);
  if (!(flags & TRUN_SIZE)) return 0;
  if (!(flags & TRUN_DATA_OFFSET)) return undefined;
  const count = view.getUint32(trun.at + 12);
  const entries = trun.at + 16 + 4 + (flags & TRUN_FIRST_SAMPLE_FLAGS ? 4 : 0);
  const fields = [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_CTS].filter((flag) => flags & flag).length;
  const stride = fields * 4;
  if (entries + count * stride > trun.at + trun.size) return undefined;
  const sizeAt = flags & TRUN_DURATION ? 4 : 0;
  const empty: number[] = [];
  for (let sample = 0; sample < count; sample++) if (view.getUint32(entries + sample * stride + sizeAt) === 0) empty.push(sample);
  if (empty.length === 0) return 0;
  if (empty.length === count) return undefined;

  if (flags & TRUN_DURATION) {
    const isEmpty = new Set(empty);
    const durations = Array.from({ length: count }, (_, sample) => view.getUint32(entries + sample * stride));
    let lead = 0;
    let kept: number | undefined;
    for (let sample = 0; sample < count; sample++) {
      const duration = durations[sample] ?? 0;
      if (!isEmpty.has(sample)) kept = sample;
      else if (kept === undefined) lead += duration;
      else durations[kept] = (durations[kept] ?? 0) + duration;
    }
    for (let sample = 0; sample < count; sample++) {
      if (!isEmpty.has(sample)) plan.writes32.set(entries + sample * stride, durations[sample] ?? 0);
    }
    if (lead > 0) {
      // Leading empty samples: the fragment's first real sample starts that much later.
      if (firstTrun && tfdt) {
        if (view.getUint8(tfdt.at + 8) === 1) plan.writes64.set(tfdt.at + 12, view.getBigUint64(tfdt.at + 12) + BigInt(lead));
        else plan.writes32.set(tfdt.at + 12, view.getUint32(tfdt.at + 12) + lead);
      } else {
        const first = durations.findIndex((_, sample) => !isEmpty.has(sample));
        plan.writes32.set(entries + first * stride, (durations[first] ?? 0) + lead);
      }
    }
  }
  plan.writes32.set(trun.at + 12, count - empty.length);
  for (const sample of empty) plan.removed.push({ at: entries + sample * stride, length: stride });
  return empty.length * stride;
}

/** Plans one moof; returns the bytes it removes, 0 for none, undefined when unsupported. */
function planMoof(bytes: Uint8Array, view: DataView, moof: Box, plan: Plan): number | undefined {
  const children = boxes(bytes, view, moof.at + 8, moof.at + moof.size, true);
  if (!children) return undefined;
  const trafs: { traf: Box; removed: number; truns: Box[]; fromMoof: boolean }[] = [];
  let total = 0;
  for (const traf of children.filter((box) => box.type === 'traf')) {
    const inside = boxes(bytes, view, traf.at + 8, traf.at + traf.size, true);
    if (!inside || inside.some((box) => UNSUPPORTED_TRAF_BOXES.has(box.type))) return undefined;
    const tfhd = inside.find((box) => box.type === 'tfhd');
    if (!tfhd) return undefined;
    const tfhdFlags = flagsOf(view, tfhd);
    if (tfhdFlags & TFHD_BASE_DATA_OFFSET) return undefined;
    const tfdt = inside.find((box) => box.type === 'tfdt');
    const truns = inside.filter((box) => box.type === 'trun');
    let removed = 0;
    for (const [position, trun] of truns.entries()) {
      const bytesRemoved = planTrun(view, trun, tfdt, position === 0, plan);
      if (bytesRemoved === undefined) return undefined;
      if (bytesRemoved > 0) plan.writes32.set(trun.at, trun.size - bytesRemoved);
      removed += bytesRemoved;
    }
    // Data offsets count from the moof for the first traf, and for any with default-base-is-moof; others
    // count from the end of the previous traf's data, which moves with the moof.
    trafs.push({ traf, removed, truns, fromMoof: trafs.length === 0 || (tfhdFlags & TFHD_DEFAULT_BASE_IS_MOOF) !== 0 });
    total += removed;
  }
  if (total === 0) return 0;
  for (const { traf, removed, truns, fromMoof } of trafs) {
    if (removed > 0) plan.writes32.set(traf.at, traf.size - removed);
    for (const trun of truns) {
      if (!(flagsOf(view, trun) & TRUN_DATA_OFFSET)) continue;
      if (fromMoof) plan.writes32.set(trun.at + 16, view.getInt32(trun.at + 16) - total);
    }
  }
  plan.writes32.set(moof.at, moof.size - total);
  return total;
}

/** Reduces the sidx references whose range holds `position` by `removed` bytes. */
function planSidx(view: DataView, sidx: Box, sizes: Map<number, number>, position: number, removed: number): void {
  const version = view.getUint8(sidx.at + 8);
  let at = sidx.at + 20;
  const firstOffset = version === 0 ? view.getUint32(at + 4) : Number(view.getBigUint64(at + 8));
  at += version === 0 ? 8 : 16;
  const count = view.getUint16(at + 2);
  at += 4;
  if (at + count * 12 > sidx.at + sidx.size) return;
  let start = sidx.at + sidx.size + firstOffset;
  for (let reference = 0; reference < count; reference++, at += 12) {
    const word = view.getUint32(at);
    const size = word & 0x7fffffff;
    if (position >= start && position < start + size) {
      sizes.set(at, (sizes.get(at) ?? word) - removed);
      return;
    }
    start += size;
  }
}

/** The segment head without empty samples, or undefined when there are none (or the layout is not supported). */
export function dropEmptySamples(head: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const top = boxes(head, view, 0, head.length) ?? [];
  const plan: Plan = { removed: [], writes32: new Map(), writes64: new Map() };
  const sidxSizes = new Map<number, number>();
  const sidxes = top.filter((box) => box.type === 'sidx');
  for (const moof of top.filter((box) => box.type === 'moof')) {
    const removed = planMoof(head, view, moof, plan);
    if (removed === undefined) return undefined;
    if (removed === 0) continue;
    for (const sidx of sidxes) if (sidx.at < moof.at) planSidx(view, sidx, sidxSizes, moof.at, removed);
  }
  if (plan.removed.length === 0) return undefined;
  for (const [at, word] of sidxSizes) plan.writes32.set(at, word >>> 0);

  const edited = head.slice();
  const editedView = new DataView(edited.buffer);
  for (const [at, value] of plan.writes32) editedView.setUint32(at, value >>> 0);
  for (const [at, value] of plan.writes64) editedView.setBigUint64(at, value);
  const removed = [...plan.removed].sort((a, b) => a.at - b.at);
  const out = new Uint8Array(edited.length - removed.reduce((sum, range) => sum + range.length, 0));
  let from = 0;
  let to = 0;
  for (const range of removed) {
    out.set(edited.subarray(from, range.at), to);
    to += range.at - from;
    from = range.at + range.length;
  }
  out.set(edited.subarray(from), to);
  return out;
}
