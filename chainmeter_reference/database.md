Database Object Catalog (Schema: galascope)

Conventions
- `*_key` columns are surrogate keys.
- Timestamps are `timestamptz` unless noted.
- Most quantities are `numeric(26,8)`.

High-Value Objects by Purpose

Explorer / API Projection
- `vfact_gc_transactions`
  - Enriched transaction projection from `fact_gc_transactions` + dimensions.
  - Includes sender/recipient/creator wallets, tx type/subtype, asset identity, swap legs, USD volume, and token addresses.
- `vfact_gc_transactions_web`
  - Web-safe projection of `vfact_gc_transactions`.
  - Used as return type for `website_tx_dispatcher`.

DEX Screener and Charting
- `mv_dex_pool_overview` (materialized)
  - Current pool card model (price ratio, TVL, 24h/7d volume, APR).
  - Filters low-liquidity/test pools.
  - Unique index: `(pool_hash)`.
- `mv_dex_pool_candles` (materialized)
  - Historical OHLCV by pool and bucket (`30m`, `1h`, `4h`, `1d`).
  - Unique index: `(pool_hash, bucket, ts_bucket)`.

Token Page Models
- `mv_token_stats_rolling` (materialized)
  - Rolling 24h/7d/30d swap/transfer counts and volume, pool/LP counts.
  - Unique index: `(asset_key)`.
- `mv_token_price_daily_90d` (materialized)
  - Daily OHLC per token for last 90 days (excluding current day).
  - Unique index: `(asset_key, date_utc)`.
- `website_token_price_current_dispatcher` (RPC)
  - Current price + real rolling 24h baseline + `%` change.

Core Fact Tables
- `fact_gc_transactions`
  - Main normalized transaction fact with DeFi enrichment.
- `fact_dex_token_price`
  - Token-level price points over time.
- `fact_dex_price`
  - Pool-level minute price snapshots.
- `fact_gc_pools_state_hist`
  - Pool state history snapshots.
- `fact_gc_liquidity_positions_hist`
  - LP add/remove events.
- `fact_gc_liquidity_positions_current`
  - Current LP position state.

Core Dimension Tables
- `dim_asset`
  - Canonical token identity by `asset_id` and external-facing `asset_address`.
- `dim_wallet`
  - Wallet identity and uppercase search helper.
- `dim_gc_pools`
  - Current pool state and canonical pool hash/wallet mapping.
- `dim_tx_type`, `dim_tx_creator_type`, asset dimensions (`type/category/collection/rarity`)
  - Classification dimensions for facts.

Index Strategy (Practical Reference)

Critical Transaction Indexes (`fact_gc_transactions`)
- `ix_fct_tran_blocknum` on `(block_number DESC)`
  - Fast latest block scans.
- `ix_fct_tran_createdat` on `(created_at)`
  - Time-range filters.
- `ix_fact_tran_txnum` on `(tx_number)`
  - Tx hash lookup.
- `ix_fact_tx_block_op` on `(block_number DESC, tx_number, tx_in_block)`
  - Block+tx ordering.
- `fact_gc_transactions_sender_idx` on `(tx_sender_key, block_number DESC, tx_in_block, op_index)`
- `vfact_gc_tx_wallet_idx` on `(tx_recipient_key, block_number DESC, tx_in_block, op_index)`
  - Wallet timeline access.
- `idx_fct_traceid` on `(traceid)`
  - Trace lookups.

Price and Pool Indexes
- `fact_dex_token_price`:
  - `ix_fact_dex_token_price_observed_at`
  - `ix_fact_dex_token_price_asset_time`
  - `ix_fact_dex_token_price_latest_price`
- `fact_dex_price`:
  - `ix_fact_dex_price_observed_at`
  - `ix_fact_dex_price_pool_time`
- `dim_gc_pools`:
  - `ix_gc_pool_names`
  - `ix_gc_pools_tokens`

Asset and Wallet Indexes
- `dim_asset`:
  - `dim_asset_asset_id_key` (unique)
  - `ux_dim_asset_tuple` (unique composite)
  - `ix_dim_asset_address_raw`
  - `ix_dim_asset_address`
- `dim_wallet`:
  - `dim_wallet_wallet_ucase_idx`
  - `idx_dim_wallet_upper`
  - `ix_wallet_acc`

History and LP Indexes
- `fact_gc_pools_state_hist`: `ix_gc_pools_hist_pool`
- `fact_gc_liquidity_positions_hist`:
  - `ix_gc_lp_pool`
  - `ix_gc_lp_position`
- `fact_gc_liquidity_positions_current`: `ix_pos_current`

Optimized Dispatcher Map (What To Use)
- Explorer tx feed/wallet/tx hash:
  - `website_tx_dispatcher`
- Block/trace context lookups:
  - `website_context_dispatcher`
- Token metadata by `asset_id` or `asset_address`:
  - `website_asset_dispatcher`
- Token stats and chart data:
  - `website_token_stats_dispatcher`
  - `website_token_price_dispatcher`
  - `website_token_price_current_dispatcher`
  - `website_token_trades_dispatcher`
- DEX screener data:
  - `website_pool_overview_dispatcher`
  - `website_pool_lookup_dispatcher`
  - `website_pool_candles_dispatcher`
  - `website_pool_trades_dispatcher`

Operational Notes
- Materialized views must be refreshed by scheduler/ops jobs to keep UI/API current.
- PostgREST schema reload after function signature changes:
  - `NOTIFY pgrst, 'reload schema';`

Integration Guidance
- Prefer dispatcher RPCs for app read paths.
- Use direct table/view access for analytics workloads, and only with strict pagination + filters.
- Avoid depending on staging internals and temporary ETL artifacts.
