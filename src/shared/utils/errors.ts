import { parseText, type Text } from '@/shared/i18n/text';

export type ErrorCode =
  | 'INVALID_MESSAGE'
  | 'UNKNOWN_MESSAGE'
  | 'RECEIVER_UNAVAILABLE'
  | 'INVALID_RESPONSE'
  | 'HANDLER_FAILED'
  | 'STORAGE_FAILED'
  /** A manifest or playlist could not be downloaded (HTTP error, expired link, timeout). */
  | 'MANIFEST_UNAVAILABLE'
  /** A manifest or playlist is malformed or exceeds safety limits. */
  | 'MANIFEST_INVALID'
  /** The stream is DRM-protected; it is never downloaded. */
  | 'DRM_PROTECTED'
  /** Valid but not supported (key scheme, protocol feature). */
  | 'UNSUPPORTED'
  | 'UNKNOWN';

/** Plain-object error form that survives structured cloning across extension contexts. */
export interface SerializedError {
  name: string;
  message: string;
  code: ErrorCode;
  /** The error's text for the user (1.5.0), shown in the popup's language; `message` is English. */
  text?: Text;
}

export class StreamGrabError extends Error {
  readonly code: ErrorCode;
  /** Text for the user in any language (`errorText`); without it, `message` is shown. */
  readonly text: Text | undefined;

  constructor(message: string, code: ErrorCode, options?: ErrorOptions & { text?: Text }) {
    super(message, options);
    this.name = 'StreamGrabError';
    this.code = code;
    this.text = options?.text;
  }

  static fromSerialized(error: SerializedError): StreamGrabError {
    const text = parseText(error.text);
    return new StreamGrabError(error.message, error.code, text === undefined ? undefined : { text });
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

export function serializeError(error: unknown, fallbackCode: ErrorCode = 'UNKNOWN'): SerializedError {
  let serialized: SerializedError;
  if (error instanceof StreamGrabError) serialized = { name: error.name, message: error.message, code: error.code };
  else if (error instanceof Error) serialized = { name: error.name, message: error.message, code: fallbackCode };
  else serialized = { name: 'Error', message: errorMessage(error), code: fallbackCode };
  // Errors with a note (TextError and its kinds) keep it, so the popup shows it in its language.
  const text = typeof error === 'object' && error !== null && 'text' in error ? parseText(error.text) : undefined;
  if (text !== undefined && typeof text !== 'string') serialized.text = text;
  return serialized;
}
