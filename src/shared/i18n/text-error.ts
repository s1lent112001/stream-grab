import { StreamGrabError, type ErrorCode } from '@/shared/utils/errors';
import { englishOf } from './i18n';
import type { Text } from './text';

/**
 * An error whose text is meant for the user (1.5.0). `message` is the English text (logs, tests);
 * `text` is shown in the language in effect where the error is displayed (`errorText`).
 */
export class TextError extends Error {
  readonly text: Text;

  constructor(text: Text, options?: ErrorOptions) {
    super(englishOf(text), options);
    this.name = 'TextError';
    this.text = text;
  }
}

/** A StreamGrabError whose text is a note: its `message` is the English text, its `text` the note. */
export function streamGrabError(text: Text, code: ErrorCode, options?: ErrorOptions): StreamGrabError {
  return new StreamGrabError(englishOf(text), code, { ...options, text });
}
