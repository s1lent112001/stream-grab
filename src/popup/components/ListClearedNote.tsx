import { t } from '@/shared/i18n/i18n';

/** "Show in folder" of a download Chrome no longer knows opened Downloads instead (1.6.2). */
export function ListClearedNote({ name }: { name: string }) {
  return (
    <p role="status" className="mx-3 mt-2 rounded-field bg-warning-surface px-3 py-2 text-meta break-words text-warning">
      <span className="block font-semibold">{t('listClearedTitle')}</span>
      {t('listClearedBody', name)}
    </p>
  );
}
