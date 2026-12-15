// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/popup/App';
import { STORAGE_KEYS } from '@/shared/constants';
import { RATING_DOWNLOADS } from '@/shared/rating/rating-store';
import { click, installPopupChrome, render } from '@tests/fakes/popup-dom';

const REVIEWS = 'https://chromewebstore.google.com/detail/mfdeanadgjolbgnbaimnbfohfgcldcok/reviews';

let unmount: (() => void) | undefined;
afterEach(() => {
  act(() => unmount?.());
  document.body.innerHTML = '';
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function open(downloads: number) {
  const { local } = await installPopupChrome();
  if (downloads > 0) await local.set({ [STORAGE_KEYS.ratingDownloads]: downloads });
  const create = vi.fn(() => Promise.resolve({}));
  (chrome.tabs as unknown as Record<string, unknown>)['create'] = create;
  const view = await render(App, {});
  unmount = () => view.root.unmount();
  const tabs = () => [...view.container.querySelectorAll<HTMLElement>('[role="tab"]')];
  const names = () => tabs().map((tab) => tab.dataset['tab']);
  const selected = () => tabs().find((tab) => tab.getAttribute('aria-selected') === 'true')?.dataset['tab'];
  const press = async (key: string) => {
    await act(async () => {
      view.container.querySelector('[role="tablist"]')?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      await settle();
    });
  };
  return { local, create, container: view.container, names, selected, press };
}

describe('Rating tab (1.5.0)', () => {
  it('is absent until enough downloads, then appears after Settings while the popup is open', async () => {
    const { local, names, selected } = await open(RATING_DOWNLOADS - 1);
    expect(names()).toEqual(['detected', 'queue', 'completed', 'settings']);
    await act(async () => {
      await local.set({ [STORAGE_KEYS.ratingDownloads]: RATING_DOWNLOADS });
      await settle();
    });
    expect(names()).toEqual(['detected', 'queue', 'completed', 'settings', 'rate']);
    expect(selected()).toBe('detected');
  });

  it('is reached with the arrow keys, which wrap around four and five tabs', async () => {
    const four = await open(0);
    await four.press('ArrowLeft');
    expect(four.selected()).toBe('settings');
    await four.press('ArrowRight');
    expect(four.selected()).toBe('detected');
    act(() => unmount?.());

    const five = await open(RATING_DOWNLOADS);
    await five.press('ArrowLeft');
    expect(five.selected()).toBe('rate');
    await five.press('ArrowLeft');
    expect(five.selected()).toBe('settings');
    await five.press('ArrowRight');
    await five.press('ArrowRight');
    expect(five.selected()).toBe('detected');
  });

  it('stays after its page was only opened', async () => {
    const { container, names, local } = await open(RATING_DOWNLOADS);
    await click(container, 'Rate');
    await click(container, 'Settings');
    expect(names()).toContain('rate');
    expect(local.data.has(STORAGE_KEYS.ratingAnswer)).toBe(false);
  });

  it('opens the review page and goes for good, back to Detected', async () => {
    const { container, names, selected, local, create } = await open(RATING_DOWNLOADS);
    await click(container, 'Rate');
    // Stored before the store's page takes the focus, which closes the popup.
    create.mockImplementation(() => {
      expect(local.data.get(STORAGE_KEYS.ratingAnswer)).toBe('rated');
      return Promise.resolve({});
    });
    await click(container, 'Write a review');
    expect(create).toHaveBeenCalledExactlyOnceWith({ url: REVIEWS });
    expect(names()).not.toContain('rate');
    expect(selected()).toBe('detected');
  });

  it("goes for good on Don't ask again, opening nothing", async () => {
    const { container, names, selected, local, create } = await open(RATING_DOWNLOADS);
    await click(container, 'Rate');
    await click(container, "Don't ask again");
    expect(create).not.toHaveBeenCalled();
    expect(local.data.get(STORAGE_KEYS.ratingAnswer)).toBe('dismissed');
    // The button that had the focus is gone: the keyboard continues from the open tab.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect((document.activeElement as HTMLElement | null)?.dataset['tab']).toBe('detected');
    expect(names()).not.toContain('rate');
    expect(selected()).toBe('detected');
  });

  it('shows Detected when the tab goes while it is open (answered in another window)', async () => {
    const { container, selected, local } = await open(RATING_DOWNLOADS);
    await click(container, 'Rate');
    await act(async () => {
      await local.set({ [STORAGE_KEYS.ratingAnswer]: 'dismissed' });
      await settle();
    });
    expect(selected()).toBe('detected');
  });
});
