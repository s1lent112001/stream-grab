/**
 * 1536 → "1.5 KB", 3_500_000 → "3.3 MB" (binary units, as file managers show). `decimal` writes
 * the one-decimal number: the popup passes the language's own (`formatSize` in i18n.ts).
 */
export function formatBytes(bytes: number, decimal: (value: number) => string = (value) => value.toFixed(1)): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? Math.round(value) : decimal(value)} ${units[unit] ?? 'TB'}`;
}
