import { useEffect, useId, useRef, useState } from 'react';
import { Icon } from './Icon';

/** The panel's width (w-64) and its least distance from the popup's edges, in px. */
const TIP_WIDTH = 256;
const EDGE = 8;
/** How long the panel stays after the pointer leaves: time to cross the gap between icon and panel. */
const CLOSE_DELAY_MS = 200;

/**
 * A small warning icon whose explanation shows while the mouse is over it, or while the icon has keyboard
 * focus. A click does not keep it open. The pointer can move from the icon onto the panel, which then
 * stays open so its text can be selected and copied; a selection dragged past the panel's edge keeps it
 * open, while text in it stays selected, until a click elsewhere. Escape closes it.
 * The panel looks like the Menu's (radius 12, `line` border, `shadow-pop`), is centred on the icon but
 * kept inside the popup, and opens upward near the popup's bottom edge, where the scrolling list would cut it.
 */
export function InfoTip({ label, text }: { label: string; text: string }) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [upward, setUpward] = useState(false);
  /** The panel's left edge from the icon's, in px. */
  const [shift, setShift] = useState(-TIP_WIDTH / 2);
  const root = useRef<HTMLSpanElement>(null);
  /** Text in the panel is selected after a drag that ended outside it: it stays until a click elsewhere. */
  const [selecting, setSelecting] = useState(false);
  const panel = useRef<HTMLSpanElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const tipId = useId();
  const open = hover || focus || selecting;

  useEffect(() => () => clearTimeout(closing.current), []);

  useEffect(() => {
    if (!selecting) return;
    const onPointer = (event: PointerEvent) => {
      if (root.current?.contains(event.target as Node)) return;
      setSelecting(false);
      setHover(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [selecting]);

  const selectedInside = (): boolean => {
    const selection = document.getSelection();
    return !!selection && !selection.isCollapsed && !!panel.current?.contains(selection.anchorNode);
  };

  const place = () => {
    const box = root.current?.getBoundingClientRect();
    if (!box) return;
    setUpward(box.bottom > window.innerHeight - 120);
    // Centred on the icon, then kept inside the popup (the body is the popup's width).
    const right = Math.min(window.innerWidth, document.body.getBoundingClientRect().right || window.innerWidth);
    const left = Math.min(Math.max(box.left + box.width / 2 - TIP_WIDTH / 2, EDGE), right - EDGE - TIP_WIDTH);
    setShift(Math.round(left - box.left));
  };

  const show = () => {
    clearTimeout(closing.current);
    if (!open) place();
    setHover(true);
  };

  const hideSoon = () => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setHover(false), CLOSE_DELAY_MS);
  };

  return (
    <span
      ref={root}
      className="relative inline-flex shrink-0 align-middle"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse' || event.pointerType === 'pen') show();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return;
        if (event.buttons === 0) {
          hideSoon();
          return;
        }
        // Selecting the panel's text past its edge: once released, it stays while text in it is selected
        // (to copy it), until a click elsewhere; otherwise it closes.
        const onUp = (up: PointerEvent) => {
          if (root.current?.contains(up.target as Node)) return;
          if (selectedInside()) {
            clearTimeout(closing.current);
            setSelecting(true);
          } else hideSoon();
        };
        document.addEventListener('pointerup', onUp, { once: true });
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.stopPropagation();
          clearTimeout(closing.current);
          setHover(false);
          setFocus(false);
          setSelecting(false);
        }
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={open ? tipId : undefined}
        onFocus={(event) => {
          if (!event.currentTarget.matches(':focus-visible')) return;
          place();
          setFocus(true);
        }}
        onBlur={() => setFocus(false)}
        className="inline-flex size-5 cursor-help items-center justify-center rounded-full text-warning transition-colors duration-120 hover:bg-warning-surface"
      >
        <Icon name="warning" className="size-3.5" />
      </button>
      {open && (
        <span
          ref={panel}
          id={tipId}
          role="tooltip"
          style={{ left: shift }}
          className={`absolute z-10 w-64 ${upward ? 'bottom-full mb-1' : 'top-full mt-1'} cursor-text rounded-tile border border-line bg-bg px-3 py-2 text-left text-meta font-normal whitespace-normal text-ink shadow-pop select-text`}
        >
          {text}
        </span>
      )}
    </span>
  );
}
