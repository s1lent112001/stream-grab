// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { Select } from '@/popup/components/Select';
import { render } from '@tests/fakes/popup-dom';

let unmount: (() => void) | undefined;
afterEach(() => {
  act(() => unmount?.());
  document.body.innerHTML = '';
});

describe('Select', () => {
  it('hides its focus ring when opened with the mouse, and shows it again on a key or the next focus (1.5.0)', async () => {
    const view = await render(Select, {});
    unmount = () => view.root.unmount();
    const select = view.container.querySelector('select') as HTMLSelectElement;
    const fire = (event: Event) => {
      act(() => {
        select.dispatchEvent(event);
      });
    };
    const press = () => {
      fire(new PointerEvent('pointerdown', { bubbles: true }));
    };
    expect(select.hasAttribute('data-pointer')).toBe(false);
    press();
    expect(select.hasAttribute('data-pointer')).toBe(true);
    fire(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(select.hasAttribute('data-pointer')).toBe(false);
    press();
    fire(new FocusEvent('focusout', { bubbles: true }));
    expect(select.hasAttribute('data-pointer')).toBe(false);
  });
});
