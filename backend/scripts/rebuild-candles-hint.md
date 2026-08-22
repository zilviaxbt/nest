# Re-seeding the candles table after the P1 candle-guard fix

Operator note (not a script). The P1 fix stops NEW corruption — out-of-order
open/close overwrites, mixed-unit (native-in-USD) low/high, and Date.now()
timestamps folding replayed history into today's buckets — but rows written
before it keep whatever damage they already have. The existing
`CandleBackfiller` can rebuild them from retained raw swaps.

## What to do

1. Deploy the fix and let the indexer role boot once normally (the boot DDL
   adds the nullable guard columns to `candles` / `pair_hourly` — instant,
   no table rewrite).
2. Stop the indexer role, then clear the backfill gate — **and the walk
   checkpoint with it** — in the meta store. Since the 2026-08-16 migration
   DEX meta lives in **Postgres** (`dex_meta`); the SQLite `meta` table is
   empty and clearing it does nothing:

   ```sql
   -- docker exec -it nest-pg psql -U nest -d nest
   DELETE FROM dex_meta WHERE key IN
     ('candlesBackfilledFromSwapsV2', 'candleBackfillCursorV2');
   ```

   Clearing the cursor matters: the walk checkpoints its position every 25
   pairs (`candleBackfillCursorV2`), and a rebuild resumed against a stale
   cursor would skip everything already walked and silently no-op. (On a
   normal completed pass the backfiller clears the cursor itself; this is
   belt-and-braces for a mid-walk forced rebuild.)

3. Restart the indexer role. `CandleBackfiller.start()` sees the flag unset and
   re-runs in the background.

## What it rebuilds from, exactly

- Source: **retained raw swaps only** (`swaps` table, hot window =
  `SWAP_RETENTION_HOURS`). For every pair with at least one retained swap it
  recomputes all 6 persisted intervals across `swapTimeBounds()` and
  `upsertMany`s the buckets — a full-row REPLACE that also seeds the new
  chain-position guard columns (the rebuild SQL now emits the open/close
  swap's block/log_index, USD-only pricing, USD-only volume).
- Buckets older than the swap retention window are **not touched**: their raw
  swaps are pruned, so pre-fix corruption in those old coarse candles is
  unrecoverable from this path and simply remains as-is.
- Safe to run alongside live ingest: live flushes and the rebuild converge via
  the position guards; overlapping-bucket volume is replaced (not doubled) by
  the rebuild's authoritative upsert.

## Side effects and duration

- While the flag is cleared, **SwapPruner defers all raw-swap pruning**
  (`aggregatesReady()` requires this flag) — deliberate: the rebuild's source
  cannot be pruned out from under it. Expect the swaps table to grow past the
  hot window until the rebuild finishes and re-sets the flag.
- Cost: one windowed aggregate query per pair per interval (6 × pair count)
  over the retained swap window, on the live store. At the current pair count
  expect tens of minutes to a few hours; it runs at background priority and
  logs progress under `candle-backfill` (also visible on the monitoring
  dashboard's backfill tracker).
- On failure it logs and retries on the next restart; the flag is only set
  after a complete pass, so a crash mid-rebuild cannot mark it done.

## pair_hourly (optional)

`pairHourlyBackfilledFromSwaps` gates the analogous `PairHourlyBackfiller`
(source `hourlyBuckets`, also position-seeding now). Clear it in the same way
ONLY if the 24h price-change stats also need re-seeding; it holds the swap
pruner the same way while unset.
