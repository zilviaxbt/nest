PostgREST and RPC API Guide

Base Access
- PostgREST base URL: use your deployed endpoint.
- Schema: `galascope`
- Recommended header:
  - `Accept-Profile: galascope`

Pagination and Safety Rules
- Always paginate.
- For table/view queries, prefer `Range` headers:
  - `Range-Unit: items`
  - `Range: 0-99`
- Always include deterministic ordering for paging (example: `created_at.desc,block_number.desc,tx_in_block.desc,op_index.desc`).
- Avoid full scans on `fact_gc_transactions` and `fact_dex_token_price`.

Optimized Dispatcher RPCs (Preferred)

1) Transactions
- Function: `website_tx_dispatcher(arg_endpoint,arg_address,arg_page,arg_size,arg_tx)`
- Endpoints:
  - `get_transaction`
  - `get_last_txs`
  - `get_wallet_txs`
- Returns: `SETOF vfact_gc_transactions_web`
- Use when:
  - You need explorer feeds, wallet tx history, or tx lookup by hash.

2) Context
- Function: `website_context_dispatcher(arg_endpoint,arg_block,arg_trace)`
- Endpoints:
  - `get_block`
  - `get_traceid`
- Returns: `(block_number, traceid, tx_number)`
- Use when:
  - You need trace/block relationship context.

3) Assets
- Function: `website_asset_dispatcher(arg_payload text[])`
- Uses: `get_assets_by_ids`
- Accepts both `asset_id` and encoded `asset_address` values.
- Use when:
  - You need metadata cards (name/image/decimals/description/current price).

4) Token Stats
- Function: `website_token_stats_dispatcher(arg_payload text[])`
- Source: `mv_token_stats_rolling`
- Use when:
  - You need 24h/7d/30d swap, transfer, volume, pool and LP counts.

5) Token Price Series (daily + live)
- Function: `website_token_price_dispatcher(arg_payload text[])`
- Sources:
  - historical daily from `mv_token_price_daily_90d`
  - live day candle from `fact_dex_token_price`
- Use when:
  - You need token chart candles.

6) Token Current Price + Rolling 24h Delta
- Function: `website_token_price_current_dispatcher(arg_payload text[])`
- Source: `fact_dex_token_price`
- Returns:
  - `price_usd`, `observed_at`, `price_24h_usd`, `observed_at_24h`, `change_24h_pct`
- Use when:
  - You need accurate rolling 24h change in token headers/widgets.

7) Token Trades
- Function: `website_token_trades_dispatcher(arg_token,arg_page,arg_size)`
- Source: `vfact_gc_transactions`
- Includes valid swaps and valid transfers.
- Use when:
  - You need token recent activity table.

8) Pool Overview
- Function: `website_pool_overview_dispatcher()`
- Source: `mv_dex_pool_overview` + `dim_asset`
- Use when:
  - You need the DEX pool list page with TVL/volume/APR and token addresses.

9) Pool Lookup
- Function: `website_pool_lookup_dispatcher(arg_pool_hash)`
- Source: `dim_gc_pools`
- Resolves by `pool_hash`, `pool_wallet`, or `pool_name`.
- Use when:
  - Search bar needs pool routing by hash/pool wallet.

10) Pool Candles
- Function: `website_pool_candles_dispatcher(arg_pool_hash,arg_bucket)`
- Sources:
  - historical from `mv_dex_pool_candles`
  - live intraday from `fact_gc_transactions`
- Buckets: `30m`, `1h`, `4h`, `1d`
- Use when:
  - You need screener chart OHLCV candles.

11) Pool Trades
- Function: `website_pool_trades_dispatcher(arg_pool_hash,arg_limit)`
- Source: `vfact_gc_transactions`
- Returns valid swaps for a pool from sender/recipient pool wallet sides.
- Use when:
  - You need recent swaps table on pool page.

Common RPC Examples (replace BASE)

Get latest tx feed (page 0)
```bash
curl -H "Accept-Profile: galascope" \
  "BASE/rpc/website_tx_dispatcher?arg_endpoint=get_last_txs&arg_page=0"
```

Get wallet txs
```bash
curl -H "Accept-Profile: galascope" \
  "BASE/rpc/website_tx_dispatcher?arg_endpoint=get_wallet_txs&arg_address=client%7Cabc&arg_page=0&arg_size=20"
```

Get token stats
```bash
curl -H "Accept-Profile: galascope" \
  "BASE/rpc/website_token_stats_dispatcher?arg_payload={GALA/Unit/none/none}"
```

Get token rolling 24h current price
```bash
curl -H "Accept-Profile: galascope" \
  "BASE/rpc/website_token_price_current_dispatcher?arg_payload={GALA/Unit/none/none}"
```

Get pool candles (1h)
```bash
curl -H "Accept-Profile: galascope" \
  "BASE/rpc/website_pool_candles_dispatcher?arg_pool_hash=5c0e...d4de3&arg_bucket=1h"
```

When Direct Table/View Access Is Acceptable
- `vfact_gc_transactions_web`: broad explorer output for app views.
- `vfact_gc_transactions`: richer tx projection (includes asset_address fields).
- MVs (`mv_*`): stable read models for chart/stats/screener.

Do Not Build Against
- staging or transient processing objects in active ETL windows (`assets_stg`, temporary tables created by processors).

Error Behavior
- Dispatchers raise `kaput` with SQLSTATE for invalid inputs (`22023`, `42501`, `54000`).
- Treat them as caller input validation errors.
