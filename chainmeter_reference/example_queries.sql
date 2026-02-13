-- GalaScope integration query cookbook
SET search_path TO galascope;

-- =====================================================
-- 1) Optimized RPC dispatchers (preferred)
-- =====================================================

-- Latest transactions page 0
SELECT *
FROM galascope.website_tx_dispatcher('get_last_txs', NULL, 0, NULL, NULL);

-- Wallet transactions
SELECT *
FROM galascope.website_tx_dispatcher('get_wallet_txs', 'client|YOUR_WALLET', 0, 25, NULL);

-- Single transaction
SELECT *
FROM galascope.website_tx_dispatcher('get_transaction', NULL, 0, NULL, 'TX_HASH_HEX');

-- Block context
SELECT *
FROM galascope.website_context_dispatcher('get_block', 9310426, NULL);

-- Trace context
SELECT *
FROM galascope.website_context_dispatcher('get_traceid', NULL, 123456789);

-- Assets (supports asset_id and asset_address)
SELECT *
FROM galascope.website_asset_dispatcher(ARRAY['GALA/Unit/none/none', 'E3bVbsc7viP1A8tn3ayChk3BAt']);

-- Token stats
SELECT *
FROM galascope.website_token_stats_dispatcher(ARRAY['GALA/Unit/none/none']);

-- Token price candles (daily + live)
SELECT *
FROM galascope.website_token_price_dispatcher(ARRAY['GALA/Unit/none/none'])
ORDER BY date_utc DESC;

-- Token current + rolling 24h delta
SELECT *
FROM galascope.website_token_price_current_dispatcher(ARRAY['GALA/Unit/none/none']);

-- Token trades (swaps + transfers, valid only)
SELECT *
FROM galascope.website_token_trades_dispatcher('GALA/Unit/none/none', 0, 10);

-- Pool overview list
SELECT *
FROM galascope.website_pool_overview_dispatcher()
ORDER BY volume_24h_usd DESC NULLS LAST
LIMIT 25;

-- Pool lookup by hash/wallet/name
SELECT *
FROM galascope.website_pool_lookup_dispatcher('5c0e402911c2c9151656e440d15ee96ceb0501d6af90a5e3cbdb04a2a51d4de3');

-- Pool candles
SELECT *
FROM galascope.website_pool_candles_dispatcher('5c0e402911c2c9151656e440d15ee96ceb0501d6af90a5e3cbdb04a2a51d4de3', '1h')
ORDER BY ts_bucket DESC
LIMIT 200;

-- Pool trades
SELECT *
FROM galascope.website_pool_trades_dispatcher('5c0e402911c2c9151656e440d15ee96ceb0501d6af90a5e3cbdb04a2a51d4de3', 50);

-- =====================================================
-- 2) Views and materialized views
-- =====================================================

-- Enriched transaction view (web-safe)
SELECT block_number, tx_number, created_at, tx_type, tx_subtype, sender, recipient, usd_volume
FROM galascope.vfact_gc_transactions_web
ORDER BY block_number DESC, tx_in_block DESC, op_index DESC
LIMIT 50;

-- Rich transaction projection
SELECT block_number, tx_number, tx_type, tx_subtype, asset_id, asset_address,
       swap_token_0_asset_id, swap_token_0_asset_address,
       swap_token_1_asset_id, swap_token_1_asset_address,
       usd_volume
FROM galascope.vfact_gc_transactions
ORDER BY block_number DESC, tx_in_block DESC, op_index DESC
LIMIT 50;

-- Pool overview MV
SELECT *
FROM galascope.mv_dex_pool_overview
ORDER BY volume_24h_usd DESC NULLS LAST
LIMIT 50;

-- Pool candles MV
SELECT *
FROM galascope.mv_dex_pool_candles
WHERE pool_hash = '5c0e402911c2c9151656e440d15ee96ceb0501d6af90a5e3cbdb04a2a51d4de3'
  AND bucket = '1h'
ORDER BY ts_bucket DESC
LIMIT 100;

-- Token stats rolling MV
SELECT *
FROM galascope.mv_token_stats_rolling
WHERE asset_id = 'GALA/Unit/none/none';

-- Token daily prices MV
SELECT *
FROM galascope.mv_token_price_daily_90d
WHERE asset_id = 'GALA/Unit/none/none'
ORDER BY date_utc DESC
LIMIT 90;

-- =====================================================
-- 3) Index-aware direct queries
-- =====================================================

-- Tx hash lookup (uses ix_fact_tran_txnum)
SELECT *
FROM galascope.fact_gc_transactions
WHERE tx_number = 'TX_HASH_HEX';

-- Recent block range (uses ix_fct_tran_blocknum)
SELECT block_number, tx_number, tx_in_block, op_index
FROM galascope.fact_gc_transactions
WHERE block_number >= 9300000
ORDER BY block_number DESC, tx_in_block DESC, op_index DESC
LIMIT 200;

-- Token by external address (uses ix_dim_asset_address)
SELECT asset_key, asset_id, asset_address, token_name
FROM galascope.dim_asset
WHERE asset_address = 'E3bVbsc7viP1A8tn3ayChk3BAt';

-- Latest token prices by asset key (uses ix_fact_dex_token_price_asset_time)
SELECT p.asset_key, p.price_usd, p.observed_at
FROM galascope.fact_dex_token_price p
WHERE p.asset_key = 1
ORDER BY p.observed_at DESC
LIMIT 100;

-- Pool history by pool_name (uses ix_gc_pools_hist_pool)
SELECT block_number, tx_number, pool_name, sqrt_price, liquidity
FROM galascope.fact_gc_pools_state_hist
WHERE pool_name = 'GALA$Unit$none$none/GUSDC$Unit$none$none/3000'
ORDER BY block_number DESC
LIMIT 100;
