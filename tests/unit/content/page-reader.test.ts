// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { readBeside, READER_LIMITS } from '@/content/page-files/reader';
import { PAGE_FILES_LIMITS } from '@/shared/types/page-files';

/** The reader in the page's world (1.6.1). The shapes are those measured on real pages, their names changed. */

let video: HTMLVideoElement;
const clock = () => 0;
const read = () => readBeside(video, clock);
/** Hangs data on the element `up` levels above the `<video>`, as a component library does. */
function hang(data: unknown, up = 1, name = '__props$x1'): void {
  let element: Element = video;
  for (let level = 0; level < up; level++) element = element.parentElement!;
  Object.defineProperty(element, name, { value: data, enumerable: true, configurable: true });
}
const link = (name: string) => `https://v1.example.com/${name}/?sig=1`;

beforeEach(() => {
  document.body.innerHTML = '<main><section><div><p><video></video></p></div></section></main>';
  video = document.querySelector('video')!;
});

describe('readBeside: the shapes of data', () => {
  it('reads a list of files with alternatives, sizes and bitrates, and a separate list of sounds', () => {
    hang(
      {
        children: [
          {
            props: {
              source: {
                playUrl: link('a'),
                cover: 'https://img.example.com/cover.jpeg?x=1',
                qualities: [
                  { Bitrate: 2_000_000, CodecType: 'h264', PlayAddr: { DataSize: 9_000_000, Width: 1024, Height: 576, UrlList: [link('a'), link('a2')] }, extra: { ranges: { start: 0, end: 9 } } },
                  { Bitrate: 700_000, CodecType: 'h265_hvc1', PlayAddr: { DataSize: 3_000_000, Width: 1920, Height: 1080, UrlList: [link('b')] } },
                ],
                sounds: [{ mediaType: 'audio', bitrate: 98_000, size: 400_000, url: { Main: link('s'), Backup: link('s2') } }],
                subtitles: [{ url: link('sub'), size: 1812, format: 'webvtt', type: 'video' }],
              },
            },
          },
          null,
        ],
      },
      2,
    );
    expect(read()).toEqual([
      {
        own: [link('a')],
        files: [
          { urls: [link('a'), link('a2')], width: 1024, height: 576, bitrate: 2_000_000, bytes: 9_000_000, codec: 'h264' },
          { urls: [link('b')], width: 1920, height: 1080, bitrate: 700_000, bytes: 3_000_000, codec: 'h265_hvc1' },
          { urls: [link('s'), link('s2')], bitrate: 98_000, bytes: 400_000, kind: 'audio' },
        ],
      },
    ]);
  });

  it('reads links in objects of their own, and a list that only names qualities', () => {
    hang({ player: { list: [{ width: 1280, height: 720, playAddr: [{ src: link('a') }, { src: link('b') }], playApi: link('api') }] } });
    hang({ sources: [{ src: link('hd'), label: '720p' }, { src: link('sd'), type: 'video/mp4' }, { src: link('page'), label: 'More' }] }, 2);
    expect(read().map(({ files }) => files)).toEqual([
      [{ urls: [link('api'), link('a'), link('b')], width: 1280, height: 720 }],
      [{ urls: [link('hd')], height: 720 }, { urls: [link('sd')], kind: 'video' }],
    ]);
  });

  it('reads a DASH manifest as text, with the single files beside it', () => {
    const manifest = `<?xml version="1.0" encoding="UTF-8"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">${' '.repeat(100)}</MPD>`;
    hang({ children: { props: { manifest, hdSrc: link('hd.mp4'), sdSrc: link('sd.mp4'), poster: 'https://i.example.com/p.jpg' } } });
    expect(read()).toEqual([{ own: [link('hd.mp4'), link('sd.mp4')], files: [], manifest }]);
  });

  it('gives the nearest first, and keeps the videos of a list of videos apart', () => {
    const clip = (name: string) => ({ width: 576, height: 1024, url: link(name), qualities: [{ width: 576, height: 1024, bitrate: 1e6, url: [link(name)] }, { width: 720, height: 1280, bitrate: 2e6, url: [link(`${name}-hd`)] }] });
    hang({ next: [clip('n1'), clip('n2')], queue: [{ id: '1', url: link('q1') }, { id: '2', url: link('q2') }] }, 3);
    hang({ source: clip('now') }, 2);
    const groups = read();
    expect(groups.map(({ files }) => files.map(({ urls }) => urls[0]))).toEqual([[link('now'), link('now-hd')], [link('n1'), link('n1-hd')], [link('n2'), link('n2-hd')]]);
  });

  it('does not take a component that holds a video for one file of it', () => {
    hang({ children: [{ type: 'x', props: { width: 300, height: 200, url: link('a'), source: { list: [{ bitrate: 5000, height: 720, url: [link('a')] }, { bitrate: 9000, height: 1080, url: [link('b')] }] } } }] });
    const files = read().flatMap((group) => group.files);
    expect(files.map(({ urls }) => urls)).toEqual([[link('a')], [link('b')]]);
  });

  it('takes no list of videos for the qualities of one', () => {
    const lists = {
      playlist: [{ src: link('a'), type: 'video/mp4' }, { src: link('b'), type: 'video/mp4' }],
      lengths: [{ url: link('a'), height: 720, duration: 30 }, { url: link('b'), height: 1080, duration: 42 }],
      shapes: [{ url: link('a'), width: 1280, height: 720 }, { url: link('b'), width: 1080, height: 1920 }],
    };
    for (const list of Object.values(lists)) {
      hang({ list });
      expect(read()).toEqual([]);
    }
    hang({ list: [{ url: link('a'), height: 720, duration: 30_000 }, { url: link('b'), height: 1080, duration: 30_040 }] });
    expect(read()).toHaveLength(1);
  });

  it('leaves out what stands beside a file, as its author’s page', () => {
    const item = (name: string, height: number) => ({ author: { url: 'https://www.example.com/author/' }, media: { width: (height * 16) / 9, height, play: { main: link(name) }, playUrl: link(`${name}-2`) } });
    hang({ list: [item('a', 720), item('b', 1080)] });
    expect(read()[0]?.files.map(({ urls }) => urls)).toEqual([[link('a-2')], [link('b-2')]]);
  });

  it('reads the manifest of a video in a list', () => {
    const manifest = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">${' '.repeat(100)}</MPD>`;
    hang({ attachments: [{ media: { playable: link('a.mp4'), width: 1280, height: 720, manifest } }] });
    expect(read()).toEqual([{ own: [link('a.mp4')], files: [], manifest }]);
  });

  it('finds nothing on a page without such data', () => {
    expect(read()).toEqual([]);
    hang({ title: 'x', cover: 'https://i.example.com/a.webp', page: 'https://www.example.com/watch.html', items: [1, 2, { a: null }] });
    expect(read()).toEqual([]);
  });
});

describe('readBeside: pages that are in the way', () => {
  const good = { list: [{ height: 720, bitrate: 5000, url: link('a') }, { height: 360, bitrate: 2000, url: link('b') }] };

  it('runs no getter of the page', () => {
    let ran = 0;
    const getter = { enumerable: true, get: () => ((ran += 1), link('trap')) };
    const item = Object.defineProperty({ height: 720, bitrate: 5000 }, 'url', getter);
    const lazy = Object.defineProperties({}, { url: getter, list: getter, 0: getter });
    Object.defineProperty(video.parentElement!, '__lazy', getter);
    hang({ lazy, list: [item, ...good.list] });
    expect(read().flatMap(({ files }) => files)).toHaveLength(2);
    expect(ran).toBe(0);
  });

  it('survives proxies that throw, revoked ones and hostile lengths', () => {
    const angry = new Proxy({}, { getPrototypeOf: () => { throw new Error('no'); }, ownKeys: () => { throw new Error('no'); } });
    const secretive = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('no'); }, ownKeys: () => ['a'] });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const endless = new Proxy([], { getOwnPropertyDescriptor: (target, key) => (key === 'length' ? { value: 1e9, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(target, key)) });
    hang([angry, secretive, proxy, endless]);
    hang({ angry, list: [angry, proxy, ...good.list] }, 2);
    expect(read().flatMap(({ files }) => files)).toHaveLength(2);
  });

  it('enters neither elements, windows, buffers nor instances of a class, and follows no circle twice', () => {
    class Tree {
      list = good.list;
    }
    const circle: Record<string, unknown> = { document, window, bytes: new Uint8Array(1e6), tree: new Tree(), map: new Map([['a', good]]) };
    circle['self'] = circle;
    circle['list'] = [circle, [circle]];
    hang(circle);
    expect(read()).toEqual([]);
    circle['good'] = good;
    expect(read()).toHaveLength(1);
  });

  it('stops at its limits of levels, depth, objects, items and time', () => {
    const deep = (levels: number): unknown => (levels === 0 ? good : { next: deep(levels - 1) });
    hang(deep(READER_LIMITS.depth + 1));
    expect(read()).toEqual([]);
    hang(deep(READER_LIMITS.depth));
    expect(read()).toHaveLength(1);

    hang({ many: Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => ({}))) });
    hang(good, 2);
    // The first level used up what may be looked at.
    expect(read()).toEqual([]);

    hang({ list: Array.from({ length: 1000 }, (_, n) => ({ height: 100 + n, url: link(`f${n}`) })) });
    expect(read()[0]?.files).toHaveLength(PAGE_FILES_LIMITS.files);

    let time = 0;
    expect(readBeside(video, () => (time += READER_LIMITS.ms + 1))).toEqual([]);

    document.body.innerHTML = `${'<div>'.repeat(READER_LIMITS.levels)}<video></video>`;
    video = document.querySelector('video')!;
    hang(good, READER_LIMITS.levels);
    expect(read()).toEqual([]);
    hang(good, READER_LIMITS.levels - 1);
    expect(read()).toHaveLength(1);
  });

  it('answers with no more than its share of characters', () => {
    const long = (n: number) => `https://v1.example.com/${n}/${'x'.repeat(4000)}`;
    hang(Object.fromEntries(Array.from({ length: 20 }, (_, group) => [`g${group}`, { list: Array.from({ length: 50 }, (_, n) => ({ height: 100 + n, url: long(group * 100 + n) })) }])));
    const groups = read();
    expect(groups.length).toBeGreaterThan(0);
    expect(JSON.stringify(groups).length).toBeLessThan(PAGE_FILES_LIMITS.answerLength + 1000);
    hang({ list: [{ height: 720, url: `https://v1.example.com/${'x'.repeat(5000)}` }] });
    expect(read()).toEqual([]);
  });
});
