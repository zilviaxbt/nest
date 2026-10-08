# Nest — Engineering Handoff

> **Newest session state lives in [HANDOFF-2026-10-08.md](HANDOFF-2026-10-08.md).**
> The repo-root CLAUDE.md lists every dated handoff, newest first.
>
> Purpose: let another engineer (or agent) resume this project on a fresh machine
> with full context. Read this top-to-bottom once, then keep it open as a map.
> Last updated: 2026-07-29.

> **Read this first — it overrides older statements below.** Sections §1–§7 were
> written across several weeks and the earlier ones no longer match the code.
> Where they disagree, this box wins.
>
> - **Storage: both datasets are on Postgres.** `backend/.env` sets
>   `DEX_DB_BACKEND=postgres` *and* `EXPLORER_DB_BACKEND=postgres`, and
>   `Application.ts` wires `PgDexRepositories` / `PgExplorerRepositories`
>   accordingly. Passages below describing SQLite as the current store are
>   historical. SQLite is still live for exactly two things: DEX meta watermarks
>   (deliberate — `PgDexRepositories` is handed the SQLite `Database` for `meta`)
>   and the monitoring history tables. The SQLite adapters remain as a rollback
>   path selected by those two env vars.
> - **Three processes, not two.** `NEST_ROLE` selects `indexer`, `explorer` or
>   `api`; `scripts/dev.mjs` spawns all three. §3 below still describes the
>   earlier two-process split.
> - **`backend/.env` is NOT committed and must not be.** §3 claims it is. It is
>   gitignored, it contains a live paid archive-RPC key, and a fresh machine
>   needs it recreated from `backend/.env.example`.
> - **The repo now has real history.** Until 2026-07-29 the only commit was a
>   pre-migration snapshot and the entire platform was untracked working-tree
>   state. It is committed now, but there is still **no remote** — pushing
>   somewhere is the outstanding backup task, and §7b's "no backup story today"
>   applies to the code as much as the database.

---

## 1. What this project is

**Nest** is a DexScreener-style analytics product for **Robinhood
Chain** (an Arbitrum-Nitro L2; `chainId = 4663`, ~0.1s blocks, ~864k blocks/day).

It has three product surfaces, all backed by one local indexing pipeline:

1. **Screener / swap service** — token & pair listings, prices, multi-window
   volume/txn/price-change stats (DexScreener parity: 5m / 1h / 6h / 24h).
2. **Block explorer** — blocks, transactions, token transfers, contracts,
   holders, search.
3. **Bubble maps** — token holder graphs with inter-holder funding/transfer edges.

There is **no third-party indexer** (no The Graph, no Alchemy-hosted index). We
run our own indexer that talks to the chain over **plain JSON-RPC** and stores
everything in **local Postgres** (`docker-compose.yml`, container `nest-pg`),
with SQLite retained for DEX meta watermarks and metrics history. See §7 for the
"should we run a node / move to Postgres" decisions already made — both have now
been made and the Postgres half is done.

---

## 2. Repository layout

```
nest/
├─ app/                    # Next.js 15 (App Router) frontend + API route proxies
│  ├─ api/                 # Next server routes that proxy to the backend REST API
│  ├─ pair/[pairAddress]/  # Pair detail page (chart, stats, activity, trades)
│  └─ explorer/            # Explorer pages (token, pool, address, search, block)
├─ components/             # React UI (pair/, explorer/, screener, primitives)
├─ lib/                    # Frontend libs
│  ├─ explorer/client.ts   # Typed server-side fetchers for backend /explorer API
│  ├─ explorer/types.ts    # Shared explorer DTO types
│  └─ prices/              # Price/candle helpers (nest-local-candles.ts)
├─ blockchain/             # On-chain read helpers (wallet-service.ts, etc.)
├─ backend/                # THE INDEXER + REST API (separate Node process)
│  ├─ src/
│  │  ├─ index.ts          # Entry point → Application.start()
│  │  ├─ Application.ts    # Wires repositories, indexers, services, API
│  │  ├─ api/              # REST API (ApiServer.ts, AnalyticsService.ts, routes)
│  │  ├─ indexers/         # Live poller + core explorer indexer + aggregators
│  │  ├─ services/         # ExplorerService, rollups, pruners, refreshers
│  │  ├─ database/         # Database.ts (SQLite) + PgDatabase.ts + repositories/
│  │  │                    #   — the ONLY DB access layer, dual-backend by env
│  │  └─ interfaces/       # IRepositories.ts etc. (the seam Postgres plugged into)
│  ├─ db/postgres/         # Live schemas: schema-dex.sql, schema-explorer.sql
│  ├─ data/nest.db         # Legacy SQLite store + live meta watermarks and
│  │                       #   metrics history (large; gitignored)
│  └─ .env                 # Backend config — gitignored, holds a live RPC key
└─ docs/                   # This file + implementation/testing/security/API docs
```

Other docs worth reading:
- `docs/nest-swap-implementation.md`, `docs/nest-swap-api.md` — swap service.
- `docs/nest-explorer-implementation.md` — explorer indexer internals.
- `docs/nest-olap-seam.md` — where an embedded DuckDB OLAP layer would plug in.

---

## 3. How to run it (fresh machine)

Backend first (frontend proxies to it).

### Backend (role-split: indexer + explorer + API processes)
```bash
cd backend
npm install                 # native build of better-sqlite3 — needs build tools
npm run dev                 # launcher: starts all THREE roles
```
The backend is **split into three processes** selected by `NEST_ROLE` (see §7a
and §7d). `npm run dev` runs `scripts/ensure-infra.mjs` (brings up the Postgres +
Redis containers and waits for `pg_isready`) then a dependency-free launcher
(`scripts/dev.mjs`) that spawns the roles with prefixed, colorized logs,
staggered so the schema-owning indexer migrates first.

- `npm run dev` — all roles.
- `npm run dev:indexer` — DEX ingestion, rollups, pruners, monitor on 9090.
  Owns heavy DEX writes + schema migration.
- `npm run dev:explorer` — full-block core indexer, receipt enricher,
  relationship aggregator. Owns explorer writes.
- `npm run dev:api` — API only (REST on 4000 + read services). Opens the DB
  read-mostly (no migration). Requires the DB to already exist.
- `npm run dev:mono` — legacy single process (`NEST_ROLE=all`), everything in one
  event loop. Fallback only.

The three roles share one RPC quota by *statically slicing* it via
`RPC_BUDGET_SHARE_INDEXER` / `_EXPLORER` / `_API` — they do not coordinate at
runtime, so those shares must sum to ~1.0 or you will trip provider 429s.

Endpoints:
- REST API (api role): `http://localhost:4000/api` (+ `/api/explorer`).
- Monitoring dashboard (indexer role): `http://127.0.0.1:9090` +
  `http://127.0.0.1:9090/metrics.json` (health/lag/RPC checks).
- **Ops pages (owner notifications):** the indexer role also runs `OpsNotifier`
  (`backend/src/monitoring/OpsNotifier.ts`), which reads the health snapshot
  the dashboard/MetricsHistory already build every 30s (a cache read via
  `MetricsService.cachedSnapshot()` — it never starts a build, so it adds no
  DB/RPC load) and pages when a **critical** alert is present on
  two consecutive passes, has cleared for ~2min, or persists past
  `OPS_NOTIFY_REMIND_HOURS`. Warns never page, so the RPC failover is
  promoted instead (owner ruling O6, implemented in
  `MetricsService.healthSummary`, see docs/warroom-chain-state.md): `RPC
  FALLBACK MODE` is a warn for its first 15 min and then, under the same
  headline, a critical; the fallback endpoint's own calls failing (≥ 5/min and
  ≥ 50 % of this process's `fallback:`-labelled calls) is the critical
  `FALLBACK RPC FAILING` whether or not it is serving (the dead-hosted-key
  case). Separately, the breaker marks a fallback erroring after 3 failed calls
  in a row (`fallbackErroring` in the role's failover record,
  `rpcFailover.roles[]` on the snapshot) and, while that mark stands behind a
  healthy primary, re-probes it (`eth_blockNumber` every
  `RPC_FAILOVER_PROBE_INTERVAL_MS`, default 15s) so the mark clears once it
  answers. A healthy primary sends the fallback no traffic at all, so a key
  that dies during a quiet week is first seen at the next primary failure.
  Destinations come from ONE of two sources:
  - **Dashboard (source `meta`)** — the :9090 dashboard saves a Discord
    webhook and/or a Telegram bot token + chat id (`POST /controls/ops-notify`)
    into explorer meta `ops:notify:config`, secrets sealed with AES-256-GCM.
    Each new secret is checked before the write (Discord GET on the webhook,
    Telegram `getMe`; a refusal is a 422 naming the field and the platform's
    code) and the change takes effect at the notifier's next pass, no restart;
    both channels page at once and each shows its own last result.
  - **Env (source `env`)** — `OPS_NOTIFY_ENABLED=true` with
    `OPS_NOTIFY_WEBHOOK_URL` + `OPS_NOTIFY_FORMAT` (discord | slack | telegram
    | ntfy | generic | `log` for a dry run), and/or `OPS_NOTIFY_DISCORD_WEBHOOK_URL` /
    `OPS_NOTIFY_TELEGRAM_BOT_TOKEN` + `OPS_NOTIFY_TELEGRAM_CHAT_ID`, **in the
    `.env` of the box that runs the indexer role** — the node VM today;
    setting them on box B is inert.
  A saved dashboard record wins as a **whole record** — never merged with env
  halves — until **Reset to env** (`POST /controls/ops-notify/reset`) blanks
  it. `opsNotify.keyStatus` says whether this box can open what is stored:
  `ok`; `none` (neither `OPS_NOTIFY_CONFIG_KEY` nor `MONITOR_INGEST_TOKEN` is
  set — nothing can be saved, env pages); `mismatch` (sealed under a key this
  box no longer holds — env pages until the secrets are re-entered). Saving
  needs the controls to be editable (token set, or a loopback bind) and a
  JSON body or the token header. `OPS_NOTIFY_HEARTBEAT_URL` (env-only) adds a
  dead-man ping for the process/VM-down case.
  Verify with `GET /controls.json → opsNotify` (source, keyStatus, masked
  config: host + last 4 + webhook/bot id, chat id in full — never a URL or
  token) and `POST /controls/ops-notify/test` (JSON body, optional
  `{"channel":"discord"|"telegram"}`, one per 10s). **Owner actions:** (1) set
  `MONITOR_INGEST_TOKEN` (≥16 chars, mirrored as `NEST_OPS_INGEST_TOKEN` in
  the web envs) and `OPS_NOTIFY_CONFIG_KEY` (`openssl rand -base64 32`) on the
  node VM via the secure side channel; (2) create the ops Discord webhook and
  the ops Telegram bot (push-only, never the user bot; press Start, read the
  chat id with one `getUpdates`), then paste them into the dashboard (until
  its panel lands, the same JSON POST over the SSH tunnel) and send a test
  per channel. Announced state lives in explorer meta
  `ops:notify:state`, tagged with the destination (format + host), so a
  restart mid-incident does not re-page the same destination; a restored entry
  is given a ~4min boot grace before its absence counts (the ingestion-stall
  criticals re-arm from a fresh process-local clock, so a restart during a
  stall must not read as CLEARED), and a destination change — including
  `log` dry run → real channel, or adding/removing a channel on the
  dashboard — discards the record so a still-burning critical pages the new
  destination within ~80s of boot (about a minute after a save). The 6/hour rail
  holds clears, reminders and flaps only; a rule's first onset always goes
  out. All env names are documented in `backend/.env.example` (OPS
  NOTIFICATIONS section).

Requires `backend/.env` (already present; see §4). `data/nest.db` is created on
first run by the indexer and backfilled from the chain — a cold start takes a
long time to reach "caught up" (see §8).

**Production:** build once (`npm run build`) then run two services:
`NEST_ROLE=indexer node dist/index.js` and `NEST_ROLE=api node dist/index.js`.

### Frontend (Next.js)
```bash
# repo root
npm install
npm run dev                 # next dev --turbopack → http://localhost:3000
```
- The frontend reads **`NEST_API_URL`** (server-only env var) to reach the
  backend, e.g. `NEST_API_URL=http://localhost:4000/api`. It is used in
  `lib/explorer/client.ts` and `app/api/**` proxy routes. Set it in `.env.local`
  at the repo root if not already present.

### Useful commands
```bash
# backend/
npm run typecheck           # tsc --noEmit
npm test                    # vitest run (unit tests)
npm run build               # tsc → dist/  (production build)

# root/
npm run lint
npm test
```

### Moving to a new machine
- Clone the repo. **Do not** rely on copying `backend/data/nest.db` unless you
  want the existing index — it's large. A fresh DB will re-backfill from chain.
- Re-run `npm install` in **both** `backend/` and root (native `better-sqlite3`
  must be rebuilt for the new OS/arch).
- Bring up Postgres + Redis: `docker compose up -d` from the repo root (or just
  run `npm run dev` in `backend/`, which does it for you).
- Recreate **both** env files from their `.env.example` templates — neither is
  committed and both hold real credentials:
  - `.env.local` (root) — `NEST_API_URL`, `UNISWAP_API_KEY`, `REDIS_URL`, …
  - `backend/.env` — `RPC_URL` (paid archive endpoint, carries an API key),
    `DEX_DATABASE_URL` / `EXPLORER_DATABASE_URL`, RPC budget shares.

  Getting `RPC_URL` means getting a new archive-RPC key from the provider; it is
  not recoverable from the repo, by design.
- Flipping `DEX_DB_BACKEND` from `sqlite` to `postgres` on an existing SQLite
  install also requires clearing the DEX meta watermark keys in SQLite, or the
  empty Postgres store is never re-seeded and ingestion resumes from a watermark
  describing data that isn't there. There is no automated guard for this.

---

## 4. Backend configuration (`backend/.env`) — the important knobs

Full file is self-documenting; the ones you'll actually touch:

| Var | Value | Meaning |
|---|---|---|
| `RPC_URL` | `https://rpc.mainnet.chain.robinhood.com` | Public Robinhood RPC. |
| `CHAIN_ID` | `4663` | Robinhood Chain. |
| `PORT` / `MONITOR_PORT` | `4000` / `9090` | REST API / dashboard. |
| `RPC_MAX_RPS` | `28` | **Primary 429 defence.** Evenly paced RPC/sec across all indexers. Robinhood limits by request *weight*; even pacing avoids 429s. |
| `RPC_MAX_CONCURRENCY` | `20` | Concurrency cap (only needs to be high enough to reach `RPC_MAX_RPS`). |
| `BACKFILL_BLOCKS` | `900000` | ~25h of swaps so 24h volume is accurate on a 0.1s-block chain. |
| `SWAP_RETENTION_HOURS` | `36` | Hot raw-swap window (must exceed the 24h rolling window). |
| `CANDLE_RETENTION_DAYS` | `90` | OHLC candle retention (charts read candles, not raw swaps). |
| `HOURLY_STATS_RETENTION_DAYS` | `30` | `pair_hourly` rollup retention (powers 24h stats without scanning swaps). |
| `EXPLORER_ENABLED` / `EXPLORER_CORE_INDEXER_ENABLED` | `true` | Full block/tx/log/transfer/relationship indexing (powers explorer + bubble maps). RPC-heavy. |
| `EXPLORER_REL_INTERVAL_MS` / `EXPLORER_REL_CHUNK_BLOCKS` | `8000` / `5000` | Relationship aggregator cadence/chunk (local SQL, no RPC). Bigger chunk = faster catch-up = bubble-map edges populate sooner. |
| `EXPLORER_RECEIPT_BACKFILL_*` | batch 6 / conc 3 | Gas/fee/status enrichment. **Keep concurrency ≤ ~3** — `eth_getBlockReceipts` is a heavy weighted call; higher triggers a 429 storm that collapses ALL throughput. |
| `EXPLORER_MAX_LAG_BLOCKS` | `100000` | If the indexer falls this far behind head, fast-forward to head (leaves a permanent history gap but keeps live data fresh). |
| `EXPLORER_MAX_GRAPH_NODES` | `150` | Hard cap on nodes any graph/bubble-map endpoint returns. |

**RPC reality (validated live):** light calls OK to ~30/s, cheap full blocks
~13/s, heavy `eth_getBlockReceipts` only ~5/s. The live ingest path deliberately
uses full blocks + one range `eth_getLogs` per window (no per-block receipts) to
sustain ~12–13 blk/s (above the ~10 blk/s chain rate) with 0 rate-limit hits.
Receipts are enriched by a separate background loop with an adaptive gate that
yields all budget to live ingestion while catching up.

---

## 5. Data model & the "lightly built" data strategy

SQLite (`better-sqlite3`, **synchronous** API — this matters, see §7). All DB
access goes through **repositories** in `backend/src/database/repositories/`.
There is a **SEAM RULE** documented in `Database.ts`: the raw `db` handle must
never escape the repository layer. This is deliberate so we can later swap SQLite
→ Postgres by reimplementing the repositories.

### Hot / cold + rollups (the core idea)
- **Hot:** raw `swaps` table, retained `SWAP_RETENTION_HOURS = 36h`. Pruned by
  `SwapPruner`, but **guarded**: it will not prune raw swaps until the `candles`
  and `pair_hourly` aggregates are confirmed backfilled (meta keys
  `candles.backfilled` / `pair_hourly.backfilled`). This prevents data loss.
- **Cold / durable aggregates:**
  - `candles` — OHLC, retained 90d, charts read from here (via `CandleRollupService`).
  - `pair_hourly` — per-pair hourly volume/price buckets, retained 30d
    (via `VolumeRollupService`). Powers 24h screener stats **without scanning
    raw swaps**.
- **Materialized listing:** `token_listings` table (refreshed every 30s) is the
  primary source for the screener; `dayStats()` (from `pair_hourly`) is the
  fallback / secondary.

### Explorer tables
`blocks`, `transactions`, `token_transfers`, `native_transfers`,
`contract_creations`, `address_relationships`. The core indexer fills the first
set; `RelationshipAggregator` derives `address_relationships` via **local SQL
only** (no RPC) — this is what draws bubble-map inter-holder edges.

---

## 6. Recent work (what we just changed — scale hardening)

Goal: make the hot API endpoints safe for **hundreds of concurrent users** on a
single-process Node backend. Two endpoints were doing per-request full-table JS
materialization of the hot `swaps` window (~190k+ rows for the busiest pair),
each taking ~20s and **blocking the event loop**. Both were rewritten to
aggregate in SQLite + cache.

### 6a. `pairStats` (`GET /pairs/:address/stats`) — multi-window (5m/1h/6h/24h)
- New SQL aggregation `SwapRepository.pairWindowStats(pair, cutoffs, baseIsToken0)`:
  one indexed range scan over the pair's last 24h computes all four nested windows
  via conditional `SUM`/`COUNT(DISTINCT)` in SQLite's C engine. First/last non-zero
  price per window via two `LIMIT 1` indexed seeks → price change.
- `AnalyticsService.pairStats` uses it + a **5s per-pair TTL cache**
  (`pairStatsCache`, size-capped at 2000, stale-evicting).
- Result: ~21s → ~400ms cache miss → ~10ms cache hit. Parity verified exact vs the
  old JS logic.

### 6b. `pairActivity` (`GET /pairs/:address/activity`) — single window + buy/sell split
- This was the **same landmine, still uncached**, and the pair page **polls it
  live** (`app/pair/[pairAddress]/PairDetailClient.tsx` → `/api/pair/.../activity`).
- New SQL aggregation `SwapRepository.pairActivityStats(pair, sinceTs, baseIsToken0)`:
  single-window buys/sells, buy/sell USD volume, and **DISTINCT buyers/sellers**,
  all in SQL.
- `AnalyticsService.pairActivity` rewritten to use it + a 5s per-`(pair,windowSec)`
  TTL cache (`pairActivityCache`).
- Parity verified exact over 194k rows (buys 86420 / sells 107616 / buyers 1555 /
  sellers 278 / volumes identical). SQL warm ~424ms vs old JS ~691ms; cache hits ~11ms.

**Shared SQL helpers** now live in `SwapRepository`'s constructor:
- `buyExpr(baseCol)` — buy = base token net-out of pool (`in - out < 0`); exact
  under REAL because a V2 swap moves each token in XOR out.
- `walletExpr` — `NULLIF(LOWER(COALESCE(NULLIF(recipient,''), sender)), '')`
  so empty wallets collapse to NULL and are ignored by `COUNT(DISTINCT)`.

`SwapRepository.activityRows` (the old row-materializer) is now **unused on any
hot path** — it can be deleted later, left in place for now to minimize churn.

### 6c. Screener path — measured, already healthy, left unchanged
`dayStats()` reads `pair_hourly.rolling24h` (~91ms over ~20k pairs), cached 5s,
fronted by materialized `token_listings`. Not a hazard; no change made
(consistent with "build as lightly as possible").

### 6d. Earlier in this arc (already landed)
- Moved `lib/prices/nest-local-candles.ts` off direct SQLite access → now calls
  `POST /tokens/candle-closes` (closed a frontend→DB "seam leak").
- Bubble maps: `ExplorerService.tokenBubbleMap` + `GET /tokens/:address/bubble-map`,
  rendered by `components/explorer/graph/BubbleMapPanel.tsx`.
- Fixed `RelationshipAggregator` watermark getting stuck crawling empty block
  ranges — it now fast-forwards over gaps to the next block containing data.
- Pool decimals plumbed through `PoolDetail` so reserves format correctly.

---

## 7a. Process model — role split (indexer vs API)  ← shipped 2026-07-20

`better-sqlite3` is **synchronous**, so in a single process a heavy indexer write
(e.g. a multi-million-row prune, or core-indexer batch inserts during catch-up)
blocks the Node event loop and the API stops responding — even though WAL would
allow the concurrent read at the SQLite level. This actually happened on a
multi-day-gap restart (a single `DELETE` of 3.19M stale swaps froze the API for
minutes).

Fix: the backend now runs as **two OS processes over the shared WAL file**,
selected by the `NEST_ROLE` env var (config field `AppConfig.role`):
- `indexer` — poller, core indexer, aggregators, rollups, pruners, backfillers,
  receipt enricher, monitor (9090). Owns all heavy writes + schema migration.
- `api` — `ApiServer` (4000) + read services (Analytics/Explorer/Price/Label) +
  its own DB connection (opened with `{ migrate: false }`) and its own RPC client.
  No indexers/pruners → its event loop is never blocked by indexer writes.
- `all` — legacy single process (default when `NEST_ROLE` unset), for fallback.

Implementation is intentionally minimal and in ONE composition root
(`Application.ts`): construction is unchanged (it has no side effects except one
background-loop kickoff, now gated); only the `startables` list and that kickoff
are gated by role. `Database` gained a `{ migrate?: boolean }` option so the API
process skips DDL. The API layer is effectively read-only against SQLite (verified:
its only `set/delete` calls are on in-memory caches), so occasional label writes
aside, WAL + `busy_timeout=8000` handle any overlap.

Verified live: while the indexer process saturated its own loop on catch-up, the
API on 4000 served 200s (health ~320ms incl. a live RPC call; `listed-tokens`
~27ms warm) — where the single-process design returned `000` timeouts.

**Known tradeoff (minor):** the ops dashboard's "Nest-API traffic" panel reads
empty now — API request metrics live in the API process, which doesn't feed the
monitor in the indexer process. If we want them back, push them cross-process via
the existing `TrafficOpsCollector` ingest endpoint (same mechanism the web app
uses). Left undone on purpose (monitoring-only).

## 7b. Production & concurrency — findings + recipe  ← 2026-07-20

Goal: serve "hundreds of concurrent users" with near-instant reads. A
dependency-free load tester was added — `backend/scripts/loadtest.mjs` — which
replays a weighted mix of hot endpoints (discovers a live pair/token from
`/gainers`) and reports throughput + p50/p90/p95/p99 + per-endpoint errors:

```
# against a running API (defaults: 100 conns, 15s)
$env:LT_BASE="http://localhost:4000/api"; node backend/scripts/loadtest.mjs
$env:LT_CONNS=300; $env:LT_DURATION=20; node backend/scripts/loadtest.mjs
```

**What the numbers taught us (measured on the dev box, so treat as relative):**
1. **`/stats` was the worst offender** — it did a live RPC `getBlockNumber()` on
   *every* request. Under a concurrent cold burst, 100 requests stampeded a
   rate-limited RPC and each stalled ~20s. **Fixed:** `ApiServer.statsPayload()`
   now refreshes the chain head on a background, single-flight basis and always
   serves the cached value (counts are cheap + synchronous). No request blocks on
   the RPC anymore. Confirmed: `/stats` went from 20s all-timeouts → normal.
2. **The real ceiling is synchronous, event-loop-blocking rebuilds** — building
   the ~500-DTO pairs/gainers/losers/trending lists (and pair-stats / bubble-map
   scans) blocks the single thread. TTL caches help steady-state, but on every
   expiry the *rebuilding* request blocks while all concurrent requests pile up
   behind it → multi-second tail latency (p50 can be ~190ms in a good run but the
   tail spikes to seconds). **Mitigated for the pairs list:**
   `AnalyticsService.pairs()` now uses **stale-while-revalidate + single-flight**
   (serve the stale list instantly, recompute once in the background) — the same
   pattern as `/stats`. This is strictly better than block-on-miss.
3. **Naive multi-process clustering did NOT help — it hurt** (4 workers: ~8 req/s
   & 45% errors vs 1 worker: ~28 req/s & 12% at 100 conns). Reason: caches are
   **per-process**, so N workers divide the cache hit rate by N *and* multiply the
   expensive cache-miss rebuilds by N, while all N contend on the one SQLite file
   alongside the indexer's writes. `API_WORKERS` (Node `cluster`, api role only)
   is wired and works, but **leave it at 1 until** there's a shared cache or
   Postgres — see below. The machine is not core-bound (16 vCPU); the bottleneck
   is the shared-SQLite + per-process-cache design.

**New knobs (all safe, default to no behavior change):**
- `API_WORKERS` (default 1) — fork N API workers sharing port 4000 (api role only;
  indexer/all stay single-process because they own writes + bind :9090).
- `API_RATE_LIMIT_RPM` (default 0 = off) — dependency-free fixed-window per-IP
  limiter in `ApiServer`. Per-process, so behind workers the real cap is
  `rpm × workers`; put authoritative limits at the reverse proxy.

**The order of operations to actually reach "hundreds of users" (build lightly):**
1. **Precompute the hot payloads** (biggest win, extends the existing
   `token_listings` materialization). Have the *indexer* maintain a snapshot the
   API reads via a cheap indexed lookup — for the pairs/movers lists and ideally
   pair-stats — so the API never rebuilds 500 DTOs on the request path. This
   removes the blocking work rather than just hiding it behind a cache.
2. **Then** either add a shared cache (Redis) so workers share warm results, or do
   the **Postgres migration** (groundwork already in `docs/nest-postgres-migration.md`)
   — real concurrent reads + a connection pool + optional read replicas. Only
   *after* one of these does bumping `API_WORKERS` pay off.
3. Benchmark on an **isolated/prod-like host** (not the dev box, which runs the
   indexer + frontend + DB together and produces noisy numbers). Run
   `loadtest.mjs` there at 100/300/500 conns to size workers.

**Deploy recipe (VPS, Linux):**
- Build: `cd backend && npm ci && npm run build` → runs `node dist/index.js`.
- Two services (systemd or pm2), same `.env`, same DB file/host:
  - indexer: `NEST_ROLE=indexer node dist/index.js`
  - api: `NEST_ROLE=api API_WORKERS=1 node dist/index.js` (raise workers only
    after step 1/2 above).
- Front the API with a reverse proxy (nginx/Caddy) doing TLS, gzip, real
  per-IP rate limiting, and a short micro-cache on GET (`proxy_cache`, ~2–5s) —
  a CDN-style edge cache in front of these read endpoints is the cheapest way to
  absorb crowds since the data is a few seconds stale anyway.
- Frontend: `next build && next start` (or a host like Vercel); it only talks to
  the API via `NEST_API_URL`, never the DB.
- **Backups:** snapshot the SQLite file with `sqlite3 nest.db ".backup"` (or copy
  the WAL-checkpointed file) on a cron; there is no backup story today.
- Specs: the indexer is the CPU/RAM/IO-hungry one (keep it on its own cores/host);
  the API is light per-request but memory-caches lists. A 4–8 vCPU / 8–16 GB box
  with fast SSD comfortably runs both today; split hosts before raising workers.

## 7c. Data-coverage status (Track B, 2026-07-20)

Measured against the live backend:
- **DEX indexer: effectively live.** `/stats` lastProcessedBlock ~15.18M vs head
  ~15.20M (~16k behind on a sub-second chain ≈ minutes). Swaps/pairs/tokens fresh.
- **Explorer core indexer: BEHIND and losing ground.** `/api/explorer/health`:
  indexedBlock ~15.12M, **~89k blocks behind (~2.6h)**, advancing ~2.7 blk/s while
  the chain does ~15 blk/s → the gap grows ~12 blk/s. `backfillProgressPercent`
  ~10%, `receiptsEnrichedPercent` only ~5% (the enricher pauses while >5000 behind,
  so most txns lack gas/fee/status). This is what powers block/tx/token-transfer/
  holders/bubble-map pages, so those are ~hours stale and worsening.

**Root cause is NOT the RPC budget.** The monitor shows only ~281 RPC calls/min
(~4.7/s) against `RPC_MAX_RPS=28`, with **0 rate-limit hits** — ~83% idle headroom.
And `.env` is already tuned to catch up (`EXPLORER_MAX_BLOCKS_PER_TICK=120`,
`EXPLORER_BLOCK_CONCURRENCY=12`, `EXPLORER_MAX_LAG_BLOCKS=100000`); 120 blk/tick per
`POLL_INTERVAL_MS=3000` is ~40 blk/s theoretical, far above chain rate. So either:
1. **The running backend predates this tuning** (it's been up for days — see the
   long-lived `npm run dev` terminals). A **restart** would pick up the aggressive
   config and, with the idle RPC headroom, let the explorer catch up (it's at ~89k
   behind, just under the 100k fast-forward threshold). ← try this first.
2. If it still lags after a clean restart (idle RPC but low throughput), the
   explorer `CoreIndexer` is **starved inside the shared indexer event loop**
   (competing with the DEX poller, `RelationshipAggregator` over ~1.8M rels, the
   receipt enricher, and pruners — all synchronous in one process). The fix mirrors
   the api/indexer split: give the explorer core indexer **its own role/process**
   so its RPC-fetch + synchronous inserts don't contend with DEX ingestion.

Immediate next action (needs a backend restart, so it wasn't done live while you
were using it): restart, then re-check `/api/explorer/health` `lag` twice ~60s
apart — if `lag` shrinks, it's catching up (option 1); if not, do option 2.

## 7d. Track B RESOLVED — explorer now catches up (2026-07-21)

The restart confirmed the running backend was a stale **single "all" process** and
had fallen **~581k blocks behind** (DEX poller skipped ahead to the head to go
live). Option 1 alone (restart) did NOT fix the explorer — after a clean restart
it still lost ~4 blk/s. Diagnosis + fixes applied (all in this session):

1. **Dedicated `explorer` role** (option 2). New `NestRole = "explorer"` runs ONLY
   the explorer core indexer + receipt enricher + relationship aggregator in its
   own OS process with its **own RPC client budget**. `dev.mjs` now launches three
   processes (indexer + explorer + api); `npm run dev:explorer` runs it alone.
   Removed those components from the `indexer` role; `token_balances` backfill moved
   to the explorer role. This cut the deficit from ~14 → ~4 blk/s.
2. **Parallel `getLogs` split.** `CoreIndexer.fetchWindowLogs` split its range
   **sequentially** on large result sets — a hidden ceiling. Now splits with
   `Promise.all` (client still paces via rps/concurrency).
3. **Batched writes.** A 120-block tick did ~840 tiny transactions (7 per block),
   each taking the WAL writer lock — now contended across the 3 processes. The
   whole tick's persist is wrapped in **one** transaction (`ExplorerRepositories.transaction`).
4. **WAL checkpointing (the big one).** `nest.db-wal` had bloated to **1.3 GB**
   (reader-blocked auto-checkpoints + force-kills). Un-checkpointed frames slow
   every write's ON-CONFLICT lookup → the explorer's `persistMs` climbed 3s→14s and
   throughput collapsed. Fix: writer processes run frequent **non-blocking PASSIVE**
   `wal_checkpoint` (`Database.startCheckpointing`, ~10s jittered) so the WAL stays
   bounded (~100 MB) and reusable; a blocking TRUNCATE runs only on clean `close()`.
   (An earlier TRUNCATE-on-interval caused ~9s persist spikes — don't do that.)

Result: `persistMs` stable ~3-4s, WAL bounded ~100 MB, per-tick ~10-15 blk/s, and
`/api/explorer/health` `lag` now shrinks **monotonically (~2 blk/s net)**. With
~15k blocks behind it converges to the tip in ~2h and then tracks it. The
`EXPLORER_MAX_LAG_BLOCKS=100000` valve still caps worst case. Per-tick timing is
logged (`[core-indexer] tick`, info when >1000 behind, else debug).

**Tuning touched:** `RPC_MAX_CONCURRENCY` 20→32, `EXPLORER_BLOCK_CONCURRENCY` 12→32
(each process now has its own budget; endpoint penalises rate not concurrency, and
rate is still capped by `RPC_MAX_RPS=28`).

**The 45 GB elephant:** `nest.db` is **~45 GB** (full-block explorer data on a
~10 blk/s chain). It works, but this is the write-heavy, multi-process contention
regime SQLite starts to strain in. The catch-up fixes buy real runway, but the
**explorer dataset is the concrete trigger for the deferred Postgres migration**
(§7 below, `docs/nest-postgres-migration.md`). DEX analytics can stay on SQLite
longer; the explorer's block/tx/transfer tables are what to move first.

## 7. Architecture decisions already made (don't relitigate without reason)

- **No self-hosted node yet.** Public Robinhood RPC at `RPC_MAX_RPS=28` sustains
  ingestion with 0 rate-limit hits. A node is only justified if we outgrow this.
- **No ClickHouse / no paid OLAP infra.** Explicit user constraint (cost). If/when
  analytics outgrow SQLite, the plan is **embedded DuckDB** (in-process, free) —
  see `docs/nest-olap-seam.md` for the plug-in points and trigger conditions.
- **SQLite → Postgres is a real (deferred) migration, not a flip.**
  `better-sqlite3` is **synchronous**; `node-postgres` is **async**. Swapping
  requires converting every `IRepositories` method to return `Promise`s and
  `await`ing them throughout the indexers/services/API. The repository seam +
  the `Database.ts` SEAM RULE exist precisely to contain this, but it is a
  substantial change. Do it when SQLite write contention (single-writer) actually
  bottlenecks — not before.

---

## 8. Current live state (snapshot 2026-07-16, mid-backfill)

From `http://127.0.0.1:9090/metrics.json`:
- `chainHead ≈ 11,743,166`, `indexedBlock ≈ 11,701,246`, **`blocksBehind ≈ 41,920`**
- Core backfill ~**58%**; `blocks ≈ 446k`, `transactions ≈ 5.63M`
- `address_relationships ≈ 1,753,803` and climbing fast (aggregator catching up →
  bubble-map edges getting denser)
- **Receipt enrichment only ~5.7%** (`receiptsMissing ≈ 5.3M`). Gas/fee/status
  fields on older txs are still being backfilled in the background; it is gated to
  never starve live ingestion, so it burns down slowly until the explorer is
  caught up to head.

Implication: on a fresh machine, expect a long catch-up before the explorer and
bubble maps look "full." The swap service (screener/pair pages) is usable much
sooner because it only needs the 900k-block swap backfill.

---

## 9. Known caveats / gotchas

- **Single Node event loop contention — ADDRESSED via the role split (§7a).**
  Historically `better-sqlite3`'s synchronous writes in the same process as the
  API caused multi-second (or total) API stalls during backfill/prunes. Now run
  the two roles as separate processes (`npm run dev` does this) so the API loop
  is isolated. If you ever run `NEST_ROLE=all` (single process), the old
  contention returns — that mode is fallback only.
- **`tsx watch` + Windows → transient `EADDRINUSE` on port 4000.** Saving several
  backend files in quick succession makes `tsx` spawn a new child before Windows
  releases the port; the loser dies with `EADDRINUSE`, the winner binds. It
  self-recovers (`/api/explorer/health` returns 200). If the watcher ends up in a
  weird orphaned state, do a clean restart: kill any `node` on 4000, then one
  `npm run dev`.
- **PowerShell quoting.** For ad-hoc SQLite probes, write a temp `_probe.js` and
  run `node _probe.js` rather than fighting nested quotes in `curl`/inline `node -e`.
  (Delete the probe after.) Read files with the editor, not `cat`/`type`.
- **Some pairs fail V3 `slot0` resolution** (`require(false)` reverts in logs) —
  expected for non-V3 / broken pools; the service marks them and skips. Not an error.

---

## 10. Verification playbook (how to sanity-check changes)

```bash
# backend/
npm run typecheck && npm test          # must be clean/green

# Live health + indexer state
curl.exe -s http://127.0.0.1:9090/metrics.json

# Hot endpoints (use a busy pair address). First call after an edit may include a
# tsx recompile; call twice to see cache-miss → cache-hit.
curl.exe -s "http://127.0.0.1:4000/api/pairs/<PAIR>/stats"
curl.exe -s "http://127.0.0.1:4000/api/pairs/<PAIR>/activity?windowSec=86400"

# Bubble map
curl.exe -s "http://127.0.0.1:4000/api/explorer/tokens/<TOKEN>/bubble-map?limit=60"
```
Parity pattern used for the scale work: write a `_probe.js` that runs BOTH the old
JS logic and the new SQL against `data/nest.db` and asserts equal results, plus
prints timing. (A busy pair used during this work:
`0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca`.)

---

## 11. Suggested next steps (in priority order)

1. ~~Isolate indexing from serving~~ **DONE (§7a)** — role-split into two
   processes over the shared WAL file. Follow-ups if desired: push API traffic
   metrics to the monitor cross-process (restore the dashboard panel); consider a
   read-only pragma on the API's DB connection.
2. ~~Verify bubble maps end-to-end~~ **DONE (2026-07-20)** — with
   `address_relationships` ~1.8M, `GET /tokens/:address/bubble-map` returns the
   root token, top-holder nodes (with holder %, LP labels) and inter-holder
   `rel-` edges (e.g. VITAL 15, NILF 31, VIRTUAL 94). Found + fixed a perf hazard:
   `topHolders` scans all of a token's `token_transfers` twice (UNION ALL + GROUP
   BY), ~1.3s synchronous for a hot token (VIRTUAL, ~254k transfers) — and it was
   uncached, so a single hot-token bubble-map view could starve the API loop for
   >20s under indexer WAL contention. Added a 30s (token, maxNodes) TTL cache on
   `ExplorerService.tokenBubbleMap` (cold ~1.25s → warm ~1–3ms). Deeper fix if it
   ever bites: materialize a `token_balances` table maintained on transfer ingest
   so `topHolders` becomes an indexed lookup (no full scan). Still worth a quick
   visual confirm in the browser Bubble Map tab.
3. ~~Explorer polish batch (empty/error states)~~ **DONE (2026-07-20)** — audited
   all 10 explorer pages: every page guards fetch failure with `ErrorState`,
   invalid params call `notFound()`, and the shared `BlockTable`/`TransactionTable`
   render `EmptyState` on zero rows. Native-symbol nit also fixed (2026-07-20):
   all explorer pages now read a shared `NATIVE_SYMBOL` (from
   `NEXT_PUBLIC_NATIVE_CURRENCY_SYMBOL`, default "ETH") in `lib/explorer/format.ts`
   instead of hardcoding `"ETH"`.
3b. ~~Materialize holder balances~~ **DONE (2026-07-20)** — new `token_balances`
   table (token, address, balance REAL; `idx_token_balances_rank` on (token,
   balance DESC)) maintained incrementally on every inserted token_transfer, seeded
   once by a chunked per-token backfill (indexer-only, meta-gated
   `explorer:token_balances_backfilled`; ~1.31M rows / 53k tokens). `topHolders` and
   new `holderCount` now read the materialized table: VIRTUAL top-holders dropped
   ~1350ms → ~0.03ms, bubble-map cold ~1.3s → ~50ms, token overview holder count is
   now an indexed COUNT (was a `topHolders(a, 10000)` scan). Values match the legacy
   scan (REAL/approximate, unchanged).
4. ~~Bound the swap-pruner delete~~ **DONE (2026-07-20)** — `SwapPruner` now drains
   in 20k-row chunks (`SwapRepository.pruneOlderThanChunk`), yielding via
   `setImmediate` between chunks so a huge backlog can't stall the thread. Also
   `AnalyticsService.pairs()` now has a 5s (sort,limit) TTL cache (3.3s → ~12ms).
5. **When SQLite contention bites:** execute the SQLite → Postgres repository
   migration (async conversion). **Groundwork now in place (2026-07-20):** see
   `docs/nest-postgres-migration.md` (playbook + ordered per-repo checklist),
   `backend/db/postgres/schema.sql` (PG-dialect DDL, kept in sync with
   `Database.ts`), and `backend/db/postgres/docker-compose.yml` (local PG on
   :5433, auto-applies the schema). The remaining heavy lift is the sync→async
   conversion of every repository + call site — do it on a branch, all-or-nothing.
   Wire DuckDB per `docs/nest-olap-seam.md` only if analytical queries outgrow SQLite.
6. **Cleanup:** remove now-unused `SwapRepository.activityRows` if nothing else
   adopts it.

### DexScreener parity gaps (product surfaces `/token`, `/pair`, home screener)

From a 2026-07-20 audit of the product pages. Ordered by value/effort:
- ~~Pair "Nests" tab bubble map~~ **DONE** — now renders `BubbleMapPanel`.
- ~~Wire backend `/gainers`, `/losers`~~ **DONE (2026-07-20)** — new `/api/movers`
  route proxies `NEST_API_URL/gainers` + `/losers` (server-computed price-change
  ranks over the full pair set) and maps `PairDTO → {assetId, symbol, img,
  change24h(%), priceUsd, marketCap, poolAddress}`. `useTokenChanges` now consumes
  it (image/price gaps enriched from the token-image cache), so **both** the home
  "Top Gainers & Losers" strip and the `/gainers-losers` page use indexed truth
  instead of client-side sorting over a capped `/api/pools?limit=100`. Links target
  the `0x` pool address (resolves via `fetchPoolById` → `/pairs/:address`).
  Still curated by design: the `/trending` page (`lib/trending.ts` + graduation +
  DEX Boost) is a deliberate monetization surface — left as-is; its volume "filler"
  already reflects real data.
- ~~Unify holders on the Nest API~~ **DONE (2026-07-20)** — the product holders
  panel (`app/api/token/[assetId]/holders/route.ts`) now calls
  `NEST_API_URL/explorer/tokens/:address/holders` (fast via materialized
  `token_balances`) instead of Blockscout. Backend `tokenHolders` gained a
  `holderCount` (indexed count); the route adapts Nest's shape to the UI's existing
  `{holders:[{address,balance,percentage,is_contract}], total_supply, decimals,
  holder_count}` contract. Verified: VIRTUAL → holder_count 1200, human balances +
  shares + contract flags. No external explorer dependency on this path anymore.
- **Token page as first-class view** — `/token/[address]` currently just embeds the
  primary pair; `holderCount` is hardcoded `null` on SSR. Could aggregate across
  pairs + use `GET /tokens/:address/trades`.
- **Real security/safety layer** — the pair "Safety" tab is heuristic-only; a true
  honeypot/tax/mint/renounce check needs new indexing or a third-party API (no
  backend today).
- **Account-synced watchlist** — favorites are localStorage only.

---

## 12. Files touched most recently (for `git diff` orientation)

Production/concurrency hardening (2026-07-20):
- `backend/scripts/loadtest.mjs` — NEW dependency-free load tester (weighted hot-
  endpoint mix, p50/p90/p95/p99 + per-endpoint errors).
- `backend/src/api/ApiServer.ts` — `/stats` no longer blocks on a per-request RPC
  (`statsPayload()` background single-flight head refresh); added dependency-free
  per-IP `rateLimiter()` (`API_RATE_LIMIT_RPM`, default off).
- `backend/src/api/AnalyticsService.ts` — `pairs()` now stale-while-revalidate +
  single-flight (`computePairs()` extracted); no request blocks on the 500-DTO
  rebuild (backs pairs/gainers/losers/trending).
- `backend/src/index.ts` — optional `cluster` multi-worker for the api role
  (`API_WORKERS`, default 1). NOTE: measured to *hurt* with per-process caches +
  shared SQLite — leave at 1 until precompute/shared-cache/Postgres (see §7b).
- `backend/src/config/env.ts`, `backend/src/types/config.ts` — `apiWorkers`,
  `apiRateLimitRpm` config.

Gainers/losers on indexed truth (2026-07-20):
- `app/api/movers/route.ts` — NEW. Proxies backend `/gainers` + `/losers`, maps
  `PairDTO → MoverEntry` (ratio → percent, matching `nest-indexer.ts mapPair`),
  returns `{gainers, losers}`. 30s CDN cache.
- `lib/hooks/useTokenChanges.ts` — rewritten to consume `/api/movers` (was: fetch
  `/api/pools?limit=100` + per-asset `/api/price-changes` + client dedupe/sort).
  Same `{allTokens: TokenChangeEntry[], loading}` contract, so `TopGainersSection`
  (home) and `GainersLosersClient` (page) were untouched and both benefit.

Holders unified on Nest API (2026-07-20):
- `app/api/token/[assetId]/holders/route.ts` — rewritten to fetch from
  `NEST_API_URL/explorer/tokens/:address/holders` (was Blockscout), adapting the
  response to the UI's existing shape. Removes the external dependency on this path.
- `backend/src/services/ExplorerService.ts` — `tokenHolders` now returns
  `holderCount` (indexed count via materialized balances).
- `lib/explorer/types.ts` — `HoldersResponse.holderCount?` (additive, optional).

Pair-page bubble maps / Nests tab (2026-07-20):
- `app/pair/[pairAddress]/PairDetailClient.tsx` — replaced the "Nests coming soon"
  placeholder with a live `<BubbleMapPanel>` for the pair's base token
  (`holdersTokenAddress`). Verified end-to-end through the `/api/explorer` proxy
  (VIRTUAL: 60 nodes / 74 inter-holder edges).
- `components/explorer/graph/BubbleMapPanel.tsx` — auto-fetch on mount when no
  server-rendered `initialGraph` is passed (so it works embedded anywhere), plus a
  loading state. Explorer token page still passes its SSR graph (no double fetch).

Native-symbol pass + Postgres groundwork (2026-07-20):
- `lib/explorer/format.ts` — new `NATIVE_SYMBOL` constant.
- `app/explorer/{transactions,blocks,block/[id],tx/[hash]}/page.tsx` — use
  `NATIVE_SYMBOL` instead of hardcoded `"ETH"` (tables + `formatNative` +
  `TransactionFlow`/`AssetMovementList` props).
- `backend/db/postgres/schema.sql` — NEW PG-dialect schema (snapshot of Database.ts).
- `backend/db/postgres/docker-compose.yml` — NEW local Postgres (:5433).
- `docs/nest-postgres-migration.md` — NEW migration playbook + checklist.

Materialized holder balances (2026-07-20):
- `backend/src/database/Database.ts` — `token_balances` table + `idx_token_balances_rank`.
- `backend/src/database/repositories/explorer/TokenTransferRepository.ts` —
  incremental balance upsert in `insertManyTx` (only for newly-inserted rows),
  `backfillBalances()` (chunked per-token, busy-retry), `topHolders` reads the
  materialized table, new `holderCount()`.
- `backend/src/services/ExplorerService.ts` — `getToken` uses `holderCount()`.
- `backend/src/Application.ts` — one-time, non-fatal, meta-gated backfill call
  (indexer role only).

Bubble-map cache (2026-07-20):
- `backend/src/services/ExplorerService.ts` — 30s (token, maxNodes) TTL cache on
  `tokenBubbleMap` (cold ~1.25s → warm ~1–3ms; avoids event-loop starvation on
  hot tokens whose `topHolders` scan is expensive).

Pruner chunking + pairs cache (2026-07-20):
- `backend/src/services/SwapPruner.ts` — chunked async prune (20k/tx, yields).
- `backend/src/database/repositories/SwapRepository.ts` — `pruneOlderThanChunk`.
- `backend/src/interfaces/IRepositories.ts` — `pruneOlderThanChunk` signature.
- `backend/src/api/AnalyticsService.ts` — 5s TTL cache on `pairs()`.

Role split (2026-07-20):
- `backend/scripts/dev.mjs` — NEW dependency-free dev launcher (spawns roles).
- `backend/package.json` — `dev` now runs the launcher; added `dev:indexer`,
  `dev:api`, `dev:mono`.
- `backend/src/types/config.ts` — `NestRole` type + `AppConfig.role`.
- `backend/src/config/env.ts` — parse `NEST_ROLE` (default `all`).
- `backend/src/database/Database.ts` — `{ migrate?: boolean }` option.
- `backend/src/Application.ts` — gate `startables` + background-loop kickoff by
  role; role-aware startup log.

Earlier scale-hardening pass:

- `backend/src/database/repositories/SwapRepository.ts` — `pairWindowStats`,
  `pairActivityStats`, shared `buyExpr`/`walletExpr`, new prepared statements.
- `backend/src/interfaces/IRepositories.ts` — added `pairWindowStats` &
  `pairActivityStats` signatures.
- `backend/src/api/AnalyticsService.ts` — SQL-backed `pairStats` + `pairActivity`
  with TTL caches (`pairStatsCache`, `pairActivityCache`).
- `backend/src/api/ApiServer.ts` — `/pairs/:address/stats`,
  `/pairs/:address/activity`, `/tokens/candle-closes` routes.
- `backend/src/services/ExplorerService.ts` — `tokenBubbleMap`, pool decimals.
- `backend/src/indexers/core/RelationshipAggregator.ts` — empty-gap skip.
- `backend/src/services/SwapPruner.ts` — aggregate-ready pruning guard.
- Frontend: `components/pair/PairMarketPanel.tsx`,
  `app/pair/[pairAddress]/PairDetailClient.tsx`,
  `components/explorer/graph/BubbleMapPanel.tsx`, `lib/explorer/client.ts`,
  `lib/explorer/types.ts`, `lib/prices/nest-local-candles.ts`,
  `app/api/pair/[poolName]/{stats,activity}/route.ts`.
