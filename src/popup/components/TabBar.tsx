import { useLayoutEffect, useRef, type KeyboardEvent, type Ref } from 'react';
import { t, type MessageKey } from '@/shared/i18n/i18n';
import { Icon } from './Icon';

const TABS = [
  { id: 'detected', label: 'tabDetected' },
  { id: 'queue', label: 'tabQueue' },
  { id: 'completed', label: 'tabCompleted' },
  { id: 'settings', label: 'tabSettings' },
] as const satisfies readonly { id: string; label: MessageKey }[];

/** The rating tab (1.5.0): at the right end, only while the popup asks, so no other tab moves. */
const RATE_TAB = { id: 'rate', label: 'tabRate' } as const satisfies { id: string; label: MessageKey };

export type TabId = (typeof TABS)[number]['id'] | typeof RATE_TAB.id;

interface TabBarProps {
  active: TabId;
  onChange: (tab: TabId) => void;
  /** Small count shown next to a tab label (e.g. active downloads). */
  counts?: Partial<Record<TabId, number>>;
  /** Shows the rating tab after Settings. */
  rate?: boolean;
  /** Thanh tab: hiệu ứng gắp tìm điểm hạ cánh trong đó (`data-tab`, `data-tab-count`). */
  ref?: Ref<HTMLDivElement> | undefined;
}

export function TabBar({ active, onChange, counts = {}, rate = false, ref }: TabBarProps) {
  const tabs = rate ? [...TABS, RATE_TAB] : TABS;
  const rateLabel = useRef<HTMLSpanElement>(null);
  // After every render (language, Queue count): the star stands alone when its label has no room.
  useLayoutEffect(() => {
    const fit = () => {
      const label = rateLabel.current;
      const bar = label?.closest('[role="tablist"]');
      if (!label || !bar) return;
      label.hidden = false;
      label.hidden = bar.scrollWidth > bar.clientWidth;
    };
    fit();
    // The first measure may come before the popup's font.
    let active = true;
    if (rate && document.fonts?.status === 'loading') {
      void document.fonts.ready.then(() => {
        if (active) fit();
      });
    }
    return () => {
      active = false;
    };
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const index = tabs.findIndex((tab) => tab.id === active);
    const offset = event.key === 'ArrowRight' ? 1 : tabs.length - 1;
    const next = tabs[(index + offset) % tabs.length];
    if (next) onChange(next.id);
  };

  return (
    <div ref={ref} role="tablist" aria-label={t('tabsLabel')} className="flex shrink-0 gap-0.5 border-b border-line px-2 pb-2" onKeyDown={onKeyDown}>
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            data-tab={tab.id}
            {...(tab.id === 'rate' ? { 'aria-label': t(tab.label), title: t(tab.label) } : {})}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => {
              onChange(tab.id);
            }}
            className={`inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-ui font-semibold whitespace-nowrap transition-colors duration-120 ease-out ${
              selected ? 'bg-surface text-ink' : 'text-muted hover:text-ink'
            }`}
          >
            {tab.id === 'rate' ? (
              <>
                <Icon name="star" className="size-4 text-primary-strong" />
                <span ref={rateLabel}>{t(tab.label)}</span>
              </>
            ) : (
              t(tab.label)
            )}
            {(counts[tab.id] ?? 0) > 0 && (
              // Vòng tròn cam 19 px; là điểm hạ cánh của hiệu ứng gắp (tìm qua data-tab-count).
              <span
                data-tab-count={tab.id}
                className="inline-grid h-[19px] min-w-[19px] place-items-center rounded-full bg-primary px-[5px] text-badge text-on-primary tabular-nums"
              >
                {counts[tab.id]}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
