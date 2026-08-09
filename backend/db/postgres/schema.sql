-- =============================================================================
-- Nest backend — PostgreSQL schema (migration target)
--
-- This is a hand-translated snapshot of the authoritative SQLite schema in
-- backend/src/database/Database.ts. It is NOT yet wired into the app; it exists
-- so the SQLite -> Postgres cutover (see docs/nest-postgres-migration.md) is a
-- mechanical step rather than a rewrite. Keep it in sync with Database.ts until
-- the repositories are converted to the async Postgres driver.
--
-- Type mapping decisions (SQLite -> Postgres):
--   TEXT                       -> TEXT
--   INTEGER (block/ts/counts)  -> BIGINT      (ts is unix seconds; block numbers grow)
--   INTEGER (0/1 flags)        -> SMALLINT    (app reads these as numbers, not booleans)
--   REAL                       -> DOUBLE PRECISION
--   amount/reserve wei strings -> TEXT        (app parses raw strings; keep parity)
--   INTEGER PRIMARY KEY AUTOINCREMENT -> BIGINT GENERATED ALWAYS AS IDENTITY
--
-- App-code note: SQLite `INSERT OR IGNORE` becomes `INSERT ... ON CONFLICT DO
-- NOTHING`, and SQLite upserts (`ON CONFLICT DO UPDATE`) map 1:1 to Postgres.
-- There is no PRAGMA / WAL equivalent; use connection-pool + explicit BEGIN/COMMIT.
-- =============================================================================

-- ------------------------------- Core: DEX -----------------------------------

CREATE TABLE IF NOT EXISTS tokens (
  address           TEXT PRIMARY KEY,
  symbol            TEXT NOT NULL,
  name              TEXT NOT NULL,
  decimals          INTEGER NOT NULL,
  total_supply      TEXT NOT NULL DEFAULT '0',
  first_seen_block  BIGINT NOT NULL,
  logo_url          TEXT
);

CREATE TABLE IF NOT EXISTS pairs (
  address        TEXT PRIMARY KEY,
  token0         TEXT NOT NULL,
  token1         TEXT NOT NULL,
  factory        TEXT NOT NULL,
  created_block  BIGINT NOT NULL,
  reserve0       TEXT NOT NULL DEFAULT '0',
  reserve1       TEXT NOT NULL DEFAULT '0',
  version        TEXT NOT NULL DEFAULT 'v2',
  sqrt_price_x96 TEXT,
  last_block     BIGINT NOT NULL DEFAULT 0,
  last_ts        BIGINT NOT NULL DEFAULT 0
);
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
CREATE INDEX IF NOT EXISTS idx_launches_ts ON launches(ts);

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS candles (
  pair          TEXT NOT NULL,
  interval_sec  INTEGER NOT NULL,
  time          BIGINT NOT NULL,
  open          DOUBLE PRECISION NOT NULL,
  high          DOUBLE PRECISION NOT NULL,
  low           DOUBLE PRECISION NOT NULL,
  close         DOUBLE PRECISION NOT NULL,
  volume        DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (pair, interval_sec, time)
);
CREATE INDEX IF NOT EXISTS idx_candles_pair_interval_time
  ON candles(pair, interval_sec, time DESC);

CREATE TABLE IF NOT EXISTS pair_hourly (
  pair           TEXT NOT NULL,
  hour           BIGINT NOT NULL,
  volume_usd     DOUBLE PRECISION NOT NULL DEFAULT 0,
  volume_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
  tx_count       BIGINT NOT NULL DEFAULT 0,
  price_open     DOUBLE PRECISION,
  price_close    DOUBLE PRECISION,
  PRIMARY KEY (pair, hour)
);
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
  pair_count         INTEGER NOT NULL DEFAULT 0,
  last_ts            BIGINT NOT NULL DEFAULT 0,
  updated_at         BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_token_listings_volume ON token_listings(volume_24h_native DESC);
CREATE INDEX IF NOT EXISTS idx_token_listings_liquidity ON token_listings(liquidity_usd DESC);

-- ------------------------- Monitoring / metrics ------------------------------

CREATE TABLE IF NOT EXISTS metrics_history (
  ts                         BIGINT PRIMARY KEY,
  health_score               DOUBLE PRECISION NOT NULL,
  cpu_percent                DOUBLE PRECISION NOT NULL,
  rss_bytes                  BIGINT NOT NULL,
  loop_p99_ms                DOUBLE PRECISION NOT NULL,
  rpc_per_min                DOUBLE PRECISION NOT NULL,
  api_per_min                DOUBLE PRECISION NOT NULL,
  swaps_per_min              DOUBLE PRECISION NOT NULL,
  blocks_per_min             DOUBLE PRECISION NOT NULL,
  db_bytes                   BIGINT NOT NULL,
  blocks_behind              BIGINT,
  swap_attempts_per_min      DOUBLE PRECISION NOT NULL DEFAULT 0,
  swap_failures_per_min      DOUBLE PRECISION NOT NULL DEFAULT 0,
  swap_rate_limited_per_min  DOUBLE PRECISION NOT NULL DEFAULT 0,
  traffic_req_per_min        DOUBLE PRECISION NOT NULL DEFAULT 0,
  traffic_err_per_min        DOUBLE PRECISION NOT NULL DEFAULT 0,
  traffic_unique_ips_per_min DOUBLE PRECISION NOT NULL DEFAULT 0,
  traffic_top_ip_share       DOUBLE PRECISION NOT NULL DEFAULT 0,
  treasury_total_usd         DOUBLE PRECISION,
  treasury_native_usd        DOUBLE PRECISION,
  treasury_nest_usd          DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_metrics_history_ts ON metrics_history(ts);

CREATE TABLE IF NOT EXISTS metrics_peaks (
  metric  TEXT PRIMARY KEY,
  value   DOUBLE PRECISION NOT NULL,
  ts      BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics_spikes (
  ts                BIGINT PRIMARY KEY,
  ended_ts          BIGINT NOT NULL,
  duration_ms       BIGINT NOT NULL,
  cpu_percent       DOUBLE PRECISION NOT NULL,
  rss_bytes         DOUBLE PRECISION NOT NULL,
  host_ram_percent  DOUBLE PRECISION NOT NULL,
  loop_p99_ms       DOUBLE PRECISION NOT NULL,
  suggested_vcpu    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metrics_spikes_ts ON metrics_spikes(ts DESC);

-- --------------------- Explorer / Maps: normalized chain ---------------------

CREATE TABLE IF NOT EXISTS blocks (
  number                BIGINT PRIMARY KEY,
  hash                  TEXT NOT NULL,
  parent_hash           TEXT,
  ts                    BIGINT NOT NULL,
  miner                 TEXT,
  gas_used              TEXT NOT NULL DEFAULT '0',
  gas_limit             TEXT NOT NULL DEFAULT '0',
  base_fee              TEXT,
  tx_count              BIGINT NOT NULL DEFAULT 0,
  native_value          TEXT NOT NULL DEFAULT '0',
  token_transfer_count  BIGINT NOT NULL DEFAULT 0,
  contract_deployments  BIGINT NOT NULL DEFAULT 0,
  failed_tx_count       BIGINT NOT NULL DEFAULT 0,
  indexed_at            BIGINT NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_blocks_hash ON blocks(hash);
CREATE INDEX IF NOT EXISTS idx_blocks_ts ON blocks(ts DESC);

CREATE TABLE IF NOT EXISTS transactions (
  hash                  TEXT PRIMARY KEY,
  block_number          BIGINT NOT NULL,
  block_hash            TEXT,
  ts                    BIGINT NOT NULL,
  tx_index              INTEGER NOT NULL DEFAULT 0,
  from_addr             TEXT NOT NULL,
  to_addr               TEXT,
  created_contract      TEXT,
  nonce                 BIGINT,
  value                 TEXT NOT NULL DEFAULT '0',
  gas                   TEXT,
  gas_price             TEXT,
  max_fee               TEXT,
  max_priority_fee      TEXT,
  tx_type               INTEGER,
  input                 TEXT NOT NULL DEFAULT '0x',
  method_selector       TEXT,
  method_name           TEXT,
  status                INTEGER,
  gas_used              TEXT,
  effective_gas_price   TEXT,
  fee                   TEXT,
  log_count             BIGINT NOT NULL DEFAULT 0,
  token_transfer_count  BIGINT NOT NULL DEFAULT 0,
  category              TEXT,
  error                 TEXT
);
CREATE INDEX IF NOT EXISTS idx_tx_block ON transactions(block_number DESC, tx_index DESC);
CREATE INDEX IF NOT EXISTS idx_tx_from_block ON transactions(from_addr, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_tx_to_block ON transactions(to_addr, block_number DESC);
-- Partial index for the receipt enricher (rows still missing gas/fee/status).
CREATE INDEX IF NOT EXISTS idx_tx_unenriched ON transactions(block_number DESC)
  WHERE gas_used IS NULL;
CREATE INDEX IF NOT EXISTS idx_tx_ts ON transactions(ts DESC);

CREATE TABLE IF NOT EXISTS logs (
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  address       TEXT NOT NULL,
  topic0        TEXT,
  topic1        TEXT,
  topic2        TEXT,
  topic3        TEXT,
  data          TEXT NOT NULL DEFAULT '0x',
  event_name    TEXT,
  decoded       TEXT,
  decoder       TEXT,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_logs_topic0_block ON logs(topic0, block_number DESC);

CREATE TABLE IF NOT EXISTS token_transfers (
  chain_id      INTEGER NOT NULL DEFAULT 0,
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  token         TEXT NOT NULL,
  from_addr     TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  amount        TEXT NOT NULL DEFAULT '0',
  decimals      INTEGER,
  symbol        TEXT,
  name          TEXT,
  is_mint       SMALLINT NOT NULL DEFAULT 0,
  is_burn       SMALLINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_tt_token_block ON token_transfers(token, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_tt_from_block ON token_transfers(from_addr, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_tt_to_block ON token_transfers(to_addr, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_tt_ts ON token_transfers(ts DESC);

-- Materialized per-holder balances (incrementally maintained + one-time backfill).
CREATE TABLE IF NOT EXISTS token_balances (
  token    TEXT NOT NULL,
  address  TEXT NOT NULL,
  balance  DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (token, address)
);
CREATE INDEX IF NOT EXISTS idx_token_balances_rank ON token_balances(token, balance DESC);

CREATE TABLE IF NOT EXISTS native_transfers (
  tx_hash       TEXT PRIMARY KEY,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  from_addr     TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  value         TEXT NOT NULL DEFAULT '0',
  is_internal   SMALLINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_nt_from_block ON native_transfers(from_addr, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_nt_to_block ON native_transfers(to_addr, block_number DESC);

CREATE TABLE IF NOT EXISTS contract_creations (
  address        TEXT PRIMARY KEY,
  creator        TEXT NOT NULL,
  tx_hash        TEXT NOT NULL,
  block_number   BIGINT NOT NULL,
  ts             BIGINT NOT NULL,
  bytecode_hash  TEXT,
  is_proxy       SMALLINT NOT NULL DEFAULT 0,
  implementation TEXT
);
CREATE INDEX IF NOT EXISTS idx_cc_creator ON contract_creations(creator);
CREATE INDEX IF NOT EXISTS idx_cc_unresolved ON contract_creations(block_number)
  WHERE bytecode_hash IS NULL;

CREATE TABLE IF NOT EXISTS address_relationships (
  src                   TEXT NOT NULL,
  dst                   TEXT NOT NULL,
  first_ts              BIGINT NOT NULL DEFAULT 0,
  last_ts               BIGINT NOT NULL DEFAULT 0,
  tx_count              BIGINT NOT NULL DEFAULT 0,
  success_count         BIGINT NOT NULL DEFAULT 0,
  fail_count            BIGINT NOT NULL DEFAULT 0,
  native_value          TEXT NOT NULL DEFAULT '0',
  token_transfer_count  BIGINT NOT NULL DEFAULT 0,
  contract_calls        BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (src, dst)
);
CREATE INDEX IF NOT EXISTS idx_rel_src ON address_relationships(src, tx_count DESC);
CREATE INDEX IF NOT EXISTS idx_rel_dst ON address_relationships(dst, tx_count DESC);

CREATE TABLE IF NOT EXISTS address_stats (
  address            TEXT PRIMARY KEY,
  first_seen_ts      BIGINT NOT NULL DEFAULT 0,
  last_seen_ts       BIGINT NOT NULL DEFAULT 0,
  first_seen_block   BIGINT NOT NULL DEFAULT 0,
  last_seen_block    BIGINT NOT NULL DEFAULT 0,
  sent_count         BIGINT NOT NULL DEFAULT 0,
  recv_count         BIGINT NOT NULL DEFAULT 0,
  is_contract        SMALLINT NOT NULL DEFAULT 0,
  created_contracts  BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS entity_labels (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_id    INTEGER NOT NULL DEFAULT 0,
  address     TEXT NOT NULL,
  name        TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'unknown',
  source      TEXT NOT NULL DEFAULT 'nest',
  confidence  DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  is_public   SMALLINT NOT NULL DEFAULT 1,
  origin      TEXT NOT NULL DEFAULT 'automatic',
  evidence    TEXT,
  created_at  BIGINT NOT NULL DEFAULT 0,
  updated_at  BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_labels_address ON entity_labels(address);
CREATE UNIQUE INDEX IF NOT EXISTS idx_labels_addr_name_src
  ON entity_labels(address, name, source);

CREATE TABLE IF NOT EXISTS address_entities (
  address        TEXT PRIMARY KEY,
  chain_id       INTEGER NOT NULL DEFAULT 0,
  entity_type    TEXT NOT NULL DEFAULT 'UNKNOWN',
  entity_subtype TEXT,
  display_name   TEXT,
  confidence     DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  source         TEXT NOT NULL DEFAULT 'nest',
  created_at     BIGINT NOT NULL DEFAULT 0,
  updated_at     BIGINT NOT NULL DEFAULT 0
);

-- Hex blobs compress well; lz4 is much faster than the pglz default and is set
-- as the database-wide default too (docker-compose.yml). Idempotent: re-running
-- these is a no-op once the column already uses lz4.
DO $$ BEGIN
  IF to_regclass('public.logs') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE logs ALTER COLUMN data SET COMPRESSION lz4';
    EXECUTE 'ALTER TABLE logs ALTER COLUMN decoded SET COMPRESSION lz4';
  END IF;
  IF to_regclass('public.transactions') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE transactions ALTER COLUMN input SET COMPRESSION lz4';
  END IF;
END $$;
