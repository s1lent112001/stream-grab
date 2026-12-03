import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import { HELLO_KEY, type HookMessage } from '@/content/recording/page-channel';
import { armPlayerHook, isInitSegment, type MediaWindow } from '@/content/recording/player-hook';
import { RECORD_MARK_KEY, type RecordMark } from '@/content/recording/record-mark';
import { sleepUnlessMarked } from '@/content/recording/sleep-unless-marked';

/** Stand-ins for the MSE classes (happy-dom has none). */
class FakeSourceBuffer {
  timestampOffset = 0;
  mode: 'segments' | 'sequence' = 'segments';
  appendBuffer(data: BufferSource): void {
    if ((data as Uint8Array).byteLength === 0) throw new Error('QuotaExceededError');
  }
}
class FakeMediaSource {
  readonly buffers: FakeSourceBuffer[] = [];
  addSourceBuffer(_type: string): FakeSourceBuffer {
    const buffer = new FakeSourceBuffer();
    this.buffers.push(buffer);
    return buffer;
  }
  endOfStream(_error?: string): void {
    // nothing
  }
  get [Symbol.toStringTag]() {
    return 'MediaSource';
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
/** A media event, made in the element's own (happy-dom) window. */
const fire = (video: HTMLVideoElement, type: string) => {
  const Event = (video.ownerDocument.defaultView as unknown as { Event: typeof globalThis.Event }).Event;
  video.dispatchEvent(new Event(type));
};
const INIT = [0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]; // ftyp
const media = (byte: number) => new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66, byte]); // moof

/** A page with `count` <video> elements, its player hook armed with `mark`; `now` is the test's clock. */
function setup(mark: Partial<RecordMark> = {}, count = 2) {
  const win = new Window({ url: 'https://site.example/watch' }) as unknown as MediaWindow;
  const globals = win as unknown as Record<string, unknown>;
  globals['MediaSource'] = FakeMediaSource;
  globals['SourceBuffer'] = FakeSourceBuffer;
  globals['MessageChannel'] = MessageChannel;
  let urls = 0;
  win.URL.createObjectURL = () => `blob:https://site.example/${urls++}`;
  let bridge: MessagePort | undefined;
  let hello: unknown;
  win.postMessage = ((data: unknown, _origin: string, transfer: MessagePort[]) => {
    hello = data;
    bridge = transfer[0];
  }) as typeof win.postMessage;
  const videos = Array.from({ length: count }, () => win.document.createElement('video'));
  win.document.body.append(...videos);
  let clock = 1000;
  // Playback moves the time without a seek: the native setter, kept before the hook wraps it.
  const nativeTime = Object.getOwnPropertyDescriptor(win.HTMLMediaElement.prototype, 'currentTime');
  const playTo = (video: HTMLVideoElement, time: number) => {
    nativeTime?.set?.call(video, time);
    fire(video, 'timeupdate');
  };
  const hook = armPlayerHook(win, { at: 0, taskId: 'task-1', frame: 'https://site.example/watch', index: 1, ...mark }, () => clock);
  const received: HookMessage[] = [];
  bridge?.on('message', (message: HookMessage) => received.push(message));
  /** A player: a MediaSource attached to `video` (as pages do: an object URL in `src`) with SourceBuffers of these types. */
  const player = (video: HTMLVideoElement, ...types: string[]) => {
    const source = new win.MediaSource();
    video.src = win.URL.createObjectURL(source);
    return { source, buffers: types.map((type) => source.addSourceBuffer(type)) };
  };
  return { win, hook, videos, received, hello, player, playTo, bridge: () => bridge as MessagePort, advance: (ms: number) => (clock += ms) };
}

describe('the player hook (1.3.0)', () => {
  it('says hello with its task, then sends the chosen <video>\'s tracks and appends only, copied, in order', async () => {
    const { videos, received, hello, player, bridge } = setup();
    expect(hello).toEqual({ [HELLO_KEY]: 'task-1' });
    const decoy = player(videos[0] as HTMLVideoElement, 'video/mp4');
    const target = player(videos[1] as HTMLVideoElement, 'video/mp4; codecs="avc1"', 'audio/mp4');
    decoy.buffers[0]?.appendBuffer(new Uint8Array(INIT));
    const [video, audio] = target.buffers;
    const init = new Uint8Array(INIT);
    video?.appendBuffer(init);
    // The page reuses its buffer: what was appended is what is sent.
    init.fill(9);
    if (audio) audio.timestampOffset = 2.5;
    audio?.appendBuffer(media(1));
    if (video) video.mode = 'sequence';
    video?.appendBuffer(media(2).subarray(4));
    // An append the SourceBuffer refused is not sent.
    expect(() => video?.appendBuffer(new Uint8Array(0))).toThrow();
    await tick();
    expect(received.map((message) => (message.t === 'append' ? { ...message, data: [...new Uint8Array(message.data)] } : message))).toEqual([
      { t: 'track', sb: 1, source: 1, mime: 'video/mp4; codecs="avc1"' },
      { t: 'append', sb: 1, offset: 0, sequence: false, data: INIT },
      { t: 'track', sb: 2, source: 1, mime: 'audio/mp4' },
      { t: 'append', sb: 2, offset: 2.5, sequence: false, data: [...media(1)] },
      { t: 'append', sb: 1, offset: 0, sequence: true, data: [...media(2).subarray(4)] },
    ]);
    bridge().close();
  });

  it('holds the page\'s forward seeks of the chosen video until it played past the start, seeks to the chosen start itself', () => {
    const { videos, hook, player, advance, bridge } = setup({ start: 10 });
    const video = videos[1] as HTMLVideoElement;
    player(video, 'video/mp4').buffers[0]?.appendBuffer(new Uint8Array(INIT));
    // Its metadata: the hook's own seek to the start.
    fire(video, 'loadedmetadata');
    expect(video.currentTime).toBe(10);
    // The player's resume position is held; a seek near the start passes.
    video.currentTime = 24;
    expect(video.currentTime).toBe(10);
    video.currentTime = 12;
    expect(video.currentTime).toBe(12);
    // The same far seek asked again a second later gets its way (a live player out of its window).
    advance(1500);
    video.currentTime = 30;
    expect(video.currentTime).toBe(30);
    expect(hook.holding).toBe(false);
    bridge().close();
  });

  it('stops holding once the video played past start + 3 s', () => {
    const { videos, hook, player, bridge, playTo } = setup();
    const video = videos[1] as HTMLVideoElement;
    player(video, 'video/mp4').buffers[0]?.appendBuffer(new Uint8Array(INIT));
    playTo(video, 2);
    expect(hook.holding).toBe(true);
    playTo(video, 3.5);
    expect(hook.holding).toBe(false);
    video.currentTime = 24;
    expect(video.currentTime).toBe(24);
    bridge().close();
  });

  it('never holds a live video', () => {
    const { videos, hook, player, bridge } = setup({ live: true, rate: 4 });
    const video = videos[1] as HTMLVideoElement;
    player(video, 'video/mp4').buffers[0]?.appendBuffer(new Uint8Array(INIT));
    video.currentTime = 100;
    expect(video.currentTime).toBe(100);
    expect(hook.rate).toBe(1);
    bridge().close();
  });

  it('ends at the chosen end time and at the page\'s endOfStream(), then sends nothing more', async () => {
    const first = setup({ end: 20 });
    const video = first.videos[1] as HTMLVideoElement;
    const buffer = first.player(video, 'video/mp4').buffers[0];
    buffer?.appendBuffer(new Uint8Array(INIT));
    first.playTo(video, 20);
    buffer?.appendBuffer(media(1));
    await tick();
    expect(first.received.map((message) => message.t)).toEqual(['track', 'append', 'end']);
    expect(first.received.at(-1)).toEqual({ t: 'end', cause: 'endTime' });
    expect(first.hook.recording).toBe(false);
    first.bridge().close();

    const second = setup();
    const { source, buffers } = second.player(second.videos[1] as HTMLVideoElement, 'video/mp4');
    buffers[0]?.appendBuffer(new Uint8Array(INIT));
    source.endOfStream();
    await tick();
    expect(second.received.at(-1)).toEqual({ t: 'end', cause: 'endOfStream' });
    second.bridge().close();
  });

  it('answers Stop with stopped and records nothing more; refuses DRM', async () => {
    const { videos, received, player, bridge, hook } = setup();
    const video = videos[1] as HTMLVideoElement;
    const buffer = player(video, 'video/mp4').buffers[0];
    buffer?.appendBuffer(new Uint8Array(INIT));
    bridge().postMessage({ t: 'stop' });
    await tick();
    buffer?.appendBuffer(media(1));
    await tick();
    expect(received.map((message) => message.t)).toEqual(['track', 'append', 'stopped']);
    expect(hook.recording).toBe(false);
    bridge().close();

    const drm = setup();
    const target = drm.videos[1] as HTMLVideoElement;
    drm.player(target, 'video/mp4').buffers[0]?.appendBuffer(new Uint8Array(INIT));
    await target.setMediaKeys({} as MediaKeys).catch(() => undefined);
    await tick();
    expect(drm.received.at(-1)).toEqual({ t: 'end', cause: 'drm' });
    drm.bridge().close();
  });

  it('plays faster once playing, one step slower at a stall or a new initialization segment, and back to 1x when it ends', async () => {
    const { videos, hook, player, advance, bridge, received } = setup({ rate: 4 });
    const video = videos[1] as HTMLVideoElement;
    const buffer = player(video, 'video/mp4').buffers[0];
    buffer?.appendBuffer(new Uint8Array(INIT));
    fire(video, 'playing');
    expect(video.playbackRate).toBe(4);
    // A stall right after the rate changed is not counted; a later one is.
    fire(video, 'waiting');
    expect(video.playbackRate).toBe(4);
    advance(2000);
    fire(video, 'waiting');
    expect(video.playbackRate).toBe(2);
    // Another quality's initialization segment.
    buffer?.appendBuffer(new Uint8Array([...INIT, 1]));
    expect(video.playbackRate).toBe(1);
    expect(hook.rate).toBe(1);
    await tick();
    expect(received.filter((message) => message.t === 'player').map((message) => (message as { rate?: number }).rate)).toEqual([4, 2, 1]);
    bridge().close();
  });

  it('sends the initialization segment of a <video> attached before it was in the page, once it is the chosen one', async () => {
    const { win, videos, received, bridge } = setup();
    // The player builds its <video> detached, attaches its MediaSource and appends its init segment, then inserts it.
    const detached = win.document.createElement('video');
    const source = new win.MediaSource();
    detached.src = win.URL.createObjectURL(source);
    const buffer = source.addSourceBuffer('video/mp4');
    buffer.appendBuffer(new Uint8Array(INIT));
    // Before the chosen video is known, another <video> holds index 1 for a while: nothing is decided.
    videos[1]?.remove();
    win.document.body.append(detached);
    buffer.appendBuffer(media(1));
    await tick();
    expect(received.map((message) => (message.t === 'append' ? [...new Uint8Array(message.data)].length : message.t))).toEqual(['track', INIT.length, media(1).length]);
    bridge().close();
  });

  it('sleeps without a mark for its frame: nothing wrapped', () => {
    const win = new Window({ url: 'https://site.example/watch?v=1' }) as unknown as MediaWindow;
    const globals = win as unknown as Record<string, unknown>;
    globals['MediaSource'] = FakeMediaSource;
    globals['SourceBuffer'] = FakeSourceBuffer;
    const wrapped = () => [
      Object.getOwnPropertyDescriptor(FakeSourceBuffer.prototype, 'appendBuffer'),
      Object.getOwnPropertyDescriptor(FakeMediaSource.prototype, 'addSourceBuffer'),
      Object.getOwnPropertyDescriptor(win.URL, 'createObjectURL'),
      Object.getOwnPropertyDescriptor(win.HTMLMediaElement.prototype, 'currentTime'),
      Object.getOwnPropertyDescriptor(win.HTMLMediaElement.prototype, 'src'),
    ];
    const before = wrapped();
    const unchanged = () => {
      expect(wrapped()).toEqual(before);
    };
    expect(sleepUnlessMarked(win, 2000)).toBeUndefined();
    unchanged();
    // Another frame's mark, then a stale one.
    const mark = (frame: string, at: number) => JSON.stringify({ at, taskId: 'task-1', frame, index: 0 });
    win.sessionStorage.setItem(RECORD_MARK_KEY, mark('https://site.example/watch?v=2', 1000));
    expect(sleepUnlessMarked(win, 2000)).toBeUndefined();
    win.sessionStorage.setItem(RECORD_MARK_KEY, mark('https://site.example/watch?v=1', 1000));
    expect(sleepUnlessMarked(win, 1000 + 60_000)).toBeUndefined();
    unchanged();
    // Storage blocked.
    Object.defineProperty(win, 'sessionStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    expect(sleepUnlessMarked(win, 2000)).toBeUndefined();
    unchanged();
  });

  it('knows initialization segments', () => {
    expect(isInitSegment(new Uint8Array(INIT))).toBe(true);
    expect(isInitSegment(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
    expect(isInitSegment(media(1))).toBe(false);
    expect(isInitSegment(new Uint8Array([0x47, 0x40]))).toBe(false);
  });
});

vi.setConfig({ testTimeout: 10_000 });
