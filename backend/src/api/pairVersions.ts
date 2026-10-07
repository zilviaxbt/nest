import type { Pair, PairVersion } from "../types";

/**
 * The pair-version filter GET /pairs takes (`versions=v2,v3`), shared by the
 * route that parses it and the service that applies it and keys its cache on
 * it, so the two can never disagree about what a filter means.
 */

/** Every AMM family a pair DTO reports, in the order a canonical filter lists them. */
export const PAIR_VERSIONS: readonly PairVersion[] = ["v2", "v3", "v4"];

function isPairVersion(value: string): value is PairVersion {
  return (PAIR_VERSIONS as readonly string[]).includes(value);
}

/**
 * The version a pair DTO reports for `pair`. A filter keeps a row by this same
 * mapping, so it keeps exactly the rows that carry a version it names.
 */
export function pairDtoVersion(pair: Pick<Pair, "version">): PairVersion {
  return pair.version === "v3" ? "v3" : pair.version === "v4" ? "v4" : "v2";
}

/**
 * A version filter in canonical form: fixed order, no repeats. Equivalent
 * filters therefore share one cache entry.
 *
 * - `undefined` means no filter. That is the result when nothing is named, and
 *   also when all three versions are, so an all-versions filter shares the
 *   unfiltered entry.
 * - An empty array means the filter keeps nothing. That is the result when
 *   only unknown values are named. A filter never widens to every version.
 */
export function canonicalPairVersions(
  versions: readonly string[] | undefined,
): PairVersion[] | undefined {
  if (!versions || versions.length === 0) return undefined;
  const named = new Set(versions);
  const canonical = PAIR_VERSIONS.filter((v) => named.has(v));
  return canonical.length === PAIR_VERSIONS.length ? undefined : canonical;
}

/**
 * The filter a GET /pairs query names, in canonical form.
 *
 * Accepts `versions=v2,v3`, the parameter repeated, any case, and stray commas.
 * Absent or blank means no filter, as a blank `limit` means the default.
 *
 * Returns `null` (the route answers 400) for anything outside v2, v3 and v4, or
 * for a value that is not a string. Dropping an unknown term instead could widen
 * the filter: a query naming only unknown versions would come back unfiltered,
 * v4 included. Refusing also stops junk values from minting cache entries.
 */
export function parsePairVersionsQuery(raw: unknown): PairVersion[] | undefined | null {
  if (raw === undefined) return undefined;
  const parts: unknown[] = Array.isArray(raw) ? raw : [raw];
  const named: PairVersion[] = [];
  for (const part of parts) {
    if (typeof part !== "string") return null;
    for (const term of part.split(",")) {
      const value = term.trim().toLowerCase();
      if (value === "") continue;
      if (!isPairVersion(value)) return null;
      named.push(value);
    }
  }
  return canonicalPairVersions(named);
}
