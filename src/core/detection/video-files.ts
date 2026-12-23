import { PROGRESSIVE_VARIANT_ID, type MediaSummary, type TrackFile, type VariantSummary } from '@/core/models/detected-stream';
import { stableHash } from '@/shared/utils/hash';
import { parseHttpUrl } from '@/shared/utils/url';

/**
 * Which files loaded by script are one video (1.6.0): its qualities, and the sound file that belongs
 * to its picture files. Pure rules over everything the page loaded, run again whenever a file is
 * added, so the order in which files were checked does not matter.
 *
 * A wrong pair is worse than none (the sound of another video), so only two signs count:
 *
 * 1. **One id in the links**: a parameter named like a video's id (`vid`, `video_id`, `asset_id`), or
 *    such a field in a parameter that carries base64 JSON. Files of one id are one video.
 * 2. **One moment and one length**, for links without an id: a player asks for the picture and the
 *    sound of a video together (measured: 0.3 to 1.5 ms apart). Only when each is the other's only
 *    match: a feed may load several videos at once, some of one length.
 *
 * Two files with sound and no id are never merged, even of one length: feeds are full of videos cut
 * to the same length.
 */

/** Seconds two files of one id may differ (measured: 0.11); more, and the id does not name one video. */
const SAME_VIDEO_SEC = 1;
/** Seconds the picture and the sound of one video may differ when only the moment links them (measured: 0.04). */
const SAME_LENGTH_SEC = 0.15;
/** Milliseconds between the requests for the picture and the sound of a video. */
const SAME_MOMENT_MS = 300;
/** The same when several files of one length were asked for within SAME_MOMENT_MS. */
const SAME_INSTANT_MS = 20;
/** A picture without any sign of sound this short (seconds) is an effect or an animation of the page. */
const EFFECT_SEC = 10;
/** Files kept with one video: its best sound file and the newest others. */
export const MAX_VIDEO_FILES = 20;

const ID_NAME = '_*(?:[a-z]+_)*(?:v|video|asset|media|content|item|clip)_?id';
const ID_PARAM = new RegExp(`^${ID_NAME}$`, 'i');
const ID_VALUE = /^[\w-]{4,64}$/;
/** What stands for "no id" (seen: `"video_id":null` before the real one). */
const NO_ID = /^(?:null|none|true|false|undefined|0+)$/i;
/** The id fields in JSON text. Read as text: ids of 17 digits do not fit a number. */
const ID_FIELDS = new RegExp(`"(${ID_NAME})"\\s*:\\s*"?([\\w-]{4,64})"?\\s*[,}]`, 'gi');

function decodeJsonParam(value: string): string | undefined {
  // "eyJ" is `{"` in base64. A `+` in a query is read as a space.
  if (!value.startsWith('eyJ') || value.length > 4096) return undefined;
  try {
    return atob(value.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''));
  } catch {
    return undefined;
  }
}

/** What may be the id of the video in a link, each with the name it goes by (`asset_id:178414`). */
export function videoIdsOf(input: string): string[] {
  const url = parseHttpUrl(input);
  if (!url) return [];
  const found: [string, string][] = [];
  for (const [name, value] of url.searchParams) {
    if (ID_PARAM.test(name) && ID_VALUE.test(value)) found.push([name, value]);
    for (const [, field = '', id = ''] of decodeJsonParam(value)?.matchAll(ID_FIELDS) ?? []) found.push([field, id]);
  }
  return [...new Set(found.filter(([, id]) => !NO_ID.test(id)).map(([name, id]) => `${name}:${id}`))];
}

export const hasPicture = (file: TrackFile): boolean => file.info.tracks?.video !== undefined;
export const hasSound = (file: TrackFile): boolean => file.info.tracks?.audio !== undefined;
const isWhole = (file: TrackFile): boolean => hasPicture(file) && hasSound(file);
const isSoundOnly = (file: TrackFile): boolean => !hasPicture(file) && hasSound(file);

/** Whether `key` (a `dedupeKey`) is one of the file's links. */
export const isLinkOf = (file: TrackFile, key: string): boolean => file.key === key || file.otherKeys?.includes(key) === true;

/** A file as a download task remembers it: a link to it, and its print when the server told its size. */
export interface FileRef {
  key: string;
  print?: string | undefined;
}

/** Whether it is that file, also under a link signed anew. */
export const isFile = (file: TrackFile, ref: FileRef): boolean => isLinkOf(file, ref.key) || (ref.print !== undefined && file.info.print === ref.print);

const bitsPerSecond = (file: TrackFile): number | undefined =>
  file.info.bytes !== undefined && file.info.durationSec !== undefined ? Math.round((file.info.bytes * 8) / file.info.durationSec) : undefined;

export interface VideoGroup {
  /** At least one with a picture. */
  files: TrackFile[];
  /** False for a short picture file without any sign of sound: an effect or an animation of the page. */
  listed: boolean;
}

function closeInLength(a: TrackFile, b: TrackFile, seconds: number): boolean {
  const [x, y] = [a.info.durationSec, b.info.durationSec];
  return x !== undefined && y !== undefined && Math.abs(x - y) <= seconds;
}

/**
 * Files of one id. An id whose files differ in length names something else (a user, a page), so it
 * is not used. Of several ids in a link, the one that the fewest files share, but not one file only:
 * an app's id is on every file, a file's own id on one, the video's on its qualities and its sound.
 */
function byId(files: readonly TrackFile[]): Map<string, TrackFile[]> {
  const ids = new Map(files.map((file) => [file, videoIdsOf(file.url)]));
  const sharing = new Map<string, TrackFile[]>();
  for (const [file, own] of ids) for (const id of own) sharing.set(id, [...(sharing.get(id) ?? []), file]);
  for (const [id, group] of sharing) {
    const lengths = group.flatMap((file) => file.info.durationSec ?? []);
    if (lengths.length > 0 && Math.max(...lengths) - Math.min(...lengths) > SAME_VIDEO_SEC) sharing.delete(id);
  }
  const groups = new Map<string, TrackFile[]>();
  for (const [file, own] of ids) {
    const size = (id: string): number => sharing.get(id)?.length ?? 0;
    const usable = own.filter((id) => size(id) > 0).sort((a, b) => size(a) - size(b));
    const id = usable.find((candidate) => size(candidate) > 1) ?? usable[0];
    if (id !== undefined) groups.set(id, [...(groups.get(id) ?? []), file]);
  }
  return groups;
}

interface Unit {
  id: string | undefined;
  files: TrackFile[];
}

/** Milliseconds between the requests of the closest picture and sound of one length; undefined when they cannot be one video. */
function apart(picture: Unit, sound: Unit): number | undefined {
  if (picture.id !== undefined && sound.id !== undefined) return undefined; // two ids: two videos
  const gaps = picture.files.flatMap((a) =>
    sound.files.flatMap((b) => (a.frameId === b.frameId && closeInLength(a, b, SAME_LENGTH_SEC) ? [Math.abs(a.requestedAt - b.requestedAt)] : [])),
  );
  const gap = Math.min(...gaps);
  return gap <= SAME_MOMENT_MS ? gap : undefined;
}

/** The only unit `gap` accepts, or the only one of the same instant when it accepts several. */
function onlyMatch(units: readonly Unit[], gap: (unit: Unit) => number | undefined): Unit | undefined {
  const near = units.flatMap((unit) => {
    const ms = gap(unit);
    return ms === undefined ? [] : [{ unit, ms }];
  });
  const close = near.length > 1 ? near.filter(({ ms }) => ms <= SAME_INSTANT_MS) : near;
  return close.length === 1 ? close[0]?.unit : undefined;
}

function mostUseful(files: TrackFile[]): TrackFile[] {
  if (files.length <= MAX_VIDEO_FILES) return files;
  const sound = soundFileOf(files);
  const kept = new Set(files.filter((file) => file !== sound).sort((a, b) => b.lastSeen - a.lastSeen).slice(0, MAX_VIDEO_FILES - 1));
  return files.filter((file) => file === sound || kept.has(file));
}

/**
 * The videos among the files, oldest first, and the files that are no video on their own.
 * `unknown`: when the page asked for files whose tracks are not known; next to one of them a moment
 * proves nothing, for it may be the real other half.
 */
export function groupVideoFiles(files: readonly TrackFile[], unknown: readonly number[] = []): { videos: VideoGroup[]; rest: TrackFile[] } {
  const disputed = (unit: Unit): boolean => unit.files.some((file) => unknown.some((moment) => Math.abs(file.requestedAt - moment) <= SAME_MOMENT_MS));
  const ids = byId(files);
  const named = new Set([...ids.values()].flat());
  const units: Unit[] = [
    ...[...ids].map(([id, group]) => ({ id, files: group })),
    ...files.filter((file) => !named.has(file)).map((file) => ({ id: undefined, files: [file] })),
  ];
  const silent = units.filter((unit) => !unit.files.some(hasSound));
  const sounds = units.filter((unit) => unit.files.every(isSoundOnly));
  const pairs = new Map<Unit, Unit>();
  for (const picture of silent) {
    const sound = onlyMatch(sounds, (unit) => apart(picture, unit));
    if (sound && !disputed(picture) && !disputed(sound) && onlyMatch(silent, (unit) => apart(unit, sound)) === picture) pairs.set(picture, sound);
  }
  const paired = new Set(pairs.values());
  const videos: VideoGroup[] = [];
  const rest: TrackFile[] = [];
  for (const unit of units) {
    if (paired.has(unit)) continue;
    if (!unit.files.some(hasPicture)) {
      rest.push(...unit.files);
      continue;
    }
    const sound = pairs.get(unit);
    const lone = !sound && unit.id === undefined && !unit.files.some(hasSound);
    const short = unit.files.every((file) => file.info.durationSec === undefined || file.info.durationSec < EFFECT_SEC);
    const maybeSound = lone && sounds.some((other) => !paired.has(other) && apart(unit, other) !== undefined);
    videos.push({ files: mostUseful([...unit.files, ...(sound?.files ?? [])]), listed: !(lone && short && !maybeSound) });
  }
  const seen = (group: VideoGroup): number => Math.min(...group.files.map((file) => file.firstSeen));
  return { videos: videos.sort((a, b) => seen(a) - seen(b)), rest };
}

/** The sound file of a video's picture files: the best one. */
export function soundFileOf(files: readonly TrackFile[]): TrackFile | undefined {
  const sounds = files.filter(isSoundOnly);
  return sounds.sort((a, b) => (bitsPerSecond(b) ?? 0) - (bitsPerSecond(a) ?? 0))[0];
}

/** The id of a file's quality: the oldest file with picture and sound is `file`, like any other single file. */
function variantIdOf(files: readonly TrackFile[], file: TrackFile): string {
  return isWhole(file) && files.find(isWhole) === file ? PROGRESSIVE_VARIANT_ID : `f${stableHash(file.key)}`;
}

/** The file that holds the picture of a quality. */
export function fileOfVariant(files: readonly TrackFile[], variantId: string): TrackFile | undefined {
  return files.find((file) => hasPicture(file) && variantIdOf(files, file) === variantId);
}

/** A WebM CodecID (`V_VP9`, `A_OPUS`) as the codec string manifests use; an MP4's sample entry as it is. */
const codecString = (codec: string): string => (/^[VA]_/.test(codec) ? codec.slice(2).toLowerCase().replace(/^av1$/, 'av01') : codec);

/** What a video's files offer, best first; qualities without sound come after all others. */
export function mediaOfFiles(files: readonly TrackFile[]): MediaSummary {
  const pictures = files.filter(hasPicture);
  const sound = soundFileOf(files);
  const durationSec = Math.max(...files.map((file) => file.info.durationSec ?? 0));
  const media: MediaSummary = { variants: [], audioTracks: [] };
  if (durationSec > 0) media.durationSec = durationSec;
  if (files.length === 1 && files.every(isWhole)) {
    // One plain file: "Single quality", like a file a media element plays.
    media.variants = [{ id: PROGRESSIVE_VARIANT_ID, audioOnly: false, audioTrackIds: [] }];
    return media;
  }
  media.variants = pictures.map((file): VariantSummary => {
    const { width, height, tracks } = file.info;
    const bandwidth = bitsPerSecond(file);
    const audioCodec = tracks?.audio ?? sound?.info.tracks?.audio;
    return {
      id: variantIdOf(files, file),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(bandwidth !== undefined ? { bandwidth } : {}),
      ...(tracks?.video ? { videoCodec: codecString(tracks.video) } : {}),
      ...(audioCodec ? { audioCodec: codecString(audioCodec) } : {}),
      ...(!hasSound(file) && !sound ? { silent: true as const } : {}),
      audioOnly: false,
      audioTrackIds: [],
    };
  });
  media.variants.sort(
    (a, b) => Number(a.silent ?? false) - Number(b.silent ?? false) || (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
  );
  return media;
}
