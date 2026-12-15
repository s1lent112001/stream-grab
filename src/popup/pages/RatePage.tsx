import { t } from '@/shared/i18n/i18n';
import { BUTTON } from '../components/buttons';
import { HoldingClaw } from '../components/ClawMark';

/**
 * The rating tab's page (1.5.0, docs/ROADMAP.md): the same two buttons for everyone, no question
 * first, no stars to pick, no reward. Either one removes the tab for good.
 */
export function RatePage({ onRate, onDismiss }: { onRate: () => void; onDismiss: () => void }) {
  return (
    <div className="flex h-full flex-col items-center overflow-hidden px-10 text-center">
      <HoldingClaw />
      <h2 className="mt-5 text-heading text-ink">{t('rateTitle')}</h2>
      <p className="mt-1 text-ui leading-normal text-balance text-muted">{t('rateText')}</p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <button type="button" onClick={onRate} className={BUTTON.primary}>
          {t('rateButton')}
        </button>
        <button type="button" onClick={onDismiss} className={BUTTON.secondary}>
          {t('rateDismiss')}
        </button>
      </div>
      <span aria-hidden className="min-h-6 flex-1" />
    </div>
  );
}
