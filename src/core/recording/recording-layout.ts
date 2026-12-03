import type { TrackLayout } from '@/core/models/media-info';
import type { RecordingEntry, RecordingPlanInfo } from './recording-journal';

/**
 * The tracks' layout of a recording from the player (1.3.0), from its journal
 * only (the plan's `recording` field and the committed markers): the same
 * after Stop and after a crash.
 *
 * Players do not append in play order (ARCHITECTURE, "Recording spikes"):
 * a resume fragment comes before the seek the hook holds back, a seek back or
 * a quality switch appends the same time again, a chosen start time leaves
 * the fragment at 0 already appended. So, per track and per MediaSource:
 *
 * 1. appends become units: a timed append and the untimed pieces after it
 *    (a fragment appended in parts), each tied to the initialization segment
 *    the SourceBuffer had then; media before any initialization segment of
 *    an fMP4 or WebM track cannot be played and is left out;
 * 2. units are put in time order; two starting at (nearly) the same time are
 *    one, and the one appended last wins (what the SourceBuffer kept), unless
 *    the later one was appended right after the other (small chunks of one
 *    fragment, low-latency parts);
 * 3. on the first MediaSource (the player's after the reload), units ending
 *    before the chosen start, or starting at or after the chosen end, are left
 *    out;
 * 4. runs start at a new initialization segment, a new timestampOffset, or a
 *    jump forward larger than the appends explain; each run's place on the
 *    timeline is its first unit's time (anchored merge, merge-plan.ts).
 *
 * Each MediaSource is a timeline of its own: the next one is placed right
 * after the previous one ends (the time between them is not known). When some
 * append of a track has no time (an unread container, `sequence` mode), that
 * track keeps append order, nothing is dropped or cut by the chosen times on
 * any track, and no track is anchored.
 */

/** A stored append's completion marker with its journal entry (download-storage.ts). */
export interface RecordedMarker {
  trackId: string;
  index: number;
  recording?: RecordingEntry;
}

/** A timeline jump (seconds) that never starts a run on its own; larger ones may. */
const MIN_JUMP_SEC = 2;
/** A jump larger than this many typical appends starts a run. */
const JUMP_APPENDS = 2.5;
/** Typical append length (seconds) when a track's times do not tell. */
const DEFAULT_APPEND_SEC = 2;
/** A step longer than this between appends that follow each other is a jump (a seek), not one append's length, unless all steps are. */
const MAX_APPEND_SEC = 15;
/** Two units closer than this share of a typical append are the same media appended again. */
const SAME_SHARE = 0.25;
const SAME_MIN_SEC = 0.05;
const SAME_MAX_SEC = 1;

interface Unit {
  source: number;
  /** Position of the initialization segment it plays with. */
  init: number | undefined;
  time: number | undefined;
  offset: number;
  positions: number[];
  /** Position of its first append: a later one wins. */
  order: number;
  /** Its place among the track's units in append order. */
  seq: number;
}

/** The chosen start and end, on the timeline of one MediaSource. */
interface Window {
  source: number;
  startSec?: number;
  endSec?: number;
}

interface Run {
  source: number;
  init: number | undefined;
  units: Unit[];
}

interface TrackRuns {
  layout: TrackLayout;
  runs: Run[];
  /** Typical seconds per unit. */
  typical: number;
  timed: boolean;
}

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Appends in append order → units; media that has no initialization segment to play with is left out. */
function unitsOf(entries: readonly { index: number; entry: RecordingEntry }[], needsInit: boolean): Unit[] {
  const units: Unit[] = [];
  const inits = new Map<number, number>();
  let last: Unit | undefined;
  for (const { index, entry } of entries) {
    if (entry.init) {
      inits.set(entry.source, index);
      last = undefined;
      continue;
    }
    const init = inits.get(entry.source);
    if (needsInit && init === undefined) {
      last = undefined;
      continue;
    }
    if (entry.time === undefined && last?.source === entry.source && last.init === init) {
      last.positions.push(index);
      continue;
    }
    last = { source: entry.source, init, time: entry.time, offset: entry.offset ?? 0, positions: [index], order: index, seq: units.length };
    units.push(last);
  }
  return units;
}

/** A unit appended right after the other one, later in time: the next piece of the stream, never the same media again. */
const follows = (unit: Unit, previous: Unit): boolean =>
  unit.seq === previous.seq + 1 && unit.source === previous.source && unit.time !== undefined && previous.time !== undefined && unit.time > previous.time + 0.001;

/** Median step between units appended one after the other (re-appended media and seeks do not count). */
function typicalStep(units: readonly Unit[]): number {
  const steps: number[] = [];
  for (let at = 1; at < units.length; at++) {
    const previous = units[at - 1];
    const unit = units[at];
    const step = previous && unit && follows(unit, previous) ? (unit.time ?? 0) - (previous.time ?? 0) : undefined;
    if (step !== undefined) steps.push(step);
  }
  const short = steps.filter((step) => step <= MAX_APPEND_SEC);
  // Only long steps: long segments (some HLS has 20 to 30 s) when there are several, a seek when there is one.
  if (short.length === 0 && steps.length >= 2) return median(steps) ?? DEFAULT_APPEND_SEC;
  return median(short) ?? DEFAULT_APPEND_SEC;
}

/**
 * Time order, the same media appended again counted once (the last append wins), the chosen window kept
 * (on the first MediaSource only: the one playing when the time was chosen).
 */
function playOrder(units: readonly Unit[], typical: number, window: Window): Unit[] {
  const sources = [...new Set(units.map((unit) => unit.source))].sort((a, b) => a - b);
  const sorted = sources.flatMap((source) =>
    units.filter((unit) => unit.source === source).sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.order - b.order),
  );
  const same = Math.min(SAME_MAX_SEC, Math.max(SAME_MIN_SEC, SAME_SHARE * typical));
  const jump = Math.max(MIN_JUMP_SEC, JUMP_APPENDS * typical);
  const unique: Unit[] = [];
  /** Time of the first unit of the current group of the same media (a replacement does not move it). */
  let groupTime: number | undefined;
  let previous: Unit | undefined;
  for (const unit of sorted) {
    const kept = unique[unique.length - 1];
    const time = unit.time ?? 0;
    const again = kept !== undefined && groupTime !== undefined && kept.source === unit.source && time - groupTime < same && !(previous && follows(unit, previous));
    previous = unit;
    if (again) {
      if (unit.order > kept.order) unique[unique.length - 1] = unit;
      continue;
    }
    unique.push(unit);
    groupTime = time;
  }
  return unique.filter((unit, at) => {
    if (unit.source !== window.source) return true;
    const time = unit.time ?? 0;
    if (window.endSec !== undefined && time >= window.endSec - 0.001) return false;
    if (window.startSec === undefined) return true;
    const next = unique[at + 1];
    const end = next?.source === unit.source && next.time !== undefined && next.time - time <= jump ? next.time : time + typical;
    return end > window.startSec + 0.001;
  });
}

function splitRuns(units: readonly Unit[], jump: number): Run[] {
  const runs: Run[] = [];
  let run: Run | undefined;
  let previous: Unit | undefined;
  for (const unit of units) {
    const starts =
      !run ||
      !previous ||
      unit.source !== previous.source ||
      unit.init !== previous.init ||
      unit.offset !== previous.offset ||
      (unit.time !== undefined && previous.time !== undefined && unit.time - previous.time > jump);
    if (starts || !run) {
      run = { source: unit.source, init: unit.init, units: [] };
      runs.push(run);
    }
    run.units.push(unit);
    previous = unit;
  }
  return runs;
}

export function recordingLayout(info: RecordingPlanInfo, markers: readonly RecordedMarker[]): TrackLayout[] {
  const prepared = info.tracks.flatMap((track) => {
    const entries = markers
      .flatMap((marker) => (marker.trackId === track.trackId && marker.recording ? [{ index: marker.index, entry: marker.recording }] : []))
      .sort((a, b) => a.index - b.index);
    const last = entries[entries.length - 1];
    if (!last) return [];
    const units = unitsOf(entries, track.container === 'fmp4' || track.container === 'webm');
    return units.length > 0 ? [{ track, entries, last, units, typical: typicalStep(units), timed: units.every((unit) => unit.time !== undefined) }] : [];
  });
  // The chosen times belong to the first MediaSource (the player's after the reload), and apply only when every
  // track is put in time order: a window on one track alone would start the file with the other track only.
  const timed = prepared.every((item) => item.timed);
  const first = Math.min(...prepared.flatMap((item) => item.units.map((unit) => unit.source)));
  const window: Window = {
    source: first,
    ...(timed && info.startSec !== undefined ? { startSec: info.startSec } : {}),
    ...(timed && info.endSec !== undefined ? { endSec: info.endSec } : {}),
  };
  const tracks: TrackRuns[] = [];
  for (const { track, entries, last, units, typical, timed: ordered } of prepared) {
    const kept = ordered ? playOrder(units, typical, window) : units;
    if (kept.length === 0) continue;
    const jump = ordered ? Math.max(MIN_JUMP_SEC, JUMP_APPENDS * typical) : Number.POSITIVE_INFINITY;
    const runs = splitRuns(kept, jump);
    let durationSec = 0;
    for (const run of runs) {
      const times = run.units.flatMap((unit) => (unit.time !== undefined ? [unit.time] : []));
      durationSec += times.length === run.units.length ? Math.max(...times) - Math.min(...times) + typical : typical * run.units.length;
    }
    const layout: TrackLayout = {
      trackId: track.trackId,
      trackType: track.trackType,
      segments: last.index + 1,
      initIndexes: entries.filter(({ entry }) => entry.init).map(({ index }) => index),
      discontinuityIndexes: [],
      runs: runs.map((run) => [...(run.init !== undefined ? [run.init] : []), ...run.units.flatMap((unit) => unit.positions)]),
      container: track.container,
      durationSec: Math.max(0, Math.round(durationSec * 1000) / 1000),
    };
    tracks.push({ layout, runs, typical, timed: ordered });
  }
  // The main track first: the merge maps its video. An audio-only recording's track is the main one.
  tracks.sort((a, b) => Number(a.layout.trackType !== 'main') - Number(b.layout.trackType !== 'main'));
  const main = tracks[0];
  if (main && main.layout.trackType !== 'main') main.layout.trackType = 'main';
  if (tracks.length > 0 && timed) anchor(tracks);
  return tracks.map((track) => track.layout);
}

/** Gives every run its place on one timeline; each MediaSource goes right after the previous one. */
function anchor(tracks: readonly TrackRuns[]): void {
  const spans = new Map<number, { start: number; end: number }>();
  for (const track of tracks) {
    for (const run of track.runs) {
      for (const unit of run.units) {
        const time = unit.time ?? 0;
        const span = spans.get(unit.source) ?? { start: time, end: time + track.typical };
        span.start = Math.min(span.start, time);
        span.end = Math.max(span.end, time + track.typical);
        spans.set(unit.source, span);
      }
    }
  }
  const shifts = new Map<number, number>();
  let end: number | undefined;
  for (const source of [...spans.keys()].sort((a, b) => a - b)) {
    const span = spans.get(source);
    if (!span) continue;
    const shift = end === undefined ? 0 : end - span.start;
    shifts.set(source, shift);
    end = span.end + shift;
  }
  for (const track of tracks) {
    const lastRun = track.runs[track.runs.length - 1];
    const lastUnit = lastRun?.units[lastRun.units.length - 1];
    if (!lastRun || lastUnit?.time === undefined) continue;
    track.layout.runStartsSec = track.runs.map((run) => round6((run.units[0]?.time ?? 0) + (shifts.get(run.source) ?? 0)));
    // Where each run starts in its own bytes (before timestampOffset): the merge cuts a run where the next begins.
    track.layout.runMediaStartsSec = track.runs.map((run) => round6((run.units[0]?.time ?? 0) - (run.units[0]?.offset ?? 0)));
    track.layout.endSec = round6(lastUnit.time + track.typical + (shifts.get(lastRun.source) ?? 0));
  }
}
