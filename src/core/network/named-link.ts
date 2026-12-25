/**
 * How the extension asks for a link that only a page's own data names (1.6.1). The page may name any
 * address of its video's site, so such a request carries no cookies unless the link is of the page's
 * own site, and follows no redirect: a server may send on to any address, with the cookies of that
 * one. The same for a check, a download, Resume and Retry. Never handed to Chrome's own download,
 * which does both.
 *
 * `omit`: without cookies. `include`: of the page's own site, asked for as the page itself could.
 */
export type NamedLink = 'omit' | 'include';

/** The part of a request that says so; a link the player itself used is asked for as ever. */
export function linkRequest(named: NamedLink | undefined): { credentials: 'omit' | 'include'; redirect: 'manual' | 'follow' } {
  return named === undefined ? { credentials: 'include', redirect: 'follow' } : { credentials: named === 'include' ? 'include' : 'omit', redirect: 'manual' };
}

/** The answer sends on to another address: Chrome gives a manual redirect without its status. */
export const isRedirect = (response: Pick<Response, 'type' | 'status'>): boolean =>
  response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304);

/** Read back from a message or storage: anything unexpected is the stricter one, never an ordinary link. */
export const parseNamedLink = (raw: unknown): NamedLink | undefined => (raw === undefined ? undefined : raw === 'include' ? 'include' : 'omit');
