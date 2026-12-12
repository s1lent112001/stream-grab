import { afterEach, describe, expect, it } from 'vitest';
import { englishOf, textOf } from '@/shared/i18n/i18n';
import { errorText, note, parseText, pluralNote, type Note } from '@/shared/i18n/text';
import { streamGrabError, TextError } from '@/shared/i18n/text-error';
import { serializeError, StreamGrabError } from '@/shared/utils/errors';
import { installLocales, resetLocales, switchLocale } from '@tests/fakes/i18n';

afterEach(() => {
  resetLocales();
});

const VIETNAMESE = {
  twoSentences: { message: '$first$ $second$', placeholders: { first: { content: '$1' }, second: { content: '$2' } } },
  errRetryDownloadAgain: { message: 'Bấm Thử lại để tải lại.' },
  errChromeClosedDownloading: { message: 'Chrome đã đóng khi đang tải.' },
  errSegmentGaveUp_other: {
    message: 'Đoạn $position$/$total$ lỗi sau $count$ lần thử: $problem$',
    placeholders: { count: { content: '$1' }, position: { content: '$2' }, total: { content: '$3' }, problem: { content: '$4' } },
  },
};

describe('text saved by the background (1.5.0)', () => {
  it('shows a plain string as it is: a task saved before 1.5.0, a browser message', () => {
    expect(textOf('Downloaded. Waiting for FFmpeg.')).toBe('Downloaded. Waiting for FFmpeg.');
    expect(englishOf('Failed to fetch')).toBe('Failed to fetch');
  });

  it('renders nested notes and plurals in English', () => {
    const text = note('twoSentences', note('errChromeClosedDownloading'), note('errRetryDownloadAgain'));
    expect(englishOf(text)).toBe('Chrome closed during the download. Press Retry to download it again.');
    expect(englishOf(pluralNote('errSegmentGaveUp', 1, 3, 40, note('errHttpServer', 503)))).toBe(
      'Segment 3 of 40 failed after 1 attempt: Server error (HTTP 503)',
    );
    expect(englishOf(pluralNote('errSegmentGaveUp', 5, 3, 40, 'Failed to fetch'))).toBe('Segment 3 of 40 failed after 5 attempts: Failed to fetch');
  });

  it('follows the language in effect when shown, English for what it lacks; englishOf stays English', async () => {
    installLocales({ vi: VIETNAMESE });
    await switchLocale('vi');
    const text = note('twoSentences', note('errChromeClosedDownloading'), note('errRetryDownloadAgain'));
    expect(textOf(text)).toBe('Chrome đã đóng khi đang tải. Bấm Thử lại để tải lại.');
    expect(englishOf(text)).toBe('Chrome closed during the download. Press Retry to download it again.');
    expect(textOf(pluralNote('errSegmentGaveUp', 5, 3, 40, note('errHttpRateLimited')))).toBe(
      'Đoạn 3/40 lỗi sau 5 lần thử: The server is rate-limiting requests (HTTP 429)',
    );
  });

  it('reads stored text in the expected shape only', () => {
    const stored: Note = { key: 'errSegmentProblem', args: [2, 9, { key: 'errHttpFailed', args: [403] }] };
    expect(parseText(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(parseText({ key: 'errSegmentGaveUp', count: 5, args: ['x'] })).toEqual({ key: 'errSegmentGaveUp', count: 5, args: ['x'] });
    expect(parseText('x'.repeat(5000))).toHaveLength(2000);
    expect(parseText(undefined)).toBeUndefined();
    expect(parseText('')).toBeUndefined();
    expect(parseText(42)).toBeUndefined();
    expect(parseText({ key: '' })).toBeUndefined();
    expect(parseText({ key: 'a b' })).toBeUndefined();
    expect(parseText({ key: 'ok', count: Number.NaN })).toBeUndefined();
    expect(parseText({ key: 'ok', args: [true] })).toBeUndefined();
    expect(parseText({ key: 'ok', args: Array.from({ length: 10 }, () => 'a') })).toBeUndefined();
    let deep: unknown = { key: 'leaf' };
    for (let level = 0; level < 6; level += 1) deep = { key: 'wrap', args: [deep] };
    expect(parseText(deep)).toBeUndefined();
  });

  it('an unknown key shows the key rather than nothing', () => {
    expect(textOf({ key: 'noSuchMessage' })).toBe('noSuchMessage');
  });
});

describe('errors with a note (1.5.0)', () => {
  it('keep English in message and the note in text', () => {
    const error = new TextError(note('errRetryDownloadAgain'));
    expect(error.message).toBe('Press Retry to download it again.');
    expect(errorText(error)).toEqual({ key: 'errRetryDownloadAgain' });
    expect(errorText(new Error('plain'))).toBe('plain');
    expect(errorText('text')).toBe('text');
    expect(errorText(undefined)).toBe('Unknown error');
  });

  it('carry the note across a message: serialized and read back', () => {
    const error = streamGrabError(note('errDrmUnidentified'), 'DRM_PROTECTED');
    expect(error.message).toBe('Protected by an unidentified DRM. DRM-protected streams are not supported.');
    const serialized = serializeError(error);
    expect(serialized).toMatchObject({ code: 'DRM_PROTECTED', text: { key: 'errDrmUnidentified' } });
    const back = StreamGrabError.fromSerialized(JSON.parse(JSON.stringify(serialized)) as typeof serialized);
    expect(errorText(back)).toEqual({ key: 'errDrmUnidentified' });
    expect(serializeError(new TextError(note('errNetwork')), 'HANDLER_FAILED')).toMatchObject({ code: 'HANDLER_FAILED', text: { key: 'errNetwork' } });
    expect(serializeError(new Error('plain'))).not.toHaveProperty('text');
  });
});
