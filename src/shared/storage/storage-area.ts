/**
 * Minimal views of chrome.storage areas and events. Code depends on these
 * instead of the chrome globals so it can run against in-memory fakes in tests.
 */

/** The subset of chrome.storage.StorageArea used by stores. */
export interface KeyValueArea {
  /** The stored values of `keys` (one key or several in one call); missing keys are absent. */
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface RemovableKeyValueArea extends KeyValueArea {
  remove(keys: string | string[]): Promise<void>;
}

/** chrome.storage.session: it can also say what it holds and how full it is. */
export interface SessionArea extends RemovableKeyValueArea {
  /** `null`: everything stored. */
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  getBytesInUse?(keys: null): Promise<number>;
  readonly QUOTA_BYTES?: number;
}

export interface StorageChange {
  oldValue?: unknown;
  newValue?: unknown;
}

export type StorageChangeListener = (changes: Record<string, StorageChange>, areaName: string) => void;

/** The subset of chrome.storage.onChanged used by stores. */
export interface StorageChangeEvents {
  addListener(listener: StorageChangeListener): void;
  removeListener(listener: StorageChangeListener): void;
}
