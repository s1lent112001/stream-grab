import { useCallback, useEffect, useRef, useState } from 'react';
import { normalizeSettings, type Settings } from '@/shared/settings/settings';
import { getSettingsStore } from '@/shared/settings/settings-store';
import { errorMessage } from '@/shared/utils/errors';

export interface UseSettingsResult {
  settings: Settings | null;
  error: string | null;
  update: (patch: Partial<Settings>) => void;
  reset: () => void;
}

/**
 * Settings bound to chrome.storage.local. Updates are applied optimistically and
 * reconciled with storage; changes made by other contexts arrive through the
 * storage change subscription.
 */
export function useSettings(): UseSettingsResult {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Writes of this popup still running (1.4.0). Until the last one ends, its own earlier writes
   * (their results and change events) would show older values than the ones already shown; the
   * last write's result has everything, also what other contexts changed meanwhile.
   */
  const writing = useRef(0);

  useEffect(() => {
    const store = getSettingsStore();
    let active = true;
    store.load().then(
      (loaded) => {
        if (active) setSettings(loaded);
      },
      (loadError: unknown) => {
        if (active) setError(errorMessage(loadError));
      },
    );
    const unsubscribe = store.subscribe((next) => {
      if (active && writing.current === 0) setSettings(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const recover = useCallback((writeError: unknown) => {
    setError(errorMessage(writeError));
    getSettingsStore()
      .load()
      .then(setSettings, () => undefined);
  }, []);

  /** Runs one write; only the last of several running at once shows its result. */
  const write = useCallback(
    (run: () => Promise<Settings>) => {
      writing.current += 1;
      run().then(
        (next) => {
          writing.current -= 1;
          if (writing.current === 0) setSettings(next);
        },
        (writeError: unknown) => {
          writing.current -= 1;
          recover(writeError);
        },
      );
    },
    [recover],
  );

  const update = useCallback(
    (patch: Partial<Settings>) => {
      setError(null);
      setSettings((current) => (current ? normalizeSettings({ ...current, ...patch }, current) : current));
      write(() => getSettingsStore().update(patch));
    },
    [write],
  );

  const reset = useCallback(() => {
    setError(null);
    write(() => getSettingsStore().reset());
  }, [write]);

  return { settings, error, update, reset };
}
