import { PROGRESSIVE_VARIANT_ID, type DetectedStream, type MediaSummary, type TrackFile, type VariantSummary } from '@/core/models/detected-stream';
import { shorterSide } from '@/core/download/labels';
import { codecFamily } from '@/core/protocols/codecs';
import { stableHash } from '@/shared/utils/hash';
import { parseHttpUrl, pathExtension } from '@/shared/utils/url';
import { scriptFile } from './manifest-detector';

/**
 * Which files loaded by script are one video (1.6.0): its qualities, and the sound file that belongs
 * to its picture files. Pure rules over everything the page loaded, run again whenever a file is
 * added, so the order in which files were checked does not matter.
 *
 * A wrong pair is worse than none (the sound of another video), so only these signs count:
 *
 * 0. **The page's own data** (1.6.1, `TrackFile.group`): the page lists the files of one video beside
 *    its player (page-files.ts). Files of two such lists are never one video, whatever else they share.
 * 1. **One id in the links**: a parameter named like a video's id (`vid`, `video_id`, `asset_id`), or
 *    such a field in a parameter that carries base64 JSON. Files of one id are one video.
 * 2. **One folder and one length** (1.6.1), for links without an id: `<id>/media-video-1` and
 *    `<id>/media-audio-1`, asked for at any time. Only a folder named like an id, and not one whose
 *    files differ in length: it holds the files of many videos.
 * 3. **One moment and one length**, for links without an id: a player asks for the picture and the
 *    sound of a video together (measured: 0.3 to 1.5 ms apart).
 * 4. **A change of quality** (1.6.1): a picture file asked for later than the pair of a video, of
 *    its length and shape but another size, joins it. Not when another video of the frame would do as well.
 *
 * Signs 2 and 3 count only when each file is the other's only match: a feed may load several videos
 * at once, some of one length.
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
/** How much the width : height of two qualities of one video may differ (sizes are rounded to even numbers). */
const SAME_SHAPE = 0.03;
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
export const isSoundOnly = (file: TrackFile): boolean => !hasPicture(file) && hasSound(file);

/** The id of the list's entry for a link, by its `dedupeKey`. */
export const streamIdFor = (key: string): string => `s${stableHash(key)}`;

/** Whether `key` (a `dedupeKey`) is one of the file's links. */
export const isLinkOf = (file: TrackFile, key: string): boolean => file.key === key || file.otherKeys?.includes(key) === true;

/** A file as a download task remembers it: a link to it, and its print when the server told its size. */
export interface FileRef {
  key: string;
  print?: string | undefined;
}

/**
 * Whether two prints name one file; undefined when only the links can say: one of them is not known, or
 * they were made of more and of fewer bytes (`size-hash-bytes`: the server sent less than asked for;
 * one stored before 1.6.2 does not say so).
 */
export function samePrint(a: string | undefined, b: string | undefined): boolean | undefined {
  if (a === undefined || b === undefined) return undefined;
  const [size, hash, bytes] = a.split('-');
  const [otherSize, otherHash, otherBytes] = b.split('-');
  if (size !== otherSize) return false;
  return hash === otherHash || (bytes === otherBytes ? false : undefined);
}

/**
 * Whether it is that file, also under a link signed anew. Another file may be at a path used before
 * (1.6.1), or share all of a link but its signature (1.6.2): the print has the last word.
 */
export const isFile = (file: TrackFile, ref: FileRef): boolean => samePrint(file.info.print, ref.print) ?? isLinkOf(file, ref.key);

/** Whether `key` (a `dedupeKey`) is a link to the video of this row: a file has several (1.6.2). */
export const isLinkOfRow = (row: Pick<DetectedStream, 'protocol' | 'dedupeKey' | 'childKeys'>, key: string): boolean =>
  row.dedupeKey === key || (row.protocol === 'progressive' && row.childKeys?.includes(key) === true);

/** Whether a download's file is the video of this row, or one of its files. */
export function isVideoOf(row: DetectedStream, ref: FileRef): boolean {
  if (row.files) return row.files.some((file) => isFile(file, ref));
  return samePrint(row.progressive?.print, ref.print) ?? isLinkOfRow(row, ref.key);
}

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
  /** The page's own data lists these files as one video (`TrackFile.group`): it names all of them. */
  group?: string;
  files: TrackFile[];
}

/**
 * The files the page's data says are one video, each with those that only an id in the links adds to
 * them; then those of one id. An id shared by two such videos names neither. A link only the page
 * names adds nothing by its id: that could be the id of any other video.
 */
function firstUnits(files: readonly TrackFile[]): Unit[] {
  const groups = new Map<string, Unit>();
  for (const file of files) {
    if (file.group === undefined) continue;
    const unit = groups.get(file.group);
    if (unit) unit.files.push(file);
    else groups.set(file.group, { id: undefined, group: file.group, files: [file] });
  }
  const units: Unit[] = [];
  for (const [id, group] of byId(files.filter((file) => file.named === undefined))) {
    const free = group.filter((file) => file.group === undefined);
    const owners = new Set(group.flatMap((file) => (file.group === undefined ? [] : [file.group])));
    const owner = owners.size === 1 ? groups.get([...owners][0] ?? '') : undefined;
    if (owner) {
      owner.id ??= id;
      owner.files.push(...free);
    } else if (free.length > 0) {
      units.push({ id, files: free });
    }
  }
  return [...groups.values(), ...units];
}

/**
 * Whether a folder is named like an id: letters and digits mixed (`o8R5PmAe…`, a UUID, a hash) or a long
 * number, not a word (`videos`), a date (`20251224`) or a word with a number (`videos-2024`).
 */
function isIdName(name: string): boolean {
  const text = name.replace(/[-_]/g, '');
  // A long number, or a long name of small and capital letters with few digits.
  if (/^\d{15,}$/.test(text) || /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[a-zA-Z\d]{24,}$/.test(name)) return true;
  return /^[a-z\d]{8,}$/i.test(text) && (text.match(/[a-z](?=\d)|\d(?=[a-z])/gi) ?? []).length >= 3;
}

/**
 * Host and path of the folder a file lies in, when the folder is named like an id. A `/` at the end
 * of the path belongs to the file's own name.
 */
export function folderOfFile(input: string): string | undefined {
  const url = parseHttpUrl(input);
  const path = url?.pathname.replace(/\/+$/, '') ?? '';
  const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  return url && isIdName(folder.slice(folder.lastIndexOf('/') + 1)) ? `${url.host}${folder}` : undefined;
}

/** A request whose file is not known yet. */
export interface AskedFile {
  url: string;
  frameId: number;
  /** When the page sent it. */
  at: number;
}

/** A file whose tracks are not known: being checked, or not fetched. */
export interface UnknownFile extends AskedFile {
  checking: boolean;
}

const near = (file: TrackFile, asked: AskedFile, ms: number): boolean => asked.frameId === file.frameId && Math.abs(asked.at - file.requestedAt) <= ms;

/** Whether a file not known yet may be the sound of a picture file, by its request alone: of one moment, or in one folder. */
export function mayBelongTogether(file: TrackFile, asked: AskedFile): boolean {
  if (near(file, asked, SAME_MOMENT_MS)) return true;
  const folder = folderOfFile(file.url);
  return asked.frameId === file.frameId && folder !== undefined && folderOfFile(asked.url) === folder;
}

/**
 * Whether a request the page cut off, or that has no answer yet, was for the other half of a picture
 * file: sent in the same instant (measured: 0 to 3 ms apart), to the same host, with a path as deep
 * that shares a folder's name with the picture's (not `/api/like` next to `/clips/a`), and not for a
 * file whose link shows that it is something else.
 */
export function isLikelyHalfOf(file: TrackFile, asked: AskedFile): boolean {
  if (!near(file, asked, SAME_INSTANT_MS)) return false;
  const [own, other] = [parseHttpUrl(file.url), parseHttpUrl(asked.url)];
  if (!own || own.host !== other?.host || !HALF_EXTENSIONS.has(pathExtension(other)) || scriptFile(other, 'video/mp4') === null) return false;
  const [path, otherPath] = [own.pathname.split('/'), other.pathname.split('/')];
  const names = path.length - (path.at(-1) === '' ? 2 : 1);
  return path.length === otherPath.length && path.slice(0, names).some((part, index) => part !== '' && part === otherPath[index]);
}

/** Extensions a picture or sound file may have; many have none. */
const HALF_EXTENSIONS = new Set(['', 'mp4', 'm4a', 'm4v', 'webm']);

/** The folder of each file, when it may hold one video: all its files are of one length. */
function byFolder(files: readonly TrackFile[]): Map<TrackFile, string> {
  const folders = new Map<string, TrackFile[]>();
  for (const file of files) {
    const folder = folderOfFile(file.url);
    if (folder !== undefined) folders.set(folder, [...(folders.get(folder) ?? []), file]);
  }
  const usable = [...folders].filter(([, group]) => {
    const lengths = group.map((file) => file.info.durationSec ?? NaN);
    return Math.max(...lengths) - Math.min(...lengths) <= SAME_VIDEO_SEC;
  });
  return new Map(usable.flatMap(([folder, group]) => group.map((file): [TrackFile, string] => [file, folder])));
}

type Folders = ReadonlyMap<TrackFile, string>;

/** The pairs of a picture file and a sound file of one frame and one length in two units; none when they cannot be one video. */
function sameLength(picture: Unit, sound: Unit): [TrackFile, TrackFile][] {
  if (picture.id !== undefined && sound.id !== undefined) return []; // two ids: two videos
  if (picture.group !== undefined && sound.group !== undefined) return []; // the page lists them apart
  // Only what the player asked for has a moment, or a folder that proves something.
  return picture.files.flatMap((a) =>
    sound.files.flatMap((b): [TrackFile, TrackFile][] => (a.named === undefined && b.named === undefined && a.frameId === b.frameId && closeInLength(a, b, SAME_LENGTH_SEC) ? [[a, b]] : [])),
  );
}

const inOneFolder = (folders: Folders, picture: Unit, sound: Unit): boolean =>
  picture.id === undefined &&
  sound.id === undefined &&
  sameLength(picture, sound).some(([a, b]) => folders.has(a) && folders.get(a) === folders.get(b));

/** Milliseconds between the requests of the closest picture and sound of one length; undefined when they cannot be one video. */
function apart(picture: Unit, sound: Unit): number | undefined {
  const gap = Math.min(...sameLength(picture, sound).map(([a, b]) => Math.abs(a.requestedAt - b.requestedAt)));
  return gap <= SAME_MOMENT_MS ? gap : undefined;
}

interface Match {
  unit: Unit;
  /** Asked for in the same instant, with nothing else of that moment and length: it needs no other proof. */
  certain: boolean;
}

/** The only unit `gap` accepts, or the only one of the same instant when it accepts several. */
function onlyMatch(units: readonly Unit[], gap: (unit: Unit) => number | undefined): Match | undefined {
  const near = units.flatMap((unit) => {
    const ms = gap(unit);
    return ms === undefined ? [] : [{ unit, ms }];
  });
  const instant = near.filter(({ ms }) => ms <= SAME_INSTANT_MS);
  const [match, ...others] = near.length > 1 ? instant : near;
  return match && others.length === 0 ? { unit: match.unit, certain: near.length === 1 && instant.length === 1 } : undefined;
}

const only = <T>(items: readonly T[]): T | undefined => (items.length === 1 ? items[0] : undefined);

/** Whether a picture may be another quality of a video: a picture of its frame, length and shape was asked for before. */
function mayBeQualityOf(picture: Unit, video: Unit): boolean {
  // The page lists all the qualities of this video, and the picture is none of them.
  if (video.group !== undefined) return false;
  const shape = ({ info }: TrackFile): number => (info.width !== undefined && info.height !== undefined ? info.width / info.height : NaN);
  return picture.files.every((late) =>
    video.files.some(
      (file) =>
        hasPicture(file) &&
        file.frameId === late.frameId &&
        file.requestedAt < late.requestedAt &&
        closeInLength(file, late, SAME_LENGTH_SEC) &&
        Math.abs(shape(file) / shape(late) - 1) <= SAME_SHAPE,
    ),
  );
}

/** Whether the pictures all differ in size, as the qualities of a video do; clips of a feed mostly have one size. */
function differInSize(files: readonly TrackFile[]): boolean {
  const sizes = files.filter(hasPicture).map(({ info }) => `${info.width}x${info.height}`);
  return new Set(sizes).size === sizes.length;
}

function mostUseful(files: TrackFile[]): TrackFile[] {
  if (files.length <= MAX_VIDEO_FILES) return files;
  const sound = soundFileOf(files);
  const kept = new Set(files.filter((file) => file !== sound).sort((a, b) => Number(a.named !== undefined) - Number(b.named !== undefined) || b.lastSeen - a.lastSeen).slice(0, MAX_VIDEO_FILES - 1));
  return files.filter((file) => file === sound || kept.has(file));
}

/**
 * The videos among the files, oldest first, and the files that are no video on their own.
 * `unknown`: files the page asked for whose tracks are not known: one of them may be the real other
 * half. Next to one, a moment proves something only for two files of the same instant that nothing
 * else matches, also none still being checked (1.6.1).
 */
export function groupVideoFiles(files: readonly TrackFile[], unknown: readonly UnknownFile[] = []): { videos: VideoGroup[]; rest: TrackFile[] } {
  const some = (unit: Unit, test: (file: TrackFile, other: UnknownFile) => boolean): boolean => unit.files.some((file) => unknown.some((other) => test(file, other)));
  const disputed = (unit: Unit): boolean => some(unit, (file, other) => near(file, other, SAME_MOMENT_MS));
  const undecided = (unit: Unit): boolean => some(unit, (file, other) => other.checking && near(file, other, SAME_INSTANT_MS));
  const folders = byFolder(files);
  const joint = firstUnits(files);
  const taken = new Set(joint.flatMap((unit) => unit.files));
  const units: Unit[] = [...joint, ...files.filter((file) => !taken.has(file)).map((file) => ({ id: undefined, files: [file] }))];
  const silent = units.filter((unit) => !unit.files.some(hasSound));
  const sounds = units.filter((unit) => unit.files.every(isSoundOnly));
  const pairs = new Map<Unit, Unit>();
  // A folder says more than a moment, so its pairs are made first and are no rivals of the others.
  for (const picture of silent) {
    const sound = only(sounds.filter((unit) => inOneFolder(folders, picture, unit)));
    if (sound && only(silent.filter((unit) => inOneFolder(folders, unit, sound))) === picture) pairs.set(picture, sound);
  }
  const inFolder = new Set([...pairs].flat());
  const alone = silent.filter((unit) => !inFolder.has(unit));
  const free = sounds.filter((unit) => !inFolder.has(unit));
  for (const picture of alone) {
    const sound = onlyMatch(free, (unit) => apart(picture, unit));
    const back = sound && onlyMatch(alone, (unit) => apart(unit, sound.unit));
    if (!sound || back?.unit !== picture) continue;
    if ((sound.certain && back.certain && !undecided(picture) && !undecided(sound.unit)) || (!disputed(picture) && !disputed(sound.unit))) pairs.set(picture, sound.unit);
  }
  // A quality chosen later. Not next to a file that may be its own sound.
  const withSound = units.filter((unit) => pairs.has(unit) || (unit.files.some(hasPicture) && unit.files.some(isSoundOnly)));
  const candidates = alone.filter(
    (picture) =>
      !pairs.has(picture) &&
      picture.id === undefined &&
      picture.group === undefined &&
      !some(picture, mayBelongTogether) &&
      !sounds.some((sound) => apart(picture, sound) !== undefined) &&
      withSound.some((video) => mayBeQualityOf(picture, video)),
  );
  const others = units.filter((unit) => unit.files.some(hasPicture) && !candidates.includes(unit));
  const later = new Map<Unit, TrackFile[]>();
  for (const picture of candidates) {
    const video = only(others.filter((unit) => mayBeQualityOf(picture, unit)));
    if (video && withSound.includes(video)) later.set(video, [...(later.get(video) ?? []), ...picture.files]);
  }
  for (const [video, added] of later) if (!differInSize([...video.files, ...added])) later.delete(video);
  const joined = new Set([...later.values()].flat());
  const paired = new Set(pairs.values());
  const videos: VideoGroup[] = [];
  const rest: TrackFile[] = [];
  for (const unit of units) {
    if (paired.has(unit) || unit.files.some((file) => joined.has(file))) continue;
    if (!unit.files.some(hasPicture)) {
      rest.push(...unit.files);
      continue;
    }
    const sound = pairs.get(unit);
    const lone = !sound && unit.id === undefined && unit.group === undefined && !unit.files.some(hasSound);
    const short = unit.files.every((file) => file.info.durationSec === undefined || file.info.durationSec < EFFECT_SEC);
    const maybeSound = lone && sounds.some((other) => !paired.has(other) && apart(unit, other) !== undefined);
    videos.push({ files: mostUseful([...unit.files, ...(sound?.files ?? []), ...(later.get(unit) ?? [])]), listed: !(lone && short && !maybeSound) });
  }
  const seen = (group: VideoGroup): number => Math.min(...group.files.map((file) => file.firstSeen));
  return { videos: videos.sort((a, b) => seen(a) - seen(b)), rest };
}

/** Whether a picture of the video has no sound, and there is no sound file for it: that of another whole file is not merged with it. */
export const lacksSound = (files: readonly TrackFile[]): boolean => !files.some(isSoundOnly) && files.some((file) => hasPicture(file) && !hasSound(file));

/** The sound file of a video's picture files: the best one the player loaded, else the best the page names. */
export function soundFileOf(files: readonly TrackFile[]): TrackFile | undefined {
  const sounds = files.filter(isSoundOnly);
  return sounds.sort((a, b) => Number(a.named !== undefined) - Number(b.named !== undefined) || (bitsPerSecond(b) ?? 0) - (bitsPerSecond(a) ?? 0))[0];
}

/** The id of a file's quality: the oldest file with picture and sound is `file`, like any other single file. */
export function variantIdOf(files: readonly TrackFile[], file: TrackFile): string {
  return isWhole(file) && files.find(isWhole) === file ? PROGRESSIVE_VARIANT_ID : `f${stableHash(file.key)}`;
}

/** A file only the page names takes the place of one the player loaded when its bitrate is this much better. */
const CLEARLY_BETTER = 1.1;

/**
 * The picture files of each quality listed: one entry per height and codec for a video whose files
 * the page's data lists (1.6.1), for it may name several encodings of one; else each file. First the one the entry has
 * its id from, the oldest, so an entry stays the same one when a better file is found for it.
 */
function qualitiesOf(files: readonly TrackFile[]): TrackFile[][] {
  const qualities = new Map<string, TrackFile[]>();
  const listed = files.some((file) => file.group !== undefined);
  for (const file of files) {
    if (!hasPicture(file)) continue;
    const side = shorterSide(file.info);
    // Without a size, or a codec, nothing says that two are alike.
    const like = !listed || side === undefined || !file.info.tracks?.video ? file.key : `${side} ${codecFamily(file.info.tracks.video)}`;
    qualities.set(like, [...(qualities.get(like) ?? []), file]);
  }
  return [...qualities.values()];
}

/** The file to save of one quality: with sound before without, then by bitrate; one the player loaded unless another is clearly better. */
function bestOf(quality: readonly TrackFile[], sound: TrackFile | undefined): TrackFile | undefined {
  const worth = (file: TrackFile): number => (bitsPerSecond(file) ?? 0) * (file.named === undefined ? CLEARLY_BETTER : 1);
  return quality.toSorted((a, b) => (sound ? 0 : Number(hasSound(b)) - Number(hasSound(a))) || worth(b) - worth(a))[0];
}

/** The file that holds the picture of a quality; `variantId` may be that of any of the quality's files. */
export function fileOfVariant(files: readonly TrackFile[], variantId: string): TrackFile | undefined {
  const quality = qualitiesOf(files).find((alike) => alike.some((file) => variantIdOf(files, file) === variantId));
  return quality && bestOf(quality, soundFileOf(files));
}

/** The id a quality is listed under now, given that of any of its files; undefined when none has it. */
export function listedVariantId(files: readonly TrackFile[], variantId: string): string | undefined {
  const first = qualitiesOf(files).find((alike) => alike.some((file) => variantIdOf(files, file) === variantId))?.[0];
  return first && variantIdOf(files, first);
}

/** A WebM CodecID (`V_VP9`, `A_OPUS`) as the codec string manifests use; an MP4's sample entry as it is. */
const codecString = (codec: string): string => (/^[VA]_/.test(codec) ? codec.slice(2).toLowerCase().replace(/^av1$/, 'av01') : codec);

/**
 * Qualities best first; those without sound come after all others, but not while their sound may still
 * be found (`soundPending`, 1.6.2): the best one is then the best from the moment it is listed.
 */
export function bestFirst(variants: readonly VariantSummary[], soundPending: boolean): VariantSummary[] {
  const last = (variant: VariantSummary): number => Number(variant.silent === true && !soundPending);
  return variants.toSorted((a, b) => last(a) - last(b) || (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

/** What a video's files offer, in the order of `bestFirst`. */
export function mediaOfFiles(files: readonly TrackFile[], soundPending = false): MediaSummary {
  const sound = soundFileOf(files);
  // Of what the player loaded: its length is the one to tell the video by.
  const loaded = files.filter((file) => file.named === undefined);
  const durationSec = Math.max(...(loaded.length > 0 ? loaded : files).map((file) => file.info.durationSec ?? 0));
  const media: MediaSummary = { variants: [], audioTracks: [] };
  if (durationSec > 0) media.durationSec = durationSec;
  if (files.length === 1 && files.every(isWhole)) {
    // One plain file: "Single quality", like a file a media element plays.
    media.variants = [{ id: PROGRESSIVE_VARIANT_ID, audioOnly: false, audioTrackIds: [] }];
    return media;
  }
  const variants = qualitiesOf(files).flatMap((quality): VariantSummary[] => {
    const file = bestOf(quality, sound);
    const first = quality[0];
    if (!file || !first) return [];
    const { width, height, tracks } = file.info;
    const bandwidth = bitsPerSecond(file);
    const audioCodec = tracks?.audio ?? sound?.info.tracks?.audio;
    return [{
      id: variantIdOf(files, first),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(bandwidth !== undefined ? { bandwidth } : {}),
      ...(tracks?.video ? { videoCodec: codecString(tracks.video) } : {}),
      ...(audioCodec ? { audioCodec: codecString(audioCodec) } : {}),
      ...(!hasSound(file) && !sound ? { silent: true as const } : {}),
      audioOnly: false,
      audioTrackIds: [],
    }];
  });
  media.variants = bestFirst(variants, soundPending);
  return media;
}
