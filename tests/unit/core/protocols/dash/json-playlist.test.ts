import { describe, expect, it } from 'vitest';
import { inspectManifest } from '@/core/detection/manifest-inspector';
import { ManifestFetcher, type FetchFunction } from '@/core/network/manifest-fetcher';
import { DashAdapter } from '@/core/protocols/dash/dash-adapter';
import { isJsonPlaylist, parseJsonPlaylist } from '@/core/protocols/dash/json-playlist';
import { StreamGrabError } from '@/shared/utils/errors';
import mixed from '@tests/fixtures/manifests/json-playlist/mixed.json?raw';
import range from '@tests/fixtures/manifests/json-playlist/range.json?raw';
import remux from '@tests/fixtures/manifests/json-playlist/remux.json?raw';

const UUID = '3b8be620-62db-432c-87d1-6f705f6129ad';
/** Shaped like the real thing: signature, video, session and a `prot/<token>` pair in the path. */
const URL_ = `https://edge-1.cdn.example/exp=1~acl=x~hmac=y/${UUID}/psid=ab12/v2/playlist/av/primary/prot/cHJvdA/playlist.json?pathsig=SIG&r=dXM%3D`;
/** Where the fixtures' `../../../../../` leads from that URL. */
const BASE = `https://edge-1.cdn.example/exp=1~acl=x~hmac=y/${UUID}/psid=ab12/v2/`;

function edit(text: string, change: (json: Record<string, unknown>) => void): string {
  const json = JSON.parse(text) as Record<string, unknown>;
  change(json);
  return JSON.stringify(json);
}

function invalid(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof StreamGrabError) return error.code;
    throw error;
  }
  throw new Error('expected an error');
}

describe('isJsonPlaylist', () => {
  it('knows the body by its first key', () => {
    expect(isJsonPlaylist(range)).toBe(true);
    expect(isJsonPlaylist('﻿ {\n  "clip_id" : "x"}')).toBe(true);
    expect(isJsonPlaylist('{"video":[],"clip_id":"x"}')).toBe(false);
    expect(isJsonPlaylist('<MPD/>')).toBe(false);
  });
});

describe('parseJsonPlaylist', () => {
  it('keeps one quality per height, H.264 before AV1, with every audio stream, AAC first', () => {
    const parsed = parseJsonPlaylist(range, URL_);
    expect(parsed.isLive).toBe(false);
    expect(parsed.scan).toEqual({ live: false, drmSystems: [], encryption: 'none' });
    expect(parsed.variants.map((variant) => [variant.height, variant.videoCodec])).toEqual([
      [720, 'avc1.640020'],
      [360, 'avc1.64001E'],
    ]);
    expect(parsed.variants[0]).toMatchObject({
      id: 'video-0',
      protocol: 'dash',
      width: 1280,
      bandwidth: 2868000,
      codecs: ['avc1.640020'],
      audioOnly: false,
      audioTrackIds: ['audio-0', 'audio-1'],
      dash: { representationId: '509603de-67f6-43ce-9160-e7f59512f312' },
    });
    expect(parsed.audioTracks.map((track) => [track.name, track.codec, track.isDefault])).toEqual([
      ['AAC 196 kbps', 'mp4a.40.2', true],
      ['Opus 102 kbps', 'opus', false],
    ]);
    expect(parsed.durationSec).toBeGreaterThan(0);
  });

  it('takes H.264 over HEVC HDR at the same height, and the AAC with the higher bitrate first', () => {
    const parsed = parseJsonPlaylist(mixed, URL_);
    expect(parsed.variants.map((variant) => [variant.height, variant.videoCodec])).toEqual([
      [2160, 'avc1.640034'],
      [360, 'avc1.64001E'],
    ]);
    expect(parsed.audioTracks.map((track) => track.name)).toEqual(['AAC 255 kbps', 'AAC 196 kbps', 'Opus 102 kbps']);
    // An audio stream may share its id with a video stream: each has its own map.
    expect(parsed.audioRepresentations.has('0bff2324-886d-47a6-b6fa-5ffd53c56f01')).toBe(true);
  });

  it('keeps HDR when nothing else has its height, and lists no audio when there is none', () => {
    const hdrOnly = edit(mixed, (json) => {
      json['video'] = (json['video'] as { codecs: string; height: number }[]).filter((stream) => !(stream.height === 2160 && stream.codecs.startsWith('avc1')));
    });
    expect(parseJsonPlaylist(hdrOnly, URL_).variants[0]).toMatchObject({ height: 2160, videoCodec: 'hvc1.2.4.H153.90' });

    const silent = parseJsonPlaylist(remux, URL_);
    expect(silent.audioTracks).toEqual([]);
    expect(silent.variants.map((variant) => [variant.height, variant.audioTrackIds])).toEqual([
      [1080, []],
      [240, []],
    ]);
  });

  it('skips a stream it cannot use and refuses a body without video', () => {
    const broken = edit(range, (json) => {
      const videos = json['video'] as Record<string, unknown>[];
      (videos[2] as Record<string, unknown>)['init_segment'] = 'not base64!';
      ((videos[1] as { segments: Record<string, unknown>[] }).segments[0] as Record<string, unknown>)['url'] = 'javascript:alert(1)';
    });
    // The 720p stream has no usable init, the H.264 360p a bad segment URL: the AV1 360p is left.
    expect(parseJsonPlaylist(broken, URL_).variants.map((variant) => variant.videoCodec)).toEqual(['av01.0.01M.08.0.111.01.01.01.0']);

    expect(invalid(() => parseJsonPlaylist('{"clip_id":', URL_))).toBe('MANIFEST_INVALID');
    expect(invalid(() => parseJsonPlaylist('{"clip_id":"x","base_url":"","video":[]}', URL_))).toBe('MANIFEST_INVALID');
    expect(invalid(() => parseJsonPlaylist('{"clip_id":"x","video":[]}', URL_))).toBe('MANIFEST_INVALID');
  });
});

describe('DashAdapter with a JSON playlist', () => {
  function site(body: string) {
    const requests: string[] = [];
    const fetch: FetchFunction = (url) => {
      requests.push(url);
      return Promise.resolve(url === URL_ ? new Response(body, { headers: { 'content-type': 'application/json' } }) : new Response('', { status: 404 }));
    };
    return { requests, fetcher: new ManifestFetcher({ fetch }) };
  }

  it('sniffs it as DASH and returns each track: an inline init segment, then its fragments, without byte ranges', async () => {
    const { fetcher, requests } = site(remux);
    expect((await fetcher.fetchManifest(URL_, {})).kind).toBe('ok');
    const adapter = new DashAdapter({ fetcher });
    const manifest = await adapter.parseManifest(URL_);
    expect(manifest.protocol).toBe('dash');
    const [best] = await adapter.getAvailableVariants(manifest);
    if (!best) throw new Error('no variant');
    const segments = await adapter.getSegments(manifest, best);
    expect(segments.map((segment) => [segment.kind, segment.url, segment.duration > 0])).toEqual([
      ['init', 'data:video/mp4;base64,AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAA', false],
      ...[1, 2, 3].map((sid) => ['media', `${BASE}remux/avf/f6fbee14-0234-4744-8bb1-98b51d5e5902/segment.m4s?pathsig=SIG&r=dXMtZWFzdDE%3D&sid=${sid}&st=video`, true]),
    ]);
    expect(segments.every((segment) => segment.byteRange === undefined && segment.container === 'fmp4')).toBe(true);
    expect(segments.filter((segment) => segment.kind === 'media').every((segment) => segment.initSegmentId === 'main:0')).toBe(true);
    expect(requests).toEqual([URL_, URL_]); // the fetcher's own check, then the adapter's parse (cached afterwards)
  });

  it('adds the default audio track, its segment URLs built from both base URLs', async () => {
    const adapter = new DashAdapter({ fetcher: site(range).fetcher });
    const manifest = await adapter.parseManifest(URL_);
    const [best] = await adapter.getAvailableVariants(manifest);
    if (!best) throw new Error('no variant');
    const segments = await adapter.getSegments(manifest, best);
    expect([...new Set(segments.map((segment) => `${segment.trackType}:${segment.trackId}`))]).toEqual(['main:main', 'audio:audio-0']);
    const audio = segments.filter((segment) => segment.trackType === 'audio');
    expect(audio[0]?.url).toBe('data:audio/mp4;base64,' + (JSON.parse(range) as { audio: { init_segment: string }[] }).audio[0]?.init_segment);
    expect(audio[1]?.url).toBe(
      `${BASE}range/prot/cmFuZ2U9MjUzNC0xNDgwOTQ/avf/2369c802-e394-4cf2-b6a1-6952f9bc3b65.mp4?pathsig=SIG&r=dXM%3D&range=2534-148094`,
    );
  });

  it('is what detection inspects', () => {
    const result = inspectManifest(mixed, URL_);
    expect(result.ok && result.info.protocol).toBe('dash');
    expect(result.ok && result.info.media?.variants.map((variant) => variant.height)).toEqual([2160, 360]);
  });
});
