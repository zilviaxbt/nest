# Nest — Backend

The data engine for **Nest**, an analytics platform specialized for **Robinhood
Chain** (an Ethereum L2, chain id `4663`). It indexes the chain directly and
serves prices, pairs, charts, liquidity and volume from **our own database** — so
the frontend never depends on DexScreener, GeckoTerminal, CoinGecko, Blockscout,
Covalent or Moralis, and never gets rate-limited by them.

Everything you see below is derived **only** from on-chain data.

> **This file describes the original single-process v1 design and is out of date.**
> It is still accurate on *why* things work the way they do (polling, on-chain
> pricing, the repository seam) but not on *how it now runs*. The gaps:
>
> | This README says | Reality |
> |---|---|
> | One process | Three, selected by `NEST_ROLE` = `indexer` \| `explorer` \| `api` |
> | SQLite, "zero setup" | Postgres for both datasets (`docker compose up -d`); DEX meta watermarks in Postgres `dex_meta` since 2026-08-16; SQLite retained for metrics history |
> | `BACKFILL_BLOCKS` default 50k | Currently 900k for DEX; explorer history backfill is separate (`EXPLORER_HISTORY_BACKFILL_BLOCKS`) |
> | Uniswap V2 events only | V2 **and** V3 (V3 has no `Sync`, so `V3StateRefresher` re-reads state from chain) |
> | — | A full **block explorer** pipeline (`CoreIndexer`, `ReceiptEnricher`, `RelationshipAggregator`) feeding blocks/txs/logs/transfers/holders |
> | — | A **monitoring server** on `127.0.0.1:9090`: metrics, kill-switches, and a read-only SQL console |
> | — | Per-role RPC budget slicing (`RPC_BUDGET_SHARE_*`), since all three roles share one provider quota |
> | API table below | Omits the `/api/explorer/*` routes and newer endpoints (`/pairs/:address/stats`, `/activity`, bubble-map) |
> | — | PM2 (`ecosystem.config.cjs`) and systemd units in `deploy/` |
>
> Authoritative current docs: [`../docs/HANDOFF.md`](../docs/HANDOFF.md) and
> [`../docs/nest-postgres-migration.md`](../docs/nest-postgres-migration.md).
> Also note `tsc_errors.txt`, if you find a copy, is a stale July snapshot — the
> backend typechecks clean.

---

## What it does

1. Connects to Robinhood Chain over HTTPS RPC (the chain has no working
   WebSocket, so we poll — see "Why polling" below).
2. **Backfills** recent history, then **tails** the chain in real time, pulling
   only the DEX events we care about via `eth_getLogs` (efficient).
3. Decodes Uniswap-V2 events: `PairCreated`, `Swap`, `Sync`, `Mint`, `Burn`.
4. **Discovers pairs and tokens** automatically (no hardcoded token lists) and
   resolves each token's `symbol`/`name`/`decimals` from the chain.
5. Tracks each pair's **reserves** and derives, purely on-chain:
   - token prices in **ETH** and **USD** (USD comes from the on-chain
     stablecoin/WETH pool — e.g. USDG — not an external feed),
   - **multi-hop pricing** (a token quoted in VIRTUAL is priced via VIRTUAL→WETH),
   - **liquidity**, **24h volume**, **24h price change**, and **OHLC candles**.
6. Stores everything in a local **SQLite** database (a single file, zero setup).
7. Serves it all over a **REST API** the frontend calls.

---

## Quick start

```bash
cd backend
# .env already contains the discovered Robinhood Chain settings.
# (If starting fresh: cp .env.example .env)
npm install
npm run dev
```

You'll see logs like `New block…`, pairs/tokens being discovered, then
`REST API listening`. The first run backfills `BACKFILL_BLOCKS` (default 50k)
blocks; smaller = faster to get going.

Then, in another terminal:

```bash
curl http://localhost:4000/api/stats
curl "http://localhost:4000/api/trending?limit=10"
```

Scripts:

| Command             | What it does                          |
| ------------------- | ------------------------------------- |
| `npm run dev`       | Run in watch mode (auto-restart)      |
| `npm run build`     | Compile TypeScript to `dist/`         |
| `npm start`         | Run the compiled build                |
| `npm run typecheck` | Type-check without emitting           |

---

## API

Base URL: `http://localhost:<PORT>/api`

| Endpoint                                  | Description                                   |
| ----------------------------------------- | --------------------------------------------- |
| `GET /health`                             | Liveness probe                                |
| `GET /stats`                              | Chain head, indexer height, counts, ETH/USD   |
| `GET /tokens?limit`                       | Tokens ranked by 24h volume                   |
| `GET /tokens/:address`                    | Token detail + its pairs                      |
| `GET /tokens/:address/swaps?limit`        | Recent trades for a token                     |
| `GET /pairs?limit&sort=volume\|liquidity\|recent&versions&confirmed` | Pairs list; optional `versions=v2,v3` keeps only those AMM versions (unknown version = 400); optional `confirmed=1` keeps only pools whose stored reserves the DB can stand behind: no self-announced pool, and no pool last seen before an unresolved ingest gap, a routine skip-ahead (pending, under two hours old, at most 36,000 blocks) aside (other values = 400). Both apply before `limit` |
| `GET /pairs/:address`                     | Pair detail (price, liquidity, volume, +/-)   |
| `GET /pairs/:address/swaps?limit`         | Recent trades for a pair                      |
| `GET /pairs/:address/candles?interval&limit` | OHLC candles (`1m,5m,15m,1h,4h,1d`)        |
| `GET /trending?limit`                     | Highest 24h volume                            |
| `GET /gainers?limit` / `GET /losers?limit`| Biggest 24h movers                            |
| `GET /search?q=`                          | Search tokens by symbol/name/address          |

All responses are JSON. CORS is enabled so a browser frontend can call it.

---

## Configuration (`.env`)

Key settings (see `.env.example` for the full annotated list):

| Variable                  | Meaning                                             |
| ------------------------- | -------------------------------------------------- |
| `RPC_URL`                 | Chain RPC (HTTPS). **The biggest lever on speed.** |
| `PORT`                    | API port (default 4000)                            |
| `WRAPPED_NATIVE_ADDRESS`  | WETH address (pricing base)                        |
| `DEX_FACTORY_ADDRESSES`   | Uniswap-V2 factories (comma-separated)             |
| `STABLECOIN_ADDRESSES`    | Optional; else stablecoins auto-detected by symbol |
| `BACKFILL_BLOCKS`         | How far back to scan on first run                  |
| `RPC_MAX_CONCURRENCY`     | Max simultaneous RPC calls (avoid rate limits)     |
| `DATABASE_PATH`           | SQLite file location                               |

---

## Why polling (not WebSocket)?

Robinhood Chain's RPC exposes **HTTPS only** — WebSocket attempts return HTTP 400.
So instead of subscribing to blocks, we poll `eth_getLogs` for our event topics in
bounded block-range chunks. This is actually *more* efficient for a screener: we
fetch only the ~1k relevant logs per range instead of every transaction in every
block. Block timestamps are interpolated from the range endpoints to keep RPC
usage low.

> **Rate limits:** the public RPC throttles aggressively (HTTP 429). The client
> respects this with a global concurrency cap + backoff. For faster backfills and
> production use, point `RPC_URL` at a **dedicated/paid RPC** or your own node —
> this is the single most impactful upgrade.

---

## Architecture

```
Robinhood Chain (HTTPS RPC)
        │  eth_getLogs (Swap/Sync/Mint/Burn/PairCreated)
        ▼
   LogPoller ──decode──▶ LogDecoderService ──uses──▶ AbiRegistry
        │  DecodedEvent (+ block timestamp)
        ▼
   EventDispatcher ── routes by event name ──▶ Feature indexers
        │                                        ├─ PairIndexer     (new pairs + tokens)
        │                                        ├─ LiquidityIndexer(reserves from Sync)
        │                                        └─ SwapIndexer     (trades + valuation)
        ▼
   SQLite  ◀── PriceService (reserves → ETH/USD, multi-hop) ──▶  AnalyticsService
        │                                                              │
        └──────────────────────────────────────────────────▶  REST API (Express)  ──▶ Frontend
```

### Directory layout (`backend/src`)

```
config/       Env loading + validation (only reader of process.env)
rpc/          HttpChainClient (getLogs/call/timestamps, retry, rate-limit guard)
chain/        Contracts (on-chain token/pair readers)
indexer/      LogPoller (backfill + live tail), EventDispatcher, LogDecoderService
  decoders/   AbiRegistry (topic0 -> event)
  abis/       Uniswap V2 + ERC-20 fragments
  handlers/   BaseEventHandler
indexers/     Feature indexers: pairs, swaps, liquidity (+ token/holder/wallet stubs)
services/     TokenMetadataService, PairService (discovery + metadata)
pricing/      PriceService (on-chain ETH/USD, multi-hop routing, valuations)
database/     SQLite Database + repositories (tokens, pairs, swaps, meta)
api/          AnalyticsService (DTOs) + ApiServer (REST)
interfaces/   Contracts for every component (SOLID / dependency injection)
types/        Shared types (models, events, config, chain)
utils/        Logger, JSON (BigInt-safe), concurrency/semaphore, decimals
```

### Design principles

- **SOLID + dependency injection**: components depend on interfaces; everything is
  wired in one composition root (`Application.ts`). No global state.
- **Open for extension**: add a DEX by registering its ABI; add a feature by
  adding an event handler — the pipeline never changes.
- **Own the data**: prices, liquidity, volume and USD are all derived from chain
  reserves. No third-party analytics providers.
- **Resilient**: idempotent swaps (keyed by `block-logIndex`), persisted progress
  (resumes exactly where it left off), per-cycle error isolation, RPC retry +
  rate-limit backoff.

### Roadmap seams (already stubbed)

Holders/wallets (needs ERC-20 `Transfer` ingestion), a WebSocket push feed,
smart-wallet/whale detection, alerts, and a Postgres/Redis backend can all slot in
behind the existing interfaces without reworking the pipeline.
```
