# Nest Migration Report

## Summary

Migrated **MoonWatcher** (GalaChain / GalaScope DEX screener) to **Nest**, a chain-agnostic EVM analytics platform with Robinhood Chain as the default network. All Gala/ChainMeter integrations were removed. Blockchain access is abstracted behind `BlockchainProvider` → `EvmProvider` → thin chain providers, with services and placeholder indexers so the app builds without live Robinhood infra.

## Files deleted

- `lib/data/**` (galascope, pools, trades, candles, tokens, launchpad, galachain-launchpad)
- `lib/indexer/run.ts`
- `chainmeter_reference/**`
- `CHAINMETER_SUMMARY.md`
- `GALASWAP_API_SUMMARY.md`
- `GALASWAP_API_ENDPOINTS.md`
- `galaswap_api_example.js`
- `public/gala-logo.png`
- `GalaScope big picture.drawio`

## Major additions

### `blockchain/`

- `interfaces/` — `BlockchainProvider`, `IndexerPort`, `ExplorerPort`, `PricePort`, `DexPort`
- `types/` — ChainConfig, Pool/Trade/Candle/Launch DTOs, Token, Block, Tx, NFT
- `chains/` — `robinhood.ts`, `ethereum.ts`, `base.ts` (env-driven)
- `providers/` — `EvmProvider`, `RobinhoodProvider`, `EthereumProvider`, `BaseProvider`, `ProviderFactory`
- `adapters/` — `PlaceholderIndexer`, `HttpIndexer`, `ConfigExplorer`, `PlaceholderPrice`/`HttpPrice`, `ConfigDex`
- `services/` — Blocks, Transactions, Wallet, Tokens, NFT, Explorer, Price, Pools, Trades, Candles, Search, Launches, Bridge, DeFi, Premium + `container.ts`
- `utils/` — address helpers, errors

### Config

- Rewrote `lib/env.ts` (Zod) for EVM network + premium env vars
- Added `.env.example`

### Wallet

- Replaced ethers + Gala `eth|` / `client|` addressing with viem EIP-6963 wallet adapter (`lib/wallet/context.tsx`)
- Storage key: `nest_wallet`

### API routes

All `app/api/*` routes now call `getServices()` only (no direct RPC/Gala calls).

## Dependencies

| Removed | Added |
|---------|-------|
| `ethers` | `viem` |

Package name: `nest`

## Branding

- MoonWatcher / MoonScreener / Moonfolio → Nest / Portfolio
- Favorites key: `nest_favorites`
- Metadata, README, UI copy, Header nav (explorer/DEX from public env)

## Remaining TODOs

1. Wire a real Robinhood Chain indexer to `INDEXER_URL` (pools, swaps, OHLCV, launches, bridges).
2. Implement Uniswap-style factory discovery in `DexPort` when DEX contracts are published.
3. Connect `PRICE_API_URL` / explorer API key flows when available.
4. Implement premium transfer detection in the indexer (`checkPremiumTransfers`).
5. Populate curated trending slots (`lib/trending.ts`).
6. Replace placeholder logos/favicon with final Nest brand assets if desired.
7. Optional: remove unused Radix/lucide packages if still unused.

## Suggested future improvements

- Redis-backed cache for multi-instance deploys
- Subgraph / custom indexer for DEX analytics
- Multi-chain switcher UI (factory already supports registration)
- Contract ABIs package for Robinhood DEX once published
- E2E tests against a mock indexer

## Verification

Run:

```bash
npm test
npm run lint
npm run build
```
