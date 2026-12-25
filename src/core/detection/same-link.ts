/**
 * Which link of a page's own data a loaded file has (1.6.1). A player may add query parameters of its
 * own to the link it was given (a player's id, a time, a retry counter), so the link it asked for is
 * not, letter for letter, the one the page names. Here a loaded link is a named one when host and path
 * are the same and it has every parameter of the named link with the same value. What is added must not
 * be what tells the page's own files apart (`/play` and `/play?id=1`), unless the size of the file proves it.
 *
 * This only says which file the page speaks of. Which other links may be asked for, and how, is
 * decided from the loaded files as before (`linkRule`, `NamedLink`).
 */

/** Links looked at on one path, and parameters of a link: beyond that only the very same link counts, so that a page's answer cannot keep the service worker busy. */
const MAX_ON_PATH = 16;
const MAX_PARAMS = 64;
/** Loaded links compared with one answer: each once, for a tab's files are looked up again at every change of its list. */
const MAX_COMPARED = 1000;

interface NamedKey {
  key: string;
  /** What the page says of the file's size, in each of its lists. */
  bytes: Set<number>;
  params: readonly string[];
  /** The names of `params`. */
  names: readonly string[];
  /** Remembered: `keyOf`. */
  first?: string;
}

/** Host and path, and the parameters, of a `dedupeKey`: a link written in one way, so it can be cut as text. */
function partsOf(key: string): { path: string; params: string[] } {
  const at = key.indexOf('?');
  return at < 0 ? { path: key, params: [] } : { path: key.slice(0, at), params: key.slice(at + 1).split('&') };
}

const nameOf = (param: string): string => param.split('=', 1)[0] ?? '';
const sameSize = (a: NamedKey, b: NamedKey): boolean => [...a.bytes].some((size) => b.bytes.has(size));

/** The links a page names, each by its `dedupeKey`. */
export class NamedLinks {
  readonly #keys = new Map<string, NamedKey>();
  /** By host and path, those with the fewest parameters first. */
  readonly #paths = new Map<string, NamedKey[]>();
  readonly #loaded = new Map<string, string | undefined>();

  constructor(links: Iterable<{ key: string; bytes?: number | undefined }>) {
    for (const { key, bytes } of links) {
      let named = this.#keys.get(key);
      if (!named) {
        const { path, params } = partsOf(key);
        named = { key, bytes: new Set(), params, names: params.map(nameOf) };
        this.#keys.set(key, named);
        const all = this.#paths.get(path) ?? [];
        if (all.length === 0) this.#paths.set(path, all);
        if (params.length <= MAX_PARAMS && all.length <= MAX_ON_PATH) all.push(named);
      }
      if (bytes !== undefined) named.bytes.add(bytes);
    }
    for (const [path, all] of this.#paths) {
      if (all.length > MAX_ON_PATH) this.#paths.delete(path);
      else all.sort((a, b) => a.params.length - b.params.length);
    }
  }

  /** The named links that a link is with nothing or something added, the fewest parameters first. */
  #within({ path, params }: ReturnType<typeof partsOf>): NamedKey[] {
    const all = params.length <= MAX_PARAMS ? this.#paths.get(path) : undefined;
    if (!all) return [];
    const own = new Set(params);
    return all.filter((named) => named.params.every((param) => own.has(param)));
  }

  /**
   * One key for the links the page itself names twice, once as its player asks for them. Only when it
   * gives both the same size: two qualities may differ by a parameter alone.
   */
  keyOf(key: string): string {
    const named = this.#keys.get(key);
    if (!named || named.bytes.size === 0) return key;
    return (named.first ??= this.#within(partsOf(key)).find((other) => sameSize(named, other))?.key ?? key);
  }

  /** The key (`keyOf`) of the named link a loaded file was asked for by; undefined when the page does not name it. */
  loadedAs(key: string, bytes: number | undefined): string | undefined {
    if (this.#keys.has(key)) return this.keyOf(key);
    const asked = `${bytes ?? ''} ${key}`;
    if (this.#loaded.has(asked)) return this.#loaded.get(asked);
    const parts = partsOf(key);
    if (!this.#paths.has(parts.path) || this.#loaded.size >= MAX_COMPARED) return undefined;
    const found = this.withAdded(parts, bytes);
    this.#loaded.set(asked, found);
    return found;
  }

  /** The work `loadedAs` remembers. Not a `#` method: its test counts the calls. */
  private withAdded(parts: ReturnType<typeof partsOf>, bytes: number | undefined): string | undefined {
    const within = this.#within(parts);
    // A size the page gives is exact: the same one is the file, another one is not.
    const like =
      within.findLast((named) => bytes !== undefined && named.bytes.has(bytes)) ??
      within.findLast((named) => (bytes === undefined || named.bytes.size === 0) && !this.#tellsApart(parts, named));
    return like && this.keyOf(like.key);
  }

  /** Whether a link has more than `named` in a parameter that another file of the page has on that path. */
  #tellsApart({ path, params }: ReturnType<typeof partsOf>, named: NamedKey): boolean {
    const own = new Set(named.params);
    const added = new Set(params.filter((param) => !own.has(param)).map(nameOf));
    return (this.#paths.get(path) ?? []).some((other) => other !== named && !sameSize(named, other) && other.names.some((name) => added.has(name)));
  }
}
