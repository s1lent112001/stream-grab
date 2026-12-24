import type { ReactNode } from 'react';
import { Icon } from './Icon';

interface FoldedSectionProps {
  /** Of the list; the button is `<id>-toggle`. */
  id: string;
  open: boolean;
  onToggle: () => void;
  label: ReactNode;
  /** The rows, drawn only while open. */
  children: () => ReactNode;
}

/** Videos folded after the list, opened with a click: ads and previews (1.2.2), a feed's older ones (1.6.1). */
export function FoldedSection({ id, open, onToggle, label, children }: FoldedSectionProps) {
  return (
    <section aria-labelledby={`${id}-toggle`} className="mt-2 border-t border-line pt-2">
      <button
        id={`${id}-toggle`}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="mx-3 flex w-[calc(100%-1.5rem)] cursor-pointer items-center gap-2 rounded-field px-2 py-2 text-left text-meta text-muted transition-colors duration-120 ease-out hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-strong"
      >
        <Icon name="chevron" className={`size-[13px] shrink-0 transition-transform duration-150 motion-reduce:transition-none ${open ? '' : '-rotate-90'}`} />
        <span className="flex-1">{label}</span>
      </button>
      <ul id={id} hidden={!open} className="mt-1 space-y-0.5">
        {open && children()}
      </ul>
    </section>
  );
}
