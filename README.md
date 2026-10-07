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

Two applications. This repo root is the Next.js web app; `backend/` is a separate
Node service that does the actual chain indexing and owns the data.

```
browser
   │  (never talks to the backend, the DB, or any vendor API directly)
   ▼
app/api/*  ── the BFF seam: validation, caching, rate limiting, secrets
   │
   ├─→ blockchain/services ─→ IndexerPort ─→ NestIndexer ──→ backend/ REST API
   │                              │                            (NEST_API_URL)
   │                              └─ DexScreenerIndexer (fallback)
   │                              └─ Http / Placeholder (alt. adapters)
   │
   ├─→ blockchain/providers ─→ EvmProvider ─→ JSON-RPC  (RobinhoodProvider,
   │                                                     EthereumProvider, …)
   ├─→ swap/  ────────────────→ Uniswap Trading API  (server-only API key)
   └─→ lib/{chat,social} ─→ Redis + data/*.json

backend/  (separate process group, NEST_ROLE = indexer | explorer | api)
   Robinhood Chain JSON-RPC
        │
        ├─ LogPoller     → PairCreated/Swap/Sync/Mint/Burn → DEX indexers
        └─ CoreIndexer   → full blocks/txs/logs/transfers  → explorer indexers
                                     │
                            repositories (the only DB access layer)
                                     │
                          Postgres (both datasets) + SQLite (metrics history)
                                     │
                            Express REST on :4000  →  consumed by app/api/*
```

See [`docs/HANDOFF.md`](docs/HANDOFF.md) for the full picture, and
[`backend/README.md`](backend/README.md) for the indexer internals.

Adding a chain:

1. Add `blockchain/chains/<name>.ts` config (from env)
2. Add a thin `*Provider extends EvmProvider` if needed
3. Register in `ProviderFactory`

Note that multi-chain is currently scaffolding: `chains/ethereum.ts` and
`chains/base.ts` read the same `RPC_URL` / `CHAIN_ID` as robinhood, so only one
chain is really configurable at a time.

## Getting Started

The web app alone will boot, but it renders almost nothing without the backend —
that service owns the pools, trades, candles and explorer data. Start both.

```bash
# 1. Shared infra: Postgres (both datasets) + Redis (sessions, cache, limits)
docker compose up -d

# 2. Backend indexer + REST API on :4000
cd backend
cp .env.example .env      # fill RPC_URL — needs a real archive endpoint
npm install               # builds better-sqlite3 natively; needs build tools
npm run dev               # starts the indexer, explorer and api roles

# 3. Web app on :3000
cd ..
cp .env.example .env.local
npm install
npm run dev
```

App: [http://localhost:3000](http://localhost:3000) — the real entry point is
`/screener`; `/` is the marketing landing page.

With `INDEXER_PROVIDER=nest` (the default) the app expects the backend on
`NEST_API_URL` (default `http://localhost:4000/api`) and falls back to
DexScreener for what the backend does not serve. Set `INDEXER_PROVIDER=placeholder`
to boot with no data source at all — APIs then return empty data rather than
erroring.

## Environment

See [`.env.example`](.env.example) for:

- `ACTIVE_CHAIN`, `RPC_URL`, `CHAIN_ID`
- `NEST_API_URL` — the backend REST API (server-only; never reaches the browser)
- `INDEXER_PROVIDER` — `nest` (default) | `http` | `dexscreener` | `placeholder`
- `REDIS_URL` — rate limiting, chat sessions/nonces, swap quote store. Optional
  locally, but **required for any multi-instance deploy**: without it, sessions
  and rate-limit buckets are per-process and social content falls back to JSON
  files on local disk.
- Native currency, explorer, indexer, price API
- DEX factory/router/wrapped native/multicall
- Premium gating (`PREMIUM_*`)
- Nest Swap (`UNISWAP_API_KEY`, `NEST_TREASURY_ADDRESS`, `ETHEREUM_RPC_URL`, `ROBINHOOD_RPC_URL`, `SWAP_*`)

## Nest Swap

Non-custodial swaps + cross-chain onboarding into Robinhood Chain, powered by the
**Uniswap Trading API**. The browser never calls Uniswap directly and never sees
the API key.

The swap widget lives at `/my-nest`, as one cell of the My Nest dashboard, and is
also embedded in pair and token pages via **Buy / Swap**. `/swap` is kept as a
redirect to `/my-nest` — note that the components still live in `app/swap/` and
are imported cross-route from there.

Server-only setup (never expose these to the browser):

```bash
UNISWAP_API_KEY=...          # server-only; never NEXT_PUBLIC_
NEST_TREASURY_ADDRESS=0x...  # public fee recipient (no private key anywhere)
ETHEREUM_RPC_URL=...         # read-only, for tx/receipt verification
ROBINHOOD_RPC_URL=...        # read-only
NEST_TOKEN_ADDRESS=0x...     # $NEST contract; unset ⇒ every wallet pays Tier 1
```

The interface fee is a **loyalty ladder keyed on the wallet's `$NEST` holdings**,
defined in code (`NEST_FEE_TIERS` in `swap/config/swap-config.ts`) because it is a
product decision rather than a deployment secret:

| Tier | `$NEST` held | Fee |
|------|--------------|-----|
| 1 | $0 | 0.30% |
| 2 | $100 | 0.25% |
| 3 | $500 | 0.20% |
| 4 | $1,000 | 0.15% |
| 5 | $5,000 | 0.10% |

Holdings are read on-chain and priced via the analytics backend, cached for
`NEST_FEE_HOLDINGS_TTL_SECONDS`. The fee is chosen exclusively by the server, is
clamped to the ladder values, is re-verified against the treasury address at
execution time (`assertFeeIntegrity`), and is hard-capped at
`NEST_FEE_HARD_CAP_BPS` (1.00%). The client can only display it.

> There is no `NEST_SWAP_FEE_BPS`. An earlier single-rate 15 bps env var was
> replaced by the ladder above; nothing reads that name any more. If you have it
> in a `.env.local`, it is inert.

Feature flags (`SWAP_UNISWAPX_ENABLED`, `SWAP_ETH_TO_RH_TOKEN_ENABLED`) default
off and are surfaced via `/api/swap/config`. UniswapX in particular is not wired
end-to-end — do not enable it without reading
[`docs/nest-swap-implementation.md`](docs/nest-swap-implementation.md) first. Also
see [`docs/nest-swap-api.md`](docs/nest-swap-api.md),
[`docs/nest-swap-security.md`](docs/nest-swap-security.md), and
[`docs/nest-swap-testing.md`](docs/nest-swap-testing.md).

Note that `lib/liquidity/actions.ts` is a **second** transaction-building path
(add/remove Uniswap v2 and v3 liquidity, used by the `/defi` pages). Unlike Nest
Swap it builds and sends transactions entirely client-side, with no server route,
no server-side validation and no ops reporting, against the router and
position-manager addresses hardcoded in `lib/liquidity/constants.ts`. It has not
had the review that `swap/` has. HostDudes' review in #89 (ported with
adaptations) covered one slice of it: keeping a broadcast's hash and refusing a
second send until it ends (`lib/liquidity/pending.ts`), binding a v3 removal to
the selected pool, and amount precision (a deposit is never rounded up, a
minimum always is). Approvals, the router calldata, the disclosure and the rest
of the path have not been reviewed.

## Backend

`backend/` is a separate npm package and a separate deployment: an Express +
ethers indexer and REST API that owns every number the UI renders. It reads
Robinhood Chain over plain JSON-RPC (no third-party indexer), prices tokens
on-chain, rolls up candles / hourly volume / trader stats, and serves both the DEX
analytics API and the block-explorer API on `:4000`.

It runs as three processes selected by `NEST_ROLE` (`indexer`, `explorer`, `api`)
which share one RPC quota by statically slicing it. Data lives in Postgres —
DEX meta watermarks included, in the `dex_meta` table since the 2026-08-16
migration — with SQLite retained only for monitoring metrics history.

See [`backend/README.md`](backend/README.md) and
[`docs/HANDOFF.md`](docs/HANDOFF.md).

## Social layer

There is a wallet-identity and community layer that the rest of this README used
to omit entirely: chat rooms (global, per-pair/token, and DMs), claimable
nicknames, a friend graph with DM privacy, and moderation (mutes/bans). Identity
is the wallet address, proven once by an off-chain `personal_sign` that mints a
24-hour session token, so individual messages do not prompt the wallet.

Storage is split: chat messages and nicknames prefer Redis (falling back to
`data/*.json`), while the friend graph and moderation state are **JSON files
only** under `data/`. That directory is gitignored — it holds live user content
and does not survive an ephemeral filesystem or a multi-instance deploy. Moving
those two stores onto Redis or Postgres is outstanding work.

Token-gated guilds were removed on 2026-10-06 (owner ruling). Their stored data
was left in place so the removal can be reverted: the guild store under the
Redis key `guild:store` (mirrored to `data/guilds.json`), and each guild's chat
history under `chat:room:guild:<id>` (also mirrored into
`data/chat-messages.json`). The chat routes now reject `guild:` room ids, so
none of it can be read or written.

## Scripts

```bash
npm run dev      # Turbopack dev server
npm run build    # Production build
npm start        # Production server
npm test         # Vitest
npm run lint     # ESLint

npm run load:smoke        # k6 smoke test against localhost:3000
npm run nitro:check-host  # self-hosted Nitro archive node: host readiness
npm run nitro:verify-l1   #   ... L1 execution + beacon reachability
npm run nitro:verify-sync #   ... sync gate before cutover
```

## License

Private — not for distribution.
