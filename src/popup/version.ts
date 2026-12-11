/**
 * The installed version, or '' when the manifest cannot be read (a torn-down context). Read from
 * the manifest (1.4.0): asking the service worker woke it up on every popup open for nothing.
 */
export function extensionVersion(): string {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return '';
  }
}
