import { STORAGE_KEYS } from '@/shared/constants';
import type { KeyValueArea, StorageChangeEvents, StorageChangeListener } from '@/shared/storage/storage-area';

/** Successful downloads after which the popup shows the rating tab. */
export const RATING_DOWNLOADS = 5;

/** The user's answer on the rating tab. Either one removes the tab for good. */
export type RatingAnswer = 'rated' | 'dismissed';

/**
 * When the popup asks for a store rating (1.5.0), in chrome.storage.local.
 *
 * Two keys with one writer each: the service worker counts downloads, the popup
 * saves the answer. A download that ends while the user answers can therefore
 * never write an older state over the answer. Whether to ask is derived from both.
 */
export class RatingStore {
  readonly #area: KeyValueArea;
  readonly #areaName: string;
  readonly #events: StorageChangeEvents;
  /** Serialises counts: two downloads may end at once. */
  #writeChain: Promise<unknown> = Promise.resolve();

  constructor(area: KeyValueArea, areaName: string, events: StorageChangeEvents) {
    this.#area = area;
    this.#areaName = areaName;
    this.#events = events;
  }

  /** Counts one successful download; stops writing once there are enough or the user answered. */
  countDownload(): Promise<void> {
    const result = this.#writeChain.then(async () => {
      const { downloads, answered } = await this.#read();
      if (answered || downloads >= RATING_DOWNLOADS) return;
      await this.#area.set({ [STORAGE_KEYS.ratingDownloads]: downloads + 1 });
    });
    this.#writeChain = result.catch(() => undefined);
    return result;
  }

  async shouldAsk(): Promise<boolean> {
    const { downloads, answered } = await this.#read();
    return !answered && downloads >= RATING_DOWNLOADS;
  }

  async answer(answer: RatingAnswer): Promise<void> {
    await this.#area.set({ [STORAGE_KEYS.ratingAnswer]: answer });
  }

  /** Calls `listener` when the count or the answer changes in any extension context. Returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    const onChanged: StorageChangeListener = (changes, areaName) => {
      if (areaName !== this.#areaName) return;
      if (STORAGE_KEYS.ratingDownloads in changes || STORAGE_KEYS.ratingAnswer in changes) listener();
    };
    this.#events.addListener(onChanged);
    return () => {
      this.#events.removeListener(onChanged);
    };
  }

  async #read(): Promise<{ downloads: number; answered: boolean }> {
    const items = await this.#area.get([STORAGE_KEYS.ratingDownloads, STORAGE_KEYS.ratingAnswer]);
    const downloads = items[STORAGE_KEYS.ratingDownloads];
    const answer = items[STORAGE_KEYS.ratingAnswer];
    return {
      downloads: typeof downloads === 'number' && Number.isSafeInteger(downloads) && downloads > 0 ? downloads : 0,
      answered: answer === 'rated' || answer === 'dismissed',
    };
  }
}

let defaultStore: RatingStore | undefined;

/** Store backed by chrome.storage.local, created on first use. */
export function getRatingStore(): RatingStore {
  defaultStore ??= new RatingStore(chrome.storage.local, 'local', chrome.storage.onChanged);
  return defaultStore;
}
