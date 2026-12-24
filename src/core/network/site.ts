import { parse } from 'tldts';
import { parseHttpUrl } from '@/shared/utils/url';

/**
 * Which hosts belong to one owner (1.6.1). Two hosts are one site when they share a registrable domain
 * by the Public Suffix List, its section of shared hosting included: `a.example.com` and
 * `b.example.com` are one site, two customers of `cloudfront.net` or `github.io` are not.
 */

/**
 * Hosts that serve many customers, each under a name of its own, and are not in the list: there every
 * host is a site of its own.
 */
const SHARED_DOMAINS = new Set([
  'aliyuncs.com',
  'b-cdn.net',
  'backblazeb2.com',
  'bcebos.com',
  'cachefly.net',
  'cdn77.org',
  'clouddn.com',
  'cloudflarestorage.com',
  'cloudflarestream.com',
  'contabostorage.com',
  'edgecastcdn.net',
  'fastly.net',
  'filebase.com',
  'footprint.net',
  'gcdn.co',
  'googleapis.com',
  'googleusercontent.com',
  'hwcdn.net',
  'imgix.net',
  'kxcdn.com',
  'llnwd.net',
  'myhuaweicloud.com',
  'myqcloud.com',
  'netdna-ssl.com',
  'nip.io',
  'ovh.net',
  'qiniucdn.com',
  'rackcdn.com',
  'sslip.io',
  'stackpathcdn.com',
  'tumblr.com',
  'wasabisys.com',
  'windows.net',
  'wordpress.com',
  'your-objectstorage.com',
]);

/**
 * The site of a host; undefined when it has none for sure: an address, a name of the local network, a
 * domain that is not in the list, a public suffix itself.
 */
export function siteOf(hostname: string): string | undefined {
  // `example.com.` is another origin than `example.com`, with the same owner: no real link has it.
  if (hostname.endsWith('.')) return undefined;
  const { domain, isIp, isIcann, isPrivate } = parse(hostname, { allowPrivateDomains: true });
  if (isIp === true || domain === null || (isIcann !== true && isPrivate !== true)) return undefined;
  return SHARED_DOMAINS.has(domain) ? hostname : domain;
}

/** Whether a page of `origin` may ask for `url` as for one of its own: the same origin, or the same site over HTTPS. */
export function isSameSite(origin: string | undefined, url: string): boolean {
  const page = parseHttpUrl(origin ?? '');
  const target = parseHttpUrl(url);
  if (!page || !target) return false;
  if (page.origin === target.origin) return true;
  const site = siteOf(page.hostname);
  return page.protocol === 'https:' && target.protocol === 'https:' && site !== undefined && site === siteOf(target.hostname);
}
