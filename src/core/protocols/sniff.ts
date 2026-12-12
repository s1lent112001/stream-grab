import type { StreamingProtocol } from '@/core/models/detected-stream';

const BOM = new RegExp('^\\uFEFF');
export const XML_PREAMBLE = /^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*/i;
export const MPD_ROOT = /^<(?:[\w.-]+:)?MPD[\s>/]/;
/** A DASH manifest sent as JSON (1.4.2): `clip_id` is always its first key. */
export const JSON_PLAYLIST_START = /^\s*\{\s*"clip_id"\s*:/;

/**
 * Protocol from the first bytes of a body, or null when it is neither an HLS playlist nor an MPD.
 * A JSON playlist is DASH: the DASH adapter reads it (dash/json-playlist.ts).
 */
export function sniffManifest(prefix: string): StreamingProtocol | null {
  const text = prefix.replace(BOM, '');
  if (/^\s*#EXTM3U/.test(text)) return 'hls';
  if (JSON_PLAYLIST_START.test(text)) return 'dash';
  const afterPreamble = text.replace(XML_PREAMBLE, '');
  if (MPD_ROOT.test(afterPreamble)) return 'dash';
  return null;
}
