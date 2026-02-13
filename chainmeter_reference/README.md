GalaScope DB Integration Docs

Purpose
- This folder is the integration reference for teams building independent apps on top of the `galascope` schema.
- It documents what to query, why it exists, and how to use the optimized RPC dispatchers, views, materialized views, and key indexes safely.

Read This First
- Start with `api.md` for endpoint and dispatcher usage.
- Use `database.md` for object catalog and index strategy.
- Use `defi.md` for pool/LP semantics and caveats.
- Use `example_queries.sql` for copy/paste query patterns.
- Use `erd.mmd` for a visual map.

Production Query Entry Points
- Optimized RPC dispatchers (preferred for apps):
  - `website_tx_dispatcher`
  - `website_context_dispatcher`
  - `website_asset_dispatcher`
  - `website_token_stats_dispatcher`
  - `website_token_price_dispatcher`
  - `website_token_price_current_dispatcher`
  - `website_token_trades_dispatcher`
  - `website_pool_overview_dispatcher`
  - `website_pool_lookup_dispatcher`
  - `website_pool_candles_dispatcher`
  - `website_pool_trades_dispatcher`

Core Read Models
- Views:
  - `vfact_gc_transactions`
  - `vfact_gc_transactions_web`
- Materialized views:
  - `mv_dex_pool_overview`
  - `mv_dex_pool_candles`
  - `mv_token_stats_rolling`
  - `mv_token_price_daily_90d`

Key Facts and Dimensions
- Facts:
  - `fact_gc_transactions`
  - `fact_dex_token_price`
  - `fact_dex_price`
  - `fact_gc_pools_state_hist`
  - `fact_gc_liquidity_positions_hist`
  - `fact_gc_liquidity_positions_current`
- Dimensions:
  - `dim_asset`
  - `dim_wallet`
  - `dim_gc_pools`
  - plus `dim_tx_type`, `dim_tx_creator_type`, and asset classification dimensions

Operational Notes
- Pricing and DeFi projections are maintained by server-side processors (`process_assets`, `process_fact_dex_price`) and materialized view refresh jobs.
- If RPC signatures change and PostgREST does not see updates immediately, reload schema cache:
  - `NOTIFY pgrst, 'reload schema';`

Data Access Stability
- External teams should target dispatcher RPCs and documented views/MVs rather than querying staging tables or raw transformation internals.
- This reduces coupling and keeps integrations stable as internals evolve.
