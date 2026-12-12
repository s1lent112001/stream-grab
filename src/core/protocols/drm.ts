import { note, type Note } from '@/shared/i18n/text';
import type { DrmSystem } from '@/core/models/detected-stream';

const DRM_NAMES: Record<Exclude<DrmSystem, 'unknown'>, string> = {
  widevine: 'Widevine',
  playready: 'PlayReady',
  fairplay: 'FairPlay',
  clearkey: 'Clear Key',
};

/** User-facing explanation for DRM-protected streams, which are never downloaded. */
export function describeDrm(systems: readonly DrmSystem[]): Note {
  const names = systems.filter((system) => system !== 'unknown').map((system) => DRM_NAMES[system]);
  return names.length > 0 ? note('errDrm', names.join(' / ')) : note('errDrmUnidentified');
}
