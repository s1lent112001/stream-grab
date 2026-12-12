import type { Ref } from 'react';
import { EXTENSION_NAME } from '@/shared/constants';
import { t } from '@/shared/i18n/i18n';
import type { ResolvedTheme } from '../theme';
import { extensionVersion } from '../version';
import { BUTTON } from './buttons';
import { ClawMark } from './ClawMark';
import { Icon } from './Icon';

interface HeaderProps {
  /** Móng gắp trong header: điểm đến của hiệu ứng gắp. */
  clawRef?: Ref<SVGSVGElement> | undefined;
  /** Theme đang áp dụng; nút ở góc phải chuyển sang theme còn lại. */
  theme: ResolvedTheme;
  onThemeChange: (theme: ResolvedTheme) => void;
}

export function Header({ clawRef, theme, onThemeChange }: HeaderProps) {
  const version = extensionVersion();
  // Nút cho biết bấm vào sẽ làm gì: đang sáng thì hiện mặt trăng ("Switch to dark theme").
  const next: ResolvedTheme = theme === 'dark' ? 'light' : 'dark';
  const themeLabel = next === 'dark' ? t('headerToDark') : t('headerToLight');
  return (
    // z-10: khi gắp, móng hạ xuống đè lên thanh tab. pr-2.5: biểu tượng trong nút 28 px thẳng lề nội dung 16 px.
    <header className="relative z-10 flex h-[50px] shrink-0 items-center gap-2 pr-2.5 pl-2.5">
      <ClawMark ref={clawRef} />
      <h1 className="text-wordmark text-ink [font-variation-settings:'opsz'_30]">{EXTENSION_NAME}</h1>
      <div className="ml-auto flex items-center gap-1.5 text-meta text-muted">
        {version !== '' && <span className="tabular-nums">v{version}</span>}
      </div>
      <button
        type="button"
        aria-label={themeLabel}
        title={themeLabel}
        onClick={() => {
          onThemeChange(next);
        }}
        className={BUTTON.icon}
      >
        <Icon name={next === 'dark' ? 'moon' : 'sun'} />
      </button>
    </header>
  );
}
