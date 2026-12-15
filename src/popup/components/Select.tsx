import { useState, type ComponentProps } from 'react';
import { Icon } from './Icon';

interface SelectProps extends Omit<ComponentProps<'select'>, 'className'> {
  /** Độ rộng của viên thuốc (vd. `max-w-36`, `w-44`). */
  className?: string;
}

/**
 * Ô chọn dạng viên thuốc (Claw): nền `surface`, cao 30 px, mũi tên riêng thay cho mũi tên của
 * trình duyệt. Vẫn là `<select>` gốc nên bàn phím, nhãn và danh sách lựa chọn giữ nguyên.
 *
 * Vòng focus chỉ dành cho bàn phím: Chrome coi `<select>` mở bằng chuột cũng là `:focus-visible`,
 * nên vòng cam hiện ra khi bấm và có thể sót lại sau khi bấm ra ngoài. Bấm phím thì vòng trở lại.
 */
export function Select({ className = '', children, onPointerDown, onKeyDown, onBlur, ...props }: SelectProps) {
  const [byPointer, setByPointer] = useState(false);
  return (
    <span className={`relative inline-flex shrink-0 ${className}`}>
      <select
        {...props}
        data-pointer={byPointer || undefined}
        onPointerDown={(event) => {
          setByPointer(true);
          onPointerDown?.(event);
        }}
        onKeyDown={(event) => {
          setByPointer(false);
          onKeyDown?.(event);
        }}
        onBlur={(event) => {
          setByPointer(false);
          onBlur?.(event);
        }}
        className="h-[30px] w-full min-w-0 cursor-pointer appearance-none truncate rounded-full bg-surface pr-7 pl-[11px] text-control text-ink transition-colors duration-120 ease-out hover:bg-line data-pointer:outline-none"
      >
        {children}
      </select>
      <Icon name="chevron" className="pointer-events-none absolute top-1/2 right-2.5 size-[13px] -translate-y-1/2 text-muted" />
    </span>
  );
}
