import { describe, expect, it } from 'vitest';
import { chooseContainer, codecLabel, containerExtension, containerMimeType } from '@/core/media/containers';
import { englishOf } from '@/shared/i18n/i18n';
import type { MediaStreamInfo } from '@/core/models/media-info';

/** The choice with its reason or error (Notes) rendered as English. */
function english(choice: ReturnType<typeof chooseContainer>) {
  return {
    ...choice,
    ...('reason' in choice && choice.reason !== undefined ? { reason: englishOf(choice.reason) } : {}),
    ...('error' in choice ? { error: englishOf(choice.error) } : {}),
  };
}

const video = (codec: string): MediaStreamInfo => ({ kind: 'video', codec });
const audio = (codec: string): MediaStreamInfo => ({ kind: 'audio', codec });

describe('chooseContainer', () => {
  it('writes MP4 for codecs MP4 holds by stream copy', () => {
    for (const streams of [
      [video('h264'), audio('aac')],
      [video('hevc'), audio('eac3'), audio('ac3')],
      [video('av1'), audio('opus')],
      [video('vp9'), audio('mp3')],
      [audio('aac')],
    ]) {
      expect(chooseContainer('auto', streams)).toEqual({ container: 'mp4' });
      expect(chooseContainer('mp4', streams)).toEqual({ container: 'mp4' });
    }
  });

  it('falls back to MKV in auto mode and says why', () => {
    expect(english(chooseContainer('auto', [video('vp8'), audio('vorbis')]))).toEqual({
      container: 'mkv',
      reason: 'VP8 and Vorbis cannot be stored in MP4 without re-encoding.',
    });
    expect(english(chooseContainer('auto', [video('h264'), audio('flac'), audio('flac')]))).toEqual({
      container: 'mkv',
      reason: 'FLAC cannot be stored in MP4 without re-encoding.',
    });
    // Three names: joined by Intl.ListFormat in the language shown (1.5.0).
    expect(english(chooseContainer('auto', [video('vp8'), audio('vorbis'), audio('flac')]))).toEqual({
      container: 'mkv',
      reason: 'VP8, Vorbis, and FLAC cannot be stored in MP4 without re-encoding.',
    });
  });

  it('refuses a forced MP4 that would need re-encoding', () => {
    const choice = chooseContainer('mp4', [video('theora'), audio('aac')]);
    expect(english(choice)).toEqual({ error: expect.stringContaining('Theora cannot be stored in MP4 without re-encoding') as string });
  });

  it('always honours MKV, and ignores data and subtitle streams', () => {
    expect(chooseContainer('mkv', [video('h264'), audio('aac')])).toEqual({ container: 'mkv' });
    expect(chooseContainer('auto', [video('h264'), { kind: 'data', codec: 'timed_id3' }, { kind: 'subtitle', codec: 'webvtt' }])).toEqual({
      container: 'mp4',
    });
  });
});

describe('codecLabel / containerExtension', () => {
  it('names codecs the way players do', () => {
    expect(codecLabel('h264')).toBe('H.264');
    expect(codecLabel('eac3')).toBe('E-AC-3');
    expect(codecLabel('prores')).toBe('PRORES');
    expect(containerExtension('mkv')).toBe('.mkv');
    expect(containerMimeType('mp4')).toBe('video/mp4');
    expect(containerMimeType('mkv')).toBe('video/x-matroska');
  });
});
