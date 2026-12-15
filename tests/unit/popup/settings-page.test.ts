// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SettingsPage } from '@/popup/pages/SettingsPage';
import { STORAGE_KEYS } from '@/shared/constants';
import { click, installPopupChrome, render } from '@tests/fakes/popup-dom';

let unmount: (() => void) | undefined;
afterEach(() => {
  act(() => unmount?.());
  document.body.innerHTML = '';
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
  });
}

async function key(input: HTMLInputElement, name: string): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
    await settle();
  });
}

describe('Settings: labels (1.5.0)', () => {
  it('leaves a select alone when its label is clicked, and still passes the click to a toggle', async () => {
    await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const clickLabel = (id: string) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true });
      act(() => {
        view.container.querySelector(`#${id}-label`)?.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const selects = [...view.container.querySelectorAll('select')].map((select) => select.id);
    expect(selects).toContain('language');
    for (const id of selects) expect(clickLabel(id), id).toBe(true);
    expect(clickLabel('hide-junk')).toBe(false);
  });
});

describe('Settings: subfolder of Downloads (0.4.0)', () => {
  it('saves the folder in the form Chrome accepts, and refuses one outside Downloads', async () => {
    const { local } = await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const input = view.container.querySelector<HTMLInputElement>('#download-folder');
    if (!input) throw new Error('no folder field');
    const stored = () => (local.data.get(STORAGE_KEYS.settings) as { downloadFolder?: string } | undefined)?.downloadFolder ?? '';
    expect(input.value).toBe('');
    expect(view.container.textContent).toContain('Saving to: Downloads');

    await type(input, '../Desktop');
    await key(input, 'Enter');
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('".." is not allowed');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(stored()).toBe('');

    await type(input, ' Videos\\StreamGrab: 2026 ');
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    await key(input, 'Enter');
    expect(stored()).toBe('Videos/StreamGrab 2026');
    expect(input.value).toBe('Videos/StreamGrab 2026');
    expect(view.container.textContent).toContain('Saving to: Downloads/Videos/StreamGrab 2026');

    // Escape drops an unsaved edit; Reset to defaults empties the field.
    await type(input, 'Other');
    await key(input, 'Escape');
    expect(input.value).toBe('Videos/StreamGrab 2026');
    await click(view.container, 'Reset to defaults');
    await act(settle);
    expect(stored()).toBe('');
    expect(input.value).toBe('');
  });
});

describe('Settings: sliders (1.4.0)', () => {
  /** One step of the thumb: the value moves ("input"); `release` also lets it go ("change"). */
  async function slide(input: HTMLInputElement, value: number, release = false): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, String(value));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (release) input.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
    });
  }

  it('follows the thumb while it is dragged and saves once, when it is let go', async () => {
    const { local } = await installPopupChrome({ settings: { maxActiveTasks: 1 } });
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const input = view.container.querySelector<HTMLInputElement>('#active-tasks');
    if (!input) throw new Error('no slider');
    const label = () => view.container.querySelector('#active-tasks-label')?.textContent;
    const stored = () => (local.data.get(STORAGE_KEYS.settings) as { maxActiveTasks?: number }).maxActiveTasks;

    for (const value of [2, 3, 4]) {
      await slide(input, value);
      expect(label()).toBe(`Simultaneous downloads: ${value}`);
      expect(input.value).toBe(String(value));
    }
    expect(stored()).toBe(1);
    await slide(input, 4, true);
    expect(stored()).toBe(4);
    expect(label()).toBe('Simultaneous downloads: 4');
  });

  it('never moves back to a value of its own earlier writes while they finish', async () => {
    const { local } = await installPopupChrome({ settings: { segmentConcurrency: 2 } });
    // Slow writes: each step (arrow key) is saved while the one before is still being written.
    const set = local.set.bind(local);
    local.set = async (items) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await set(items);
    };
    try {
      const view = await render(SettingsPage, {});
      unmount = () => view.root.unmount();
      const input = view.container.querySelector<HTMLInputElement>('#segment-concurrency');
      if (!input) throw new Error('no slider');
      const shown: string[] = [];
      const observer = new MutationObserver(() => {
        shown.push(input.value);
      });
      observer.observe(input, { attributes: true });
      for (const value of [3, 4, 5]) await slide(input, value, true);
      await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
      observer.disconnect();
      expect(input.value).toBe('5');
      expect((local.data.get(STORAGE_KEYS.settings) as { segmentConcurrency?: number }).segmentConcurrency).toBe(5);
      // Every value shown came in order: none went back.
      const values = [...shown, input.value].map(Number);
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(view.container.querySelector('#segment-concurrency-label')?.textContent).toBe('Concurrent segment requests: 5');
    } finally {
      local.set = set;
    }
  });
});

describe('Settings: subtitles (0.7.0)', () => {
  it('saves the languages as tags and names them, and where subtitles go and their format', async () => {
    const { local } = await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const input = view.container.querySelector<HTMLInputElement>('#subtitle-languages');
    if (!input) throw new Error('no languages field');
    const stored = () => local.data.get(STORAGE_KEYS.settings) as { subtitleLanguages?: string; subtitleMode?: string; subtitleFormat?: string } | undefined;
    expect(input.value).toBe('');
    expect(view.container.textContent).toContain('No subtitles preselected');

    await type(input, 'nothing here!');
    await key(input, 'Enter');
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('No language code found');
    expect(stored()?.subtitleLanguages ?? '').toBe('');

    await type(input, 'VI; pt-br en');
    await key(input, 'Enter');
    expect(stored()?.subtitleLanguages).toBe('vi, pt-BR, en');
    expect(input.value).toBe('vi, pt-BR, en');
    expect(view.container.textContent).toContain('Preselects: Vietnamese, Brazilian Portuguese, English');

    const radio = (name: string, value: string) => view.container.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`);
    expect(radio('subtitle-mode', 'file')?.checked).toBe(true);
    expect(radio('subtitle-format', 'srt')?.checked).toBe(true);
    expect(radio('subtitle-mode', 'embed')?.parentElement?.textContent).toBe('In video');
    await act(async () => {
      radio('subtitle-mode', 'both')?.click();
      radio('subtitle-format', 'vtt')?.click();
      await settle();
    });
    expect(stored()).toMatchObject({ subtitleMode: 'both', subtitleFormat: 'vtt' });

    await click(view.container, 'Reset to defaults');
    await act(settle);
    expect(stored()).toMatchObject({ subtitleLanguages: '', subtitleMode: 'file', subtitleFormat: 'srt' });
    expect(input.value).toBe('');
  });
});

describe('Settings: hide ads and previews (1.1.0)', () => {
  it('is on by default and saves the switch', async () => {
    const { local } = await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const toggle = view.container.querySelector<HTMLElement>('#hide-junk');
    if (!toggle) throw new Error('no hide-junk switch');
    expect(view.container.textContent).toContain('Hide ads and previews');
    expect(toggle.getAttribute('aria-checked') ?? String((toggle as HTMLInputElement).checked)).toBe('true');
    await act(async () => {
      toggle.click();
      await settle();
    });
    expect((local.data.get(STORAGE_KEYS.settings) as { hideJunk?: boolean } | undefined)?.hideJunk).toBe(false);
  });
});

describe('Settings: language (1.5.0)', () => {
  it('follows Chrome by default, lists each shipped language in itself, and saves the choice', async () => {
    const { local } = await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const select = view.container.querySelector<HTMLSelectElement>('#language');
    if (!select) throw new Error('no language select');
    expect(select.value).toBe('auto');
    expect([...select.options].map((option) => [option.value, option.textContent, option.lang])).toEqual([
      ['auto', 'Follow Chrome', ''],
      ['en', 'English', 'en'],
      ['vi', 'Tiếng Việt', 'vi'],
      ['es', 'Español', 'es'],
      ['pt_BR', 'Português (Brasil)', 'pt-BR'],
      ['fr', 'Français', 'fr'],
      ['de', 'Deutsch', 'de'],
      ['ru', 'Русский', 'ru'],
      ['id', 'Bahasa Indonesia', 'id'],
      ['ja', '日本語', 'ja'],
      ['ko', '한국어', 'ko'],
      ['zh_CN', '中文（简体）', 'zh-CN'],
    ]);
    expect(view.container.querySelector('#language-label')?.textContent).toBe('Language');
    await act(async () => {
      select.value = 'en';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await settle();
    });
    expect((local.data.get(STORAGE_KEYS.settings) as { language?: string } | undefined)?.language).toBe('en');
  });
});

describe('Settings: sections (1.1.0)', () => {
  it('groups the rows under Downloads, Subtitles, Detection and Appearance, with Reset last', async () => {
    await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const sections = [...view.container.querySelectorAll('section')].map((section) => ({
      title: section.querySelector('h2')?.textContent,
      named: section.getAttribute('aria-labelledby') === section.querySelector('h2')?.id,
      ids: [...section.querySelectorAll('[id$="-label"]')].map((label) => label.id.replace(/-label$/, '')),
    }));
    expect(sections).toEqual([
      {
        title: 'Downloads',
        named: true,
        ids: ['segment-concurrency', 'active-tasks', 'preferred-resolution', 'output-format', 'download-folder', 'auto-remove'],
      },
      { title: 'Subtitles', named: true, ids: ['subtitle-languages', 'subtitle-mode', 'subtitle-format'] },
      { title: 'Detection', named: true, ids: ['auto-detect', 'hide-junk'] },
      { title: 'Appearance', named: true, ids: ['theme', 'language'] },
    ]);
    const buttons = view.container.querySelectorAll('button');
    expect(buttons[buttons.length - 1]?.textContent).toBe('Reset to defaults');
  });
  it('folds a section with its heading button and remembers it', async () => {
    localStorage.removeItem('streamgrab.settings.collapsed');
    await installPopupChrome();
    const view = await render(SettingsPage, {});
    unmount = () => view.root.unmount();
    const heading = view.container.querySelector<HTMLButtonElement>('#settings-subtitles button');
    const body = view.container.querySelector<HTMLElement>('#settings-subtitles-body');
    expect(heading?.getAttribute('aria-expanded')).toBe('true');
    expect(body?.hidden).toBe(false);
    await click(view.container, 'Subtitles');
    expect(heading?.getAttribute('aria-expanded')).toBe('false');
    expect(body?.hidden).toBe(true);
    expect(view.container.querySelector('#subtitle-mode')).not.toBeNull();
    expect(JSON.parse(localStorage.getItem('streamgrab.settings.collapsed') ?? '[]')).toEqual(['settings-subtitles']);
    await click(view.container, 'Subtitles');
    expect(body?.hidden).toBe(false);
    expect(localStorage.getItem('streamgrab.settings.collapsed')).toBe('[]');
  });
});
