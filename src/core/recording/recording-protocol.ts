import { isOneOf, isRecord } from '@/shared/utils/guards';

/**
 * Messages of a recording from the player (1.3.0, ARCHITECTURE "Recording
 * engine"):
 *
 *   page player ─ hook (main world) ─postMessage─ bridge (isolated world)
 *   ─runtime port "sg-record:<taskId>"─ engine (offscreen document,
 *   recording-session.ts) → IndexedDB
 *
 * Each append crosses as a `blob:` URL the bridge made (`blob`), which the
 * engine fetches; the bridge revokes it after the engine's `ack`. When a
 * fetch fails the engine asks for that append again (`resend`): the bridge
 * then sends it, and every later append, as base64 in parts (`part`;
 * extension messaging is JSON, raw bytes do not cross). Appends are numbered
 * (`seq`, from 0, in append order) so the engine stores them in order and
 * drops what it will receive again.
 */

/** Name prefix of the runtime port a bridge opens to the engine for one task. */
export const RECORDING_PORT_PREFIX = 'sg-record:';

/** Largest piece of an append sent in one base64 message (raw bytes). */
export const PART_BYTES = 8 * 1024 * 1024;

/**
 * Why the page side ended a recording: the page's `endOfStream()`, the chosen end time reached, DRM
 * (MediaKeys, an `encrypted` event), a player in a worker (its appends cannot be seen), or a failure.
 */
export const RECORDING_END_CAUSES = ['endOfStream', 'endTime', 'drm', 'worker', 'error'] as const;
export type RecordingEndCause = (typeof RECORDING_END_CAUSES)[number];

// ---- bridge → engine -------------------------------------------------------------------------------

/** A SourceBuffer the player added. */
export interface TrackMessage {
  t: 'track';
  /** SourceBuffer serial (per page). */
  sb: number;
  /** MediaSource serial (per page): a new one when the player starts over. */
  source: number;
  mime: string;
}

/** What every append carries. */
interface AppendFields {
  /** Append serial, from 0. */
  seq: number;
  sb: number;
  /** SourceBuffer.timestampOffset at the append. */
  offset: number;
  /** SourceBuffer.mode is `sequence`: the bytes' timestamps are not where the player puts them. */
  sequence: boolean;
}

/** An append as a `blob:` URL of the page's origin. */
export interface BlobMessage extends AppendFields {
  t: 'blob';
  url: string;
  /** The append's length. */
  bytes: number;
}

/** A part of an append, as base64 (after a `resend`). */
export interface PartMessage extends AppendFields {
  t: 'part';
  /** From 0; `last` on the append's final part. */
  part: number;
  last: boolean;
  b64: string;
}

export interface EndMessage {
  t: 'end';
  cause: RecordingEndCause;
}

/** Everything appended before Stop was sent. */
export interface StoppedMessage {
  t: 'stopped';
}

/** The recorded player paused (by the page or the viewer) or plays again; its playback rate (faster recording steps down). */
export interface PlayerMessage {
  t: 'player';
  paused: boolean;
  rate?: number;
}

export type BridgeMessage = TrackMessage | BlobMessage | PartMessage | EndMessage | StoppedMessage | PlayerMessage;
export type AppendMessage = BlobMessage | PartMessage;

// ---- engine → bridge -------------------------------------------------------------------------------

/**
 * `ack`: append `seq` is stored (or was not recorded); its URL can be revoked. `resend`: the engine
 * could not read append `seq`: send it and the later ones again, as base64. `stop`: send what is
 * left, then `stopped`.
 */
export type EngineMessage = { t: 'ack'; seq: number } | { t: 'resend'; seq: number } | { t: 'stop' };

const serial = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Largest append taken as one `blob:` URL (bytes). */
const MAX_APPEND_BYTES = 1024 * 1024 * 1024;

function appendFields(raw: Record<string, unknown>): AppendFields | undefined {
  const { seq, sb, offset, sequence } = raw;
  if (!serial(seq) || !serial(sb) || typeof sequence !== 'boolean') return undefined;
  if (typeof offset !== 'number' || !Number.isFinite(offset) || Math.abs(offset) >= 1e9) return undefined;
  return { seq, sb, offset, sequence };
}

/** Validates a message from a bridge (a content script: its page may be hostile); undefined when malformed. */
export function parseBridgeMessage(raw: unknown): BridgeMessage | undefined {
  if (!isRecord(raw)) return undefined;
  switch (raw['t']) {
    case 'track': {
      const { sb, source, mime } = raw;
      if (!serial(sb) || !serial(source) || typeof mime !== 'string' || mime.length === 0 || mime.length > 200) return undefined;
      return { t: 'track', sb, source, mime };
    }
    case 'blob': {
      const fields = appendFields(raw);
      const { url, bytes } = raw;
      if (!fields || typeof url !== 'string' || !url.startsWith('blob:') || url.length > 300) return undefined;
      if (!serial(bytes) || bytes > MAX_APPEND_BYTES) return undefined;
      return { t: 'blob', ...fields, url, bytes };
    }
    case 'part': {
      const fields = appendFields(raw);
      const { part, last, b64 } = raw;
      if (!fields || !serial(part) || typeof last !== 'boolean' || typeof b64 !== 'string') return undefined;
      if (b64.length > Math.ceil(PART_BYTES / 3) * 4) return undefined;
      return { t: 'part', ...fields, part, last, b64 };
    }
    case 'end':
      return isOneOf(raw['cause'], RECORDING_END_CAUSES) ? { t: 'end', cause: raw['cause'] } : undefined;
    case 'stopped':
      return { t: 'stopped' };
    case 'player': {
      if (typeof raw['paused'] !== 'boolean') return undefined;
      const rate = raw['rate'];
      return { t: 'player', paused: raw['paused'], ...(typeof rate === 'number' && Number.isFinite(rate) && rate > 0 && rate <= 16 ? { rate } : {}) };
    }
    default:
      return undefined;
  }
}

/** Validates a message from the engine (the bridge's side). */
export function parseEngineMessage(raw: unknown): EngineMessage | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['t'] === 'stop') return { t: 'stop' };
  if ((raw['t'] === 'ack' || raw['t'] === 'resend') && serial(raw['seq'])) return { t: raw['t'], seq: raw['seq'] };
  return undefined;
}

export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

/** Bytes of a base64 string; undefined when it is not valid base64. */
export function fromBase64(text: string): Uint8Array | undefined {
  let binary: string;
  try {
    binary = atob(text);
  } catch {
    return undefined;
  }
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}
