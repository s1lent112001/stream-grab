import { parsePageGroups, type PageGroup } from '@/shared/types/page-files';
import { readBeside } from './reader';

/**
 * How the content script asks the reader in the page's world (1.6.1): an event on the `<video>`,
 * answered by another one before `dispatchEvent` returns. Both are named by a random word the two
 * worlds of the extension agree on at `document_start`, before any script of the page runs, so the page
 * can neither ask nor see that somebody asked. The answer is data of the page all the same.
 */

/** The page's side has started (or took the name). */
const READY = '__streamgrabReaderReady';
/** The extension's side tells the name. */
const NAME = '__streamgrabReaderName';
/** Where the content script, in the world of record-bridge.ts, finds the name. */
const KEPT = Symbol.for('streamgrab.reader');

/** In the page's world, at `document_start`: answers the content script, and otherwise sleeps. */
export function answerPageReads(win: Window & typeof globalThis): void {
  const { CustomEvent: PageEvent, Element: PageElement, JSON: json, performance: timer } = win;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- native methods kept from before the page's scripts, called on their objects
  const [dispatch, now, stop] = [win.EventTarget.prototype.dispatchEvent, timer.now, win.Event.prototype.stopImmediatePropagation];
  const { stringify } = json;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- as above
  const targetOf = Object.getOwnPropertyDescriptor(win.Event.prototype, 'target')?.get;
  const ready = (): void => {
    win.dispatchEvent(new PageEvent(READY));
  };
  const take = (hello: Event): void => {
    const name = (hello as CustomEvent<unknown>).detail;
    if (typeof name !== 'string') return;
    win.removeEventListener(NAME, take);
    win.addEventListener(
      name,
      (event) => {
        try {
          stop.call(event);
          const target: unknown = targetOf?.call(event);
          if (target instanceof PageElement) dispatch.call(target, new PageEvent(`${name}!`, { detail: stringify(readBeside(target, () => now.call(timer))) }));
        } catch {
          // Whatever the page's data is made of: no answer, and no error the page could see.
        }
      },
      true,
    );
    ready();
  };
  win.addEventListener(NAME, take);
  ready();
}

/** In the extension's world, at `document_start`: agrees on the name. Either side may start first. */
export function namePageReads(win: Window & typeof globalThis): void {
  const name = [...win.crypto.getRandomValues(new Uint32Array(4))].map((word) => word.toString(36)).join('');
  (win as unknown as Record<symbol, unknown>)[KEPT] = name;
  const tell = (): void => {
    win.removeEventListener(READY, tell);
    win.dispatchEvent(new win.CustomEvent(NAME, { detail: name }));
  };
  win.addEventListener(READY, tell);
  // The page's side took the name: `tell` has heard READY, and listens no more.
  win.dispatchEvent(new win.CustomEvent(NAME, { detail: name }));
}

/** In the content script: what the page keeps beside this `<video>`. Undefined when nobody answers. */
export function askPage(win: Window & typeof globalThis, video: HTMLVideoElement): PageGroup[] | undefined {
  const name = (win as unknown as Record<symbol, unknown>)[KEPT];
  if (typeof name !== 'string') return undefined;
  let answer: unknown;
  const take = (event: Event): void => {
    answer = (event as CustomEvent<unknown>).detail;
  };
  video.addEventListener(`${name}!`, take);
  try {
    video.dispatchEvent(new win.CustomEvent(name));
  } finally {
    video.removeEventListener(`${name}!`, take);
  }
  if (typeof answer !== 'string') return undefined;
  try {
    return parsePageGroups(JSON.parse(answer));
  } catch {
    return undefined;
  }
}
