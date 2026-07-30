-- Repair swap_archive.side in place.
--
-- WHY
-- Two historical bugs wrote wrong sides, both since fixed in code:
--   1. side was `amount0Out > 0 || amount1Out > 0 ? "buy" : "sell"`, true for every
--      executed swap, so every live-indexed row said "buy".
--   2. For a ~6 minute window (blocks 22906456-22909938, 2026-07-30 01:04-01:10 UTC)
--      the indexer ran with WRAPPED_NATIVE_ADDRESS unset, so baseIsToken0() fell
--      through to `return true` and INVERTED the side on every pool holding the
--      wrapped native as token0 — about 89% of trades on this chain.
--
-- Commit c91b79f documented a DELETE + watermark clear + re-backfill. That is not
-- needed and is worse: it empties the archive while ~2.4M rows are re-derived. The
-- source data is intact (every archive row still has its swaps row), so the side can
-- be recomputed in place with no window where the archive is missing.
--
-- WHY THIS IS SAFE TO APPLY
-- The expression below is the same function as SwapIndexer.baseIsToken0 +
-- toArchive:
--     if (token1 === wnative) return true;   // base = token0 -> amount0Out
--     if (token0 === wnative) return false;  // base = token1 -> amount1Out
--     return true;                           // base = token0 -> amount0Out
--     side = baseOut > 0 ? "buy" : "sell"
-- Measured against the live table on 2026-07-30 it reproduced 1,387,960 rows written
-- by correct code with ZERO disagreements, and the only rows it disagreed with were
-- 1,005,079 attributable to the two bugs above — both error classes ending at the
-- same block, 22909938, where correct code took over. Zero archive rows lack a swaps
-- row, so nothing is left unrepairable.
--
-- NULL note: a missing amount yields NULL, NULL > 0 is NULL, so the CASE takes ELSE
-- and returns "sell" — matching the code, where Number(undefined) is NaN and
-- NaN > 0 is false.
--
-- The UPDATE is self-limiting: `a.side <> c.correct_side` means it can only touch
-- rows that disagree with the current code, so it is idempotent and cannot corrupt
-- rows the running indexer wrote correctly. Run it as one transaction; it either
-- fully applies or fully rolls back.

-- === 0. Set this to the chain's wrapped native, lowercase. ===
\set wnative '0x0bd7d308f8e1639fab988df18a8011f41eacad73'

-- === 1. Backup (skip if swap_archive_side_backup_20260730 already exists). ===
CREATE TABLE IF NOT EXISTS swap_archive_side_backup_20260730 AS
  SELECT tx_hash, log_index, side FROM swap_archive;

-- === 2. Dry run — how many rows would change, and from what to what. ===
WITH computed AS (
  SELECT a.side AS stored,
    CASE WHEN (CASE
        WHEN p.token1 = :'wnative' THEN s.amount0_out
        WHEN p.token0 = :'wnative' THEN s.amount1_out
        ELSE s.amount0_out END)::numeric > 0 THEN 'buy' ELSE 'sell' END AS correct_side
  FROM swap_archive a
  JOIN swaps s ON s.tx_hash = a.tx_hash AND s.log_index = a.log_index
  JOIN pairs p ON p.address = s.pair
)
SELECT stored, correct_side, COUNT(*) FROM computed GROUP BY 1, 2 ORDER BY 1, 2;

-- === 3. Apply. ===
UPDATE swap_archive a
SET side = c.correct_side
FROM (
  SELECT a2.tx_hash, a2.log_index,
    CASE WHEN (CASE
        WHEN p.token1 = :'wnative' THEN s.amount0_out
        WHEN p.token0 = :'wnative' THEN s.amount1_out
        ELSE s.amount0_out END)::numeric > 0 THEN 'buy' ELSE 'sell' END AS correct_side
  FROM swap_archive a2
  JOIN swaps s ON s.tx_hash = a2.tx_hash AND s.log_index = a2.log_index
  JOIN pairs p ON p.address = s.pair
) c
WHERE a.tx_hash = c.tx_hash AND a.log_index = c.log_index AND a.side <> c.correct_side;

-- === 4. Verify — re-run step 2. Expect only stored = correct_side rows. ===

-- === 5. Roll back if step 4 disagrees. ===
-- UPDATE swap_archive a SET side = b.side
-- FROM swap_archive_side_backup_20260730 b
-- WHERE a.tx_hash = b.tx_hash AND a.log_index = b.log_index AND a.side <> b.side;

-- === 6. Once satisfied, drop the backup. ===
-- DROP TABLE swap_archive_side_backup_20260730;
