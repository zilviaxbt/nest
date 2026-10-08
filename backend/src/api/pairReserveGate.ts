import type { IngestGap } from "../interfaces";
import type { Pair } from "../types";

/**
 * The confirmed-reserves gate GET /pairs takes (`confirmed=1`), shared by the
 * route that parses it and the service that applies it.
 *
 * A pool's stored reserves are the last ones the indexer saw, and the DeFi LP
 * list ranks pools and quotes deposits from them. The DB itself can tell when
 * they cannot be trusted:
 *
 * - **Self-announced pool.** The pool emitted its own PairCreated, naming
 *   itself as its factory, and answers no pool reads. No factory stands behind
 *   it, and its reserves are whatever its own Sync events claim. On production
 *   on 2026-10-07, such rows showed up to 569 WETH and held none.
 * - **Owed blocks after its last event.** An unresolved ingest gap (pending or
 *   parked) lies after the pool's last recorded block, so a Sync, Burn or Swap
 *   in that range may have changed its reserves unseen. On production on
 *   2026-10-07, 27 official v2 pools showed about 104 WETH each from before
 *   such a range. Their liquidity had been pulled inside it.
 *
 * A confirmed list keeps neither. A gated pool comes back once its range is
 * replayed or it trades after the range. A V3 pool's stored balances are, in
 * addition, only as fresh as V3StateRefresher's last read.
 */

/** The last block any unresolved ingest gap reaches, or null when no block is owed. */
export function owedThroughBlock(gaps: Iterable<Pick<IngestGap, "toBlock">>): number | null {
  let last: number | null = null;
  for (const gap of gaps) {
    if (last === null || gap.toBlock > last) last = gap.toBlock;
  }
  return last;
}

/**
 * Whether the DB can stand behind `pair`'s stored reserves. `owedThrough` is
 * {@link owedThroughBlock} of every unresolved gap. A pool whose last event
 * comes at or before it may have an unseen event in some owed range after
 * that, so the comparison is strict.
 */
export function reservesConfirmed(
  pair: Pick<Pair, "address" | "factory" | "lastBlock">,
  owedThrough: number | null,
): boolean {
  if (pair.factory.toLowerCase() === pair.address.toLowerCase()) return false;
  return owedThrough === null || pair.lastBlock > owedThrough;
}

/**
 * The `confirmed` flag a GET /pairs query names: `1` turns the gate on, and
 * absent, blank or `0` leaves it off. Anything else, including the parameter
 * repeated, is `null` (the route answers 400), so junk values never mint cache
 * entries.
 */
export function parseConfirmedQuery(raw: unknown): boolean | null {
  if (raw === undefined) return false;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === "" || value === "0") return false;
  if (value === "1") return true;
  return null;
}
