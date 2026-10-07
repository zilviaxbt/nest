-- =============================================================================
-- Nest DEX — PostgreSQL schema (DEX analytics migration target)
--
-- Product data for the DEX: tokens, pairs, swaps, OHLC candles, hourly rollups,
-- screener listings, launches, the per-pair top-trader rollup, and the permanent
-- compact swap archive. Applied by PgDatabase on startup when DEX_DB_BACKEND=
-- postgres (idempotent CREATE ... IF NOT EXISTS). Keep in sync with the DEX
-- tables in backend/src/database/Database.ts.
--
-- Type mapping (SQLite -> Postgres): TEXT->TEXT, block/ts/count INTEGER->BIGINT,
-- log_index/decimals/interval_sec INTEGER->INTEGER, REAL->DOUBLE PRECISION,
-- uint256 amounts->TEXT (parsed in app). DEX watermarks/flags live in `dex_meta`
-- below (named to avoid colliding with the explorer's `meta` when both schemas
-- share one database).
-- =============================================================================

-- DEX indexer bookkeeping: LogPoller watermarks, backfill flags, archive floor.
-- Moved here from the SQLite `meta` table so a watermark commits into the SAME
-- WAL stream as the swap data it attests to: with synchronous_commit=off a
-- crash can only lose a WAL *suffix*, so it can never keep a watermark whose
-- data vanished (the durability inversion the SQLite split allowed). Seeded
-- once from SQLite on indexer boot (see migrateDexMetaToPg; marker key
-- `dex_meta:migrated`).
CREATE TABLE IF NOT EXISTS dex_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  address           TEXT PRIMARY KEY,
  symbol            TEXT NOT NULL,
  name              TEXT NOT NULL,
  decimals          INTEGER NOT NULL,
  total_supply      TEXT NOT NULL DEFAULT '0',
  first_seen_block  BIGINT NOT NULL,
  logo_url          TEXT,
  -- Epoch seconds of the last DexScreener logo attempt (hit or definitive
  -- miss). Persistent negative cache: the enricher's in-memory attempted set
  -- forgot every miss on restart, so each process life re-ground the same
  -- logo-less tokens before reaching untried ones (2026-08-21, 16% listed
  -- coverage). NULL = never tried; transient failures (429/5xx) do NOT stamp.
  logo_checked_at   BIGINT
);
CREATE INDEX IF NOT EXISTS idx_tokens_upper_symbol ON tokens (upper(left(symbol, 32)));

ALTER TABLE tokens ADD COLUMN IF NOT EXISTS logo_checked_at BIGINT;

CREATE TABLE IF NOT EXISTS pairs (
  address         TEXT PRIMARY KEY,
  token0          TEXT NOT NULL,
  token1          TEXT NOT NULL,
  factory         TEXT NOT NULL,
  created_block   BIGINT NOT NULL,
  reserve0        TEXT NOT NULL DEFAULT '0',
  reserve1        TEXT NOT NULL DEFAULT '0',
  version         TEXT NOT NULL DEFAULT 'v2',
  sqrt_price_x96  TEXT,
  -- Hundredths of a basis point (3000 = 0.30%). Nullable: rows written before this
  -- column existed have no tier, and backfilling would cost an RPC read per pair.
  fee_tier        INTEGER,
  -- V4 only: full 32-byte PoolId (address holds its 20-byte prefix). NULL for v2/v3.
  pool_id         TEXT,
  last_block      BIGINT NOT NULL DEFAULT 0,
  last_ts         BIGINT NOT NULL DEFAULT 0
);
-- Applied separately so an existing deployment picks the column up on boot; the
-- CREATE TABLE above only runs on a fresh database.
ALTER TABLE pairs ADD COLUMN IF NOT EXISTS fee_tier INTEGER;
-- V4 singleton pools: full 32-byte PoolId behind the synthetic 20-byte address.
ALTER TABLE pairs ADD COLUMN IF NOT EXISTS pool_id TEXT;
CREATE INDEX IF NOT EXISTS idx_pairs_token0 ON pairs(token0);
CREATE INDEX IF NOT EXISTS idx_pairs_token1 ON pairs(token1);

CREATE TABLE IF NOT EXISTS swaps (
  id             TEXT PRIMARY KEY,
  pair           TEXT NOT NULL,
  block          BIGINT NOT NULL,
  ts             BIGINT NOT NULL,
  tx_hash        TEXT NOT NULL,
  log_index      INTEGER NOT NULL,
  sender         TEXT NOT NULL,
  recipient      TEXT NOT NULL,
  amount0_in     TEXT NOT NULL,
  amount1_in     TEXT NOT NULL,
  amount0_out    TEXT NOT NULL,
  amount1_out    TEXT NOT NULL,
  price          DOUBLE PRECISION,
  price_usd      DOUBLE PRECISION,
  amount_native  DOUBLE PRECISION,
  amount_usd     DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_swaps_pair_ts ON swaps(pair, ts);
CREATE INDEX IF NOT EXISTS idx_swaps_ts ON swaps(ts);
CREATE INDEX IF NOT EXISTS idx_swaps_recipient_ts ON swaps(recipient, ts);
CREATE INDEX IF NOT EXISTS idx_swaps_sender_ts ON swaps(sender, ts);
-- Alerts evaluator stream tail (listByBlockRange) — block-window scans.
CREATE INDEX IF NOT EXISTS idx_swaps_block ON swaps(block);

CREATE TABLE IF NOT EXISTS launches (
  token               TEXT PRIMARY KEY,
  deployer            TEXT NOT NULL,
  pool                TEXT NOT NULL,
  pair_token          TEXT NOT NULL,
  factory             TEXT NOT NULL,
  block               BIGINT NOT NULL,
  ts                  BIGINT NOT NULL,
  tx_hash             TEXT NOT NULL,
  initial_buy_amount  TEXT NOT NULL DEFAULT '0'
);
-- Wall-clock ms at which OUR writer first inserted this launch row — the
-- detection receipt (services/launchReceipts.ts). Nullable and NEVER
-- backfilled: rows written before this column existed carry no receipt, and a
-- synthetic value would be a fabricated number.
ALTER TABLE launches ADD COLUMN IF NOT EXISTS first_seen_ms BIGINT;
-- LaunchImageJob calldata-scan stamp: non-NULL = this launch's creation
-- calldata was scanned for an IPFS image source. The verdict is final
-- (calldata is immutable); NULL rows are the job's queue.
ALTER TABLE launches ADD COLUMN IF NOT EXISTS image_scan_ts BIGINT;
CREATE INDEX IF NOT EXISTS idx_launches_ts ON launches(ts DESC);
-- Alerts evaluator launch-stream tail (listByBlockRange) — block-window scans.
CREATE INDEX IF NOT EXISTS idx_launches_block ON launches(block);

-- Chain-position guards (open_block/open_log_index/close_block/close_log_index):
-- record which swap set `open` / `close` so the batched upsert can settle them
-- by CHAIN ORDER instead of write order — GapReplayer and the backward history
-- backfill legitimately deliver batches out of chain order, and last-write-wins
-- let a replayed old batch permanently overwrite the true close. NULL guard =
-- "position unknown" (row written before the guards existed, or rebuilt from a
-- source without positions): the first position-carrying write claims that side.
CREATE TABLE IF NOT EXISTS candles (
  pair             TEXT NOT NULL,
  interval_sec     INTEGER NOT NULL,
  time             BIGINT NOT NULL,
  open             DOUBLE PRECISION NOT NULL,
  high             DOUBLE PRECISION NOT NULL,
  low              DOUBLE PRECISION NOT NULL,
  close            DOUBLE PRECISION NOT NULL,
  volume           DOUBLE PRECISION NOT NULL DEFAULT 0,
  open_block       BIGINT,
  open_log_index   INTEGER,
  close_block      BIGINT,
  close_log_index  INTEGER,
  PRIMARY KEY (pair, interval_sec, time)
);
-- Applied separately so an existing populated deployment picks the guards up on
-- boot (the CREATE TABLE above only runs on a fresh database). Nullable with no
-- default: a metadata-only ALTER — instant, no table rewrite. Existing rows
-- start NULL = unknown position (see the guard comment above).
ALTER TABLE candles ADD COLUMN IF NOT EXISTS open_block BIGINT;
ALTER TABLE candles ADD COLUMN IF NOT EXISTS open_log_index INTEGER;
ALTER TABLE candles ADD COLUMN IF NOT EXISTS close_block BIGINT;
ALTER TABLE candles ADD COLUMN IF NOT EXISTS close_log_index INTEGER;
-- idx_candles_pair_interval_time removed 2026-08-15: column-for-column duplicate
-- of the PK (btree serves DESC by scanning backward) — 620 MB of write cost on
-- the hottest DEX table for reads the PK already answers. Dropped CONCURRENTLY.
-- Serves the fine-candle prune (interval_sec IN (...) AND time < cutoff). The
-- remaining candle index leads with pair, which forced the prune to full-scan.
CREATE INDEX IF NOT EXISTS idx_candles_interval_time ON candles(interval_sec, time);

-- Same chain-position guards as candles, protecting price_open/price_close.
CREATE TABLE IF NOT EXISTS pair_hourly (
  pair             TEXT NOT NULL,
  hour             BIGINT NOT NULL,
  volume_usd       DOUBLE PRECISION NOT NULL DEFAULT 0,
  volume_native    DOUBLE PRECISION NOT NULL DEFAULT 0,
  tx_count         BIGINT NOT NULL DEFAULT 0,
  price_open       DOUBLE PRECISION,
  price_close      DOUBLE PRECISION,
  open_block       BIGINT,
  open_log_index   INTEGER,
  close_block      BIGINT,
  close_log_index  INTEGER,
  PRIMARY KEY (pair, hour)
);
-- Boot-time upgrade for existing deployments — same instant nullable-ALTER
-- rationale as the candles guards above; existing rows start NULL = unknown.
ALTER TABLE pair_hourly ADD COLUMN IF NOT EXISTS open_block BIGINT;
ALTER TABLE pair_hourly ADD COLUMN IF NOT EXISTS open_log_index INTEGER;
ALTER TABLE pair_hourly ADD COLUMN IF NOT EXISTS close_block BIGINT;
ALTER TABLE pair_hourly ADD COLUMN IF NOT EXISTS close_log_index INTEGER;
CREATE INDEX IF NOT EXISTS idx_pair_hourly_hour ON pair_hourly(hour DESC);
CREATE INDEX IF NOT EXISTS idx_pair_hourly_hour_pair ON pair_hourly(hour DESC, pair);

CREATE TABLE IF NOT EXISTS pair_stats_24h (
  pair           TEXT PRIMARY KEY,
  volume_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
  volume_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
  tx_count       BIGINT NOT NULL DEFAULT 0,
  price_open     DOUBLE PRECISION,
  price_close    DOUBLE PRECISION,
  updated_at     BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS token_listings (
  address            TEXT PRIMARY KEY,
  primary_pool       TEXT NOT NULL,
  volume_24h_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
  volume_24h_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
  txns_24h           BIGINT NOT NULL DEFAULT 0,
  price_change_24h   DOUBLE PRECISION,
  liquidity_usd      DOUBLE PRECISION,
  pair_count         BIGINT NOT NULL DEFAULT 0,
  last_ts            BIGINT NOT NULL DEFAULT 0,
  updated_at         BIGINT NOT NULL DEFAULT 0,
  liquidity_native   DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_token_listings_volume ON token_listings(volume_24h_native DESC);
-- Liquidity in NATIVE units (Σ 2 × WETH reserve), converted to USD at READ
-- time with the rate the rebuild records in dex_meta `listings:eth_usd` in the
-- same commit (listingRebuildSql.ts). Stored as USD, every ETH/USD tick changed
-- every row: 525M non-HOT updates in 16 days on ~298k rows for ~3k tokens that
-- actually trade. liquidity_usd stays, written as native × rate whenever a row
-- changes, for readers that predate this column. Nullable, no default: a
-- metadata-only ALTER (brief ACCESS EXCLUSIVE, no rewrite); existing rows start
-- NULL and read their stored liquidity_usd until the next rebuild fills them.
-- ROLLBACK NOTE (mixed versions): the recorded rate is stamped with the
-- writer's own `now`, the same value it writes into updated_at, and a reader
-- serves native × rate for a row only while that row's updated_at <= the stamp
-- (listingRebuildSql.ts, LISTING_LIQUIDITY_USD_PG). A pre-change indexer
-- (rolled back alone, or a deploy whose nodebox step failed) compares USD, so
-- every row it rewrites gets a newer updated_at and reads the fresh
-- liquidity_usd it wrote at once; rows it never touched keep a current native
-- value and read native × the stamped rate. Nothing freezes, and the next
-- new-code rebuild re-stamps. There is no age limit: while rebuilds are
-- skipped (no ETH/USD reference, node frozen) every row reads the last good
-- rate. To make every reader serve the stored liquidity_usd at once:
--   DELETE FROM dex_meta WHERE key = 'listings:eth_usd';
-- The next new-code rebuild re-stamps and readers return to native × rate.
-- The other direction needs an ORDER. Pre-change READERS (api, explorer) read
-- liquidity_usd directly, and this writer leaves it at each dormant row's
-- last-change rate, so pre-change readers beside this writer show dormant
-- tokens' liquidity at stale rates. Roll the nodebox indexer back FIRST and
-- let its first "Rebuilt token listings" line land (it rewrites every drifted
-- row), THEN the box roles: the reverse of deploy-backend.sh's order. If the
-- box roles end up rolled back while this writer still runs, roll the nodebox
-- back too; until then this one-shot refresh corrects the stored column
-- (check the dex_meta value has the '<rate>@<epoch>' shape first):
--   UPDATE token_listings t SET liquidity_usd = t.liquidity_native * r.rate
--     FROM (SELECT split_part(value, '@', 1)::float8 AS rate FROM dex_meta
--            WHERE key = 'listings:eth_usd') r
--    WHERE t.liquidity_native IS NOT NULL
--      AND t.liquidity_usd IS DISTINCT FROM t.liquidity_native * r.rate;
ALTER TABLE token_listings ADD COLUMN IF NOT EXISTS liquidity_native DOUBLE PRECISION;
-- The liquidity_usd sort index (idx_token_listings_liquidity) is no longer
-- created: the sort moved to liquidity_native below. It is deliberately NOT
-- dropped here either — a boot-time DROP would make every later boot of
-- pre-change code (a rollback) rebuild it with a plain CREATE INDEX inside this
-- file's locked transaction. Drop it BY HAND once every role (the nodebox
-- indexer and the box roles) runs this code, outside the 00:30-05:45Z window:
--   DROP INDEX CONCURRENTLY IF EXISTS idx_token_listings_liquidity;
-- Until then it costs a write per changed row and keeps the rate-only updates
-- of traded rows non-HOT (it had zero scans on 09-30, so nothing reads it).
-- Rolling back past this code AFTER that drop: pre-build it first,
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_listings_liquidity
--     ON token_listings(liquidity_usd DESC);
-- The screener's liquidity sort moves to the native column (same order under
-- one rate), NULLS LAST like the sort itself (ORDER BY liquidity_native DESC
-- NULLS LAST, liquidity_usd DESC NULLS LAST): a native-less row must not take
-- the top slots. OPERATOR NOTE: this is boot DDL, and on the live store the
-- build reads the whole ~1.7 GB heap while this file's ONE implicit transaction
-- holds the ACCESS EXCLUSIVE locks its ALTERs took (tokens, pairs, candles,
-- pair_hourly, token_listings, ...) — ingest and the screener would stall for
-- the build. BUILD IT BY HAND FIRST, outside the 00:30-05:45Z dump window:
--   SET lock_timeout = '3s';  -- the ALTER only; retry if it times out
--   ALTER TABLE token_listings ADD COLUMN IF NOT EXISTS liquidity_native DOUBLE PRECISION;
--   RESET lock_timeout;       -- never on the concurrent build
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_token_listings_liquidity_native
--     ON token_listings(liquidity_native DESC NULLS LAST);
-- after which this CREATE INDEX is a no-op and the ALTER is the same brief
-- lock-only no-op as every other ALTER in this file. Check the definition
-- (pg_indexes.indexdef must end "DESC NULLS LAST"): an index already built
-- under this name from an earlier recipe without NULLS LAST must be dropped
-- CONCURRENTLY and rebuilt, or the sort cannot use it. Fresh installs: instant.
CREATE INDEX IF NOT EXISTS idx_token_listings_liquidity_native ON token_listings(liquidity_native DESC NULLS LAST);
-- One-time cleanup: the pre-2026-08 refresh rebuilt token_listings through a
-- DROP/CREATE/rename shadow table every ~30s (retired for in-place upserts —
-- steady-state DDL churn, audit finding #9). A crash mid-refresh could leave
-- the shadow behind; drop it here so it can't shadow anything again.
DROP TABLE IF EXISTS token_listings_shadow;

-- Persistent per-pair / per-trader rollup (top-trader leaderboards).
CREATE TABLE IF NOT EXISTS pair_trader_stats (
  pair             TEXT NOT NULL,
  trader           TEXT NOT NULL,
  buy_volume_usd   DOUBLE PRECISION NOT NULL DEFAULT 0,
  sell_volume_usd  DOUBLE PRECISION NOT NULL DEFAULT 0,
  buy_count        BIGINT NOT NULL DEFAULT 0,
  sell_count       BIGINT NOT NULL DEFAULT 0,
  net_native       DOUBLE PRECISION NOT NULL DEFAULT 0,
  first_ts         BIGINT NOT NULL DEFAULT 0,
  last_ts          BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (pair, trader)
);
CREATE INDEX IF NOT EXISTS idx_pair_trader_vol
  ON pair_trader_stats(pair, ((buy_volume_usd + sell_volume_usd)) DESC);

-- Per-(trader, pair) clamp-PnL accumulators (owner oversell ruling
-- 2026-08-23): tracked inventory floors at zero, sells realize only on the
-- covered portion at lifetime average cost. ORDER-SENSITIVE — writers read
-- rows, apply swaps chain-ordered in memory, upsert whole rows. Quantities
-- are raw base-token units (scale cancels in the realized formula). Fed at
-- ingest atomically with the swap insert; seeded from swap_archive by
-- scripts/seed-trader-pnl.mjs. This is the verified-PnL backbone of the Top
-- Traders board.
CREATE TABLE IF NOT EXISTS trader_pnl (
  trader        TEXT NOT NULL,
  -- The traded TOKEN, not a pool: a coin is one position across all of its
  -- v2/v3/v4 pools (owner ruling 2026-08-23). Per-pool basis would let a cheap
  -- fill on one pool cover a sell on another, and would disagree with the
  -- wallet pages over the same trader.
  token         TEXT NOT NULL,
  bought_qty    DOUBLE PRECISION NOT NULL DEFAULT 0,
  bought_usd    DOUBLE PRECISION NOT NULL DEFAULT 0,
  sold_qty      DOUBLE PRECISION NOT NULL DEFAULT 0,
  sold_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
  position_qty  DOUBLE PRECISION NOT NULL DEFAULT 0,
  realized_pnl  DOUBLE PRECISION NOT NULL DEFAULT 0,
  trade_count   BIGINT NOT NULL DEFAULT 0,
  -- Of trade_count, those that carried a usable USD amount AND price and so
  -- scored. An unpriced swap scores nothing and its own result, a gain or a
  -- loss, is unknown; an unpriced sell also retires position_qty into
  -- retired_qty (below). The board states this coverage rather than implying
  -- it replayed every trade.
  priced_trade_count BIGINT NOT NULL DEFAULT 0,
  -- Chain watermark: the newest block applied here. The clamp is
  -- order-sensitive and GapReplayer feeds replayed (older) swaps through the
  -- live pipeline, so anything at or below this is refused rather than
  -- applied out of order — applying it could realize against basis that did
  -- not exist yet, i.e. invent profit.
  last_block    BIGINT NOT NULL DEFAULT 0,
  -- Set when such a swap was refused: this row is missing trades and
  -- understates. A full re-seed replays the archive in order and clears it.
  stale         BOOLEAN NOT NULL DEFAULT FALSE,
  first_ts      BIGINT NOT NULL DEFAULT 0,
  last_ts       BIGINT NOT NULL DEFAULT 0,
  -- Inventory an unpriced sell retired (amendment 2026-10-07): the clamp
  -- cannot size such a sell, so it moves the whole tracked position here. A
  -- later sell position_qty cannot cover draws on it at lifetime average cost
  -- and realizes a LOSS, never a gain, so retirement can only lower
  -- realized_pnl against the 2026-08-23 rule over the same trades. Whether it
  -- is still held is unknown. Last, as the upgrade ALTER below appends it.
  retired_qty   DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (trader, token)
);
-- Additive for anyone who created trader_pnl before these were tracked.
ALTER TABLE trader_pnl ADD COLUMN IF NOT EXISTS priced_trade_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE trader_pnl ADD COLUMN IF NOT EXISTS last_block BIGINT NOT NULL DEFAULT 0;
ALTER TABLE trader_pnl ADD COLUMN IF NOT EXISTS stale BOOLEAN NOT NULL DEFAULT FALSE;
-- Accounting basis changed from per-pool to per-token (owner ruling
-- 2026-08-23). A `pair`-keyed table holds a DIFFERENT quantity under the same
-- column names, so it is dropped rather than migrated: the seed rebuilds it
-- from the archive in minutes, and the board stays withheld until it does.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'trader_pnl' AND column_name = 'pair'
  ) THEN
    DROP TABLE trader_pnl;
    DELETE FROM dex_meta WHERE key = 'traderPnlSeededThroughBlock';
    -- trader_leaderboard is DERIVED from the rows just dropped, and the read
    -- path serves it with NO seeded check. Leaving it populated publishes
    -- per-pool aggregates under token-labelled columns — "Tokens up" computed
    -- from pool win/loss counts, PnL on the abandoned basis — while every
    -- drill-down reads the now-empty trader_pnl and comes back blank. Large
    -- numbers with no receipts is the one thing this product cannot show.
    -- Guarded because this block runs before the table's CREATE below.
    IF to_regclass('public.trader_leaderboard') IS NOT NULL THEN
      DELETE FROM trader_leaderboard;
    END IF;
    CREATE TABLE trader_pnl (
      trader        TEXT NOT NULL,
      token         TEXT NOT NULL,
      bought_qty    DOUBLE PRECISION NOT NULL DEFAULT 0,
      bought_usd    DOUBLE PRECISION NOT NULL DEFAULT 0,
      sold_qty      DOUBLE PRECISION NOT NULL DEFAULT 0,
      sold_usd      DOUBLE PRECISION NOT NULL DEFAULT 0,
      position_qty  DOUBLE PRECISION NOT NULL DEFAULT 0,
      realized_pnl  DOUBLE PRECISION NOT NULL DEFAULT 0,
      trade_count   BIGINT NOT NULL DEFAULT 0,
      priced_trade_count BIGINT NOT NULL DEFAULT 0,
      last_block    BIGINT NOT NULL DEFAULT 0,
      stale         BOOLEAN NOT NULL DEFAULT FALSE,
      first_ts      BIGINT NOT NULL DEFAULT 0,
      last_ts       BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (trader, token)
    );
  END IF;
END $$;
-- After the block above so it also covers a table that block just recreated.
-- A constant default makes this a catalog-only change, no table rewrite.
ALTER TABLE trader_pnl ADD COLUMN IF NOT EXISTS retired_qty DOUBLE PRECISION NOT NULL DEFAULT 0;

-- The refreshed global Top Traders board (TraderLeaderboardJob rewrites it
-- wholesale on a timer — API reads NEVER scan trader_pnl). Eligibility
-- floors applied at refresh keep it honest and small.
CREATE TABLE IF NOT EXISTS trader_leaderboard (
  trader        TEXT PRIMARY KEY,
  realized_pnl  DOUBLE PRECISION NOT NULL,
  volume_usd    DOUBLE PRECISION NOT NULL,
  trade_count   BIGINT NOT NULL,
  priced_trade_count BIGINT NOT NULL DEFAULT 0,
  token_count   BIGINT NOT NULL,
  win_tokens    BIGINT NOT NULL,
  loss_tokens   BIGINT NOT NULL,
  -- Lifetime span: the automated-wallet filter's sustained-rate rule reads
  -- trades over active days. 0 = row predates the column; the rule skips it.
  first_ts      BIGINT NOT NULL DEFAULT 0,
  last_ts       BIGINT NOT NULL,
  computed_ts   BIGINT NOT NULL
);
ALTER TABLE trader_leaderboard ADD COLUMN IF NOT EXISTS priced_trade_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE trader_leaderboard ADD COLUMN IF NOT EXISTS first_ts BIGINT NOT NULL DEFAULT 0;
-- Renamed with the per-token basis; the counts now mean tokens, not pools.
-- Guarded: a bare RENAME is not idempotent and would fail every boot after
-- the first, taking the whole schema application down with it.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'trader_leaderboard' AND column_name = 'pair_count'
  ) THEN
    ALTER TABLE trader_leaderboard RENAME COLUMN pair_count TO token_count;
    ALTER TABLE trader_leaderboard RENAME COLUMN win_pairs TO win_tokens;
    ALTER TABLE trader_leaderboard RENAME COLUMN loss_pairs TO loss_tokens;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_trader_leaderboard_pnl
  ON trader_leaderboard(realized_pnl DESC);

-- Permanent compact swap archive (never pruned) for full history.
CREATE TABLE IF NOT EXISTS swap_archive (
  tx_hash        TEXT NOT NULL,
  log_index      INTEGER NOT NULL,
  pair           TEXT NOT NULL,
  trader         TEXT NOT NULL,
  side           TEXT NOT NULL,
  amount_usd     DOUBLE PRECISION,
  amount_native  DOUBLE PRECISION,
  price_usd      DOUBLE PRECISION,
  ts             BIGINT NOT NULL,
  block          BIGINT NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_swap_archive_trader_ts ON swap_archive(trader, ts DESC);
CREATE INDEX IF NOT EXISTS idx_swap_archive_pair_ts ON swap_archive(pair, ts DESC);
-- Chain-order walks (trader_pnl seeding replays history in (block, log_index)).
-- OPERATOR NOTE: this is boot DDL, and a plain CREATE INDEX takes a SHARE lock
-- that blocks every INSERT for the whole build — on an archive already tens of
-- millions of rows deep that stalls live ingest for tens of minutes and mints
-- ingest_gaps. On such a box, build it CONCURRENTLY *before* deploying:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_swap_archive_block_logi
--     ON swap_archive(block, log_index);
-- after which this statement is a no-op. Fresh installs are empty: instant.
CREATE INDEX IF NOT EXISTS idx_swap_archive_block_logi ON swap_archive(block, log_index);

-- What became of each launch — the deployer safety score's raw material
-- (docs/proposals/deployer-safety-score.md). Computed by LaunchOutcomeJob
-- (batched, live-lag-gated); per-deployer summaries are a GROUP BY over this.
-- Status is named for what the chain SHOWS (a collapsed chart, a dead pool),
-- never for intent: 'collapsed' = drawdown >= 95% AND (no trade 7d OR
-- liquidity < $100); 'inactive' = no trade 14d; else 'active'.
CREATE TABLE IF NOT EXISTS launch_outcomes (
  token         TEXT PRIMARY KEY,
  deployer      TEXT NOT NULL,
  pool          TEXT,
  launched_ts   BIGINT NOT NULL,
  peak_price    DOUBLE PRECISION,
  last_price    DOUBLE PRECISION,
  drawdown_pct  DOUBLE PRECISION,
  last_trade_ts BIGINT,
  liquidity_usd DOUBLE PRECISION,
  status        TEXT NOT NULL,
  computed_ts   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launch_outcomes_deployer ON launch_outcomes(deployer);
-- The deployer history read ("all launches by 0x…") had no index until the
-- safety score needed it.
CREATE INDEX IF NOT EXISTS idx_launches_deployer ON launches(deployer);

-- Block ranges the live tail skipped over (LogPoller skip-ahead) awaiting
-- replay by GapReplayer. Recorded BEFORE the watermark rewrite so a crash
-- between the two re-records rather than silently losing the range; rows are
-- deleted once replayed (no done-flag — a drained gap carries no extra
-- information). GapReplayer shrinks from_block as chunks complete, so a
-- restart resumes mid-gap instead of re-scanning. status='parked' sidelines a
-- gap that failed past the replayer's attempt cap: still owed, but excluded
-- from the drain loop until an operator re-queues it (status='pending').
CREATE TABLE IF NOT EXISTS ingest_gaps (
  from_block  BIGINT NOT NULL,
  to_block    BIGINT NOT NULL,
  created_ts  BIGINT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (from_block, to_block)
);
-- Upgrade in place for stores created before the parked status existed.
ALTER TABLE ingest_gaps ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';
