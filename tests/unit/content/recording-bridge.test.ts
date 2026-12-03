import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { HELLO_KEY } from '@/content/recording/page-channel';
import { ACK_TIMEOUT_MS, startRecordingBridge, type BridgePort } from '@/content/recording/recording-bridge';
import { fromBase64, PART_BYTES } from '@/core/recording/recording-protocol';

/** The engine's end of the runtime port. */
class FakePort implements BridgePort {
  readonly sent: Record<string, unknown>[] = [];
  readonly #listeners: ((message: unknown) => void)[] = [];
  readonly #closers: (() => void)[] = [];
  disconnected = false;
  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }
  onMessage = { addListener: (listener: (message: unknown) => void) => void this.#listeners.push(listener) };
  onDisconnect = { addListener: (listener: () => void) => void this.#closers.push(listener) };
  disconnect(): void {
    this.disconnected = true;
  }
  fromEngine(message: unknown): void {
    for (const listener of this.#listeners) listener(message);
  }
  close(): void {
    for (const closer of this.#closers) closer();
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function setup() {
  let listener: ((event: unknown) => void) | undefined;
  const win = { addEventListener: (_type: string, next: (event: unknown) => void) => (listener = next) } as unknown as Window;
  const ports: { name: string; port: FakePort }[] = [];
  const urls: string[] = [];
  const revoked: string[] = [];
  const released = vi.fn();
  let clock = 1000;
  let check: (() => void) | undefined;
  const stopped = vi.fn();
  startRecordingBridge({
    now: () => clock,
    watch: (next) => {
      check = next;
      return stopped;
    },
    win,
    connect: (name) => {
      const port = new FakePort();
      ports.push({ name, port });
      return port;
    },
    createUrl: () => {
      urls.push(`blob:https://site.example/${urls.length}`);
      return urls.at(-1) ?? '';
    },
    revokeUrl: (url) => void revoked.push(url),
    holdLock: () => released,
  });
  /** The hook's side: says hello, then posts on its port. */
  const hello = (taskId: unknown, source: unknown = win) => {
    const channel = new MessageChannel();
    const stopped = vi.fn();
    listener?.({ source, data: { [HELLO_KEY]: taskId }, ports: [channel.port2], stopImmediatePropagation: stopped });
    const fromBridge: unknown[] = [];
    channel.port1.on('message', (message: unknown) => fromBridge.push(message));
    return { hook: channel.port1, fromBridge, stopped };
  };
  /** The watchdog's turn, `ms` later. */
  const later = (ms: number) => {
    clock += ms;
    check?.();
  };
  return { ports, urls, revoked, released, hello, win, later, stopped };
}

const append = (sb: number, bytes: number[], offset = 0) => {
  const data = new Uint8Array(bytes).buffer;
  return { t: 'append', sb, offset, sequence: false, data };
};

describe('the recording bridge (1.3.0)', () => {
  it('takes an engine that acknowledged nothing for 2 minutes as gone: closes, tells the hook, frees the lock', async () => {
    const { ports, hello, later, released, stopped, revoked } = setup();
    const { hook, fromBridge } = hello('task-1');
    hook.postMessage(append(0, [1]));
    await tick();
    const port = ports[0]?.port as FakePort;
    later(ACK_TIMEOUT_MS);
    expect(port.disconnected).toBe(false);
    later(1000);
    await tick();
    expect(port.disconnected).toBe(true);
    expect(fromBridge).toEqual([{ t: 'close' }]);
    expect(released).toHaveBeenCalled();
    expect(stopped).toHaveBeenCalled();
    expect(revoked).toEqual(['blob:https://site.example/0']);
    hook.close();
  });


  it('takes the first hello only, opens the task port and holds a Web Lock', () => {
    const { ports, hello, released } = setup();
    expect(hello('../x').stopped).not.toHaveBeenCalled();
    expect(hello('task-1', {}).stopped).not.toHaveBeenCalled();
    const first = hello('task-1');
    expect(first.stopped).toHaveBeenCalled();
    hello('task-2');
    expect(ports.map((entry) => entry.name)).toEqual(['sg-record:task-1']);
    expect(released).not.toHaveBeenCalled();
    first.hook.close();
  });

  it('sends appends as numbered blob: URLs in order, revokes each on its ack, relays end and player state', async () => {
    const { ports, hello, revoked } = setup();
    const { hook } = hello('task-1');
    hook.postMessage({ t: 'track', sb: 0, source: 0, mime: 'video/mp4' });
    hook.postMessage(append(0, [1, 2, 3], 1.5));
    hook.postMessage(append(0, [4]));
    hook.postMessage({ t: 'player', paused: true, rate: 2 });
    hook.postMessage({ t: 'end', cause: 'endTime' });
    hook.postMessage({ t: 'bogus' });
    await tick();
    const port = ports[0]?.port as FakePort;
    expect(port.sent).toEqual([
      { t: 'track', sb: 0, source: 0, mime: 'video/mp4' },
      { t: 'blob', seq: 0, sb: 0, offset: 1.5, sequence: false, url: 'blob:https://site.example/0', bytes: 3 },
      { t: 'blob', seq: 1, sb: 0, offset: 0, sequence: false, url: 'blob:https://site.example/1', bytes: 1 },
      { t: 'player', paused: true, rate: 2 },
      { t: 'end', cause: 'endTime' },
    ]);
    port.fromEngine({ t: 'ack', seq: 0 });
    expect(revoked).toEqual(['blob:https://site.example/0']);
    hook.close();
  });

  it('after a resend sends that append and every later unacknowledged one as base64 parts, and the next ones too', async () => {
    const { ports, hello, revoked } = setup();
    const { hook } = hello('task-1');
    hook.postMessage(append(0, [1]));
    hook.postMessage(append(0, [2, 2]));
    hook.postMessage(append(1, [3, 3, 3]));
    await tick();
    const port = ports[0]?.port as FakePort;
    port.fromEngine({ t: 'ack', seq: 0 });
    port.fromEngine({ t: 'resend', seq: 1 });
    await tick();
    hook.postMessage(append(0, [4]));
    await tick();
    const parts = port.sent.filter((message) => message['t'] === 'part');
    expect(parts.map((message) => [message['seq'], message['part'], message['last'], [...(fromBase64(String(message['b64'])) ?? [])]])).toEqual([
      [1, 0, true, [2, 2]],
      [2, 0, true, [3, 3, 3]],
      [3, 0, true, [4]],
    ]);
    // Their URLs are no longer needed.
    expect(revoked).toEqual(['blob:https://site.example/0', 'blob:https://site.example/1', 'blob:https://site.example/2']);
    hook.close();
  });

  it('splits a large append into parts of PART_BYTES', async () => {
    const { ports, hello } = setup();
    const { hook } = hello('task-1');
    const port = () => ports[0]?.port as FakePort;
    hook.postMessage({ t: 'append', sb: 0, offset: 0, sequence: false, data: new Uint8Array(PART_BYTES + 5).buffer });
    await tick();
    port().fromEngine({ t: 'resend', seq: 0 });
    await tick();
    const parts = port().sent.filter((message) => message['t'] === 'part');
    expect(parts.map((message) => [message['part'], message['last'], fromBase64(String(message['b64']))?.length])).toEqual([
      [0, false, PART_BYTES],
      [1, true, 5],
    ]);
    hook.close();
  });

  it('passes Stop to the hook and its answer back; the engine closing tells the hook, frees the URLs and the lock', async () => {
    const { ports, hello, revoked, released } = setup();
    const { hook, fromBridge } = hello('task-1');
    hook.postMessage(append(0, [1]));
    await tick();
    const port = ports[0]?.port as FakePort;
    port.fromEngine({ t: 'stop' });
    await tick();
    expect(fromBridge).toEqual([{ t: 'stop' }]);
    hook.postMessage({ t: 'stopped' });
    await tick();
    expect(port.sent.at(-1)).toEqual({ t: 'stopped' });
    port.close();
    await tick();
    expect(fromBridge).toEqual([{ t: 'stop' }, { t: 'close' }]);
    expect(revoked).toEqual(['blob:https://site.example/0']);
    expect(released).toHaveBeenCalled();
    // Nothing more goes to a closed port.
    hook.postMessage(append(0, [2]));
    await tick();
    expect(port.sent.filter((message) => message['t'] === 'blob')).toHaveLength(1);
    hook.close();
  });
});
