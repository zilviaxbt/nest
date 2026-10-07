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

-- Explorer history tables are RANGE-partitioned on block_number (Explorer Plan A).
-- Leaves are created ahead of the head and dropped whole past retention by
-- ExplorerPartitionManager; each leaf owns its key and indexes. The parents carry
-- NO key, NO index and NO storage parameters on purpose: never add CREATE INDEX or
-- ALTER TABLE ... SET for these four names here (a CREATE INDEX on a partitioned
-- parent SHARE-locks every partition for this whole file's transaction; storage
-- parameters on a partitioned table are an error that would crash-loop the boot).
-- The leaf shape (keys, indexes, storage parameters) lives in
-- backend/src/database/repositories/explorer/partitionLayout.ts.
--
-- On a store created before Plan A these four names are plain tables: their
-- four CREATE TABLE IF NOT EXISTS are no-ops there, and the indexes and storage
-- parameters this file used to declare for them (idx_tx_block, idx_tx_unenriched,
-- idx_tx_ts, idx_logs_topic0_block, idx_logs_ts, idx_tt_ts, idx_nt_from_block,
-- idx_nt_to_block, idx_nt_ts, the autovacuum cost delays) stay exactly as they
-- are: the file only stops asserting them. The cutover script renames such a
-- table to <t>_legacy and attaches it as the parent's lowest range, where those
-- indexes keep serving reads below its bound. The columns, NOT NULLs, defaults
-- and pglz pins (logs.data, logs.decoded, transactions.input) match production's.
--
-- Indexes removed earlier (idx_tx_from_block / idx_tx_to_block,
-- idx_tt_token_block / idx_tt_from_block / idx_tt_to_block, 2026-08-15: zero
-- scans across days of production traffic) do not come back: a feature that
-- needs one adds it to the leaf shape, never here.
CREATE TABLE IF NOT EXISTS transactions (
  hash                  TEXT NOT NULL,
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
  input                 TEXT COMPRESSION pglz NOT NULL DEFAULT '0x',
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
) PARTITION BY RANGE (block_number);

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
  data          TEXT COMPRESSION pglz NOT NULL DEFAULT '0x',
  event_name    TEXT,
  decoded       TEXT COMPRESSION pglz,
  decoder       TEXT
) PARTITION BY RANGE (block_number);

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
  is_burn       SMALLINT NOT NULL DEFAULT 0
) PARTITION BY RANGE (block_number);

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
-- Block-range reads (the NFT sale normalizer's fallback matcher and the
-- alerts NFT stream: WHERE block_number BETWEEN a AND b). Without this the
-- only candidate was idx_nft_tr_contract_block with block_number as a
-- NON-leading condition, i.e. a walk of the whole 1.6 GB index per call
-- (2026-10-02: 2.3 s mean over 187k calls since 09-03, ~430k s of DB time,
-- even for a 100-block tail range). BRIN, not btree: rows land in block order
-- (block_number correlation 0.998), so ~1 MB of summaries narrows a range to
-- a few heap pages, and maintenance is nearly free on an insert-heavy table.
-- On a live store, BUILD BY HAND FIRST, outside the 00:30-05:45Z dump window:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_tr_block_brin
--     ON nft_transfers USING brin (block_number);
-- so this boot statement is a no-op (built on the box 2026-10-02, 4m18s).
-- Built here instead, it would run inside the boot apply's ONE implicit
-- transaction (PgDatabase sends the whole file as a single query), holding
-- SHARE on nft_transfers AND on every table indexed earlier in this file for
-- the whole 12 GB heap scan: the explorer's live writes would stall with it.
CREATE INDEX IF NOT EXISTS idx_nft_tr_block_brin ON nft_transfers USING brin (block_number);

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
-- Same block-range reads as nft_transfers (block_number correlation 0.945).
-- Small table (363 MB), but build it by hand CONCURRENTLY alongside the one
-- above all the same (built on the box 2026-10-02, 44s).
CREATE INDEX IF NOT EXISTS idx_nft1155_tr_block_brin ON nft_1155_transfers USING brin (block_number);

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

-- RANGE-partitioned on block_number like the three above (see the Explorer Plan A note there).
-- Until Plan A this file declared idx_nt_from_block and idx_nt_to_block here. Once
-- they are dropped (docs/runbooks/dead-indexes-2026-09-30.md §3), a revert of this
-- file must not bring those two lines back: the first boot after it would build both
-- with a plain CREATE INDEX inside this file's transaction. Rebuild them
-- CONCURRENTLY first, or revert without those lines (that runbook, §5).
CREATE TABLE IF NOT EXISTS native_transfers (
  tx_hash       TEXT NOT NULL,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  from_addr     TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  value         TEXT NOT NULL DEFAULT '0',
  is_internal   SMALLINT NOT NULL DEFAULT 0
) PARTITION BY RANGE (block_number);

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

-- =============================================================================
-- NFT MARKET (Stage A) — sales tape, per-collection stats, listings, TBAs.
-- All writers/readers are gated behind EXPLORER_NFT_MARKET_ENABLED (default
-- FALSE), so on deployments with the flag off these tables exist but stay empty.
-- Keep in sync with the SQLite twin in backend/src/database/Database.ts.
-- =============================================================================

-- Per-collection registry row, maintained by NftStatsJob (name/symbol via the
-- collection-meta path, holder_count / lifetime_sales / last_activity_ts from
-- the sales + ownership tables). lifetime_sales feeds the leaderboard's
-- eligibility floor without a COUNT(*) over nft_sales per request.
CREATE TABLE IF NOT EXISTS nft_collections (
  contract          TEXT PRIMARY KEY,
  name              TEXT,
  symbol            TEXT,
  standard          TEXT,               -- 'erc721' | 'erc1155' | NULL (unknown)
  holder_count      BIGINT NOT NULL DEFAULT 0,
  lifetime_sales    BIGINT NOT NULL DEFAULT 0,
  first_sale_ts     BIGINT,
  last_activity_ts  BIGINT,
  updated_ts        BIGINT NOT NULL DEFAULT 0
);

-- Canonical normalized sales tape. One row per NFT leg of a venue fill event
-- (fill_index = leg ordinal within the event), or per matched/mint transfer on
-- the fallback path (fill_index 0, log_index = the transfer's own log).
-- kind is NEVER blended: 'sale' (organic marketplace/mediated sale),
-- 'amm_swap' (pool-priced AMM trade) and 'mint' (primary issuance) are three
-- separate populations — stats aggregate them separately by design.
-- price_raw is the exact raw amount in `currency` units (TEXT uint256);
-- price_native is the app-level valuation (WETH 1:1, other ERC-20s via
-- PriceService; NULL = honestly unpriceable, the row is KEPT).
CREATE TABLE IF NOT EXISTS nft_sales (
  tx_hash       TEXT NOT NULL,
  log_index     INTEGER NOT NULL,
  fill_index    INTEGER NOT NULL DEFAULT 0,
  block_number  BIGINT NOT NULL,
  ts            BIGINT NOT NULL,
  contract      TEXT NOT NULL,
  token_id      TEXT NOT NULL,
  standard      TEXT NOT NULL DEFAULT 'erc721',  -- 'erc721' | 'erc1155'
  amount        TEXT NOT NULL DEFAULT '1',       -- 1155 quantity; '1' for 721
  buyer         TEXT NOT NULL,
  seller        TEXT NOT NULL,
  venue         TEXT NOT NULL,                   -- venueRegistry slug | 'unattributed'
  kind          TEXT NOT NULL DEFAULT 'sale',    -- 'sale' | 'amm_swap' | 'mint'
  currency      TEXT,                            -- NULL = native; else ERC-20 address
  price_raw     TEXT NOT NULL DEFAULT '0',
  price_native  DOUBLE PRECISION,
  PRIMARY KEY (tx_hash, log_index, fill_index)
);
CREATE INDEX IF NOT EXISTS idx_nft_sales_contract_ts ON nft_sales(contract, ts DESC);
CREATE INDEX IF NOT EXISTS idx_nft_sales_token_ts ON nft_sales(contract, token_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_nft_sales_buyer_ts ON nft_sales(buyer, ts DESC);
CREATE INDEX IF NOT EXISTS idx_nft_sales_seller_ts ON nft_sales(seller, ts DESC);
CREATE INDEX IF NOT EXISTS idx_nft_sales_ts ON nft_sales(ts DESC);
-- Trade rows only (kind 'sale' | 'amm_swap'). Every NftStatsJob read filters
-- kind = 'sale' or 'amm_swap', which the planner proves implies this
-- predicate. Mints are ~90% of the tape (2026-10-02: 8.0M mints vs 0.93M
-- sales in 30 days), so through idx_nft_sales_contract_ts a mint-heavy
-- collection's window read walked every mint row to find its few sales
-- (Uniswap v4 Positions: 1.3M mints vs 5,182 sales in 30 days). On a live
-- store, BUILD THIS BY HAND FIRST, outside the 00:30-05:45Z dump window:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_nft_sales_trade_contract_ts
--     ON nft_sales(contract, ts DESC) WHERE kind <> 'mint';
-- so this boot statement is a no-op (built on the box 2026-10-02). Built
-- here instead, it would run inside the boot apply's ONE implicit transaction
-- (PgDatabase sends the whole file as a single query), holding SHARE on
-- nft_sales AND on every table indexed earlier in this file for the whole
-- build, while every role's boot waits behind it: the explorer's live writes
-- would stall with it. No lock_timeout on the manual build either — a
-- concurrent build waits out older transactions, and a timeout leaves an
-- INVALID index to drop.
CREATE INDEX IF NOT EXISTS idx_nft_sales_trade_contract_ts ON nft_sales(contract, ts DESC) WHERE kind <> 'mint';
-- The alerts evaluator's NFT event stream scans small recent block windows
-- every few seconds (2026-08-27) — without this it would walk the whole table.
CREATE INDEX IF NOT EXISTS idx_nft_sales_block ON nft_sales(block_number);

-- Rolled-up per-collection stats, one row per (contract, window_sec) with
-- window_sec in {3600, 86400, 604800, 2592000}. Recomputed by NftStatsJob,
-- event-driven: within a minute of a trade entering or leaving a window,
-- holders and mint-only activity at most every 15 min, everything else on a
-- stalest-first rotation (~38h for the whole catalog).
-- sale_* figures count kind='sale' ONLY; amm_* count kind='amm_swap' — never
-- blended. floor_source ALWAYS labels floor_native ('listing' | 'last_sale');
-- both NULL together when there is no basis for a floor.
CREATE TABLE IF NOT EXISTS nft_collection_stats (
  contract           TEXT NOT NULL,
  window_sec         INTEGER NOT NULL,
  sale_count         BIGINT NOT NULL DEFAULT 0,
  volume_native      DOUBLE PRECISION NOT NULL DEFAULT 0,
  amm_count          BIGINT NOT NULL DEFAULT 0,
  amm_volume_native  DOUBLE PRECISION NOT NULL DEFAULT 0,
  unique_buyers      BIGINT NOT NULL DEFAULT 0,
  unique_sellers     BIGINT NOT NULL DEFAULT 0,
  median_native      DOUBLE PRECISION,
  floor_native       DOUBLE PRECISION,
  floor_source       TEXT,              -- 'listing' | 'last_sale' | NULL
  holders            BIGINT NOT NULL DEFAULT 0,
  top10_share        DOUBLE PRECISION,
  wash_score         DOUBLE PRECISION NOT NULL DEFAULT 0,
  wash_reasons       TEXT NOT NULL DEFAULT '[]',  -- JSON array of detector names
  computed_ts        BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (contract, window_sec)
);
CREATE INDEX IF NOT EXISTS idx_nft_cs_window ON nft_collection_stats(window_sec);

-- Active listings (floor source). token_id NULL = collection-wide listing
-- (e.g. an AMM pool quote), realized in the identity as '*'. Postgres cannot
-- put an expression inside a PRIMARY KEY constraint, so the design doc's
-- PK (venue, source_addr, contract, COALESCE(token_id,'*')) is realized as a
-- unique expression index; the SQLite twin materializes token_key instead.
CREATE TABLE IF NOT EXISTS nft_listings (
  venue         TEXT NOT NULL,
  source_addr   TEXT NOT NULL,          -- listing/settlement/pool contract
  contract      TEXT NOT NULL,
  token_id      TEXT,                   -- NULL = collection-wide
  listing_class TEXT NOT NULL DEFAULT 'onchain',  -- 'onchain' | 'offchain' | 'amm'
  maker         TEXT,
  currency      TEXT,                   -- NULL = native
  price_raw     TEXT NOT NULL DEFAULT '0',
  price_native  DOUBLE PRECISION,
  expiry_ts     BIGINT,
  updated_ts    BIGINT NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nft_listings_pk
  ON nft_listings(venue, source_addr, contract, COALESCE(token_id, '*'));
CREATE INDEX IF NOT EXISTS idx_nft_listings_floor
  ON nft_listings(contract, price_native ASC) WHERE price_native IS NOT NULL;

-- ERC-6551 token-bound accounts (schema only in Stage A; the registry-event
-- deriver is a later stage). account is the deployed TBA address.
CREATE TABLE IF NOT EXISTS nft_tba_accounts (
  account         TEXT PRIMARY KEY,
  implementation  TEXT,
  token_contract  TEXT NOT NULL,
  token_id        TEXT NOT NULL,
  salt            TEXT,
  chain_id        BIGINT NOT NULL DEFAULT 0,
  created_block   BIGINT,
  created_ts      BIGINT
);
CREATE INDEX IF NOT EXISTS idx_nft_tba_token ON nft_tba_accounts(token_contract, token_id);

-- Raw JSON metadata blob per token (Stage A schema; populated lazily by later
-- metadata work — the existing token_uri/image_url columns stay authoritative
-- for display until then).
ALTER TABLE nft_tokens ADD COLUMN IF NOT EXISTS metadata JSONB;
-- Image-fetch attempt stamp (NftImageJob) — separate from metadata_fetched_ts
-- (the tokenURI eth_call stamp) so the JSON fetch has its own retry window.
ALTER TABLE nft_tokens ADD COLUMN IF NOT EXISTS image_checked_ts BIGINT;
-- Collection cover: the first sane token image the job sees (display only).
ALTER TABLE nft_collections ADD COLUMN IF NOT EXISTS cover_image TEXT;
-- The image job's work queue: uri'd tokens without an image, oldest attempt first.
CREATE INDEX IF NOT EXISTS idx_nft_tokens_image_pending
  ON nft_tokens(image_checked_ts) WHERE token_uri IS NOT NULL AND image_url IS NULL;


-- Block ranges the explorer's live tail skipped over (CoreIndexer's
-- fast-forward safety valve, planLiveWindow) awaiting replay by
-- ExplorerGapHealer. The DEX side has had ingest_gaps since its own
-- skip-ahead shipped; the explorer had NO such record until 2026-08-26,
-- when a 20,109-block fast-forward left a silent hole in explorer history
-- (owner ruling: "we should never have gaps — that defeats the whole point
-- of our product"). Recorded BEFORE the watermark rewrite so a crash
-- between the two re-records rather than loses the range; rows are deleted
-- once healed. Chunked progress raises from_block, so the row is re-keyed
-- as it drains.
CREATE TABLE IF NOT EXISTS explorer_gaps (
  from_block  BIGINT NOT NULL,
  to_block    BIGINT NOT NULL,
  created_ts  BIGINT NOT NULL,
  PRIMARY KEY (from_block, to_block)
);

-- Blocks the gap healer could not heal from the node (2026-10-06): a restored
-- node can lack a block's hash-keyed header, body and receipts while still
-- answering by number, so eth_getLogs / eth_getBlockReceipts fail for it
-- forever. The healer records such blocks here and moves the range on instead
-- of retrying one chunk indefinitely; with EXPLORER_HEAL_FALLBACK_RPC_URL set
-- it drains this ledger from that endpoint. A successful heal keeps the row,
-- stamped healed_ts / healed_via ('node' | 'fallback'), as the audit trail of
-- where a block's explorer rows came from; only unhealed rows are owed.
CREATE TABLE IF NOT EXISTS explorer_blocked_blocks (
  block_number     BIGINT PRIMARY KEY,
  reason           TEXT    NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 1,
  first_failed_ts  BIGINT  NOT NULL,
  last_failed_ts   BIGINT  NOT NULL,
  healed_ts        BIGINT,
  healed_via       TEXT
);
-- The table first shipped (PR #73, deployed 2026-10-06) without the audit
-- columns; these bring an existing table up to the shape above. The table is
-- tiny and only the healer touches it, so the brief lock is harmless.
ALTER TABLE explorer_blocked_blocks ADD COLUMN IF NOT EXISTS healed_ts BIGINT;
ALTER TABLE explorer_blocked_blocks ADD COLUMN IF NOT EXISTS healed_via TEXT;

-- Autovacuum throttle on the giants (2026-08-26 incident): with the cluster's
-- autovacuum_vacuum_cost_limit=2000 (10x stock), a single VACUUM of
-- token_transfers saturated the SATA disk for 72 minutes and held the explorer
-- 25k blocks behind the chain — the live tail lost to housekeeping. Per-table
-- cost_delay=10ms (5x stock) makes these vacuums yield I/O instead: slower to
-- finish, never a stall. Same doctrine as every gate in this system — the live
-- tail always wins. Applied on box B 2026-08-26; kept here so a rebuilt box
-- inherits it. The 0.02 scale factors are the owner's earlier tuning. The four
-- explorer history tables carry both per leaf now
-- (partitionLayout.ts LEAF_RELOPTIONS), and today's plain tables keep the
-- setting they already have: storage parameters on a partitioned parent are an
-- error (42809) that would crash-loop this boot apply (Explorer Plan A).
ALTER TABLE address_relationships SET (autovacuum_vacuum_cost_delay = 10);
