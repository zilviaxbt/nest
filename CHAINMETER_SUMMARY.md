# Chainmeter Reference — Summary for MoonWatcher

## Data sources

- **PostgREST API (read-only):** `http://51.81.209.242:3000`
- **Schema:** `galascope` (header: `Accept-Profile: galascope`)
- **Pagination:** `Range-Unit: items`, `Range: 0-99`; optional `Prefer: count=exact`
- **Reference folder:** `chainmeter_reference/` — README, api.md, database.md, defi.md, example_queries.sql, changelog.md

---

## Preferred entry points (use these first)

Docs say: *"External teams should target dispatcher RPCs and documented views/MVs rather than querying staging tables or raw transformation internals."*

### DEX screener / pool pages (from changelog 2026-02-10)

| RPC | Purpose |
|-----|---------|
| `website_pool_overview_dispatcher()` | Pool list with TVL, volume, APR, token addresses (source: `mv_dex_pool_overview` + dim_asset) |
| `website_pool_lookup_dispatcher(arg_pool_hash text)` | Resolves by **pool_hash**, **pool_wallet**, or **pool_name**. Use for pair page lookup. |
| `website_pool_candles_dispatcher(arg_pool_hash, arg_bucket)` | OHLCV by pool; buckets: `30m`, `1h`, `4h`, `1d`. Historical from MV + same-day live. |
| `website_pool_trades_dispatcher(arg_pool_hash, arg_limit)` | Recent valid swaps for the pool. |

### Token pages

| RPC | Purpose |
|-----|---------|
| `website_token_stats_dispatcher(arg_payload text[])` | 24h/7d/30d swap/transfer/volume, pool/LP counts |
| `website_token_price_dispatcher(arg_payload text[])` | Chart candles (daily + live) |
| `website_token_price_current_dispatcher(arg_payload text[])` | Current price + rolling 24h baseline + `change_24h_pct` |
| `website_token_trades_dispatcher(arg_token, arg_page, arg_size)` | Recent swaps + transfers for a token |

### Explorer / assets

| RPC | Purpose |
|-----|---------|
| `website_tx_dispatcher(...)` | get_transaction, get_last_txs, get_wallet_txs |
| `website_context_dispatcher(...)` | get_block, get_traceid |
| `website_asset_dispatcher(arg_payload text[])` | Asset metadata by asset_id or asset_address |

---

## Canonical pool identity (defi.md)

- **pool_hash:** 64-hex; use for routing, search, and API inputs (candles/trades dispatchers take this).
- **pool_wallet:** `service|pool_<pool_hash>`.
- **pool_name:** Token-path id, e.g. `token0$cat$type$addKey/token1$cat$type$addKey/fee`.

For app-level routing and API calls, treat **pool_hash** as canonical. `website_pool_lookup_dispatcher` accepts pool_hash, pool_wallet, or pool_name so we can resolve from our URL segment (encoded pool_name) and get back pool_hash for candles/trades.

---

## Key tables & shapes (when not using dispatchers)

### Pools (current snapshot)

- **Table:** `dim_gc_pools`
- **Primary key:** `pool_name` = `token0$cat$type$addKey/token1$cat$type$addKey/fee`
- **Columns:** token0, token1, fee (bps), sqrt_price, current_tick, liquidity, gross_liquidity, token0_amount, token1_amount, updated_at (and pool_hash / pool_wallet if present)

### Pool overview (screener list)

- **MV:** `mv_dex_pool_overview` — price ratio, TVL, 24h/7d volume, APR; unique on pool_hash.

### Pool candles

- **MV:** `mv_dex_pool_candles` — historical OHLCV by (pool_hash, bucket, ts_bucket); buckets 30m, 1h, 4h, 1d.
- **Table:** `fact_dex_price` — per-pool per-minute snapshots (pool_name, observed_at, token0_usd, token1_usd).

### Trades

- **View:** `vfact_gc_transactions` — swap_token_0/1_amt, swap_token_0/1_asset_id, asset_address fields.
- Pool trades RPC uses sender/recipient matching `service|pool_<hash>`.

### Token stats / price

- **MV:** `mv_token_stats_rolling`, `mv_token_price_daily_90d`
- **Table:** `fact_dex_token_price` — token-level price over time.

### Launchpad

- **Table:** `dim_gc_launchpad` — new launches (pump.gala.com equivalent when populated).

---

## Conventions

- **Pool name:** `token0$cat$type$addKey/token1$cat$type$addKey/fee` (e.g. `GALA$Unit$none$none/GUSDC$Unit$none$none/3000`).
- **Pool hash:** 64-hex; preferred for dispatcher calls (candles, trades).
- **Quantities:** numeric(26,8); timestamps: timestamptz.
- **Asset id:** slash form e.g. `GALA/Unit/none/none`; payload for token RPCs: `{GALA/Unit/none/none}`.

---

## Integration notes for this app

- **Pair list:** Can switch from `dim_gc_pools` to `website_pool_overview_dispatcher()` for TVL/volume/APR and token addresses.
- **Pair page:** Use `website_pool_lookup_dispatcher(decoded_pool_name_or_hash)` so one segment resolves by pool_name; use returned `pool_hash` for `website_pool_candles_dispatcher` and `website_pool_trades_dispatcher`.
- **Candles:** Dispatcher buckets are 30m, 1h, 4h, 1d (no 1m/5m); map 1m/5m to 30m or keep current fact_dex_price + client aggregation for sub-hour.
- **Trades:** Prefer `website_pool_trades_dispatcher(pool_hash, limit)` over filtering vfact_gc_transactions in app.
- After schema/RPC changes on server: `NOTIFY pgrst, 'reload schema';`
