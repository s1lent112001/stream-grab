// @vitest-environment happy-dom
import { act, type FunctionComponent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectionStorageKey } from '@/core/detection/detection-store';
import { mediaOfFiles, streamIdFor } from '@/core/detection/video-files';
import type { DetectedStream } from '@/core/models/detected-stream';
import { App } from '@/popup/App';
import { DetectedPage } from '@/popup/pages/DetectedPage';
import { STORAGE_KEYS } from '@/shared/constants';
import { click, installPopupChrome, render } from '@tests/fakes/popup-dom';
import { makeTask } from '@tests/fakes/tasks';

/**
 * Tab Detected (v0.2.0): tiêu đề nổi bật, thông tin phụ gọn, chọn chất lượng
 * ngay trên thẻ, audio vẫn chọn được, tải riêng từng video và tải hàng loạt
 * có số lượng đã chọn.
 */

const TAB = { id: 7, url: 'https://video.example.com/watch/42' };

const stream = (id: string, overrides: Partial<DetectedStream> = {}): DetectedStream => ({
  id,
  tabId: TAB.id,
  frameId: 0,
  protocol: 'hls',
  url: `https://cdn.example.com/vod/${id}.m3u8`,
  dedupeKey: `https://cdn.example.com/vod/${id}.m3u8`,
  evidence: ['extension'],
  status: 'ready',
  requestContext: {},
  firstSeen: 1,
  lastSeen: 1,
  title: 'Movie Title',
  pageUrl: TAB.url,
  manifest: { role: 'master', live: false, drmSystems: [], encryption: 'none' },
  media: {
    durationSec: 734,
    variants: [
      { id: 'video-0', height: 1080, bandwidth: 5_000_000, videoCodec: 'avc1.640028', audioCodec: 'mp4a.40.2', audioOnly: false, audioTrackIds: ['audio-0', 'audio-1'] },
      { id: 'video-1', height: 720, bandwidth: 2_800_000, videoCodec: 'avc1.64001f', audioCodec: 'mp4a.40.2', audioOnly: false, audioTrackIds: ['audio-0', 'audio-1'] },
    ],
    audioTracks: [
      { id: 'audio-0', name: 'English', isDefault: true },
      { id: 'audio-1', name: 'Français', isDefault: false },
    ],
  },
  ...overrides,
});

let unmount: (() => void) | undefined;
afterEach(() => {
  act(() => unmount?.());
  document.body.innerHTML = '';
});

async function setup() {
  const chrome = await installPopupChrome({
    activeTab: TAB,
    answers: { 'downloads/start': { created: [], failed: [] } },
  });
  const { media: _media, ...locked } = stream('locked', { title: 'Protected video', status: 'drm', statusMessage: 'Widevine DRM' });
  const streams = [
    stream('first'),
    stream('second', { protocol: 'dash', url: 'https://cdn.example.com/vod/second.mpd', dedupeKey: 'https://cdn.example.com/vod/second.mpd' }),
    stream('other', { title: 'Another video' }),
    locked,
  ];
  await chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams, updatedAt: 1 } });
  const view = await render(DetectedPage, { onShowQueue: () => undefined });
  unmount = () => view.root.unmount();
  const rows = () => [...view.container.querySelectorAll('li')];
  return { ...chrome, view, rows };
}

const check = async (input: Element | null | undefined) => {
  if (!(input instanceof HTMLInputElement)) throw new Error('no checkbox');
  await act(async () => {
    input.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('Detected tab: the video being watched comes first (1.6.0)', () => {
  const show = async (answer: unknown, streams: DetectedStream[]) => {
    const chrome = await installPopupChrome({ activeTab: TAB, answers: { 'detections/watched': answer } });
    const store = (list: DetectedStream[]) => chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: list, updatedAt: 1 } });
    await store(streams);
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const ids = () => [...view.container.querySelectorAll<HTMLElement>('[data-stream-id]')].map((row) => row.dataset.streamId);
    const settle = (ms = 0) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const asked = () => chrome.sent.filter((message) => message.type === 'detections/watched').length;
    return { ...chrome, view, ids, settle, asked, store: (list: DetectedStream[]) => act(() => store(list)) };
  };
  const three = [stream('a'), stream('b'), stream('c')];

  it('warns about a video without sound, but not while its sound may still be found (1.6.1)', async () => {
    const mute = (extra: Partial<DetectedStream> = {}) =>
      stream('mute', { protocol: 'progressive', progressive: { container: 'mp4' }, media: { variants: [{ id: 'f1', height: 1080, silent: true, audioOnly: false, audioTrackIds: [] }], audioTracks: [] }, ...extra });
    const page = await show({}, [mute({ soundPending: true })]);
    await page.settle();
    expect(page.view.container.textContent).toContain('1080p');
    expect(page.view.container.textContent).not.toMatch(/no sound|without sound/i);
    await page.store([mute()]);
    await page.settle();
    expect(page.view.container.querySelector('option')?.textContent).toBe('1080p · no sound');
    expect(page.view.container.querySelector('.text-warning')?.textContent).toContain('saved without sound');
  });

  it('says why a download did not start on the row its video is in by then (1.6.2)', async () => {
    const file = { key: 'https://v.example.com/a.mp4', frameId: 0, url: 'https://v.example.com/a.mp4', info: { container: 'mp4' as const, tracks: { video: 'avc1', audio: 'mp4a' } }, requestContext: {}, requestedAt: 1, firstSeen: 1, lastSeen: 1 };
    const row = (id: string, childKeys: string[] = []) => stream(id, { protocol: 'progressive', progressive: { container: 'mp4' }, files: [file], childKeys });
    const [key, id] = ['https://v.example.com/twin.mp4', streamIdFor('https://v.example.com/twin.mp4')];
    const chrome = await installPopupChrome({ activeTab: TAB, answers: { 'downloads/start': { created: [], failed: [{ streamId: id, message: 'No sound was found' }] } } });
    const store = (list: DetectedStream[]) => act(() => chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: list, updatedAt: 1 } }));
    await store([row('older'), row(id)]);
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const alertOf = (streamId: string) => view.container.querySelector(`[data-stream-id="${streamId}"] [role="alert"]`)?.textContent;
    await click(view.container.querySelector(`[data-stream-id="${id}"]`)!, 'Download Movie Title');
    expect([alertOf('older'), alertOf(id)]).toEqual([undefined, 'No sound was found']);
    await store([row('older', [key])]);
    expect(alertOf('older')).toBe('No sound was found');
  });

  it('puts it first and leaves the others in their order, also when more are found', async () => {
    const page = await show({ streamId: 'c' }, three);
    await page.settle();
    expect(page.ids()).toEqual(['c', 'a', 'b']);
    await page.store([...three, stream('d')]);
    await page.settle();
    expect(page.ids()).toEqual(['c', 'a', 'b', 'd']);
    expect(page.asked()).toBe(1);
  });

  it('keeps the order when nothing is sure, and asks again when the list changes', async () => {
    const page = await show({}, three);
    await page.settle();
    expect(page.ids()).toEqual(['a', 'b', 'c']);
    await page.store([...three, stream('d')]);
    await page.settle();
    expect(page.asked()).toBe(2);
  });

  it('waits once for the page, however often the list changes, and takes the answer to an earlier question', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const page = await show({ then: (resolve: (value: unknown) => void) => answers.push(resolve) }, three);
    for (const id of ['d', 'e', 'f']) {
      await page.settle(130);
      await page.store([...three, stream(id)]);
    }
    expect(page.ids()).toEqual(['a', 'b', 'c', 'f']);
    answers[0]?.({ streamId: 'b' });
    await page.settle();
    expect(page.ids()).toEqual(['b', 'a', 'c', 'f']);
    // The later questions answered another way: the first row stays.
    for (const answer of answers.slice(1)) answer({ streamId: 'c' });
    await page.settle();
    expect(page.ids()).toEqual(['b', 'a', 'c', 'f']);
  });

  it('does not ask for a single video', async () => {
    const page = await show({ streamId: 'a' }, [stream('a')]);
    expect(page.ids()).toEqual(['a']);
    expect(page.asked()).toBe(0);
  });

  it('shows the list when the page does not answer, and moves no row once the pointer is on it', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const page = await show(new Promise((resolve) => (answer = resolve)), three);
    expect(page.ids()).toEqual([]);
    await page.settle(350);
    expect(page.ids()).toEqual(['a', 'b', 'c']);
    act(() => {
      page.view.container.querySelector('[data-stream-id]')?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
    });
    answer({ streamId: 'c' });
    await page.settle();
    expect(page.ids()).toEqual(['a', 'b', 'c']);
  });
});

describe('Detected tab: a long feed (1.6.1)', () => {
  /** 25 videos, one every 4 s; 'v25' is the newest. */
  const scrolled = (count: number) => Array.from({ length: count }, (_, i) => stream(`v${i + 1}`, { title: `Video ${i + 1}`, firstSeen: i * 4_000 }));
  const names = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `v${from - i}`);

  async function show(streams: DetectedStream[], watched = 'v3') {
    const chrome = await installPopupChrome({ activeTab: TAB, answers: { 'detections/watched': { streamId: watched }, 'downloads/start': { created: [], failed: [] } } });
    const store = (list: DetectedStream[]) => chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: list, updatedAt: 1 } });
    await store(streams);
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    const find = <T extends Element>(selector: string) => view.container.querySelector<T>(selector);
    const ids = (selector = '') => [...view.container.querySelectorAll<HTMLElement>(`${selector} [data-stream-id]`)].map((row) => row.dataset.streamId);
    const open = () => ids('ul:not([id])');
    const older = () => ids('#older-streams');
    /** The pointer comes to the list, as before any real click on a row. */
    const point = () =>
      act(async () => {
        find('[data-stream-id]')?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    const tick = async (id: string) => {
      await point();
      await check(find(`[data-stream-id="${id}"] input[type="checkbox"]`));
    };
    const selectAll = () => check(find('input[aria-label="Select all downloadable videos"]'));
    const toggle = () => click(view.container, find('#older-streams-toggle')?.textContent ?? '');
    const text = () => view.container.textContent;
    return { ...chrome, view, find, ids, open, older, point, tick, selectAll, toggle, text, store: (list: DetectedStream[]) => act(() => store(list)) };
  }

  it('shows the watched video and the 10 newest, and folds the older ones', async () => {
    const page = await show(scrolled(25));
    expect(page.open()).toEqual(['v3', ...names(25, 16)]);
    expect(page.older()).toEqual([]);
    expect(page.find('#older-streams-toggle')?.textContent).toBe('Videos scrolled past (14)');
    expect(page.find('#older-streams-toggle')?.getAttribute('aria-expanded')).toBe('false');
    // The count is of every video listed, as the badge.
    expect(page.text()).toContain('25 streams on this page');
    await page.toggle();
    expect(page.older()).toEqual(names(15, 1).filter((id) => id !== 'v3'));
    expect(page.ids()).toHaveLength(25);
  });

  it('selects the open list only, and unticks what is folded away again', async () => {
    const page = await show(scrolled(25));
    await page.selectAll();
    expect(page.text()).toContain('11 of 11 selected');
    await page.toggle();
    expect(page.text()).toContain('11 of 25 selected');
    await page.tick('v5');
    // Ticked in the folded section, it stays there.
    expect(page.older()).toContain('v5');
    expect(page.text()).toContain('12 of 25 selected');
    await page.toggle();
    expect(page.text()).toContain('11 of 11 selected');
  });

  it('keeps a ticked row in sight when it becomes part of a row of the folded section', async () => {
    const file = (name: string, height: number, firstSeen: number) => ({
      key: `https://v.example.com/${name}.mp4`,
      frameId: 0,
      url: `https://v.example.com/${name}.mp4`,
      info: { container: 'mp4' as const, acceptsRanges: true, bytes: height * 10_000, durationSec: 30, width: (height * 16) / 9, height, tracks: { video: 'avc1', audio: 'mp4a' } },
      requestContext: {},
      requestedAt: firstSeen,
      firstSeen,
      lastSeen: firstSeen,
    });
    const row = (title: string, ...files: ReturnType<typeof file>[]): DetectedStream => {
      const [first] = files as [ReturnType<typeof file>];
      const { manifest: _manifest, ...base } = stream(streamIdFor(first.key), { title, firstSeen: first.firstSeen });
      return { ...base, protocol: 'progressive', url: first.url, dedupeKey: first.key, childKeys: files.slice(1).map((entry) => entry.key), files, progressive: first.info, media: mediaOfFiles(files) };
    };
    const feed = Array.from({ length: 25 }, (_, i) => row(`Video ${i + 1}`, file(`v${i + 1}`, 720, i * 4_000)));
    const twin = file('whole3', 1080, 100_000);
    const twinId = streamIdFor(twin.key);
    const page = await show([...feed, row('Video 3', twin)], twinId);
    await page.tick(twinId);
    expect(page.text()).toContain('1 of 11 selected');
    // The page's data says the two rows are one video.
    const merged = feed[2]!.files![0] as ReturnType<typeof file>;
    await page.store(feed.map((entry, i) => (i === 2 ? row('Video 3', merged, twin) : entry)));
    const id = feed[2]!.id;
    expect(page.open()[0]).toBe(id);
    expect(page.open()).toHaveLength(11);
    expect(page.text()).toContain('1 of 11 selected');
    expect(page.find('#older-streams-toggle')?.textContent).toBe('Videos scrolled past (14)');
    await page.toggle();
    expect(page.older()).not.toContain(id);
    expect(page.ids()).toHaveLength(25);
  });

  it('moves no row under the pointer when newer videos arrive', async () => {
    const page = await show(scrolled(25));
    await page.tick('v16');
    await page.store(scrolled(28));
    expect(page.open()).toEqual(['v3', ...names(25, 16), 'v26', 'v27', 'v28']);
    expect(page.find('#older-streams-toggle')?.textContent).toBe('Videos scrolled past (14)');
    expect(page.text()).toContain('1 of 14 selected');
  });

  it('puts newer videos on top while the user is not at the list', async () => {
    const page = await show(scrolled(25));
    await page.store(scrolled(28));
    expect(page.open()).toEqual(['v3', ...names(28, 19)]);
    expect(page.find('#older-streams-toggle')?.textContent).toBe('Videos scrolled past (17)');
  });

  it('keeps what Select all ticked in sight when newer videos arrive', async () => {
    const page = await show(scrolled(25));
    await page.selectAll();
    await page.store(scrolled(28));
    expect(page.text()).toContain('11 of 14 selected');
    expect(page.open().slice(0, 11)).toEqual(['v3', ...names(25, 16)]);
  });

  it('keeps the list of a page whose videos came at once, however long', async () => {
    const page = await show(scrolled(25).map((entry) => ({ ...entry, firstSeen: 1 })));
    expect(page.open()).toHaveLength(25);
    expect(page.open().slice(0, 3)).toEqual(['v3', 'v1', 'v2']);
    expect(page.find('#older-streams-toggle')).toBeNull();
  });
});

describe('Detected tab: progressive files (0.3.0)', () => {
  it('lists MP4 and WebM files next to streams and queues them like streams, with the file extension', async () => {
    const { session, sent } = await installPopupChrome({ activeTab: TAB, answers: { 'downloads/start': { created: [], failed: [] } } });
    const { manifest: _manifest, media: _media, ...base } = stream('base');
    const file = (id: string, container: 'mp4' | 'webm', overrides: Partial<DetectedStream> = {}): DetectedStream => ({
      ...base,
      id,
      protocol: 'progressive',
      url: `https://media.example.net/files/${id}.${container}`,
      dedupeKey: `https://media.example.net/files/${id}.${container}`,
      evidence: ['content-type'],
      progressive: { container, mimeType: `video/${container}`, bytes: 52_428_800, acceptsRanges: true },
      media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [] }], audioTracks: [] },
      ...overrides,
    });
    const streams = [
      stream('first'),
      file('trailer', 'mp4', { title: 'Trailer', durationHint: 95 }),
      file('loop', 'webm', { title: 'Background loop' }),
      file('gone', 'mp4', { title: 'Expired clip', status: 'error', statusMessage: 'Access denied (HTTP 403).' }),
    ];
    await session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams, updatedAt: 1 } });
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const rows = () => [...view.container.querySelectorAll('li')];
    const [hls, trailer, loop, gone] = rows().map((row) => row.textContent ?? '');

    expect(hls).toContain('HLS');
    expect(trailer).toMatch(/^Trailer/);
    expect(trailer).toContain('MP4');
    expect(trailer).toContain('1:35');
    expect(loop).toContain('WebM');
    expect(gone).toContain('Unavailable');
    expect(gone).toContain('Access denied (HTTP 403).');
    expect((rows()[3]?.querySelector('input[type="checkbox"]') as HTMLInputElement | null)?.disabled).toBe(true);

    // The options show the file's own extension (not the output format's).
    const options = [...(rows()[2]?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.startsWith('Options'));
    await act(async () => {
      options?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(rows()[2]?.textContent).toContain('.webm');

    await click(view.container, 'Download Trailer');
    expect(sent.at(-1)).toEqual({
      type: 'downloads/start',
      payload: { requests: [{ tabId: TAB.id, streamId: 'trailer', variantId: 'file', audioTrackIds: [], fileName: 'Trailer' }] },
    });
  });
});

describe('Detected tab', () => {
  it('shows the title first, then protocol, site and duration, without codecs or manifest names unless needed', async () => {
    const { rows } = await setup();
    const [first, second, other, locked] = rows().map((row) => row.textContent ?? '');
    expect(first).toMatch(/^Movie Title/);
    expect(first).toContain('HLS');
    expect(first).toContain('video.example.com');
    expect(first).toContain('12:14');
    expect(second).toContain('DASH');
    // Hai video cùng tiêu đề: tên file manifest giúp phân biệt; tiêu đề riêng thì không cần.
    expect(first).toContain('first.m3u8');
    expect(second).toContain('second.mpd');
    expect(other).not.toContain('other.m3u8');
    // Codec chỉ hiện trong phần mở rộng; trạng thái "Ready" không chiếm chỗ.
    expect(first).not.toContain('H.264');
    expect(first).not.toContain('Ready');
    expect(locked).toContain('DRM · not supported');
    expect(locked).toContain('Widevine DRM');
  });

  it('offers a compact quality selector, audio tracks behind one toggle, and a download button per video', async () => {
    const { view, rows, sent } = await setup();
    const select = rows()[2]?.querySelector('select');
    expect(select?.getAttribute('aria-label')).toBe('Quality of Another video');
    expect([...(select?.options ?? [])].map((option) => option.textContent)).toEqual(['1080p', '720p']);
    await act(async () => {
      if (!select) return;
      select.value = 'video-1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const toggle = [...(rows()[2]?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.startsWith('Audio: English'));
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      toggle?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    const panel = rows()[2]?.textContent ?? '';
    expect(panel).toContain('Français');
    expect(panel).toContain('DetailsHLS · H.264 · AAC');
    await check([...(rows()[2]?.querySelectorAll('input[type="checkbox"]') ?? [])].find((input) => input.parentElement?.textContent?.startsWith('Français')));

    await click(view.container, 'Download Another video');
    expect(sent.at(-1)).toEqual({
      type: 'downloads/start',
      payload: { requests: [{ tabId: TAB.id, streamId: 'other', variantId: 'video-1', audioTrackIds: ['audio-0', 'audio-1'], fileName: 'Another_video_720p' }] },
    });
  });

  it('counts the selected videos in the bulk download button and marks selected cards', async () => {
    const { view, rows, sent } = await setup();
    const bulk = () => [...view.container.querySelectorAll('button')].find((button) => button.textContent?.startsWith('Download selected'));
    expect(bulk()?.textContent).toBe('Download selected');
    expect(bulk()?.disabled).toBe(true);
    // The DRM-protected video cannot be selected.
    expect(rows()[3]?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true);

    await check(rows()[0]?.querySelector('input[type="checkbox"]'));
    await check(rows()[2]?.querySelector('input[type="checkbox"]'));
    expect(view.container.textContent).toContain('2 of 3 selected');
    expect(bulk()?.textContent).toBe('Download selected (2)');
    expect(rows()[0]?.dataset.selected).toBe('true');
    expect(rows()[1]?.dataset.selected).toBe('false');

    await click(view.container, 'Download selected (2)');
    const request = sent.at(-1) as { type: string; payload: { requests: { streamId: string }[] } };
    expect(request.type).toBe('downloads/start');
    expect(request.payload.requests.map((entry) => entry.streamId)).toEqual(['first', 'other']);
  });
});

describe('Detected tab: grab animation (0.5.0)', () => {
  it('hands the poster tiles of the videos that were queued, and only those, to the animation', async () => {
    const { session } = await installPopupChrome({
      activeTab: TAB,
      answers: {
        'downloads/start': {
          created: [{ taskId: 'task-1', streamId: 'first', baseName: 'Movie_Title' }],
          failed: [{ streamId: 'other', message: 'The playlist could not be read.' }],
        },
      },
    });
    await session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: [stream('first'), stream('other', { title: 'Another video' })], updatedAt: 1 } });
    // happy-dom has no layout: give every element a visible box.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 52, 52));
    const queued: HTMLElement[][] = [];
    const view = await render(DetectedPage, {
      onShowQueue: () => undefined,
      onQueued: (tiles: HTMLElement[]) => {
        queued.push(tiles);
      },
    });
    unmount = () => view.root.unmount();
    const rows = () => [...view.container.querySelectorAll('li')];

    await check(rows()[0]?.querySelector('input[type="checkbox"]'));
    await check(rows()[1]?.querySelector('input[type="checkbox"]'));
    await click(view.container, 'Download selected (2)');

    expect(queued).toHaveLength(1);
    expect(queued[0]?.map((tile) => tile.closest('li')?.dataset.streamId)).toEqual(['first']);
    expect(queued[0]?.[0]?.getAttribute('data-poster')).toBe('play');
    expect(rows()[1]?.textContent).toContain('The playlist could not be read.');
    vi.restoreAllMocks();
  });
});

describe('Detected tab: Queue count while a grab starts (1.4.0)', () => {
  it('counts the new task when the user leaves Detected before the reply comes', async () => {
    let reply: (value: unknown) => void = () => undefined;
    const answer = new Promise((resolve) => {
      reply = resolve;
    });
    const { session, local } = await installPopupChrome({ activeTab: TAB, answers: { 'downloads/start': answer } });
    await session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: [stream('first')], updatedAt: 1 } });
    const view = await render(App, {});
    unmount = () => view.root.unmount();
    const queueCount = () => view.container.querySelector('[data-tab-count="queue"]')?.textContent ?? '0';

    await check(view.container.querySelector('li input[type="checkbox"]'));
    await click(view.container, 'Download selected (1)');
    await act(async () => {
      [...view.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.startsWith('Queue'))?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The worker adds the task, then the popup gets its reply.
    await act(async () => {
      await local.set({ [STORAGE_KEYS.tasks]: { version: 1, tasks: [makeTask('task-1', { status: 'queued' })] } });
      reply({ created: [{ taskId: 'task-1', streamId: 'first', baseName: 'Movie_Title' }], failed: [] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(queueCount()).toBe('1');
  });
});

describe('Detected tab: an answer that takes its time (1.6.2)', () => {
  const file = { key: 'https://v.example.com/a.mp4', frameId: 0, url: 'https://v.example.com/a.mp4', info: { container: 'mp4' as const, tracks: { video: 'avc1', audio: 'mp4a' } }, requestContext: {}, requestedAt: 1, firstSeen: 1, lastSeen: 1 };
  const row = (id: string, childKeys: string[] = []) => stream(id, { protocol: 'progressive', progressive: { container: 'mp4' }, files: [file], childKeys });
  const [key, id] = ['https://v.example.com/twin.mp4', streamIdFor('https://v.example.com/twin.mp4')];

  async function show(component: FunctionComponent<{ onShowQueue: () => void }>) {
    let answer: (value: unknown) => void = () => undefined;
    const activeTab = { ...TAB };
    const chrome = await installPopupChrome({ activeTab, answers: { 'downloads/start': new Promise((resolve) => (answer = resolve)) } });
    const store = (list: DetectedStream[], listStartedAt = 1) =>
      act(() => chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: list, listStartedAt, updatedAt: 1 } }));
    await store([row('older'), row(id)]);
    const view = await render(component, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const find = <T extends Element>(selector: string) => view.container.querySelector<T>(selector);
    const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    const open = async (name: string) => {
      await act(async () => {
        [...view.container.querySelectorAll<HTMLElement>('[role="tab"]')].find((tab) => tab.textContent?.includes(name))?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const reply = async (value: unknown) => {
      answer(value);
      await settle();
    };
    return { view, activeTab, store, find, open, reply };
  }
  const refused = { created: [], failed: [{ streamId: id, message: 'No sound was found' }] };

  it('shows a refusal that came while another tab was open, and forgets it once it was seen', async () => {
    const page = await show(App);
    await click(page.find(`[data-stream-id="${id}"]`) as HTMLElement, 'Download Movie Title');
    await page.open('Queue');
    await page.reply(refused);
    // Some players rewrite the address every second: the list is still the same one.
    page.activeTab.url = `${TAB.url}?t=12`;
    await page.open('Detected');
    expect(page.find(`[data-stream-id="${id}"] [role="alert"]`)?.textContent).toBe('No sound was found');
    expect(page.find('[role="status"]')?.textContent).toContain('could not be queued');
    await page.open('Queue');
    await page.open('Detected');
    expect(page.find('[role="alert"]')).toBeNull();
    expect(page.find('[role="status"]')).toBeNull();
  });

  it('does not show it on another page', async () => {
    const page = await show(App);
    await click(page.find(`[data-stream-id="${id}"]`) as HTMLElement, 'Download Movie Title');
    await page.open('Queue');
    await page.reply(refused);
    await page.store([row('older'), row(id)], 2);
    await page.open('Detected');
    expect(page.find(`[data-stream-id="${id}"]`)).not.toBeNull();
    expect(page.find('[role="alert"]')).toBeNull();
    expect(page.find('[role="status"]')).toBeNull();
  });

  it('unticks a queued row that became part of another while it was answered', async () => {
    const page = await show(DetectedPage);
    await check(page.find(`[data-stream-id="${id}"] input[type="checkbox"]`));
    await click(page.view.container, 'Download selected (1)');
    await page.store([row('older', [key])]);
    expect(page.find<HTMLInputElement>('[data-stream-id="older"] input[type="checkbox"]')?.checked).toBe(true);
    await page.reply({ created: [{ streamId: id, taskId: 't1' }], failed: [] });
    expect(page.find<HTMLInputElement>('[data-stream-id="older"] input[type="checkbox"]')?.checked).toBe(false);
    expect(page.view.container.textContent).not.toContain('1 of 1 selected');
  });

  it('unticks a queued row whose tick was made before it became part of another', async () => {
    const page = await show(DetectedPage);
    await check(page.find(`[data-stream-id="${id}"] input[type="checkbox"]`));
    await page.store([row('older', [key])]);
    await click(page.view.container, 'Download selected (1)');
    await page.reply({ created: [{ streamId: 'older', taskId: 't1' }], failed: [] });
    expect(page.find<HTMLInputElement>('[data-stream-id="older"] input[type="checkbox"]')?.checked).toBe(false);
  });

  it.each(['Remove', 'Clear list'])('keeps nothing of a row for a later one under its id (%s)', async (how) => {
    const page = await show(DetectedPage);
    const card = () => page.find(`[data-stream-id="${id}"]`) as HTMLElement;
    const box = () => page.find<HTMLInputElement>(`[data-stream-id="${id}"] input[type="checkbox"]`);
    await check(box());
    await click(card(), 'Download Movie Title');
    await page.reply(refused);
    expect(card().querySelector('[role="alert"]')).not.toBeNull();
    await click(how === 'Remove' ? card() : page.view.container, how === 'Remove' ? 'Remove Movie Title' : how);
    await page.store([row('older')]);
    await page.store([row('older'), row(id)]);
    expect(box()?.checked).toBe(false);
    expect(card().querySelector('[role="alert"]')).toBeNull();
  });
});

describe('Detected tab: subtitles (0.7.0)', () => {
  it('ticks the subtitles of the Settings languages, says where they go, and sends the chosen ones', async () => {
    const chrome = await installPopupChrome({
      activeTab: TAB,
      settings: { subtitleLanguages: 'vi', subtitleMode: 'both' },
      answers: { 'downloads/start': { created: [], failed: [] } },
    });
    const base = stream('subbed');
    const media = base.media ?? { variants: [], audioTracks: [] };
    const subbed: DetectedStream = {
      ...base,
      media: {
        ...media,
        variants: media.variants.map((variant) => ({ ...variant, subtitleTrackIds: ['sub-en', 'sub-vi', 'sub-en-forced'] })),
        subtitleTracks: [
          { id: 'sub-en', name: 'English', language: 'en', isDefault: true },
          { id: 'sub-vi', name: 'Tiếng Việt', language: 'vi', isDefault: false },
          { id: 'sub-en-forced', name: 'English', language: 'en', isDefault: false, forced: true },
        ],
      },
    };
    const { media: _media, ...plain } = stream('plain', { title: 'Plain video' });
    const noAudio = { ...plain, media: { variants: [{ id: 'file', audioOnly: false, audioTrackIds: [], subtitleTrackIds: ['sub-vi'] }], audioTracks: [], subtitleTracks: [{ id: 'sub-vi', name: 'Tiếng Việt', language: 'vi', isDefault: false }] } };
    await chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: [subbed, noAudio], updatedAt: 1 } });
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const row = () => view.container.querySelectorAll('li')[0];

    const toggle = [...(row()?.querySelectorAll('button') ?? [])].find((button) => button.getAttribute('aria-controls') !== null);
    expect(toggle?.textContent).toBe('English · 1 sub');
    expect(toggle?.getAttribute('title')).toBe('Audio tracks, subtitles and file name');
    const otherToggle = [...(view.container.querySelectorAll('li')[1]?.querySelectorAll('button') ?? [])].find((button) => button.getAttribute('aria-controls') !== null);
    expect(otherToggle?.textContent).toBe('Subtitles: Tiếng Việt');

    await act(async () => {
      toggle?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const boxes = () => [...(row()?.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]') ?? [])];
    const box = (label: string) => boxes().find((input) => input.parentElement?.textContent === label);
    expect(box('Tiếng Việt')?.checked).toBe(true);
    expect(box('English')?.checked).toBe(false);
    expect(box('English (forced)')?.checked).toBe(false);
    expect(row()?.textContent).toContain('Added to the video and saved as SRT files next to the video');
    await check(box('English'));
    expect(toggle?.textContent).toBe('English · 2 subs');

    await click(view.container, 'Download Movie Title');
    expect(chrome.sent.at(-1)).toEqual({
      type: 'downloads/start',
      payload: {
        requests: [
          {
            tabId: TAB.id,
            streamId: 'subbed',
            variantId: 'video-0',
            audioTrackIds: ['audio-0'],
            subtitleTrackIds: ['sub-vi', 'sub-en'],
            fileName: 'Movie_Title_1080p',
          },
        ],
      },
    });
  });
});

describe('Detected tab: hidden ads and previews (1.1.0)', () => {
  async function open(settings: Record<string, unknown> = {}) {
    const chrome = await installPopupChrome({ activeTab: TAB, settings, answers: { 'downloads/start': { created: [], failed: [] } } });
    const streams = [
      stream('first'),
      stream('ad', { title: 'Sponsored', hidden: 'ad-host' }),
      stream('hover', { title: 'Hover preview', hidden: 'short-clip' }),
    ];
    await chrome.session.set({ [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams, updatedAt: 1 } });
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    const titles = () => [...view.container.querySelectorAll('li')].map((row) => row.querySelector('label')?.textContent);
    return { ...chrome, view, titles };
  }

  const TOGGLE = '2 hidden as likely ads or previews';

  it('leaves them out of the list and Select all, and shows them in their own section after it', async () => {
    const { view, titles, sent } = await open();
    expect(titles()).toEqual(['Movie Title']);
    const toggle = view.container.querySelector('#hidden-streams-toggle');
    expect(toggle?.textContent).toBe(TOGGLE);
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.textContent).toContain('1 stream');

    await click(view.container, TOGGLE);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(titles()).toEqual(['Movie Title', 'Sponsored', 'Hover preview']);
    const section = view.container.querySelector('#hidden-streams');
    expect(section?.textContent).toContain('Sponsored');
    expect(section?.textContent).not.toContain('Movie Title');
    const rows = [...view.container.querySelectorAll('li')];
    expect(rows[1]?.textContent).toContain('Likely an ad');
    expect(rows[2]?.textContent).toContain('Likely a preview');

    // Select all ticks the list, not the section; a hidden one can still be ticked by hand.
    const selectAll = () => view.container.querySelector<HTMLInputElement>('input[aria-label="Select all downloadable videos"]');
    await check(selectAll());
    expect(view.container.querySelector<HTMLInputElement>('input#select-first')?.checked).toBe(true);
    expect(view.container.querySelector<HTMLInputElement>('input#select-ad')?.checked).toBe(false);
    await check(view.container.querySelector('input#select-ad'));
    expect(selectAll()?.checked).toBe(true);
    // Unticking Select all leaves the hand-picked one.
    await check(selectAll());
    expect(view.container.querySelector<HTMLInputElement>('input#select-ad')?.checked).toBe(true);

    // A hidden video ticked while shown is dropped when the section folds.
    await click(view.container, TOGGLE);
    expect(titles()).toEqual(['Movie Title']);
    await check(selectAll());
    await click(view.container, TOGGLE);
    expect(view.container.querySelector<HTMLInputElement>('input#select-ad')?.checked).toBe(false);
    await click(view.container, TOGGLE);
    const download = [...view.container.querySelectorAll('button')].find((button) => button.textContent?.includes('Download') && button.textContent.includes('1'));
    await act(async () => {
      download?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sent.at(-1)).toMatchObject({ type: 'downloads/start', payload: { requests: [{ streamId: 'first' }] } });
  });

  it('says so when only ads or previews were found', async () => {
    const chrome = await installPopupChrome({ activeTab: TAB });
    await chrome.session.set({
      [detectionStorageKey(TAB.id)]: { version: 1, tabId: TAB.id, generation: 1, streams: [stream('ad', { hidden: 'ad-host' })], updatedAt: 1 },
    });
    const view = await render(DetectedPage, { onShowQueue: () => undefined });
    unmount = () => view.root.unmount();
    expect(view.container.textContent).toContain('only ads or previews');
    expect(view.container.querySelector('#hidden-streams-toggle')?.textContent).toBe('1 hidden as likely an ad or a preview');
  });

  it('lists everything without the line when the setting is off', async () => {
    const { view, titles } = await open({ hideJunk: false });
    expect(titles()).toEqual(['Movie Title', 'Sponsored', 'Hover preview']);
    expect(view.container.textContent).not.toContain('hidden');
  });
});

describe('a page that is not a web page (1.6.2)', () => {
  const shownFor = async (tab: { url?: string; pendingUrl?: string; status?: 'loading' | 'complete' }, allSites = true) => {
    await installPopupChrome({ activeTab: { id: 7, ...tab }, allSites });
    const nothing = () => undefined;
    const view = await render(DetectedPage, { showHidden: false, onShowHiddenChange: nothing, showOlder: false, onShowOlderChange: nothing, onShowQueue: nothing, onQueueing: nothing, onQueueAborted: nothing, onQueued: nothing });
    unmount = () => view.root.unmount();
    return view.container.textContent ?? '';
  };

  it('says there is nothing to detect where Chrome gives no address, as on chrome:// and blank pages', async () => {
    expect(await shownFor({ status: 'complete' })).toContain('Nothing to detect here');
  });

  it.each([
    ['a tab still loading', { status: 'loading' as const }, true],
    ['a tab on its way to a web page', { status: 'loading' as const, pendingUrl: 'https://video.example.com/' }, true],
    ['site access "on click", or some sites only', { status: 'complete' as const }, false],
    ['a web page', { status: 'complete' as const, url: 'https://video.example.com/' }, true],
  ])('does not say so for %s', async (_, tab, allSites) => {
    const text = await shownFor(tab, allSites);
    expect(text).not.toContain('Nothing to detect here');
    expect(text).toContain('No streams detected on this page yet');
  });
});
