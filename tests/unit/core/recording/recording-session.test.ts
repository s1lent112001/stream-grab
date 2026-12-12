import { OLD_LAYOUT_MESSAGE } from '@/core/media/media-analysis';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { englishOf } from '@/shared/i18n/i18n';
import { note } from '@/shared/i18n/text';
import { DownloadManager } from '@/core/download/download-manager';
import { IndexedDbSegmentStorage, type SegmentStorage } from '@/core/download/download-storage';
import { parseEngineReport, parseEngineTaskSpec, parseMediaTaskSpec } from '@/core/download/engine-messages';
import { parseTask } from '@/core/download/task-store';
import { MediaManager, recordingFailureMessage } from '@/core/media/media-manager';
import { parseProbeOutput, probeJob } from '@/core/media/probe';
import type { EngineReport, EngineTaskSpec, MediaReport, SaveRequest } from '@/core/models/download-task';
import { ProtocolRegistry } from '@/core/protocols/protocol-adapter';
import { recordingSignature } from '@/core/recording/recording-journal';
import { RecordingPorts, type RuntimePort } from '@/core/recording/recording-ports';
import { toBase64, type BridgeMessage, type EngineMessage } from '@/core/recording/recording-protocol';
import { RecordingSession, type RecordingPort, type RecordingSessionOptions } from '@/core/recording/recording-session';
import { initLength, mediaStart } from '@/core/recording/recording-times';
import { RecordingWriter } from '@/core/recording/recording-writer';
import { NodeFfmpegRunner } from '@tests/fakes/ffmpeg-node';
import { makeTask } from '@tests/fakes/tasks';
import { syntheticMedia, type Rendition, type SyntheticMedia } from '@tests/fixtures/media/synthetic-media';

/**
 * The recording engine (1.3.0 Phase 2b): a bridge's messages over a fake
 * runtime port → RecordingSession → IndexedDB with the journal → layout →
 * the real FFmpeg merge; Stop, the page's end, the page going away, limits,
 * refusals, a resend as base64, a run finalised after a restart.
 */

const VIDEO_MIME = 'video/mp4; codecs="avc1.42c01e"';
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"';
const ORIGIN = 'https://site.test';

let media: SyntheticMedia;
beforeAll(async () => {
  media = await syntheticMedia({
    segmentSeconds: 2,
    segments: 4,
    fps: 25,
    video: [
      { name: 'v360', width: 640, height: 360 },
      { name: 'v180', width: 320, height: 180 },
    ],
  });
}, 120_000);

const v360 = (): Rendition => media.fmp4.video['v360'] as Rendition;
const v180 = (): Rendition => media.fmp4.video['v180'] as Rendition;
const sound = (): Rendition => media.fmp4.audio;
const seg = (rendition: Rendition, at: number): Uint8Array<ArrayBuffer> => rendition.segments[at] as Uint8Array<ArrayBuffer>;
const init = (rendition: Rendition): Uint8Array<ArrayBuffer> => rendition.init as Uint8Array<ArrayBuffer>;
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** A bridge's runtime port, driven by the test. */
class FakePort implements RecordingPort {
  readonly sent: EngineMessage[] = [];
  readonly origin = ORIGIN;
  frameId?: number;
  disconnected = false;
  #listener: ((raw: unknown) => void) | undefined;
  #queued: unknown[] = [];
  #onClose: (() => void) | undefined;
  #closed = false;
  onPost: ((message: EngineMessage) => void) | undefined;

  postMessage(message: EngineMessage): void {
    this.sent.push(message);
    this.onPost?.(message);
  }
  onMessage(listener: (raw: unknown) => void): void {
    this.#listener = listener;
    for (const message of this.#queued.splice(0)) listener(message);
  }
  onDisconnect(listener: () => void): void {
    this.#onClose = listener;
    // Like the offscreen document's wrapped port: a close before the listener still reaches it.
    if (this.#closed) listener();
  }
  disconnect(): void {
    this.disconnected = true;
  }
  emit(...messages: BridgeMessage[]): void {
    for (const message of messages) {
      if (this.#listener) this.#listener(message);
      else this.#queued.push(message);
    }
  }
  close(): void {
    this.#closed = true;
    this.#onClose?.();
  }
  acks(): number[] {
    return this.sent.flatMap((message) => (message.t === 'ack' ? [message.seq] : []));
  }
}

/** The bridge's side of the transport: appends as `blob:` URLs the engine fetches. */
class FakeBridge {
  readonly port = new FakePort();
  readonly blobs = new Map<string, Blob>();
  readonly fetched: string[] = [];
  /** URLs whose fetch fails. */
  readonly broken = new Set<number>();
  #seq = 0;
  #sb = 0;

  fetchBlob = (url: string): Promise<Blob> => {
    this.fetched.push(url);
    const blob = this.blobs.get(url);
    return blob ? Promise.resolve(blob) : Promise.reject(new TypeError('Failed to fetch'));
  };

  track(mime: string, source = 0): number {
    const sb = this.#sb++;
    this.port.emit({ t: 'track', sb, source, mime });
    return sb;
  }

  append(sb: number, bytes: Uint8Array<ArrayBuffer>, options: { offset?: number; sequence?: boolean } = {}): number {
    const seq = this.#seq++;
    const url = `blob:${ORIGIN}/${seq}`;
    if (!this.broken.has(seq)) this.blobs.set(url, new Blob([bytes]));
    this.port.emit({ t: 'blob', seq, sb, offset: options.offset ?? 0, sequence: options.sequence ?? false, url, bytes: bytes.length });
    return seq;
  }

  /** An append sent again as base64, in `parts` parts. */
  resend(seq: number, sb: number, bytes: Uint8Array, parts = 1): void {
    const size = Math.ceil(bytes.length / parts);
    for (let part = 0; part < parts; part++) {
      const b64 = toBase64(bytes.subarray(part * size, (part + 1) * size));
      this.port.emit({ t: 'part', seq, sb, offset: 0, sequence: false, part, last: part === parts - 1, b64 });
    }
  }
}

function session(bridge: FakeBridge, overrides: Partial<RecordingSessionOptions> = {}) {
  const storage = overrides.storage ?? new IndexedDbSegmentStorage(new IDBFactory());
  const recording = new RecordingSession({
    taskId: 't',
    storage,
    connect: () => Promise.resolve(bridge.port),
    fetchBlob: bridge.fetchBlob,
    stopTimeoutMs: 50,
    ...overrides,
  });
  return { storage, recording };
}

const markersOf = async (storage: SegmentStorage, trackId: string) =>
  (await storage.inspectTask('t')).complete
    .filter((marker) => marker.trackId === trackId)
    .sort((a, b) => a.index - b.index)
    .map((marker) => marker.recording);

describe('recording times: an append with init and media', () => {
  it('finds where the media starts after an fMP4 initialization segment', () => {
    const bytes = concat(init(v360()), seg(v360(), 1));
    expect(initLength(bytes, 'fmp4')).toBe(init(v360()).length);
    expect(initLength(init(v360()), 'fmp4')).toBeUndefined();
    expect(initLength(seg(v360(), 0), 'fmp4')).toBeUndefined();
  });

  it('finds the first Cluster after a WebM Segment header', () => {
    const unknown = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
    const header = [0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, ...unknown, 0x15, 0x49, 0xa9, 0x66, 0x80, 0x16, 0x54, 0xae, 0x6b, 0x80];
    const cluster = [0x1f, 0x43, 0xb6, 0x75, ...unknown, 0xe7, 0x81, 0x05];
    const bytes = new Uint8Array([...header, ...cluster]);
    expect(initLength(bytes, 'webm')).toBe(header.length);
    expect(mediaStart(bytes.subarray(header.length), 'webm', { encrypted: false, timecodeScale: 1_000_000 })).toBeCloseTo(0.005, 6);
    expect(initLength(new Uint8Array(header), 'webm')).toBeUndefined();
  });
});

describe('RecordingSession', () => {
  it('stores every append in order with its journal entry, splits init + media, and merges', async () => {
    const bridge = new FakeBridge();
    const { storage, recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    const audio = bridge.track(AUDIO_MIME);
    // A simple player reading the file by ranges: init and the first fragment in one append.
    bridge.append(video, concat(init(v360()), seg(v360(), 0)));
    bridge.append(audio, init(sound()));
    for (let at = 0; at < 4; at++) {
      if (at > 0) bridge.append(video, seg(v360(), at));
      bridge.append(audio, seg(sound(), at));
    }
    bridge.port.emit({ t: 'end', cause: 'endOfStream' });
    const result = await done;

    expect(result).toMatchObject({ reason: 'ended', segments: 10 });
    expect(result.recordedSec).toBeCloseTo(8, 0);
    expect(bridge.port.acks()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(bridge.port.disconnected).toBe(true);
    expect(recording.progress).toMatchObject({ state: 'finished', reason: 'ended' });
    const main = await markersOf(storage, 'main');
    expect(main[0]).toEqual({ source: 0, init: true });
    expect(main.slice(1).map((entry) => entry?.time)).toEqual([0, 2, 4, 6]);
    const plan = await storage.getPlan('t');
    expect(plan).toMatchObject({ signature: recordingSignature('t'), segmentsTotal: 10, recording: { endReason: 'ended' } });
    expect(plan?.recording?.tracks.map((track) => track.trackId)).toEqual(['main', 'audio']);
    expect(plan?.layout?.[0]).toMatchObject({ trackId: 'main', runs: [[0, 1, 2, 3, 4]], runStartsSec: [0] });

    // Media processing merges it like any download.
    const ffmpeg = new NodeFfmpegRunner();
    const reports: MediaReport[] = [];
    const saves: SaveRequest[] = [];
    const blobs = new Map<string, Blob>();
    const merger = new MediaManager({
      storage,
      ffmpeg,
      report: (report) => reports.push(report),
      save: (request) => {
        saves.push(request);
        return Promise.resolve(true);
      },
      createUrl: (blob) => {
        const url = `blob:test/${blobs.size}`;
        blobs.set(url, blob);
        return url;
      },
      revokeUrl: () => undefined,
      reportIntervalMs: 0,
    });
    merger.sync([{ taskId: 't', job: 'process', format: 'auto', title: 'Recording', recording: true }]);
    await merger.idle();
    expect(reports.find((report) => report.outcome)?.outcome).toBeUndefined();
    const saved = blobs.get(saves[0]?.url ?? '');
    expect(saved).toBeDefined();
    const probe = parseProbeOutput((await ffmpeg.run(probeJob('out.mp4', saved as Blob))).stdout);
    expect(probe?.durationSec).toBeGreaterThan(7.8);
    expect(probe?.durationSec).toBeLessThan(8.3);
    expect(probe?.streams.map((stream) => stream.kind).sort()).toEqual(['audio', 'video']);
  }, 60_000);

  it('asks for an append it cannot read again, and stores the base64 parts in their place', async () => {
    const bridge = new FakeBridge();
    const { storage, recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.broken.add(1);
    bridge.append(video, seg(v360(), 0));
    // Sent before the engine asked: it comes again as base64 and must not be stored twice or early.
    bridge.append(video, seg(v360(), 1));
    await vi.waitFor(() => expect(bridge.port.sent).toContainEqual({ t: 'resend', seq: 1 }));
    bridge.resend(1, video, seg(v360(), 0), 3);
    bridge.resend(2, video, seg(v360(), 1));
    bridge.port.emit({ t: 'end', cause: 'endTime' });
    const result = await done;

    expect(result).toMatchObject({ reason: 'ended', segments: 3 });
    expect(bridge.port.acks()).toEqual([0, 1, 2]);
    expect(bridge.fetched).toEqual([`blob:${ORIGIN}/0`, `blob:${ORIGIN}/1`]);
    const complete = (await storage.inspectTask('t')).complete.sort((a, b) => a.index - b.index);
    expect(complete.map((marker) => [marker.index, marker.parts, marker.bytes])).toEqual([
      [0, 1, init(v360()).length],
      [1, 3, seg(v360(), 0).length],
      [2, 1, seg(v360(), 1).length],
    ]);
    expect(complete.map((marker) => marker.recording?.time)).toEqual([undefined, 0, 2]);
  });

  it('an end sent before the resent appends waits for them; a split init in a middle part counts at once', async () => {
    const bridge = new FakeBridge();
    const committed = vi.fn();
    const { storage, recording } = session(bridge, { onCommitted: committed });
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.broken.add(0);
    bridge.append(video, concat(init(v360()), seg(v360(), 0)));
    bridge.append(video, seg(v360(), 1));
    // The player ended right away: the bridge had sent everything and its end before the engine asked.
    bridge.port.emit({ t: 'end', cause: 'endOfStream' });
    await vi.waitFor(() => expect(bridge.port.sent).toContainEqual({ t: 'resend', seq: 0 }));
    const first = concat(init(v360()), seg(v360(), 0));
    // Part 0 holds the init and the fragment's header (real parts are 8 MiB).
    const cut = init(v360()).length + Math.floor(seg(v360(), 0).length / 2);
    bridge.port.emit({ t: 'part', seq: 0, sb: video, offset: 0, sequence: false, part: 0, last: false, b64: toBase64(first.subarray(0, cut)) });
    await vi.waitFor(() => expect(committed).toHaveBeenCalledWith(init(v360()).length));
    bridge.port.emit({ t: 'part', seq: 0, sb: video, offset: 0, sequence: false, part: 1, last: true, b64: toBase64(first.subarray(cut)) });
    bridge.resend(1, video, seg(v360(), 1));
    const result = await done;
    expect(result).toMatchObject({ reason: 'ended', segments: 3 });
    expect((await markersOf(storage, 'main')).map((entry) => entry?.time)).toEqual([undefined, 0, 2]);
  });

  it('a damaged part ends the recording with an error, keeping what was stored', async () => {
    const bridge = new FakeBridge();
    const { storage, recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    bridge.broken.add(2);
    bridge.append(video, seg(v360(), 1));
    await vi.waitFor(() => expect(bridge.port.sent).toContainEqual({ t: 'resend', seq: 2 }));
    bridge.port.emit({ t: 'part', seq: 2, sb: video, offset: 0, sequence: false, part: 0, last: false, b64: toBase64(seg(v360(), 1).subarray(0, 100)) });
    bridge.port.emit({ t: 'part', seq: 2, sb: video, offset: 0, sequence: false, part: 2, last: true, b64: toBase64(seg(v360(), 1).subarray(100)) });
    const result = await done;
    expect(result).toMatchObject({ reason: 'error', segments: 2 });
    expect(String(result.error)).toMatch(/damaged/);
    expect((await storage.inspectTask('t')).incomplete).toEqual([]);
  });

  it("refuses a blob: URL of another origin than the bridge's", async () => {
    const bridge = new FakeBridge();
    const { recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.blobs.set('blob:https://other.test/x', new Blob([init(v360())]));
    bridge.port.emit({ t: 'blob', seq: 0, sb: video, offset: 0, sequence: false, url: 'blob:https://other.test/x', bytes: 10 });
    await vi.waitFor(() => expect(bridge.port.sent).toContainEqual({ t: 'resend', seq: 0 }));
    expect(bridge.fetched).toEqual([]);
    bridge.port.close();
    expect(await done).toMatchObject({ reason: 'gone', segments: 0 });
  });

  it('Stop asks the page for the rest and keeps what was stored', async () => {
    const bridge = new FakeBridge();
    const { storage, recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    await vi.waitFor(() => expect(bridge.port.acks()).toEqual([0, 1]));
    bridge.port.onPost = (message) => {
      if (message.t !== 'stop') return;
      bridge.append(video, seg(v360(), 1));
      bridge.port.emit({ t: 'stopped' });
    };
    recording.stop();
    expect(recording.progress.state).toBe('stopping');
    const result = await done;
    expect(result).toMatchObject({ reason: 'stopped', segments: 3 });
    expect((await storage.getPlan('t'))?.recording?.endReason).toBe('stopped');
  });

  it('Stop ends it after the wait when the page does not answer', async () => {
    const bridge = new FakeBridge();
    const { recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    await vi.waitFor(() => expect(bridge.port.acks()).toEqual([0, 1]));
    recording.stop();
    expect(await done).toMatchObject({ reason: 'stopped', segments: 2 });
  });

  it('the page going away ends it as gone, keeping what was stored', async () => {
    const bridge = new FakeBridge();
    const { storage, recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    bridge.port.close();
    expect(await done).toMatchObject({ reason: 'gone', segments: 2 });
    expect((await storage.getPlan('t'))?.layout?.[0]?.segments).toBe(2);
  });

  it('refuses DRM and a player in a worker before anything is stored', async () => {
    for (const cause of ['drm', 'worker'] as const) {
      const bridge = new FakeBridge();
      const { recording } = session(bridge);
      const done = recording.record(new AbortController().signal);
      bridge.port.emit({ t: 'end', cause });
      const result = await done;
      expect(englishOf(result.refused ?? '')).toMatch(cause === 'drm' ? /DRM/ : /worker/);
      expect(result.segments).toBe(0);
    }
  });

  it('refuses an encrypted initialization segment', async () => {
    const bridge = new FakeBridge();
    const { recording } = session(bridge);
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    const encrypted = init(v360()).slice();
    const at = new TextDecoder('latin1').decode(encrypted).indexOf('avc1');
    encrypted.set([...'encv'].map((char) => char.charCodeAt(0)), at);
    bridge.append(video, encrypted);
    expect(englishOf((await done).refused ?? '')).toMatch(/DRM/);
  });

  it('stops at its size limit, and counts quality changes and pauses', async () => {
    const bridge = new FakeBridge();
    const changes = vi.fn();
    const { recording } = session(bridge, { options: { maxBytes: init(v360()).length + seg(v360(), 0).length + init(v180()).length + 1 }, onChange: changes });
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.port.emit({ t: 'player', paused: true });
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    bridge.append(video, init(v180()));
    await vi.waitFor(() => expect(recording.progress).toMatchObject({ paused: true, qualityChanges: 1 }));
    bridge.append(video, seg(v180(), 1));
    await vi.waitFor(() => expect(bridge.port.sent).toContainEqual({ t: 'stop' }));
    bridge.port.emit({ t: 'stopped' });
    expect(await done).toMatchObject({ reason: 'limit', segments: 4 });
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('counts recorded seconds from the chosen start only, and reports the playback rate (2c)', async () => {
    const bridge = new FakeBridge();
    const { recording } = session(bridge, { options: { startSec: 4 } });
    const done = recording.record(new AbortController().signal);
    const video = bridge.track(VIDEO_MIME);
    bridge.port.emit({ t: 'player', paused: false, rate: 4 });
    bridge.append(video, init(v360()));
    // Fragments at 0 and 2 s came before the chosen start (the player's first fetch): not counted.
    bridge.append(video, seg(v360(), 0));
    bridge.append(video, seg(v360(), 1));
    await vi.waitFor(() => expect(recording.progress).toMatchObject({ recordedSec: 0, rate: 4 }));
    bridge.append(video, seg(v360(), 2));
    bridge.append(video, seg(v360(), 3));
    await vi.waitFor(() => expect(recording.progress.recordedSec).toBeCloseTo(4, 1));
    bridge.port.emit({ t: 'player', paused: false, rate: 1 });
    await vi.waitFor(() => expect(recording.progress).not.toHaveProperty('rate'));
    bridge.port.emit({ t: 'end', cause: 'endOfStream' });
    expect(await done).toMatchObject({ reason: 'ended' });
  });

  it('ends with an error when no page connects', async () => {
    const bridge = new FakeBridge();
    const { recording } = session(bridge, { connect: () => Promise.resolve(undefined) });
    const result = await recording.record(new AbortController().signal);
    expect(result).toMatchObject({ reason: 'error', segments: 0 });
    expect(String(result.error)).toMatch(/did not start sending/);
  });

  it('a recording found in storage is finalised as interrupted, without a page', async () => {
    const storage = new IndexedDbSegmentStorage(new IDBFactory());
    const first = new FakeBridge();
    const one = session(first, { storage });
    void one.recording.record(new AbortController().signal);
    const video = first.track(VIDEO_MIME);
    first.append(video, init(v360()));
    first.append(video, seg(v360(), 0));
    first.append(video, seg(v360(), 1));
    await vi.waitFor(() => expect(first.port.acks()).toEqual([0, 1, 2]));
    // The engine stopped here (a crash): a part of the next append was written without its marker.
    await storage.put({ taskId: 't', trackId: 'main', index: 3, part: 0 }, new Blob([seg(v360(), 2)]));

    const connect = vi.fn(() => Promise.resolve(undefined));
    const again = new RecordingSession({ taskId: 't', storage, connect });
    const result = await again.record(new AbortController().signal);
    expect(connect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ reason: 'interrupted', segments: 3 });
    expect(result.recordedSec).toBeGreaterThan(0);
    expect((await storage.inspectTask('t')).incomplete).toEqual([]);
    expect((await storage.getPlan('t'))?.recording?.endReason).toBe('interrupted');
  });
});

describe('RecordingWriter', () => {
  it('records one SourceBuffer of each kind per MediaSource; a new MediaSource continues the track', async () => {
    const storage = new IndexedDbSegmentStorage(new IDBFactory());
    const writer = new RecordingWriter({ taskId: 't', storage, onTrack: () => Promise.resolve() });
    await writer.track({ t: 'track', sb: 0, source: 0, mime: VIDEO_MIME });
    await writer.track({ t: 'track', sb: 1, source: 0, mime: VIDEO_MIME });
    await writer.track({ t: 'track', sb: 2, source: 1, mime: VIDEO_MIME });
    const meta = (sb: number) => ({ sb, offset: 0, sequence: false });
    expect(writer.begin(meta(1), init(v360()))).toBe(false);
    await writer.end();
    for (const sb of [0, 2]) {
      expect(writer.begin(meta(sb), init(v360()))).toBe(true);
      await writer.write(new Blob([init(v360())]));
      await writer.end();
    }
    expect(writer.tracks.map((track) => track.trackId)).toEqual(['main']);
    expect((await storage.inspectTask('t')).complete.map((marker) => marker.recording)).toEqual([
      { source: 0, init: true },
      { source: 1, init: true },
    ]);
  });

  it('an abandoned append leaves no gap: its index is used again', async () => {
    const storage = new IndexedDbSegmentStorage(new IDBFactory());
    const writer = new RecordingWriter({ taskId: 't', storage, onTrack: () => Promise.resolve() });
    await writer.track({ t: 'track', sb: 0, source: 0, mime: VIDEO_MIME });
    writer.begin({ sb: 0, offset: 0, sequence: false }, seg(v360(), 0));
    await writer.write(new Blob([seg(v360(), 0)]));
    await writer.abandon();
    writer.begin({ sb: 0, offset: 0, sequence: true }, seg(v360(), 1));
    await writer.write(new Blob([seg(v360(), 1)]));
    await writer.end();
    const { complete, incomplete } = await storage.inspectTask('t');
    expect(incomplete).toEqual([]);
    expect(complete.map((marker) => [marker.index, marker.recording])).toEqual([[0, { source: 0 }]]);
  });
});

describe('RecordingPorts', () => {
  function runtimePort(name: string, sender: RuntimePort['sender']) {
    const listeners: ((message: unknown) => void)[] = [];
    const port = {
      name,
      sender,
      disconnected: false,
      posted: [] as unknown[],
      postMessage(message: unknown) {
        this.posted.push(message);
      },
      disconnect() {
        this.disconnected = true;
      },
      onMessage: { addListener: (listener: (message: unknown) => void) => listeners.push(listener) },
      onDisconnect: { addListener: () => undefined },
      send: (message: unknown) => listeners.forEach((listener) => listener(message)),
    };
    return port;
  }

  it('hands a port to its task, buffering what came before the session asked', async () => {
    const ports = new RecordingPorts('ext');
    const early = runtimePort('sg-record:a', { tab: { id: 1 }, frameId: 5, documentId: '0123456789ABCDEF0123456789ABCDEF', id: 'ext', origin: ORIGIN });
    expect(ports.accept(early)).toBe(true);
    early.send({ t: 'stopped' });
    const port = await ports.connect('a', new AbortController().signal);
    expect(port?.origin).toBe(ORIGIN);
    // 1.3.1: the frame the page sends from now (its ID changed with the reload); the recording's picture is asked of it.
    expect(port?.frameId).toBe(5);
    expect(port?.documentId).toBe('0123456789ABCDEF0123456789ABCDEF');
    const seen: unknown[] = [];
    port?.onMessage((raw) => seen.push(raw));
    expect(seen).toEqual([{ t: 'stopped' }]);

    const waiting = ports.connect('b', new AbortController().signal);
    ports.accept(runtimePort('sg-record:b', { tab: { id: 1 }, id: 'ext' }));
    const top = await waiting;
    expect(top).toBeDefined();
    expect(top?.frameId).toBeUndefined();
  });

  it('closes ports of other senders and of tasks no longer waiting', async () => {
    const ports = new RecordingPorts('ext');
    expect(ports.accept(runtimePort('other', { tab: { id: 1 }, id: 'ext' }))).toBe(false);
    const stranger = runtimePort('sg-record:a', { tab: { id: 1 }, id: 'someone' });
    ports.accept(stranger);
    expect(stranger.disconnected).toBe(true);
    const noTab = runtimePort('sg-record:a', { id: 'ext' });
    ports.accept(noTab);
    expect(noTab.disconnected).toBe(true);
    const cut = new AbortController();
    const waiting = ports.connect('c', cut.signal);
    cut.abort();
    expect(await waiting).toBeUndefined();
    const late = runtimePort('sg-record:c', { tab: { id: 1 }, id: 'ext' });
    ports.accept(late);
    expect(late.disconnected).toBe(true);
    expect(await ports.connect('d', new AbortController().signal, undefined, 10)).toBeUndefined();
    // A new run of the task (Retry) takes its page's port again.
    const retried = ports.connect('c', new AbortController().signal);
    ports.accept(runtimePort('sg-record:c', { tab: { id: 1 }, id: 'ext' }));
    expect(await retried).toBeDefined();
  });

  it('lets go of the page of a run that ended before it asked for its port (1.4.0)', async () => {
    const ports = new RecordingPorts('ext');
    // Stop came before the session asked: the page that connected meanwhile is let go at once.
    const end = ports.run('a');
    const early = runtimePort('sg-record:a', { tab: { id: 1 }, id: 'ext' });
    ports.accept(early);
    expect(early.disconnected).toBe(false);
    end();
    expect(early.disconnected).toBe(true);
    // The page reloads after that: let go at once too, not kept for a session.
    const late = runtimePort('sg-record:a', { tab: { id: 1 }, id: 'ext' });
    ports.accept(late);
    expect(late.disconnected).toBe(true);
    // Retry: a new run takes the page's port again, also one that comes before the session asks;
    // the end of an older run changes nothing then.
    const endRetry = ports.run('a');
    const reloaded = runtimePort('sg-record:a', { tab: { id: 1 }, id: 'ext' });
    ports.accept(reloaded);
    end();
    expect(reloaded.disconnected).toBe(false);
    expect(await ports.connect('a', new AbortController().signal)).toBeDefined();
    endRetry();
  });

  it("takes only the task's own tab", async () => {
    const ports = new RecordingPorts('ext');
    const waiting = ports.connect('a', new AbortController().signal, 7);
    const other = runtimePort('sg-record:a', { tab: { id: 8 }, id: 'ext' });
    ports.accept(other);
    expect(other.disconnected).toBe(true);
    ports.accept(runtimePort('sg-record:a', { tab: { id: 7 }, id: 'ext' }));
    expect(await waiting).toBeDefined();

    const early = runtimePort('sg-record:b', { tab: { id: 8 }, id: 'ext' });
    ports.accept(early);
    expect(await ports.connect('b', new AbortController().signal, 7, 10)).toBeUndefined();
    expect(early.disconnected).toBe(true);
  });
});

describe('DownloadManager: recordings from the player', () => {
  const spec = (overrides: Partial<EngineTaskSpec> = {}): EngineTaskSpec => ({
    taskId: 't',
    protocol: 'player',
    manifestUrl: `${ORIGIN}/watch`,
    context: {},
    variant: { id: 'recording' },
    audioTrackIds: [],
    concurrency: 4,
    run: 1,
    ...overrides,
  });

  function manager(bridge: FakeBridge | undefined) {
    const storage = new IndexedDbSegmentStorage(new IDBFactory());
    const reports: EngineReport[] = [];
    const downloads = new DownloadManager({
      storage,
      protocols: () => new ProtocolRegistry(),
      fetchFor: () => () => Promise.reject(new Error('no network')),
      freshSource: () => Promise.resolve(null),
      releaseContexts: () => Promise.resolve(),
      report: (report) => reports.push(report),
      recordingPort: () => Promise.resolve(bridge?.port),
      ...(bridge ? { fetchBlob: bridge.fetchBlob } : {}),
      recordingStopTimeoutMs: 50,
      reportIntervalMs: 0,
    });
    const outcome = () => reports.find((report) => report.outcome);
    return { storage, reports, downloads, outcome };
  }

  it('records until Stop, then reports it downloaded with its recording state', async () => {
    const bridge = new FakeBridge();
    const { storage, reports, downloads, outcome } = manager(bridge);
    bridge.port.frameId = 6;
    downloads.sync([spec({ recording: { startSec: 2 } })]);
    const video = bridge.track(VIDEO_MIME);
    bridge.append(video, init(v360()));
    bridge.append(video, seg(v360(), 0));
    bridge.append(video, seg(v360(), 1));
    await vi.waitFor(() => expect(bridge.port.acks()).toEqual([0, 1, 2]));
    // 1.3.1: the reports name the frame the page sends from (the recording's picture is asked of it).
    expect(reports.at(-1)?.progress.recording).toMatchObject({ state: 'recording', frameId: 6 });
    expect(downloads.stopRecording(['t', 'other'])).toEqual(['t']);
    await downloads.idle();
    expect(outcome()?.outcome).toEqual({ status: 'downloaded' });
    expect(outcome()?.progress).toMatchObject({ segmentsDone: 3, percent: 0, recording: { state: 'finished', reason: 'stopped' } });
    // The chosen start is kept with the plan: the fragment at 0 is left out of the layout.
    const plan = await storage.getPlan('t');
    expect(plan?.recording?.startSec).toBe(2);
    expect(plan?.layout?.[0]?.runs).toEqual([[0, 2]]);
  });

  it('Stop before the page connects ends it with nothing recorded: failed, nothing kept', async () => {
    const { storage, downloads, outcome } = manager(undefined);
    downloads.sync([spec()]);
    downloads.stopRecording(['t']);
    await downloads.idle();
    const result = outcome()?.outcome;
    expect(result).toMatchObject({ status: 'failed' });
    expect(result && 'message' in result ? englishOf(result.message) : undefined).toBe('Nothing was recorded.');
    expect(await storage.getPlan('t')).toBeUndefined();
  });

  it('ends the run of a recording for its page also when it never asked for its port (1.4.0)', async () => {
    const ended: string[] = [];
    const storage = new IndexedDbSegmentStorage(new IDBFactory());
    const downloads = new DownloadManager({
      storage,
      protocols: () => new ProtocolRegistry(),
      fetchFor: () => () => Promise.reject(new Error('no network')),
      freshSource: () => Promise.resolve(null),
      releaseContexts: () => Promise.resolve(),
      report: () => undefined,
      recordingPort: () => Promise.resolve(undefined),
      recordingRun: (taskId) => () => ended.push(taskId),
      reportIntervalMs: 0,
    });
    downloads.sync([spec()]);
    downloads.stopRecording(['t']);
    await downloads.idle();
    expect(ended).toEqual(['t']);
  });

  it('a refused recording fails and keeps nothing; a cancelled one deletes what it stored', async () => {
    const refused = new FakeBridge();
    const one = manager(refused);
    one.downloads.sync([spec()]);
    refused.port.emit({ t: 'end', cause: 'drm' });
    await one.downloads.idle();
    const failed = one.outcome()?.outcome;
    expect(failed?.status).toBe('failed');
    expect(failed?.status === 'failed' ? englishOf(failed.message) : '').toMatch(/DRM/);

    const cancelled = new FakeBridge();
    const two = manager(cancelled);
    two.downloads.sync([spec()]);
    const video = cancelled.track(VIDEO_MIME);
    cancelled.append(video, init(v360()));
    await vi.waitFor(() => expect(cancelled.port.acks()).toEqual([0]));
    await two.downloads.cancel(['t']);
    expect(two.outcome()?.outcome).toEqual({ status: 'cancelled' });
    expect(await two.storage.getPlan('t')).toBeUndefined();
  });
});

describe('recording values across boundaries', () => {
  it('engine specs, reports and media specs keep a recording', () => {
    expect(parseEngineTaskSpec({ ...specBase(), recording: { startSec: 5, endSec: 3, maxBytes: 10.5 } })?.recording).toEqual({ startSec: 5, maxBytes: 10 });
    expect(parseEngineTaskSpec({ ...specBase(), protocol: 'hls', recording: { startSec: 5 } })?.recording).toBeUndefined();
    const report = parseEngineReport({
      taskId: 't',
      progress: { segmentsTotal: 1, segmentsDone: 1, bytes: 9, bytesPerSecond: 0, percent: 0, retries: 0, startedAt: 1, recording: { recordedSec: 12.5, state: 'finished', reason: 'gone', paused: true, qualityChanges: 2, frameId: 4 } },
    });
    expect(report?.progress.recording).toEqual({ recordedSec: 12.5, state: 'finished', reason: 'gone', paused: true, qualityChanges: 2, frameId: 4 });
    const badFrame = parseEngineReport({ taskId: 't', progress: { ...report?.progress, recording: { recordedSec: 1, state: 'recording', frameId: -1, documentId: 'not hex!' } } });
    expect(badFrame?.progress.recording).toEqual({ recordedSec: 1, state: 'recording' });
    const document = parseEngineReport({ taskId: 't', progress: { ...report?.progress, recording: { recordedSec: 1, state: 'recording', frameId: 0, documentId: 'ABCDEF0123456789' } } });
    expect(document?.progress.recording).toEqual({ recordedSec: 1, state: 'recording', frameId: 0, documentId: 'ABCDEF0123456789' });
    expect(parseMediaTaskSpec({ taskId: 't', job: 'process', format: 'auto', title: '', recording: true })?.recording).toBe(true);
  });

  it('a stored recording task needs its player', () => {
    const task = makeTask('r', { source: { protocol: 'player', manifestUrl: `${ORIGIN}/watch`, title: 'Watch', tabId: 3, streamId: 'player:0:1' } });
    expect(parseTask(task)).toBeNull();
    const recording = { frameId: 0, videoIndex: 1, startSec: 10, endSec: 5, rate: 4 };
    expect(parseTask({ ...task, recording })?.recording).toEqual({ frameId: 0, videoIndex: 1, startSec: 10, rate: 4 });
    expect(parseTask({ ...task, recording: { frameId: 0, videoIndex: 0, live: true, rate: 2 } })?.recording).toEqual({ frameId: 0, videoIndex: 0, live: true });
    // 1.3.1: when its picture was stored.
    expect(parseTask({ ...task, recording: { frameId: 0, videoIndex: 0, previewAt: 1234 } })?.recording).toEqual({ frameId: 0, videoIndex: 0, previewAt: 1234 });
    expect(parseTask({ ...task, recording: { frameId: 0, videoIndex: 0, previewAt: 'soon' } })?.recording).toEqual({ frameId: 0, videoIndex: 0 });
  });

  it("a merge failure of a recording says it is kept, never 'download again'", () => {
    expect(
      englishOf(recordingFailureMessage(note('twoSentences', note('errVideoTrackNotMedia', 'bad'), note('errNotMediaAction')))),
    ).toBe('FFmpeg cannot read the video track as media (bad). The recording is kept: press Retry to merge it again.');
    expect(englishOf(recordingFailureMessage(note('twoSentences', 'FFmpeg ran out of memory.', note('errMemoryAction'))))).toBe(
      'FFmpeg ran out of memory. Press Retry to try again after closing other tabs. The recording is kept.',
    );
    expect(englishOf(recordingFailureMessage(OLD_LAYOUT_MESSAGE))).toBe(`${englishOf(OLD_LAYOUT_MESSAGE)} The recording is kept.`);
    expect(englishOf(recordingFailureMessage(note('twoSentences', 'A problem.', note('errMergeRetryFails'))))).toBe(
      'A problem. Retry would fail the same way. The recording is kept.',
    );
    expect(englishOf(recordingFailureMessage('Something odd.'))).toBe('Something odd. The recording is kept: press Retry to merge it again.');
  });
});

function specBase(): Record<string, unknown> {
  return { taskId: 't', protocol: 'player', manifestUrl: `${ORIGIN}/watch`, context: {}, variant: { id: 'recording' }, audioTrackIds: [], concurrency: 4 };
}
