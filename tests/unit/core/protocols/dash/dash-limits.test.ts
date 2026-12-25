import { describe, expect, it } from 'vitest';
import { parseMpd } from '@/core/protocols/dash/dash-mpd';

/** A manifest may stand for no more than the parser can write out (1.6.1). */

const NOW = Date.UTC(2026, 11, 25);
const URL = 'https://cdn.example.com/live/a.mpd';
const mpd = (body: string, attributes = 'type="static" mediaPresentationDuration="PT1H"') =>
  `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attributes}>${body}</MPD>`;
const representation = (n: number, inner = '') => `<Representation id="r${n}" bandwidth="${1000 + n}" width="640" height="360" codecs="avc1.4d401f">${inner}</Representation>`;
const representations = (count: number) => Array.from({ length: count }, (_, n) => representation(n)).join('');
const set = (inner: string) => `<AdaptationSet mimeType="video/mp4">${inner}</AdaptationSet>`;
const period = (inner: string) => `<Period>${set(inner)}</Period>`;
const template = (attributes: string, timeline = '') =>
  `<SegmentTemplate media="$RepresentationID$/$Number$.m4s" initialization="i.mp4" ${attributes}>${timeline && `<SegmentTimeline>${timeline}</SegmentTimeline>`}</SegmentTemplate>`;
const timeline = (s: string) => template('timescale="1000"', s);

describe('a manifest that stands for too much is refused before it is written out', () => {
  const tooMany = /more than 3000000 segments/;

  it.each([
    ['a repeat count', mpd(period(timeline('<S t="0" d="1" r="100000000"/>') + representation(1)))],
    ['a segment of almost no length', mpd(period(template('duration="1" timescale="100000"') + representation(1)))],
    ['a repeat to the end with a segment of no length', mpd(period(timeline('<S t="0" d="0" r="-1"/>') + representation(1)))],
    ['a repeat to a next entry far away', mpd(period(timeline('<S t="0" d="1" r="-1"/><S t="900000000" d="1"/>') + representation(1)))],
    ['a long timeline of entries without segments, in many representations', mpd(period(timeline('<S d="0"/>'.repeat(20_000)) + representations(151)))],
    ['numbers too large to count up', mpd(period(template('duration="10" startNumber="9007199254740992"') + representation(1)))],
    ['many representations of a long timeline', mpd(period(timeline('<S t="0" d="1" r="9999"/>') + representations(301)))],
    ['a live window that has no end', mpd(period(template('duration="1" timescale="1"') + representation(1)), 'type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z"')],
    [
      'a segment list at a short duration',
      mpd(period(`<SegmentList duration="1" timescale="100000"><SegmentURL media="a.m4s"/></SegmentList>${representation(1)}`)),
    ],
  ])('%s', (_, text) => {
    expect(() => parseMpd(text, URL, NOW)).toThrow(tooMany);
  });

  it('refuses numbers padded without end, and addresses too long to write out', () => {
    expect(() => parseMpd(mpd(period(`<SegmentTemplate media="$Number%0900000d$.m4s" duration="1"/>${representation(1)}`)), URL, NOW)).toThrow(/without end/);
    const long = mpd(period(`<SegmentTemplate media="${'a'.repeat(5_000)}$Number$" duration="1" timescale="200"/>${representation(1)}`));
    expect(() => parseMpd(long, URL, NOW)).toThrow(/too long/);
  });

  it('reads the templates as the parser does: an escaped sign pads too, a long id is written into every address', () => {
    const escaped = mpd(period(`<SegmentTemplate media="$Number&#37;0900000d$.m4s" duration="1"/>${representation(1)}`));
    expect(() => parseMpd(escaped, URL, NOW)).toThrow(/without end/);
    const id = 'i'.repeat(5_000);
    const long = mpd(period(`<SegmentTemplate media="$RepresentationID$-$Number$" duration="1" timescale="200"/><Representation id="${id}" bandwidth="1" codecs="avc1.4d401f"/>`));
    expect(() => parseMpd(long, URL, NOW)).toThrow(/too long/);
  });

  it('takes no percent-encoded byte for padding, nor the query of the manifest for part of its segments’ addresses', () => {
    const encoded = mpd(period(template('duration="2"').replace('.m4s', '.m4s?sig=%0455d%8f') + representation(1)));
    expect(parseMpd(encoded, URL, NOW).variants).toHaveLength(1);
    const signed = `${URL}?signature=${'s'.repeat(1_500)}`;
    const day = mpd(period(template('duration="2"') + representations(16)), 'type="static" mediaPresentationDuration="PT24H"');
    expect(parseMpd(day, signed, NOW).variants).toHaveLength(16);
  }, 60_000);

  it('counts base URLs that have nothing below them', () => {
    const bases = '<BaseURL/>'.repeat(700);
    const text = mpd(`${bases}<Period>${bases}<AdaptationSet>${bases}</AdaptationSet></Period>${period(representation(1))}`);
    expect(() => parseMpd(text, URL, NOW)).toThrow(/too many representations/);
  });

  it('counts the base URLs, which multiply the representations', () => {
    const bases = Array.from({ length: 30 }, (_, n) => `<BaseURL>b${n}/</BaseURL>`).join('');
    const text = mpd(`${bases}<Period>${bases}${set(bases + template('duration="10"') + representation(1, bases))}</Period>`);
    expect(() => parseMpd(text, URL, NOW)).toThrow(/too many representations/);
  });
});

describe('manifests of real sizes are read as before', () => {
  it('a film of 3 hours in 2 s segments, ten qualities', () => {
    const text = mpd(period(template('duration="2"') + representations(10)), 'type="static" mediaPresentationDuration="PT3H"');
    expect(parseMpd(text, URL, NOW).variants).toHaveLength(10);
  });

  it('a day of live DVR, sixteen representations', () => {
    const attributes = 'type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" timeShiftBufferDepth="PT24H" minimumUpdatePeriod="PT2S"';
    const text = mpd(period(template('duration="2"') + representations(16)), attributes);
    expect(parseMpd(text, URL, NOW).isLive).toBe(true);
  });

  it('a day in 2 s segments, ten qualities on three CDNs', () => {
    const cdns = ['a', 'b', 'c'].map((n) => `<BaseURL>https://${n}.example.com/</BaseURL>`).join('');
    const text = mpd(`${cdns}${period(template('duration="2"') + representations(10))}`, 'type="static" mediaPresentationDuration="PT24H"');
    expect(parseMpd(text, URL, NOW).variants).toHaveLength(10);
  }, 60_000);

  it('a thousand ad periods of eleven qualities', () => {
    const periods = Array.from({ length: 1000 }, (_, n) => `<Period id="p${n}" duration="PT2S">${set(template('duration="2"') + representations(11))}</Period>`);
    expect(parseMpd(mpd(periods.join('')), URL, NOW).variants).toHaveLength(11);
  }, 60_000);

  it('a live manifest that names no start, which the parser writes nothing out for', () => {
    expect(parseMpd(mpd(period(template('duration="2"') + representation(1)), 'type="dynamic"'), URL, NOW).isLive).toBe(true);
  });

  it('a long recording of 100,000 segments in a timeline', () => {
    const parsed = parseMpd(mpd(period(timeline('<S t="0" d="2000" r="99999"/>') + representation(1))), URL, NOW);
    expect(parsed.mainRepresentations.get('r1')?.segments).toHaveLength(100_000);
  });

  it('three hundred periods with their own base URLs', () => {
    const periods = Array.from({ length: 300 }, (_, n) => `<Period id="p${n}" duration="PT10S"><BaseURL>p${n}/</BaseURL>${set(template('duration="2"') + representations(8))}</Period>`);
    expect(parseMpd(mpd(periods.join('')), URL, NOW).variants).toHaveLength(8);
  });
});
