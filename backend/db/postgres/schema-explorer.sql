-- =============================================================================
-- Nest EXPLORER — PostgreSQL schema (explorer-only migration target)
--
-- This is the subset of backend/db/postgres/schema.sql that the explorer's
-- normalized-chain pipeline owns (blocks, transactions, logs, transfers,
-- balances, native transfers, contract creations, relationships, address stats,
-- labels, entities) PLUS an explorer-local `meta` table for its own watermarks
-- (explorer:last_block, explorer:rel_block, receipt-enricher cursor, backfill
-- flags). The DEX analytics tables stay on SQLite.
--
-- Applied automatically by PgDatabase on startup (idempotent CREATE ... IF NOT
-- EXISTS). Keep in sync with backend/src/database/Database.ts explorer tables.
--
-- Type mapping (SQLite -> Postgres): TEXT->TEXT, block/ts/count INTEGER->BIGINT,
-- 0/1 flags->SMALLINT, REAL->DOUBLE PRECISION, wei strings->TEXT (parsed in app).
-- =============================================================================

-- Explorer-local key/value watermarks (separate from the DEX SQLite `meta`).
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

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
-- idx_tx_from_block / idx_tx_to_block removed 2026-08-15: zero scans across days
-- of full production traffic (address pages read address_stats/relationships,
-- never raw per-address scans). They cost ~20 GB of per-insert index writes and
-- vacuum work for no reads. Dropped live via DROP INDEX CONCURRENTLY; recreate
-- CONCURRENTLY if a raw address-scan feature ever ships.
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
-- Prune-only index: the ExplorerPruner's bounded deletes seek old rows by ts,
-- and without it every final short chunk is a full scan of the largest table
-- in the database. A single monotonically-increasing BIGINT is the cheapest
-- index shape there is (appends to the btree's right edge), which is why it is
-- tolerated on this hottest insert path when idx_logs_address_block was not.
-- FIRST-DEPLOY WARNING: on an already-grown store this CREATE INDEX runs
-- inside the boot-time schema apply (one implicit transaction — CONCURRENTLY
-- is impossible here) and blocks logs writes for the whole build. Against a
-- multi-hundred-GB logs table, pre-build it by hand first:
--   CREATE INDEX CONCURRENTLY idx_logs_ts ON logs(ts DESC);
-- after which this statement no-ops.
CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);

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
-- idx_tt_token_block / idx_tt_from_block / idx_tt_to_block removed 2026-08-15:
-- zero scans in production (see the transactions note above) — ~31 GB of pure
-- insert/vacuum tax on the second-largest table. Recreate CONCURRENTLY if needed.
CREATE INDEX IF NOT EXISTS idx_tt_ts ON token_transfers(ts DESC);

-- balance is NUMERIC, never DOUBLE PRECISION. It is a running total of raw
-- uint256 transfer amounts (token_transfers.amount is exact TEXT), and an
-- 18-decimal raw amount carries ~19 significant digits — beyond a double's ~15.
-- Under DOUBLE PRECISION every += / -= snapped to the nearest representable
-- value, so a wallet that fully exited a token kept a residue at the ULP scale
-- (observed live: exact powers of two, 2^23/2^24/2^25 raw units). Two user-
-- visible bugs fell out of that: phantom holdings when the residue landed
-- positive (13 of one wallet's 19 rows), and VANISHED holdings when it landed
-- negative, because every read filters on `balance > 0`. NUMERIC is exact.
CREATE TABLE IF NOT EXISTS token_balances (
  token    TEXT NOT NULL,
  address  TEXT NOT NULL,
  balance  NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (token, address)
);
-- Upgrade in place for stores created before the NUMERIC fix. The cast keeps
-- whatever drifted value is there; the one-time re-seed in Application
-- (explorer:token_balances_backfilled_numeric_v2) recomputes it exactly.
-- Guarded: a bare ALTER ... TYPE takes an AccessExclusive lock and rewrites
-- the table on EVERY boot, even when the column is already NUMERIC — each
-- restart stalled behind live balance writes for nothing. The DO block checks
-- the catalog first and only migrates a store that actually predates the fix.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'token_balances'
      AND column_name = 'balance'
      AND data_type <> 'numeric'
  ) THEN
    ALTER TABLE token_balances ALTER COLUMN balance TYPE NUMERIC USING balance::numeric;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_token_balances_rank ON token_balances(token, balance DESC);
CREATE INDEX IF NOT EXISTS idx_token_balances_wallet ON token_balances(address, balance DESC);

-- ERC-721 transfers (4-topic Transfer logs). token_id is TEXT: ids are uint256.
CREATE TABLE IF NOT EXISTS nft_transfers (
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  contract      TEXT NOT NULL,
  token_id      TEXT NOT NULL,
  from_addr     TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_nft_tr_token ON nft_transfers(contract, token_id);
CREATE INDEX IF NOT EXISTS idx_nft_tr_to ON nft_transfers(to_addr);
CREATE INDEX IF NOT EXISTS idx_nft_tr_from ON nft_transfers(from_addr);
CREATE INDEX IF NOT EXISTS idx_nft_tr_contract_block ON nft_transfers(contract, block_number DESC);

-- Current owner per (contract, token_id), latest-wins by (block, log_index) —
-- the upsert guard rejects stale writes. A burned token's owner is the burn
-- address (honest data). token_uri/image_url are lazily resolved on read.
CREATE TABLE IF NOT EXISTS nft_tokens (
  contract            TEXT NOT NULL,
  token_id            TEXT NOT NULL,
  owner               TEXT NOT NULL,
  last_block          BIGINT NOT NULL,
  last_log_index      INTEGER NOT NULL,
  last_ts             BIGINT NOT NULL,
  token_uri           TEXT,
  image_url           TEXT,
  metadata_fetched_ts BIGINT,
  PRIMARY KEY (contract, token_id)
);
CREATE INDEX IF NOT EXISTS idx_nft_tokens_owner ON nft_tokens(owner, last_block DESC);

-- ERC-1155 transfer legs: TransferSingle is one row (transfer_index 0); a
-- TransferBatch expands to one row per (id, value), transfer_index keeping the
-- PK unique. token_id/amount are TEXT: both are uint256.
CREATE TABLE IF NOT EXISTS nft_1155_transfers (
  tx_hash        TEXT NOT NULL,
  log_index      INTEGER NOT NULL,
  transfer_index INTEGER NOT NULL,
  block_number   BIGINT NOT NULL,
  ts             BIGINT NOT NULL,
  contract       TEXT NOT NULL,
  token_id       TEXT NOT NULL,
  from_addr      TEXT NOT NULL,
  to_addr        TEXT NOT NULL,
  amount         TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY (tx_hash, log_index, transfer_index)
);
CREATE INDEX IF NOT EXISTS idx_nft1155_tr_contract_block ON nft_1155_transfers(contract, block_number DESC);
CREATE INDEX IF NOT EXISTS idx_nft1155_tr_token ON nft_1155_transfers(contract, token_id);

-- ERC-1155 balances are ADDITIVE (amount deltas from genuinely-new transfer
-- legs only), NOT latest-wins like nft_tokens — replaying a delta would
-- double-count, so the insert-reports-new guard feeds them. amount is a raw
-- signed decimal-string sum: order-independent, so the backward backfill walk
-- may leave it transiently negative until the matching mint lands. Reads
-- clamp/hide non-positive amounts.
CREATE TABLE IF NOT EXISTS nft_1155_balances (
  contract        TEXT NOT NULL,
  token_id        TEXT NOT NULL,
  owner           TEXT NOT NULL,
  amount          TEXT NOT NULL DEFAULT '0',
  last_block      BIGINT NOT NULL DEFAULT 0,
  last_log_index  INTEGER NOT NULL DEFAULT 0,
  last_ts         BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (contract, token_id, owner)
);
CREATE INDEX IF NOT EXISTS idx_nft1155_bal_owner ON nft_1155_balances(owner, last_block DESC);

-- Per-token ERC-1155 metadata cache (uri(id) with the {id} substitution
-- applied, lazily resolved on read). Separate from balances so metadata is
-- written once per token, not duplicated per owner.
CREATE TABLE IF NOT EXISTS nft_1155_tokens (
  contract            TEXT NOT NULL,
  token_id            TEXT NOT NULL,
  token_uri           TEXT,
  image_url           TEXT,
  metadata_fetched_ts BIGINT,
  PRIMARY KEY (contract, token_id)
);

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
-- Prune-only index (see idx_logs_ts, same first-deploy warning at scale).
CREATE INDEX IF NOT EXISTS idx_nt_ts ON native_transfers(ts DESC);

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

