# GalaScope Integration Changelog

Purpose
- Track database/API contract changes relevant to external builders.
- Emphasize compatibility impact and required consumer actions.

How to use
- Read top to bottom (latest first).
- For each entry, check:
  - `Impact` (`none`, `low`, `medium`, `breaking`)
  - `Action Required`

## 2026-02-10

### Added: DEX Screener Data Contract (`low`)
- Added and stabilized dispatcher set for screener and pool pages:
  - `galascope.website_pool_overview_dispatcher()`
  - `galascope.website_pool_lookup_dispatcher(arg_pool_hash text)`
  - `galascope.website_pool_candles_dispatcher(arg_pool_hash text, arg_bucket text)`
  - `galascope.website_pool_trades_dispatcher(arg_pool_hash text, arg_limit int)`
- Supporting read models documented:
  - `galascope.mv_dex_pool_overview`
  - `galascope.mv_dex_pool_candles`

Action Required
- Prefer these RPCs over custom direct joins for pool UI/API features.

---

### Added: Token Page Data Contract (`low`)
- Added/stabilized token RPCs:
  - `galascope.website_token_stats_dispatcher(arg_payload text[])`
  - `galascope.website_token_price_dispatcher(arg_payload text[])`
  - `galascope.website_token_trades_dispatcher(arg_token text, arg_page int, arg_size int)`
- Added current-price RPC with rolling 24h baseline:
  - `galascope.website_token_price_current_dispatcher(arg_payload text[])`

Action Required
- Use `website_token_price_current_dispatcher` for 24h change badges/headers.
- Keep chart candles on `website_token_price_dispatcher`.

---

### Changed: `website_token_price_current_dispatcher` Return Shape (`medium`)
- Return columns now include:
  - `price_24h_usd numeric(38,18)`
  - `observed_at_24h timestamptz`
  - `change_24h_pct numeric(38,18)`
- Existing columns remain:
  - `asset_id`, `asset_key`, `price_usd`, `observed_at`

Action Required
- If your client has strict response typing, update model definitions.
- Reload PostgREST cache after deployment:
  - `NOTIFY pgrst, 'reload schema';`

---

### Added: External Token Address Support in Core Views (`low`)
- `galascope.vfact_gc_transactions` and `galascope.vfact_gc_transactions_web` expose:
  - `swap_token_0_asset_address`
  - `swap_token_1_asset_address`
  - `asset_address`

Action Required
- For user-facing token copy/search, use `asset_address` fields instead of `asset_id` where applicable.

---

### Added: Encoded Address Lookup Path (`low`)
- Asset metadata path supports both canonical and encoded lookups:
  - `galascope.get_assets_by_ids(p_asset_ids text[])`
  - `galascope.website_asset_dispatcher(arg_payload text[])`
- Both `asset_id` and `asset_address` are accepted.

Action Required
- None required if you already call `website_asset_dispatcher`.

---

### Added: Integration Documentation Suite (`none`)
- Updated docs for external teams:
  - `docs/README.md`
  - `docs/api.md`
  - `docs/database.md`
  - `docs/defi.md`
  - `docs/example_queries.sql`
  - `docs/erd.mmd`

Action Required
- Use docs as the source of truth for new integrations.

## Changelog Template

```md
## YYYY-MM-DD

### Added|Changed|Deprecated|Removed: <title> (`none|low|medium|breaking`)
- <what changed>
- <where it changed>

Action Required
- <what consumers must do>
```
