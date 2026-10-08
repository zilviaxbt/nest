import type { IngestGapRow } from "../interfaces";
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
 *   such a range. Their liquidity had been pulled inside it. A routine
 *   skip-ahead is left out of this test (see {@link isRoutineSkip}).
 *
 * A confirmed list keeps neither. A gated pool comes back once its range is
 * replayed or it trades after the range. For a V3 pool, last_block says
 * nothing about its balances, because no event writes them: a pool whose last
 * swap reached the DB through replay comes back with the balances read before
 * the range. V3StateRefresher's re-read of the deepest stored V3 pools is what
 * corrects those.
 */

/**
 * How old and how long a pending range may be and still count as a routine
 * skip-ahead. The live tail skips ahead when a slow stretch leaves it more
 * than 1,500 blocks behind: a restart, or a flush that takes 5 to 12 minutes
 * in the daily 07:00-07:50Z host-snapshot window. That range is a few thousand
 * blocks, and GapReplayer drains it ahead of every older range once the tail
 * is back. Two hours covers that window and the drain after it. A range longer
 * than an hour of chain (36,000 blocks at about 10 a second) is an outage, not
 * a skip, and counts at once.
 *
 * The length is the row's as it stands, the blocks still owed: GapReplayer
 * raises from_block as it drains, and ingest_gaps keeps no length from when
 * the range was recorded. So once replay has brought an outage under two
 * hours old down to 36,000 owed blocks, it is left out like a skip of that
 * size, until it is replayed or turns two hours old. Counting it until it is
 * replayed would need that recorded length stored, a schema change.
 */
export const ROUTINE_SKIP_MAX_AGE_SECONDS = 2 * 60 * 60;
export const ROUTINE_SKIP_MAX_BLOCKS = 36_000;

/**
 * Whether the gate leaves `gap` out as a routine skip-ahead: pending, recorded
 * less than {@link ROUTINE_SKIP_MAX_AGE_SECONDS} ago, and with at most
 * {@link ROUTINE_SKIP_MAX_BLOCKS} blocks still owed. Its blocks are owed the
 * way the live tail's own lag is. Counted, it gated every pool not traded
 * since the skip: a build just after one could list nothing at all, and while
 * GapReplayer was busy with a long range the list held only pools traded
 * since. The cost is that a pool drained inside such a range keeps its old
 * reserves until the range is replayed or ages past the limit.
 */
export function isRoutineSkip(gap: IngestGapRow, nowSec: number): boolean {
  return (
    gap.status === "pending" &&
    nowSec - gap.createdTs < ROUTINE_SKIP_MAX_AGE_SECONDS &&
    gap.toBlock - gap.fromBlock + 1 <= ROUTINE_SKIP_MAX_BLOCKS
  );
}

/**
 * The last block any unresolved ingest gap reaches, routine skips aside
 * ({@link isRoutineSkip} at `nowSec`), or null when no such block is owed.
 */
export function owedThroughBlock(gaps: Iterable<IngestGapRow>, nowSec: number): number | null {
  let last: number | null = null;
  for (const gap of gaps) {
    if (isRoutineSkip(gap, nowSec)) continue;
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
