/**
 * Recent palette searches — the last few results a user actually opened.
 *
 * Only search-derived rows are recorded (a token, a pair, a pasted address or
 * tx, a full-search fallthrough). Route and action rows are deliberately
 * excluded: the palette already lists every page and command in its empty
 * state, so echoing them back as "recent" would just duplicate the list below.
 *
 * DOM-free apart from localStorage, and every read is defensive — a user with a
 * corrupted or foreign value in this key gets an empty list, never a crash that
 * takes the palette down with it.
 */

export interface RecentSearch {
  /** Stable identity — re-opening the same thing moves it up, never duplicates. */
  key: string;
  /** Primary line, e.g. a token symbol or "0x1234…abcd". */
  label: string;
  /** Optional second line (token name, shortened address). */
  sub?: string;
  /** Where the row went, replayed verbatim on click. */
  href: string;
  /** Route hint shown at the row's right edge, e.g. "/pair". */
  hint?: string;
}

export const RECENT_SEARCH_KEY = "nest-palette-recent";

/** How many entries the palette keeps + shows. */
export const RECENT_LIMIT = 5;

function isEntry(value: unknown): value is RecentSearch {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<RecentSearch>;
  return (
    typeof v.key === "string" &&
    typeof v.label === "string" &&
    typeof v.href === "string" &&
    v.key.length > 0 &&
    v.label.length > 0 &&
    v.href.startsWith("/")
  );
}

/** The stored list, newest first. Always safe to call. */
export function readRecentSearches(): RecentSearch[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCH_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isEntry).slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

/**
 * Record an opened result. Returns the new list so a caller can update state
 * without a second read. De-dupes on `key`, newest first, capped at
 * {@link RECENT_LIMIT}.
 */
export function pushRecentSearch(entry: RecentSearch): RecentSearch[] {
  const next = [entry, ...readRecentSearches().filter((e) => e.key !== entry.key)].slice(
    0,
    RECENT_LIMIT
  );
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(RECENT_SEARCH_KEY, JSON.stringify(next));
    } catch {
      /* private mode / quota — recents are a convenience, never load-bearing */
    }
  }
  return next;
}

/** Forget everything. Returns the (empty) list for symmetry with push. */
export function clearRecentSearches(): RecentSearch[] {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(RECENT_SEARCH_KEY);
    } catch {
      /* ignore */
    }
  }
  return [];
}
