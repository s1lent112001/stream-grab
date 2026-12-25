import type { AudioTrackSummary, MediaProtocol, VariantSummary } from '@/core/models/detected-stream';
import type { VideoVariant } from '@/core/models/video-variant';
import type { ResolutionPreference } from '@/shared/settings/settings';
import { shorterSide } from './labels';

export interface VariantRef {
  id: string;
  height?: number | undefined;
  bandwidth?: number | undefined;
}

/**
 * The chosen variant in a (re-)parsed manifest. Variant IDs are positions in
 * the manifest, so when the manifest changed, the variant with the same
 * resolution and bandwidth is used instead; undefined when neither matches.
 */
export function matchVariant(variants: readonly VideoVariant[], wanted: VariantRef): VideoVariant | undefined {
  const known = wanted.height !== undefined || wanted.bandwidth !== undefined;
  const same = (variant: VideoVariant): boolean => variant.height === wanted.height && variant.bandwidth === wanted.bandwidth;
  const byId = variants.find((variant) => variant.id === wanted.id);
  if (byId && (!known || same(byId))) return byId;
  return known ? variants.find(same) : undefined;
}

/**
 * Default selections in the popup. Pure, so the popup and tests share them.
 */

/**
 * Variant matching the preferred resolution: `highest`/`lowest`, or the
 * best variant at or below the preferred resolution ("falls back to the nearest
 * lower one"), by the shorter side of its picture like its name (1.6.1); if
 * every variant is larger, the smallest one. Audio-only
 * variants are only chosen when nothing else exists. `variants` is best first.
 * `soundPending` (1.6.2): a quality without sound counts as one with sound while that is being checked.
 */
export function chooseVariant(
  variants: readonly VariantSummary[],
  preference: ResolutionPreference,
  soundPending = false,
): VariantSummary | undefined {
  const video = variants.filter((variant) => !variant.audioOnly);
  // Without sound only when nothing else exists (1.6.0).
  const withSound = video.filter((variant) => variant.silent !== true || soundPending);
  const candidates = withSound.length > 0 ? withSound : video.length > 0 ? video : [...variants];
  if (candidates.length === 0) return undefined;
  if (preference === 'highest') return candidates[0];
  if (preference === 'lowest') return candidates[candidates.length - 1];

  const target = Number(preference);
  const sized = candidates.filter((variant) => variant.height !== undefined);
  if (sized.length === 0) return candidates[0];
  return sized.find((variant) => (shorterSide(variant) ?? 0) <= target) ?? sized[sized.length - 1];
}

/**
 * Audio tracks preselected for a variant: its default track (or first). None
 * when the variant has no alternative tracks, or for a DASH representation
 * that already carries audio.
 */
export function defaultAudioTracks(
  protocol: MediaProtocol,
  variant: VariantSummary,
  tracks: readonly AudioTrackSummary[],
): string[] {
  if (variant.audioOnly || (protocol === 'dash' && variant.audioCodec !== undefined)) return [];
  const usable = tracks.filter((track) => variant.audioTrackIds.includes(track.id));
  const preferred = usable.find((track) => track.isDefault) ?? usable[0];
  return preferred ? [preferred.id] : [];
}
