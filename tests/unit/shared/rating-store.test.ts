import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '@/shared/constants';
import { RATING_DOWNLOADS, RatingStore } from '@/shared/rating/rating-store';
import { FakeStorageArea } from '@tests/fakes/fake-storage';

describe('RatingStore (1.5.0)', () => {
  let area: FakeStorageArea;
  let store: RatingStore;

  beforeEach(() => {
    area = new FakeStorageArea('local');
    store = new RatingStore(area, 'local', area.events);
  });

  it('asks from the fifth download on, and counts no further', async () => {
    for (let count = 1; count < RATING_DOWNLOADS; count++) await store.countDownload();
    await expect(store.shouldAsk()).resolves.toBe(false);
    await store.countDownload();
    await expect(store.shouldAsk()).resolves.toBe(true);
    const writes = area.writeCount;
    await store.countDownload();
    expect(area.data.get(STORAGE_KEYS.ratingDownloads)).toBe(RATING_DOWNLOADS);
    expect(area.writeCount).toBe(writes);
  });

  it('counts downloads that end at the same time', async () => {
    await Promise.all(Array.from({ length: RATING_DOWNLOADS }, () => store.countDownload()));
    await expect(store.shouldAsk()).resolves.toBe(true);
  });

  it.each(['rated', 'dismissed'] as const)('never asks again once %s, even when a count is written at the same moment', async (answer) => {
    for (let count = 1; count < RATING_DOWNLOADS; count++) await store.countDownload();
    // The service worker and the popup each have their own store.
    const popup = new RatingStore(area, 'local', area.events);
    await Promise.all([store.countDownload(), popup.answer(answer)]);
    await expect(store.shouldAsk()).resolves.toBe(false);
    const writes = area.writeCount;
    await store.countDownload();
    expect(area.writeCount).toBe(writes);
  });

  it('goes on counting after a failed write, and reads damaged values as nothing', async () => {
    area.failWrites = true;
    await expect(store.countDownload()).rejects.toThrow();
    area.failWrites = false;
    await store.countDownload();
    expect(area.data.get(STORAGE_KEYS.ratingDownloads)).toBe(1);
    area.data.set(STORAGE_KEYS.ratingDownloads, 'many');
    area.data.set(STORAGE_KEYS.ratingAnswer, 42);
    await expect(store.shouldAsk()).resolves.toBe(false);
    await store.countDownload();
    expect(area.data.get(STORAGE_KEYS.ratingDownloads)).toBe(1);
  });

  it('tells its listeners about the count and the answer only', async () => {
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    await area.set({ [STORAGE_KEYS.settings]: {} });
    expect(listener).not.toHaveBeenCalled();
    await store.countDownload();
    await store.answer('rated');
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    await store.answer('dismissed');
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
