DeFi Model and Query Guide

Scope
- This document covers the GalaScope DeFi read model for pools, swaps, liquidity positions, and candles.
- It focuses on what external app teams should query and what each model means.

Canonical Pool Identity
- `pool_hash`: 64-hex hash used for routing/search/API inputs.
- `pool_wallet`: `service|pool_<pool_hash>`.
- `pool_name`: token-path identifier used in storage for some internal joins.

Current Pool Snapshot
- Table: `dim_gc_pools`
- Holds latest known pool state:
  - token pair, fee, `sqrt_price`, `current_tick`, `liquidity`, reserves (`token0_amount`, `token1_amount`), wallet/hash mapping.
- Preferred consumer endpoint:
  - `website_pool_overview_dispatcher()` (returns pool cards plus token addresses).

Pool Overview Read Model
- MV: `mv_dex_pool_overview`
- Computes:
  - `price_token1_per_token0`
  - `tvl_usd`
  - `volume_24h_usd`
  - `volume_7d_usd`
  - `apr_24h`
- Includes only valid swap volume (`tx_validation_enum='VALID'`) and excludes low-quality/test pools.

Pool Candles
- MV: `mv_dex_pool_candles`
  - Historical OHLCV by bucket (`30m`, `1h`, `4h`, `1d`) from valid swaps.
- RPC: `website_pool_candles_dispatcher(arg_pool_hash,arg_bucket)`
  - Returns historical rows from MV (`is_live=false`) plus same-day live candles from raw facts (`is_live=true`).
- Volume source:
  - `usd_volume` from `fact_gc_transactions` valid swaps.

Pool Trades
- RPC: `website_pool_trades_dispatcher(arg_pool_hash,arg_limit)`
- Returns recent valid swaps for that pool (sender/recipient side matching `service|pool_<hash>`).

LP Positions
- History table: `fact_gc_liquidity_positions_hist`
  - Event-level add/remove operations.
- Current table: `fact_gc_liquidity_positions_current`
  - Latest position state keyed by `position_id`.
  - Current token amounts are recomputed from liquidity and pool price model.

Pool State History
- Table: `fact_gc_pools_state_hist`
- One row per observed pool state snapshot with `sqrt_price`, tick, liquidity, fee growth.

Pricing Model Notes
- Pool and token USD metrics depend on populated token prices in `fact_dex_token_price`.
- Missing token price points propagate as null TVL/volume-derived metrics.

Performance Notes for DeFi Consumers
- Use dispatchers first (`website_pool_*`) to avoid duplicating logic.
- If querying raw tables:
  - page results,
  - filter by pool hash/pool name and time windows,
  - order by indexed fields (`created_at`, `block_number`, `pool_name`).

Known Semantic Distinction
- Some LP tables use pool hash-like identity while pool dimension/state snapshots may use token-path `pool_name`.
- For app-level routing and API calls, treat `pool_hash` as canonical.
