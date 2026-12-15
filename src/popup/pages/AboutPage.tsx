import { useEffect, useRef } from 'react';
import { EXTENSION_NAME, PROJECT_LINKS } from '@/shared/constants';
import { t } from '@/shared/i18n/i18n';
import { BUTTON } from '../components/buttons';
import { Icon } from '../components/Icon';
import { extensionVersion } from '../version';

/** Built when drawn: the texts follow the language in effect. */
const links = () =>
  [
    { href: PROJECT_LINKS.source, label: t('aboutLinkSource'), detail: 'github.com/s1lent112001/stream-grab' },
    { href: PROJECT_LINKS.reviews, label: t('rateTitle'), detail: t('rateLinkDetail') },
    { href: PROJECT_LINKS.issues, label: t('aboutLinkIssues'), detail: t('aboutLinkIssuesDetail') },
    { href: PROJECT_LINKS.changelog, label: t('aboutLinkChangelog'), detail: t('aboutLinkChangelogDetail') },
  ] as const;

/** Marks where the license link goes inside the aboutLicense message. */
const LICENSE_MARK = '\u0001';

/**
 * About StreamGrab, opened from the bar under every tab. It takes the tab bar's place with a Back
 * button; the Ko-fi panel is its one primary action and stays voluntary (docs/ROADMAP.md "Funding").
 */
export function AboutPage({ onBack }: { onBack: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // A new screen: screen readers and the keyboard start at its title.
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const version = extensionVersion();
  const licenseText = t('aboutLicense', LICENSE_MARK).split(LICENSE_MARK);

  return (
    <>
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 pb-2">
        <button type="button" aria-label={t('commonBack')} title={t('commonBack')} onClick={onBack} className={BUTTON.icon}>
          <Icon name="back" />
        </button>
        <h2 ref={heading} tabIndex={-1} className="text-ui font-semibold text-ink outline-none">
          {t('aboutTitle')}
        </h2>
      </div>

      <main className="min-h-0 flex-1 overflow-y-auto px-4 pb-3">
        <div className="flex items-center gap-3 pt-3">
          <img src="../icons/icon-128.png" alt="" width={44} height={44} className="size-11 shrink-0 rounded-[12px]" />
          <div className="min-w-0">
            <p className="text-wordmark text-ink [font-variation-settings:'opsz'_30]">{EXTENSION_NAME}</p>
            <p className="text-meta text-muted tabular-nums">{version !== '' ? t('aboutVersion', version) : t('aboutChromeExtension')}</p>
          </div>
        </div>
        <p className="mt-3 text-ink">{t('aboutTagline')}</p>

        <section aria-labelledby="support-heading" className="mt-3 rounded-[14px] bg-selected p-3.5">
          <h3 id="support-heading" className="text-[15px] leading-tight font-bold text-ink">
            {t('aboutSupportTitle')}
          </h3>
          <p className="mt-1 text-meta text-ink">{t('aboutSupportText')}</p>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
            <a href={PROJECT_LINKS.donate} target="_blank" rel="noreferrer" className={BUTTON.primary}>
              <Icon name="heart" />
              {t('aboutSupportButton')}
            </a>
            <span className="text-tech text-muted">{t('aboutSupportNote')}</span>
          </div>
        </section>

        <ul className="mt-2 divide-y divide-line">
          {links().map((link) => (
            <li key={link.label}>
              <a href={link.href} target="_blank" rel="noreferrer" className="group flex items-center gap-3 rounded-field py-2">
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold text-ink group-hover:text-primary-text">{link.label}</span>
                  <span className="block truncate text-meta text-muted">{link.detail}</span>
                </span>
                <Icon name="external" className="size-4 text-faint group-hover:text-primary-text" />
              </a>
            </li>
          ))}
        </ul>

        <p className="mt-2 text-tech text-muted">
          {licenseText[0]}
          <a href={PROJECT_LINKS.license} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-ink">
            GPL-3.0-or-later
          </a>
          {licenseText[1]}
        </p>
      </main>
    </>
  );
}
