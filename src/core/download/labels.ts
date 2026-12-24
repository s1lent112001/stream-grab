/** Human-readable quality labels, shared by the popup and task creation. */

export interface QualityLike {
  width?: number | undefined;
  height?: number | undefined;
  frameRate?: number | undefined;
  bandwidth?: number | undefined;
  audioOnly: boolean;
}

/** 5_000_000 → "5.0 Mbps", 800_000 → "800 kbps". */
export function formatBitrate(bitsPerSecond: number): string {
  if (bitsPerSecond >= 1_000_000) return `${(bitsPerSecond / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bitsPerSecond / 1000)} kbps`;
}

/**
 * What a quality is named and compared by (1.6.1): the shorter side of its picture, as players do, so
 * an upright 720 x 1280 is "720p"; the height when the width is not known.
 */
export function shorterSide({ width, height }: { width?: number | undefined; height?: number | undefined }): number | undefined {
  return height !== undefined && width !== undefined && width > 0 ? Math.min(width, height) : height;
}

/** "1080p", "720p60", "Audio only", or the bitrate when no resolution is declared. */
export function variantLabel(variant: QualityLike): string {
  if (variant.audioOnly) return 'Audio only';
  const side = shorterSide(variant);
  if (side !== undefined) {
    const highFrameRate = variant.frameRate !== undefined && variant.frameRate > 31 ? String(Math.round(variant.frameRate)) : '';
    return `${side}p${highFrameRate}`;
  }
  if (variant.bandwidth !== undefined) return formatBitrate(variant.bandwidth);
  return 'Single quality';
}
