import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import BetterSqlite3 from "better-sqlite3";
import type { Database as SqliteDatabase } from "better-sqlite3";

import type { ILogger } from "../interfaces";

/**
 * Owns the SQLite connection and schema.
 *
 * SQLite is used deliberately: it is a single file, needs zero external services
 * to run, and is fast enough to back a read-heavy analytics API for a single
 * chain. When Nest outgrows it, the repository interfaces let us swap in
 * PostgreSQL without touching the indexers or API.
 *
 * SEAM RULE: the raw `db` handle must never escape the repository layer. All
 * reads/writes — from indexers, services, the API, and any other process (e.g.
 * the web app) — go through the repository interfaces (`IRepositories` /
 * `ExplorerRepositories`) or the REST API. Nothing outside the backend opens
 * this file directly. Keeping this boundary clean is what makes the future
 * Postgres flip a bounded, mechanical change (swap the repository
 * implementations + the sync->async conversion) rather than a rewrite.
 */
export interface DatabaseOptions {
  /**
   * Whether to create/upgrade the schema on open. The indexer process owns the
   * schema; the API process opens the same WAL file read-mostly and skips DDL
   * (avoids two processes racing on CREATE/ALTER). Defaults to true.
   */
  readonly migrate?: boolean;
}

export class Database {
  public readonly db: SqliteDatabase;
  private readonly logger: ILogger;
  private checkpointTimer: NodeJS.Timeout | undefined;

  constructor(path: string, logger: ILogger, options: DatabaseOptions = {}) {
    this.logger = logger.child("db");

    // Ensure the parent directory exists (e.g. ./data).
    const dir = dirname(path);
    if (dir && dir !== "." && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new BetterSqlite3(path);
    // WAL improves concurrent read performance (API reads while indexer writes).
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    // Don't fail/spin forever when the poller holds a write lock — wait then retry.
    this.db.pragma("busy_timeout = 8000");

    if (options.migrate ?? true) this.migrate();
    this.logger.info("Database ready", { path, migrated: options.migrate ?? true });
  }

  /** Create tables and indexes if they do not already exist (idempotent). */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tokens (
        address           TEXT PRIMARY KEY,
        symbol            TEXT NOT NULL,
        name              TEXT NOT NULL,
        decimals          INTEGER NOT NULL,
        total_supply      TEXT NOT NULL DEFAULT '0',
        first_seen_block  INTEGER NOT NULL,
        logo_url          TEXT,
        logo_checked_at   INTEGER
      );

      CREATE TABLE IF NOT EXISTS pairs (
        address        TEXT PRIMARY KEY,
        token0         TEXT NOT NULL,
        token1         TEXT NOT NULL,
        factory        TEXT NOT NULL,
        created_block  INTEGER NOT NULL,
        reserve0       TEXT NOT NULL DEFAULT '0',
        reserve1       TEXT NOT NULL DEFAULT '0',
        version        TEXT NOT NULL DEFAULT 'v2',
        sqrt_price_x96 TEXT,
        fee_tier       INTEGER,
        pool_id        TEXT,
        last_block     INTEGER NOT NULL DEFAULT 0,
        last_ts        INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_pairs_token0 ON pairs(token0);
      CREATE INDEX IF NOT EXISTS idx_pairs_token1 ON pairs(token1);

      CREATE TABLE IF NOT EXISTS swaps (
        id             TEXT PRIMARY KEY,
        pair           TEXT NOT NULL,
        block          INTEGER NOT NULL,
        ts             INTEGER NOT NULL,
        tx_hash        TEXT NOT NULL,
        log_index      INTEGER NOT NULL,
        sender         TEXT NOT NULL,
        recipient      TEXT NOT NULL,
        amount0_in     TEXT NOT NULL,
        amount1_in     TEXT NOT NULL,
        amount0_out    TEXT NOT NULL,
        amount1_out    TEXT NOT NULL,
        price          REAL,
        price_usd      REAL,
        amount_native  REAL,
        amount_usd     REAL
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
        block               INTEGER NOT NULL,
        ts                  INTEGER NOT NULL,
        tx_hash             TEXT NOT NULL,
        initial_buy_amount  TEXT NOT NULL DEFAULT '0',
        -- Detection receipt; see services/launchReceipts.ts. Never backfilled.
        first_seen_ms       INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_launches_ts ON launches(ts);
      -- Alerts evaluator launch-stream tail (listByBlockRange) — block windows.
      CREATE INDEX IF NOT EXISTS idx_launches_block ON launches(block);
      -- Deployer history reads for the safety score.
      CREATE INDEX IF NOT EXISTS idx_launches_deployer ON launches(deployer);

      -- What became of each launch (deployer safety score raw material).
      -- Status named for what the chain shows, never for intent — see
      -- docs/proposals/deployer-safety-score.md and schema-dex.sql.
      CREATE TABLE IF NOT EXISTS launch_outcomes (
        token         TEXT PRIMARY KEY,
        deployer      TEXT NOT NULL,
        pool          TEXT,
        launched_ts   INTEGER NOT NULL,
        peak_price    REAL,
        last_price    REAL,
        drawdown_pct  REAL,
        last_trade_ts INTEGER,
        liquidity_usd REAL,
        status        TEXT NOT NULL,
        computed_ts   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_launch_outcomes_deployer ON launch_outcomes(deployer);

      CREATE TABLE IF NOT EXISTS meta (
        key    TEXT PRIMARY KEY,
        value  TEXT NOT NULL
      );

      -- Chain-position guards (open_block/open_log_index/close_block/
      -- close_log_index): which swap set open/close, so upserts settle both by
      -- CHAIN ORDER instead of write order (GapReplayer / backward backfill
      -- deliver batches out of chain order). NULL = position unknown; the first
      -- position-carrying write claims that side. Keep in sync with
      -- db/postgres/schema-dex.sql.
      CREATE TABLE IF NOT EXISTS candles (
        pair             TEXT NOT NULL,
        interval_sec     INTEGER NOT NULL,
        time             INTEGER NOT NULL,
        open             REAL NOT NULL,
        high             REAL NOT NULL,
        low              REAL NOT NULL,
        close            REAL NOT NULL,
        volume           REAL NOT NULL DEFAULT 0,
        open_block       INTEGER,
        open_log_index   INTEGER,
        close_block      INTEGER,
        close_log_index  INTEGER,
        PRIMARY KEY (pair, interval_sec, time)
      );
      -- pair/interval/time-DESC index removed 2026-08-15: duplicate of the PK.
      -- Serves the fine-candle prune (interval_sec IN (...) AND time < cutoff).
      -- Both other candle indexes lead with pair, which forced a full scan.
      CREATE INDEX IF NOT EXISTS idx_candles_interval_time ON candles(interval_sec, time);

      -- Same chain-position guards as candles, protecting price_open/price_close.
      CREATE TABLE IF NOT EXISTS pair_hourly (
        pair             TEXT NOT NULL,
        hour             INTEGER NOT NULL,
        volume_usd       REAL NOT NULL DEFAULT 0,
        volume_native    REAL NOT NULL DEFAULT 0,
        tx_count         INTEGER NOT NULL DEFAULT 0,
        price_open       REAL,
        price_close      REAL,
        open_block       INTEGER,
        open_log_index   INTEGER,
        close_block      INTEGER,
        close_log_index  INTEGER,
        PRIMARY KEY (pair, hour)
      );
      CREATE INDEX IF NOT EXISTS idx_pair_hourly_hour ON pair_hourly(hour DESC);
      CREATE INDEX IF NOT EXISTS idx_pair_hourly_hour_pair ON pair_hourly(hour DESC, pair);

      CREATE TABLE IF NOT EXISTS pair_stats_24h (
        pair           TEXT PRIMARY KEY,
        volume_usd     REAL NOT NULL DEFAULT 0,
        volume_native  REAL NOT NULL DEFAULT 0,
        tx_count       INTEGER NOT NULL DEFAULT 0,
        price_open     REAL,
        price_close    REAL,
        updated_at     INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS token_listings (
        address            TEXT PRIMARY KEY,
        primary_pool       TEXT NOT NULL,
        volume_24h_usd     REAL NOT NULL DEFAULT 0,
        volume_24h_native  REAL NOT NULL DEFAULT 0,
        txns_24h           INTEGER NOT NULL DEFAULT 0,
        price_change_24h   REAL,
        liquidity_usd      REAL,
        pair_count         INTEGER NOT NULL DEFAULT 0,
        last_ts            INTEGER NOT NULL DEFAULT 0,
        updated_at         INTEGER NOT NULL DEFAULT 0,
        -- Native-unit liquidity (see schema-dex.sql); last, as the upgrade ALTER appends it.
        liquidity_native   REAL
      );
      CREATE INDEX IF NOT EXISTS idx_token_listings_volume ON token_listings(volume_24h_native DESC);

      -- Persistent per-pair / per-trader rollup (top-trader leaderboards).
      -- Updated incrementally at ingest so it survives raw-swap pruning.
      CREATE TABLE IF NOT EXISTS pair_trader_stats (
        pair             TEXT NOT NULL,
        trader           TEXT NOT NULL,
        buy_volume_usd   REAL NOT NULL DEFAULT 0,
        sell_volume_usd  REAL NOT NULL DEFAULT 0,
        buy_count        INTEGER NOT NULL DEFAULT 0,
        sell_count       INTEGER NOT NULL DEFAULT 0,
        net_native       REAL NOT NULL DEFAULT 0,
        first_ts         INTEGER NOT NULL DEFAULT 0,
        last_ts          INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (pair, trader)
      );
      CREATE INDEX IF NOT EXISTS idx_pair_trader_vol
        ON pair_trader_stats(pair, (buy_volume_usd + sell_volume_usd) DESC);

      -- Per-(trader, pair) clamp-PnL accumulators (owner oversell ruling
      -- 2026-08-23; see schema-dex.sql for the full doc). ORDER-SENSITIVE:
      -- whole-row upserts only, chain-ordered application by the writer.
      CREATE TABLE IF NOT EXISTS trader_pnl (
        trader        TEXT NOT NULL,
        -- The traded TOKEN, not a pool (owner ruling 2026-08-23): one coin is
        -- one position across all of its pools.
        token         TEXT NOT NULL,
        bought_qty    REAL NOT NULL DEFAULT 0,
        bought_usd    REAL NOT NULL DEFAULT 0,
        sold_qty      REAL NOT NULL DEFAULT 0,
        sold_usd      REAL NOT NULL DEFAULT 0,
        position_qty  REAL NOT NULL DEFAULT 0,
        realized_pnl  REAL NOT NULL DEFAULT 0,
        trade_count   INTEGER NOT NULL DEFAULT 0,
        -- Of trade_count, those that scored (had a usable USD amount AND
        -- price). An unpriced sell scores nothing but retires position_qty.
        priced_trade_count INTEGER NOT NULL DEFAULT 0,
        -- Chain watermark; swaps at or below it are refused rather than
        -- applied out of order (GapReplayer replays older ranges live).
        last_block    INTEGER NOT NULL DEFAULT 0,
        -- A refused swap happened: this row understates until a re-seed.
        stale         INTEGER NOT NULL DEFAULT 0,
        first_ts      INTEGER NOT NULL DEFAULT 0,
        last_ts       INTEGER NOT NULL DEFAULT 0,
        -- Inventory unpriced sells retired; later sells draw on it for losses
        -- only (amendment 2026-10-07). Last, as the upgrade ALTER appends it.
        retired_qty   REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (trader, token)
      );

      -- Refreshed global Top Traders board (TraderLeaderboardJob rewrites it
      -- wholesale; API reads never scan trader_pnl).
      CREATE TABLE IF NOT EXISTS trader_leaderboard (
        trader        TEXT PRIMARY KEY,
        realized_pnl  REAL NOT NULL,
        volume_usd    REAL NOT NULL,
        trade_count   INTEGER NOT NULL,
        priced_trade_count INTEGER NOT NULL DEFAULT 0,
        token_count   INTEGER NOT NULL,
        win_tokens    INTEGER NOT NULL,
        loss_tokens   INTEGER NOT NULL,
        -- Lifetime span for the sustained-rate bot rule; 0 = pre-column row.
        first_ts      INTEGER NOT NULL DEFAULT 0,
        last_ts       INTEGER NOT NULL,
        computed_ts   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trader_leaderboard_pnl
        ON trader_leaderboard(realized_pnl DESC);

      -- Permanent compact swap archive (never pruned) for full per-address /
      -- per-pair swap history beyond the raw hot window.
      CREATE TABLE IF NOT EXISTS swap_archive (
        tx_hash        TEXT NOT NULL,
        log_index      INTEGER NOT NULL,
        pair           TEXT NOT NULL,
        trader         TEXT NOT NULL,
        side           TEXT NOT NULL,
        amount_usd     REAL,
        amount_native  REAL,
        price_usd      REAL,
        ts             INTEGER NOT NULL,
        block          INTEGER NOT NULL,
        PRIMARY KEY (tx_hash, log_index)
      );
      CREATE INDEX IF NOT EXISTS idx_swap_archive_trader_ts ON swap_archive(trader, ts DESC);
      -- pair_ts and block_logi serve V4SwapReconciler's per-chunk dedupe read
      -- (swapArchive.keysInBlockRange: pool-filtered / unfiltered). Pinned by
      -- PgDexRepositories.test.ts; see docs/runbooks/dead-indexes-2026-09-30.md.
      CREATE INDEX IF NOT EXISTS idx_swap_archive_pair_ts ON swap_archive(pair, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_swap_archive_block_logi ON swap_archive(block, log_index);

      -- Block ranges the live tail skipped over (LogPoller skip-ahead) awaiting
      -- replay by GapReplayer. Recorded BEFORE the watermark rewrite so a crash
      -- between the two re-records rather than silently losing the range; rows
      -- are deleted once replayed. status='parked' sidelines a gap that failed
      -- past the replayer's attempt cap (still owed, but excluded from the
      -- drain loop until an operator re-queues it). Keep in sync with
      -- db/postgres/schema-dex.sql.
      CREATE TABLE IF NOT EXISTS ingest_gaps (
        from_block  INTEGER NOT NULL,
        to_block    INTEGER NOT NULL,
        created_ts  INTEGER NOT NULL,
        status      TEXT NOT NULL DEFAULT 'pending',
        PRIMARY KEY (from_block, to_block)
      );

      CREATE TABLE IF NOT EXISTS metrics_history (
        ts                        INTEGER PRIMARY KEY,
        health_score              REAL NOT NULL,
        cpu_percent               REAL NOT NULL,
        rss_bytes                 INTEGER NOT NULL,
        loop_p99_ms               REAL NOT NULL,
        rpc_per_min               REAL NOT NULL,
        api_per_min               REAL NOT NULL,
        swaps_per_min             REAL NOT NULL,
        blocks_per_min            REAL NOT NULL,
        db_bytes                  INTEGER NOT NULL,
        blocks_behind             INTEGER,
        swap_attempts_per_min     REAL NOT NULL DEFAULT 0,
        swap_failures_per_min     REAL NOT NULL DEFAULT 0,
        swap_rate_limited_per_min REAL NOT NULL DEFAULT 0,
        traffic_req_per_min       REAL NOT NULL DEFAULT 0,
        traffic_err_per_min       REAL NOT NULL DEFAULT 0,
        traffic_unique_ips_per_min REAL NOT NULL DEFAULT 0,
        traffic_top_ip_share      REAL NOT NULL DEFAULT 0,
        treasury_total_usd        REAL,
        treasury_native_usd       REAL,
        treasury_nest_usd         REAL,
        node_exec_head            INTEGER,
        chain_tip                 INTEGER,
        head_age_sec              INTEGER,
        dex_watermark             INTEGER,
        explorer_watermark        INTEGER,
        behind_tip                INTEGER,
        gap_pending_blocks        INTEGER,
        explorer_gap_blocks       INTEGER,
        live_blocks_per_min       REAL,
        replay_blocks_per_min     REAL
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_history_ts ON metrics_history(ts);

      CREATE TABLE IF NOT EXISTS metrics_peaks (
        metric  TEXT PRIMARY KEY,
        value   REAL NOT NULL,
        ts      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS metrics_spikes (
        ts                INTEGER PRIMARY KEY,
        ended_ts          INTEGER NOT NULL,
        duration_ms       INTEGER NOT NULL,
        cpu_percent       REAL NOT NULL,
        rss_bytes         REAL NOT NULL,
        host_ram_percent  REAL NOT NULL,
        loop_p99_ms       REAL NOT NULL,
        suggested_vcpu    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_spikes_ts ON metrics_spikes(ts DESC);
    `);

    // --- Nest Explorer: normalized blockchain entities (shared with Nest Maps) ---
    // Additive and idempotent. Populated only when EXPLORER_CORE_INDEXER_ENABLED.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blocks (
        number                INTEGER PRIMARY KEY,
        hash                  TEXT NOT NULL,
        parent_hash           TEXT,
        ts                    INTEGER NOT NULL,
        miner                 TEXT,
        gas_used              TEXT NOT NULL DEFAULT '0',
        gas_limit             TEXT NOT NULL DEFAULT '0',
        base_fee              TEXT,
        tx_count              INTEGER NOT NULL DEFAULT 0,
        native_value          TEXT NOT NULL DEFAULT '0',
        token_transfer_count  INTEGER NOT NULL DEFAULT 0,
        contract_deployments  INTEGER NOT NULL DEFAULT 0,
        failed_tx_count       INTEGER NOT NULL DEFAULT 0,
        indexed_at            INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_blocks_hash ON blocks(hash);
      CREATE INDEX IF NOT EXISTS idx_blocks_ts ON blocks(ts DESC);

      CREATE TABLE IF NOT EXISTS transactions (
        hash                  TEXT PRIMARY KEY,
        block_number          INTEGER NOT NULL,
        block_hash            TEXT,
        ts                    INTEGER NOT NULL,
        tx_index              INTEGER NOT NULL DEFAULT 0,
        from_addr             TEXT NOT NULL,
        to_addr               TEXT,
        created_contract      TEXT,
        nonce                 INTEGER,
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
        log_count             INTEGER NOT NULL DEFAULT 0,
        token_transfer_count  INTEGER NOT NULL DEFAULT 0,
        category              TEXT,
        error                 TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tx_block ON transactions(block_number DESC, tx_index DESC);
      -- from/to_block address indexes removed 2026-08-15 (zero production scans;
      -- address pages read the aggregated tables). See schema-explorer.sql.
      -- Partial index so the receipt enricher can find transactions still missing
      -- gas/fee/status (written NULL by the fast log-based path) without a full scan.
      CREATE INDEX IF NOT EXISTS idx_tx_unenriched ON transactions(block_number DESC)
        WHERE gas_used IS NULL;
      CREATE INDEX IF NOT EXISTS idx_tx_ts ON transactions(ts DESC);

      CREATE TABLE IF NOT EXISTS logs (
        tx_hash       TEXT NOT NULL,
        log_index     INTEGER NOT NULL,
        block_number  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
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
      -- Deliberately NO idx_logs_ts here, unlike the Postgres schema: the SQLite
      -- copy of these explorer tables is a legacy artifact on deployments that
      -- moved to EXPLORER_DB_BACKEND=postgres (a 55 GB nest.db exists in prod),
      -- and CREATE INDEX runs synchronously inside this constructor — it froze
      -- the indexer role's boot for the whole build (2026-08-13). On a genuine
      -- sqlite-backend deployment the pruner's chunked deletes fall back to a
      -- ts scan, which is acceptable at sqlite-scale table sizes.

      CREATE TABLE IF NOT EXISTS token_transfers (
        chain_id      INTEGER NOT NULL DEFAULT 0,
        tx_hash       TEXT NOT NULL,
        log_index     INTEGER NOT NULL,
        block_number  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
        token         TEXT NOT NULL,
        from_addr     TEXT NOT NULL,
        to_addr       TEXT NOT NULL,
        amount        TEXT NOT NULL DEFAULT '0',
        decimals      INTEGER,
        symbol        TEXT,
        name          TEXT,
        is_mint       INTEGER NOT NULL DEFAULT 0,
        is_burn       INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tx_hash, log_index)
      );
      -- token/from/to_block indexes removed 2026-08-15 (zero production scans).
      CREATE INDEX IF NOT EXISTS idx_tt_ts ON token_transfers(ts DESC);

      -- Materialized per-holder balances (sum(in) - sum(out), REAL/approximate to
      -- match the legacy derivation). Maintained incrementally as token_transfers
      -- are inserted and seeded once by a backfill, so topHolders/holderCount are
      -- indexed lookups instead of a full 2x scan of a token's transfers.
      CREATE TABLE IF NOT EXISTS token_balances (
        token    TEXT NOT NULL,
        address  TEXT NOT NULL,
        balance  REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (token, address)
      );
      CREATE INDEX IF NOT EXISTS idx_token_balances_rank ON token_balances(token, balance DESC);
      CREATE INDEX IF NOT EXISTS idx_token_balances_wallet ON token_balances(address, balance DESC);

      -- ERC-721 transfers (4-topic Transfer logs). token_id is TEXT: ids are
      -- uint256 and routinely exceed SQLite's integer range.
      CREATE TABLE IF NOT EXISTS nft_transfers (
        tx_hash       TEXT NOT NULL,
        log_index     INTEGER NOT NULL,
        block_number  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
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
      -- Block-range reads (PG uses BRIN; SQLite has none, so a plain btree).
      CREATE INDEX IF NOT EXISTS idx_nft_tr_block ON nft_transfers(block_number);

      -- Current owner per (contract, token_id), latest-wins by (block, log_index)
      -- — same coalescing rule the DEX side uses; stale writes are rejected by the
      -- upsert guard. A burned token's owner is the burn address (honest data).
      -- token_uri/image_url are lazily resolved on read and cached here.
      CREATE TABLE IF NOT EXISTS nft_tokens (
        contract            TEXT NOT NULL,
        token_id            TEXT NOT NULL,
        owner               TEXT NOT NULL,
        last_block          INTEGER NOT NULL,
        last_log_index      INTEGER NOT NULL,
        last_ts             INTEGER NOT NULL,
        token_uri           TEXT,
        image_url           TEXT,
        metadata_fetched_ts INTEGER,
        PRIMARY KEY (contract, token_id)
      );
      CREATE INDEX IF NOT EXISTS idx_nft_tokens_owner ON nft_tokens(owner, last_block DESC);

      -- ERC-1155 transfer legs: TransferSingle is one row (transfer_index 0);
      -- a TransferBatch expands to one row per (id, value), transfer_index
      -- keeping the PK unique. token_id/amount are TEXT: both are uint256.
      CREATE TABLE IF NOT EXISTS nft_1155_transfers (
        tx_hash        TEXT NOT NULL,
        log_index      INTEGER NOT NULL,
        transfer_index INTEGER NOT NULL,
        block_number   INTEGER NOT NULL,
        ts             INTEGER NOT NULL,
        contract       TEXT NOT NULL,
        token_id       TEXT NOT NULL,
        from_addr      TEXT NOT NULL,
        to_addr        TEXT NOT NULL,
        amount         TEXT NOT NULL DEFAULT '0',
        PRIMARY KEY (tx_hash, log_index, transfer_index)
      );
      CREATE INDEX IF NOT EXISTS idx_nft1155_tr_contract_block ON nft_1155_transfers(contract, block_number DESC);
      CREATE INDEX IF NOT EXISTS idx_nft1155_tr_token ON nft_1155_transfers(contract, token_id);
      CREATE INDEX IF NOT EXISTS idx_nft1155_tr_block ON nft_1155_transfers(block_number);

      -- ERC-1155 balances are ADDITIVE (amount deltas from genuinely-new
      -- transfer legs only), NOT latest-wins like nft_tokens — replaying a
      -- delta would double-count, so the insert-reports-new guard feeds them.
      -- amount is a raw signed decimal-string sum: order-independent, so the
      -- backward backfill walk may leave it transiently negative until the
      -- matching mint lands. Reads clamp/hide non-positive amounts.
      CREATE TABLE IF NOT EXISTS nft_1155_balances (
        contract        TEXT NOT NULL,
        token_id        TEXT NOT NULL,
        owner           TEXT NOT NULL,
        amount          TEXT NOT NULL DEFAULT '0',
        last_block      INTEGER NOT NULL DEFAULT 0,
        last_log_index  INTEGER NOT NULL DEFAULT 0,
        last_ts         INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (contract, token_id, owner)
      );
      CREATE INDEX IF NOT EXISTS idx_nft1155_bal_owner ON nft_1155_balances(owner, last_block DESC);

      -- Per-token ERC-1155 metadata cache (uri(id) with the {id} substitution
      -- applied, lazily resolved on read). Separate from balances so metadata
      -- is written once per token, not duplicated per owner.
      CREATE TABLE IF NOT EXISTS nft_1155_tokens (
        contract            TEXT NOT NULL,
        token_id            TEXT NOT NULL,
        token_uri           TEXT,
        image_url           TEXT,
        metadata_fetched_ts INTEGER,
        PRIMARY KEY (contract, token_id)
      );

      CREATE TABLE IF NOT EXISTS native_transfers (
        tx_hash       TEXT PRIMARY KEY,
        block_number  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
        from_addr     TEXT NOT NULL,
        to_addr       TEXT NOT NULL,
        value         TEXT NOT NULL DEFAULT '0',
        is_internal   INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_nt_from_block ON native_transfers(from_addr, block_number DESC);
      CREATE INDEX IF NOT EXISTS idx_nt_to_block ON native_transfers(to_addr, block_number DESC);
      -- No idx_nt_ts — same boot-freeze rationale as the logs table above.

      CREATE TABLE IF NOT EXISTS contract_creations (
        address        TEXT PRIMARY KEY,
        creator        TEXT NOT NULL,
        tx_hash        TEXT NOT NULL,
        block_number   INTEGER NOT NULL,
        ts             INTEGER NOT NULL,
        bytecode_hash  TEXT,
        is_proxy       INTEGER NOT NULL DEFAULT 0,
        implementation TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cc_creator ON contract_creations(creator);
      -- Partial index so the background bytecode enricher can find unresolved
      -- rows without scanning the whole table.
      CREATE INDEX IF NOT EXISTS idx_cc_unresolved ON contract_creations(block_number)
        WHERE bytecode_hash IS NULL;

      CREATE TABLE IF NOT EXISTS address_relationships (
        src                   TEXT NOT NULL,
        dst                   TEXT NOT NULL,
        first_ts              INTEGER NOT NULL DEFAULT 0,
        last_ts               INTEGER NOT NULL DEFAULT 0,
        tx_count              INTEGER NOT NULL DEFAULT 0,
        success_count         INTEGER NOT NULL DEFAULT 0,
        fail_count            INTEGER NOT NULL DEFAULT 0,
        native_value          TEXT NOT NULL DEFAULT '0',
        token_transfer_count  INTEGER NOT NULL DEFAULT 0,
        contract_calls        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (src, dst)
      );
      CREATE INDEX IF NOT EXISTS idx_rel_src ON address_relationships(src, tx_count DESC);
      CREATE INDEX IF NOT EXISTS idx_rel_dst ON address_relationships(dst, tx_count DESC);

      CREATE TABLE IF NOT EXISTS address_stats (
        address           TEXT PRIMARY KEY,
        first_seen_ts     INTEGER NOT NULL DEFAULT 0,
        last_seen_ts      INTEGER NOT NULL DEFAULT 0,
        first_seen_block  INTEGER NOT NULL DEFAULT 0,
        last_seen_block   INTEGER NOT NULL DEFAULT 0,
        sent_count        INTEGER NOT NULL DEFAULT 0,
        recv_count        INTEGER NOT NULL DEFAULT 0,
        is_contract       INTEGER NOT NULL DEFAULT 0,
        created_contracts INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS entity_labels (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        chain_id    INTEGER NOT NULL DEFAULT 0,
        address     TEXT NOT NULL,
        name        TEXT NOT NULL,
        category    TEXT NOT NULL DEFAULT 'unknown',
        source      TEXT NOT NULL DEFAULT 'nest',
        confidence  REAL NOT NULL DEFAULT 0.5,
        is_public   INTEGER NOT NULL DEFAULT 1,
        origin      TEXT NOT NULL DEFAULT 'automatic',
        evidence    TEXT,
        created_at  INTEGER NOT NULL DEFAULT 0,
        updated_at  INTEGER NOT NULL DEFAULT 0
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
        confidence     REAL NOT NULL DEFAULT 0.5,
        source         TEXT NOT NULL DEFAULT 'nest',
        created_at     INTEGER NOT NULL DEFAULT 0,
        updated_at     INTEGER NOT NULL DEFAULT 0
      );

      -- ======================================================================
      -- NFT MARKET (Stage A) — SQLite twin of the tables in
      -- backend/db/postgres/schema-explorer.sql (keep the two in sync).
      -- Writers/readers all sit behind EXPLORER_NFT_MARKET_ENABLED (default
      -- false), so with the flag off these exist but stay empty.
      -- ======================================================================

      CREATE TABLE IF NOT EXISTS nft_collections (
        contract          TEXT PRIMARY KEY,
        name              TEXT,
        symbol            TEXT,
        standard          TEXT,
        holder_count      INTEGER NOT NULL DEFAULT 0,
        lifetime_sales    INTEGER NOT NULL DEFAULT 0,
        first_sale_ts     INTEGER,
        last_activity_ts  INTEGER,
        updated_ts        INTEGER NOT NULL DEFAULT 0
      );

      -- Canonical sales tape: one row per NFT leg of a venue fill (fill_index =
      -- leg ordinal) or per fallback-matched/mint transfer (fill_index 0).
      -- kind 'sale' | 'amm_swap' | 'mint' — never blended in aggregates.
      CREATE TABLE IF NOT EXISTS nft_sales (
        tx_hash       TEXT NOT NULL,
        log_index     INTEGER NOT NULL,
        fill_index    INTEGER NOT NULL DEFAULT 0,
        block_number  INTEGER NOT NULL,
        ts            INTEGER NOT NULL,
        contract      TEXT NOT NULL,
        token_id      TEXT NOT NULL,
        standard      TEXT NOT NULL DEFAULT 'erc721',
        amount        TEXT NOT NULL DEFAULT '1',
        buyer         TEXT NOT NULL,
        seller        TEXT NOT NULL,
        venue         TEXT NOT NULL,
        kind          TEXT NOT NULL DEFAULT 'sale',
        currency      TEXT,
        price_raw     TEXT NOT NULL DEFAULT '0',
        price_native  REAL,
        PRIMARY KEY (tx_hash, log_index, fill_index)
      );
      CREATE INDEX IF NOT EXISTS idx_nft_sales_contract_ts ON nft_sales(contract, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_nft_sales_token_ts ON nft_sales(contract, token_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_nft_sales_buyer_ts ON nft_sales(buyer, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_nft_sales_seller_ts ON nft_sales(seller, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_nft_sales_ts ON nft_sales(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_nft_sales_trade_contract_ts ON nft_sales(contract, ts DESC) WHERE kind <> 'mint';

      -- Windows: 3600 / 86400 / 604800 / 2592000. floor_source ALWAYS labels
      -- floor_native ('listing' | 'last_sale'); both NULL together.
      CREATE TABLE IF NOT EXISTS nft_collection_stats (
        contract           TEXT NOT NULL,
        window_sec         INTEGER NOT NULL,
        sale_count         INTEGER NOT NULL DEFAULT 0,
        volume_native      REAL NOT NULL DEFAULT 0,
        amm_count          INTEGER NOT NULL DEFAULT 0,
        amm_volume_native  REAL NOT NULL DEFAULT 0,
        unique_buyers      INTEGER NOT NULL DEFAULT 0,
        unique_sellers     INTEGER NOT NULL DEFAULT 0,
        median_native      REAL,
        floor_native       REAL,
        floor_source       TEXT,
        holders            INTEGER NOT NULL DEFAULT 0,
        top10_share        REAL,
        wash_score         REAL NOT NULL DEFAULT 0,
        wash_reasons       TEXT NOT NULL DEFAULT '[]',
        computed_ts        INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (contract, window_sec)
      );
      CREATE INDEX IF NOT EXISTS idx_nft_cs_window ON nft_collection_stats(window_sec);

      -- The design doc's PK is (venue, source_addr, contract, COALESCE(token_id,
      -- '*')); SQLite realizes it with a materialized token_key column defaulting
      -- to '*' (writers set token_key = token_id when the listing is per-token).
      CREATE TABLE IF NOT EXISTS nft_listings (
        venue         TEXT NOT NULL,
        source_addr   TEXT NOT NULL,
        contract      TEXT NOT NULL,
        token_id      TEXT,
        token_key     TEXT NOT NULL DEFAULT '*',
        listing_class TEXT NOT NULL DEFAULT 'onchain',
        maker         TEXT,
        currency      TEXT,
        price_raw     TEXT NOT NULL DEFAULT '0',
        price_native  REAL,
        expiry_ts     INTEGER,
        updated_ts    INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (venue, source_addr, contract, token_key)
      );
      CREATE INDEX IF NOT EXISTS idx_nft_listings_floor
        ON nft_listings(contract, price_native ASC) WHERE price_native IS NOT NULL;

      -- ERC-6551 token-bound accounts (schema only in Stage A).
      CREATE TABLE IF NOT EXISTS nft_tba_accounts (
        account         TEXT PRIMARY KEY,
        implementation  TEXT,
        token_contract  TEXT NOT NULL,
        token_id        TEXT NOT NULL,
        salt            TEXT,
        chain_id        INTEGER NOT NULL DEFAULT 0,
        created_block   INTEGER,
        created_ts      INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_nft_tba_token ON nft_tba_accounts(token_contract, token_id);
    `);

    // Additive migrations for databases created before a column existed.
    // The rollback path is only a rollback path if it BOOTS: CREATE TABLE IF
    // NOT EXISTS no-ops against an old-shape table, and a prepared INSERT
    // naming a missing column throws on every leaderboard refresh.
    this.addColumnIfMissing("trader_leaderboard", "first_ts", "INTEGER NOT NULL DEFAULT 0");
    this.addColumnIfMissing("trader_pnl", "retired_qty", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("tokens", "total_supply", "TEXT NOT NULL DEFAULT '0'");
    this.addColumnIfMissing("tokens", "logo_url", "TEXT");
    this.addColumnIfMissing("tokens", "logo_checked_at", "INTEGER");
    this.addColumnIfMissing("pairs", "version", "TEXT NOT NULL DEFAULT 'v2'");
    this.addColumnIfMissing("pairs", "sqrt_price_x96", "TEXT");
    // Nullable on purpose: existing rows have no fee tier and backfilling one would
    // mean an RPC read per pair. They fill in as each pool is next touched.
    this.addColumnIfMissing("pairs", "fee_tier", "INTEGER");
    this.addColumnIfMissing("pairs", "pool_id", "TEXT");
    this.addColumnIfMissing("metrics_history", "swap_attempts_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "swap_failures_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "swap_rate_limited_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "traffic_req_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "traffic_err_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "traffic_unique_ips_per_min", "REAL NOT NULL DEFAULT 0");
    this.addColumnIfMissing("metrics_history", "traffic_top_ip_share", "REAL NOT NULL DEFAULT 0");
    // Treasury valuation history (nullable — null means "not tracked / unknown").
    this.addColumnIfMissing("metrics_history", "treasury_total_usd", "REAL");
    this.addColumnIfMissing("metrics_history", "treasury_native_usd", "REAL");
    this.addColumnIfMissing("metrics_history", "treasury_nest_usd", "REAL");
    // Chain-state history (head vs tip, watermarks, ledgers, live vs replay).
    // Nullable, no default — instant additive ALTERs; null = not sampled.
    for (const col of [
      "node_exec_head",
      "chain_tip",
      "head_age_sec",
      "dex_watermark",
      "explorer_watermark",
      "behind_tip",
      "gap_pending_blocks",
      "explorer_gap_blocks",
    ]) {
      this.addColumnIfMissing("metrics_history", col, "INTEGER");
    }
    this.addColumnIfMissing("metrics_history", "live_blocks_per_min", "REAL");
    this.addColumnIfMissing("metrics_history", "replay_blocks_per_min", "REAL");
    // Existing gap rows predate the attempt cap; they are all still pending.
    this.addColumnIfMissing("ingest_gaps", "status", "TEXT NOT NULL DEFAULT 'pending'");
    // Out-of-order guards on the OHLC/hourly rollups (see the candles DDL
    // comment). Nullable, no default — an instant additive ALTER even on a
    // populated table. Existing rows start NULL = "position unknown; the first
    // position-carrying write claims that side" (the sqlite DEX tables are
    // legacy on postgres deployments but stay schema-consistent).
    this.addColumnIfMissing("candles", "open_block", "INTEGER");
    this.addColumnIfMissing("candles", "open_log_index", "INTEGER");
    this.addColumnIfMissing("candles", "close_block", "INTEGER");
    this.addColumnIfMissing("candles", "close_log_index", "INTEGER");
    this.addColumnIfMissing("pair_hourly", "open_block", "INTEGER");
    this.addColumnIfMissing("pair_hourly", "open_log_index", "INTEGER");
    this.addColumnIfMissing("pair_hourly", "close_block", "INTEGER");
    this.addColumnIfMissing("pair_hourly", "close_log_index", "INTEGER");
    // Raw JSON metadata blob per token (NFT Stage A; JSONB on Postgres, TEXT
    // here). Nullable, no default — an instant additive ALTER.
    this.addColumnIfMissing("nft_tokens", "metadata", "TEXT");
    // Detection receipt (services/launchReceipts.ts). Nullable, NO default —
    // adding the column must not stamp pre-receipts rows (never backfilled).
    this.addColumnIfMissing("launches", "first_seen_ms", "INTEGER");
    // LaunchImageJob calldata-scan stamp (final verdict — calldata is
    // immutable). Nullable, no default.
    this.addColumnIfMissing("launches", "image_scan_ts", "INTEGER");
    // NFT image job (nft/NftImageJob.ts): its own attempt stamp + the
    // collection cover. Nullable, no default — instant additive ALTERs.
    this.addColumnIfMissing("nft_tokens", "image_checked_ts", "INTEGER");
    this.addColumnIfMissing("nft_collections", "cover_image", "TEXT");
    // Screener liquidity in native units, converted to USD at read time
    // (schema-dex.sql has the why). Nullable, no default — an instant
    // additive ALTER; the liquidity sort moves to it, so its index is built
    // here, after the column is guaranteed to exist (plain DESC: SQLite sorts
    // NULLs last under DESC, which is the Postgres index's NULLS LAST). The
    // liquidity_usd sort index is no longer created, and — as on Postgres —
    // not dropped at boot.
    this.addColumnIfMissing("token_listings", "liquidity_native", "REAL");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_token_listings_liquidity_native ON token_listings(liquidity_native DESC)",
    );
  }

  /**
   * Periodically checkpoint the WAL with TRUNCATE so the -wal file stays bounded.
   *
   * In WAL mode a passive auto-checkpoint can't advance past the oldest active
   * reader, so with several processes (indexer + explorer + api) constantly
   * reading and writing the shared file, un-checkpointed frames — and the -wal
   * file — grow without bound (observed >1GB). A large WAL slows every write's
   * page lookups, which showed up as the explorer's per-tick persist time
   * climbing from ~3s to ~15s and its throughput collapsing below the block rate.
   * Frequent PASSIVE checkpoints keep the count of un-checkpointed frames low
   * (that count — not the file size — is what slows writes). PASSIVE is
   * non-blocking: it flushes what it can and returns immediately without waiting
   * on the writer/reader lock, so it doesn't stall live ingestion. That matters
   * because a blocking TRUNCATE checkpoint here caused ~9s persist spikes every
   * interval (it wrote the whole WAL back under lock), repeatedly setting the
   * explorer's catch-up back. PASSIVE lets the WAL space be reused instead of
   * growing, and the file itself is reset by the TRUNCATE in `close()` on clean
   * shutdown. Only writer processes (indexer/explorer/all) should call this.
   */
  public startCheckpointing(intervalMs: number): void {
    if (this.checkpointTimer) return;
    this.checkpointTimer = setInterval(() => {
      try {
        this.db.pragma("wal_checkpoint(PASSIVE)");
      } catch (err) {
        // Non-fatal: a busy checkpoint just retries next interval.
        this.logger.debug("WAL checkpoint failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }, intervalMs);
    this.checkpointTimer.unref?.();
    this.logger.info("WAL checkpointing started", { intervalMs });
  }

  /** Add a column to an existing table if it isn't already present (idempotent). */
  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.some((c) => c.name === column)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    this.logger.info("Applied schema migration", { table, column });
  }

  public close(): void {
    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = undefined;
    }
    // Final TRUNCATE checkpoint on clean shutdown so the -wal file doesn't linger
    // large (a force-kill skips this, which is how it had bloated to >1GB).
    try {
      this.db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      /* best-effort */
    }
    this.db.close();
    this.logger.info("Database closed");
  }
}
