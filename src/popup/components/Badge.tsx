import type { ReactNode } from 'react';
import type { ProgressiveContainer, TaskProtocol } from '@/core/models/detected-stream';
import { t, type MessageKey } from '@/shared/i18n/i18n';
import type { Tone } from '../format';

/** Ánh xạ `Tone` sang token Claw (docs/DESIGN.md, "Color tokens"). */
const TONE_CLASSES: Record<Tone, string> = {
  neutral: 'bg-surface text-muted',
  progress: 'bg-selected text-primary-text',
  accent: 'bg-merge-surface text-merge-text',
  success: 'bg-success-surface text-success',
  warning: 'bg-warning-surface text-warning',
  danger: 'bg-danger-surface text-danger',
};

/** Chip trạng thái: viên thuốc cao 20 px. Màu không bao giờ là tín hiệu duy nhất: chip luôn có chữ. */
export function Badge({ tone, children, title }: { tone: Tone; children: ReactNode; title?: string | undefined }) {
  return (
    <span
      title={title}
      className={`inline-flex h-5 shrink-0 items-center rounded-full px-2 align-middle text-tech font-semibold whitespace-nowrap ${TONE_CLASSES[tone]}`}
    >
      {children}
    </span>
  );
}

const PROTOCOL_NAMES: Record<TaskProtocol, MessageKey> = {
  hls: 'protoHls',
  dash: 'protoDash',
  progressive: 'protoFile',
  player: 'protoPlayer',
  files: 'protoFile',
};
const CONTAINER_LABELS: Record<ProgressiveContainer, string> = { mp4: 'MP4', webm: 'WebM' };

/**
 * Tên giao thức ("HLS", "DASH"; file progressive: "MP4", "WebM"). Không còn là nhãn màu: chỉ là chữ
 * trong dòng kỹ thuật hoặc bảng Options, kế thừa cỡ và màu của dòng đó, giữ tooltip tên đầy đủ.
 */
export function ProtocolBadge({ protocol, container }: { protocol: TaskProtocol; container?: ProgressiveContainer | undefined }) {
  const file = protocol === 'progressive' || protocol === 'files';
  const label = file ? (container ? CONTAINER_LABELS[container] : t('protoLabelFile')) : protocol === 'player' ? t('protoLabelRecorded') : protocol.toUpperCase();
  const title = file && container ? t('protoFileContainer', CONTAINER_LABELS[container]) : t(PROTOCOL_NAMES[protocol]);
  return (
    <span title={title} className="shrink-0">
      {label}
    </span>
  );
}
