import { describeError } from '@/shared/i18n/i18n';
import { useEffect, useState } from 'react';
import { detectionStorageKey, parseStoredTabDetections } from '@/core/detection/detection-store';
import type { DetectedStream } from '@/core/models/detected-stream';
import type { StorageChangeListener } from '@/shared/storage/storage-area';

export type DetectionsState =
  | { state: 'loading' }
  | { state: 'ready'; streams: DetectedStream[]; listStartedAt?: number | undefined }
  | { state: 'error'; error: string };

function toReady(raw: unknown): DetectionsState {
  const stored = parseStoredTabDetections(raw);
  return { state: 'ready', streams: stored?.streams ?? [], listStartedAt: stored?.listStartedAt };
}

/**
 * Live view of a tab's detected streams. Reads chrome.storage.session directly
 * (extension pages may) and follows its change events, so new detections show
 * up while the popup is open, without reloading anything.
 */
export function useDetections(tabId: number | undefined): DetectionsState {
  const [state, setState] = useState<DetectionsState>({ state: 'loading' });

  useEffect(() => {
    if (tabId === undefined) return;
    const key = detectionStorageKey(tabId);
    let active = true;

    chrome.storage.session.get(key).then(
      (items) => {
        if (active) setState(toReady(items[key]));
      },
      (error: unknown) => {
        if (active) setState({ state: 'error', error: describeError(error) });
      },
    );

    const onChanged: StorageChangeListener = (changes, areaName) => {
      const change = changes[key];
      if (areaName !== 'session' || change === undefined || !active) return;
      setState(toReady(change.newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      active = false;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [tabId]);

  return state;
}
