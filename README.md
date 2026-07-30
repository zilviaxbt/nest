# Nest — Blockchain Analytics

A chain-agnostic trading terminal and analytics platform. **Robinhood Chain** is the default network; the architecture supports additional EVM chains with minimal code.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 15 (App Router, Turbopack) |
| Language | TypeScript |
| UI | Tailwind CSS |
| Charts | lightweight-charts |
| Blockchain | viem + `blockchain/` provider/service layer |
| Validation | Zod |
| Testing | Vitest |

## Architecture

```
UI → app/api/* → blockchain/services → IndexerPort / BlockchainProvider
                                         │                    │
                                   HttpIndexer /          EvmProvider
                                   PlaceholderIndexer         │
                                                    RobinhoodProvider
                                                    EthereumProvider
                                                    BaseProvider
```

Adding a chain:

1. Add `blockchain/chains/<name>.ts` config (from env)
2. Add a thin `*Provider extends EvmProvider` if needed
3. Register in `ProviderFactory`

## Getting Started

```bash
cp .env.example .env.local
# Fill RPC_URL, CHAIN_ID, EXPLORER_URL, etc.

npm install
npm run dev
```

App: [http://localhost:3000](http://localhost:3000)

Without `RPC_URL` / `INDEXER_URL`, the UI boots and APIs return empty data (placeholders). Set env vars as infrastructure becomes available.

## Environment

See [`.env.example`](.env.example) for:

- `ACTIVE_CHAIN`, `RPC_URL`, `CHAIN_ID`
- Native currency, explorer, indexer, price API
- DEX factory/router/wrapped native/multicall
- Premium gating (`PREMIUM_*`)
- Nest Swap (`UNISWAP_API_KEY`, `NEST_TREASURY_ADDRESS`, `ETHEREUM_RPC_URL`, `ROBINHOOD_RPC_URL`, `SWAP_*`)

## Nest Swap

Non-custodial swaps + cross-chain onboarding into Robinhood Chain, powered by the
**Uniswap Trading API**. The browser never calls Uniswap directly and never sees
the API key. Route: `/swap` (also linked from token pages via **Buy / Swap**).

Server-only setup (never expose these to the browser):

```bash
UNISWAP_API_KEY=...          # server-only; never NEXT_PUBLIC_
NEST_TREASURY_ADDRESS=0x...  # public fee recipient (no private key anywhere)
ETHEREUM_RPC_URL=...         # read-only, for tx/receipt verification
ROBINHOOD_RPC_URL=...        # read-only
NEST_SWAP_FEE_BPS=15         # 0.15% interface fee (server-controlled)
```

The fee is chosen exclusively by the server; the client can only display it.
Feature flags (`SWAP_UNISWAPX_ENABLED`, `SWAP_ETH_TO_RH_TOKEN_ENABLED`) default
off and are surfaced via `/api/swap/config`. See
[`docs/nest-swap-implementation.md`](docs/nest-swap-implementation.md),
[`docs/nest-swap-api.md`](docs/nest-swap-api.md),
[`docs/nest-swap-security.md`](docs/nest-swap-security.md), and
[`docs/nest-swap-testing.md`](docs/nest-swap-testing.md).

## Scripts

```bash
npm run dev      # Turbopack dev server
npm run build    # Production build
npm start        # Production server
npm test         # Vitest
npm run lint     # ESLint
```

## License

Private — not for distribution.
