/**
 * Progressive media files for tests (0.3.0): one short clip (test pattern and
 * a beep, 2 s) encoded by the bundled FFmpeg.wasm (in Node) and written the
 * ways servers deliver whole files:
 *
 * - MP4 as FFmpeg writes it (index `moov` after the media data `mdat`),
 * - MP4 with `+faststart` (index first, as streaming sites prefer),
 * - fragmented MP4 (`ftyp` + empty `moov` + `moof`/`mdat` pairs): still one whole file,
 * - the picture and the sound of the fragmented MP4 in a file each (1.6.0), as players that load
 *   them by script get them, and both once more with a picture twice as wide and high (1.6.1),
 * - WebM (VP8 + Opus);
 *
 * and one still picture (JPEG) for previews (1.2.0).
 *
 * Nothing is written to disk; generated once per process (~0.5 s).
 * Plain relative imports only, like synthetic-media.ts.
 */
import { createNodeCore } from './node-core.ts';

export interface SyntheticFiles {
  mp4: Uint8Array<ArrayBuffer>;
  mp4FastStart: Uint8Array<ArrayBuffer>;
  mp4Fragmented: Uint8Array<ArrayBuffer>;
  mp4PictureOnly: Uint8Array<ArrayBuffer>;
  mp4SoundOnly: Uint8Array<ArrayBuffer>;
  /** The same clip in 320 × 180 instead of 160 × 90 (1.6.1): fragmented, and its picture alone. */
  mp4Large: Uint8Array<ArrayBuffer>;
  mp4LargePictureOnly: Uint8Array<ArrayBuffer>;
  webm: Uint8Array<ArrayBuffer>;
  /** A still of the test pattern (JPEG, 320 × 180): a poster or a picture a page declares (1.2.0). */
  picture: Uint8Array<ArrayBuffer>;
}

/**
 * A fragmented MP4 whose header names its whole length (`mvex/mehd`), as packagers for streaming
 * sites write it and FFmpeg does not. The boxes after the header move; fragments made with
 * default_base_moof do not mind.
 */
export function withLength(file: Uint8Array, milliseconds: number): Uint8Array<ArrayBuffer> {
  const text = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  const [moov, mvex] = [text.indexOf('moov') - 4, text.indexOf('mvex') - 4];
  if (moov < 0 || mvex < 0) throw new Error('Not a fragmented MP4');
  const mehd = new Uint8Array(16);
  new DataView(mehd.buffer).setUint32(0, 16);
  mehd.set([0x6d, 0x65, 0x68, 0x64], 4);
  new DataView(mehd.buffer).setUint32(12, milliseconds);
  const out = new Uint8Array(file.byteLength + 16);
  out.set(file.subarray(0, mvex + 8));
  out.set(mehd, mvex + 8);
  out.set(file.subarray(mvex + 8), mvex + 24);
  const view = new DataView(out.buffer);
  for (const box of [moov, mvex]) view.setUint32(box, view.getUint32(box) + 16);
  return out;
}

let cache: Promise<SyntheticFiles> | undefined;

export function syntheticFiles(): Promise<SyntheticFiles> {
  cache ??= generate();
  cache.catch(() => {
    cache = undefined;
  });
  return cache;
}

async function generate(): Promise<SyntheticFiles> {
  const core = await createNodeCore();
  let errors: string[] = [];
  core.setLogger(({ type, message }) => {
    if (type === 'stderr') errors.push(message);
  });
  const run = (...args: string[]): void => {
    errors = [];
    const code = core.exec('-hide_banner', '-loglevel', 'error', ...args);
    core.reset();
    if (code !== 0) throw new Error(`FFmpeg failed (${code}): ${args.join(' ')}\n${errors.join('\n')}`);
  };
  const read = (path: string): Uint8Array<ArrayBuffer> => {
    const bytes = core.FS.readFile(path);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return copy;
  };
  const source = [
    ...['-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x90:rate=10'],
    ...['-f', 'lavfi', '-i', 'sine=frequency=440:beep_factor=4:duration=2:sample_rate=48000'],
  ];
  run(...source, ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '36', '-pix_fmt', 'yuv420p'], ...['-c:a', 'aac', '-b:a', '48k', '-shortest', '/clip.mp4']);
  run('-i', '/clip.mp4', '-c', 'copy', '-movflags', '+faststart', '/fast.mp4');
  run('-i', '/clip.mp4', '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '/frag.mp4');
  const fragments = ['-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof'];
  run('-i', '/clip.mp4', '-an', ...fragments, '/picture.mp4');
  run('-i', '/clip.mp4', '-vn', ...fragments, '/sound.mp4');
  run('-i', '/clip.mp4', '-vf', 'scale=320:180', ...['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-c:a', 'copy'], ...fragments.slice(2), '/large.mp4');
  run('-i', '/large.mp4', '-an', ...fragments, '/large-picture.mp4');
  run(...source, ...['-c:v', 'libvpx', '-b:v', '100k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', '/clip.webm']);
  run(...['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1'], ...['-frames:v', '1', '-q:v', '5', '/picture.jpg']);
  return {
    mp4: read('/clip.mp4'),
    mp4FastStart: read('/fast.mp4'),
    mp4Fragmented: read('/frag.mp4'),
    mp4PictureOnly: withLength(read('/picture.mp4'), 2000),
    mp4SoundOnly: withLength(read('/sound.mp4'), 2021),
    mp4Large: read('/large.mp4'),
    mp4LargePictureOnly: withLength(read('/large-picture.mp4'), 2000),
    webm: read('/clip.webm'),
    picture: read('/picture.jpg'),
  };
}
