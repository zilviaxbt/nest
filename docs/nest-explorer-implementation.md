# Nest Explorer — Implementation Plan & Architecture

> Status: living document. Stage 1 (foundation) + core of Stages 2–6 implemented in this pass.
> Chain: **Robinhood Chain**, `chainId = 4663` (single chain first; domain models are chain-aware).

Nest Explorer is a visual, investigative block explorer built **inside the existing Nest
codebase**. It shares one data pipeline with **Nest Maps**: the Nest indexer produces
normalized blockchain entities, the explorer read services expose them, and both the
Explorer UI and Nest Maps UI consume the *same* graph/entity/label model. There is **no
second indexer** and **no dependency on Etherscan/Blockscout/DexScreener for core data**.

---

## 1. Current architecture (as discovered)

### Monorepo layout
- **Frontend**: Next.js 15 (App Router) + React 19 + Tailwind, root package `nest`. Path alias `@/* → ./*`.
  - Graph library already installed: **`@xyflow/react`** (React Flow) — used by Nest Maps.
  - Charts: `lightweight-charts`. UI: Radix (dialog), `cn()` = `twMerge(clsx())` in `lib/utils.ts`.
  - Dark, gold-accented theme via HSL CSS vars in `app/globals.css`; nav via `components/layout/Sidebar.tsx`.
  - Server↔backend bridge: `blockchain/` services (`getServices()`), server-only `NEST_API_URL`.
  - BFF routes under `app/api/*` (`route.ts`) using `getServices()` + `getOrSet` cache + `apiError`.
- **Backend** (`backend/`): TypeScript, Express, `better-sqlite3` (WAL), ethers v6. DI composition
  root in `backend/src/Application.ts`. REST under `/api` from `backend/src/api/ApiServer.ts`.
  - Ingestion engine `backend/src/indexer/LogPoller.ts`: pulls **only tracked logs** via
    `eth_getLogs` (PairCreated/Swap/Sync/Mint/Burn), decodes, dispatches to feature indexers.
    Two loops: live tail (forward, persisted `lastProcessedBlock`) + history backfill (backward).
  - Storage `backend/src/database/Database.ts`: tables `tokens, pairs, swaps, launches, candles,
    pair_hourly, token_listings, metrics_history, meta`. Repositories in `database/repositories/`.
  - Chain access `backend/src/rpc/HttpChainClient.ts` implements `IChainClient`
    (`getBlockNumber, getLogs, getBlockTimestamp, call, getBalance, getNetwork`) with retry/limiter.

### Existing Nest Maps (reused, not rebuilt)
- Types: `lib/maps/types.ts` — `NestNode`, `NestEdge`, `NestGraph`, `NodeCategory`, `LabelType`,
  `CounterpartySummary`, `HolderRecord`, etc.
- Rendering: `components/maps/*` (React Flow), layout `lib/maps/layout.ts` (`computeRadialLayout`,
  deterministic radial rings by `node.level`), store `lib/maps/hooks/useNestMapsStore.tsx`.
- Data: `lib/maps/indexer-data.ts` + `lib/maps/explorer-maps.ts` — **currently depends on Blockscout**
  (`EXPLORER_API_URL`) for token transfers / holders / address tokens. This is the dependency the
  explorer foundation replaces with first-party indexed data.
- Routes: `/nestmaps?address=&mode=wallet|token`, API under `app/api/maps/*`.

### Reusable components / helpers
`components/ui/card.tsx`, `components/ui/dialog.tsx`, `lib/utils.ts#cn`, `lib/api-error.ts#apiError`,
`lib/indexer/cache.ts#getOrSet`, `lib/maps/format.ts#shortenAddress`, the whole `components/maps/*`
graph stack, and semantic Tailwind tokens.

---

## 2. Current indexer capabilities vs. Explorer needs

| Data | Indexed today? | Action |
|------|----------------|--------|
| Tokens (ERC-20 metadata) | ✅ `tokens` | reuse |
| Pairs / pools (V2/V3) | ✅ `pairs` | reuse for Pool page |
| Swaps | ✅ `swaps` | reuse for tx/pool flow |
| Launches (deployer) | ✅ `launches` | reuse for deployer relationships |
| Candles / hourly / listings | ✅ | reuse for token analytics |
| **Blocks** | ❌ | **add** `blocks` + BlockIndexer |
| **Transactions** | ❌ | **add** `transactions` |
| **Receipts (status/gas/logs)** | ❌ | **add** (fetched per block) |
| **Raw + decoded logs** | ❌ (decoded-in-flight only, not stored) | **add** `logs` |
| **ERC-20 Transfer transfers** | ❌ | **add** `token_transfers` (decode Transfer topic0) |
| **Native transfers (top-level)** | ❌ | **add** `native_transfers` |
| **Contract creation** | ❌ | **add** `contract_creations` |
| **Counterparty aggregates** | ❌ (Maps recomputes per request from Blockscout) | **add** `address_relationships` + aggregator |
| **Address stats** | ❌ | **add** `address_stats` |
| Internal traces | ❌ (no trace RPC assumed) | **flagged off** `EXPLORER_INTERNAL_TRACES_ENABLED=false` |
| NFT transfers | ❌ | **flagged off** `EXPLORER_NFT_ENABLED=false`; interfaces stubbed |
| Verified source / ABI | ❌ | placeholder; read/write contract flagged off |

### Missing data required by Nest Maps specifically
Maps needs first-party (non-Blockscout) **token transfers**, **holders**, **counterparties**, and
**labels**. The new `token_transfers` + `address_relationships` + label system provide these so the
`source=indexer` path stops calling Blockscout.

---

## 3. Files to add / modify

### Backend — add
- `src/types/explorer.ts` — normalized domain models (Block, Transaction, StoredLog, TokenTransfer,
  NativeTransfer, ContractCreation, AddressRelationship, AddressStat, EntityType, Label).
- `src/database/repositories/{Block,Transaction,Log,TokenTransfer,NativeTransfer,ContractCreation,Relationship,Address,Label}Repository.ts`
- `src/indexer/decoders/TransferDecoder.ts` — ERC-20 `Transfer(address,address,uint256)`.
- `src/indexers/core/CoreIndexer.ts` — block/tx/receipt/log ingest, transfer/native/creation extraction, idempotent writes.
- `src/indexers/core/RelationshipAggregator.ts` — watermark-based counterparty aggregation.
- `src/services/ExplorerService.ts` — read models + search + graph builders + health.
- `src/services/LabelService.ts` — entity classification + label resolution.
- `src/api/explorerRoutes.ts` — `/api/explorer/*` router.
- `src/indexers/core/*.test.ts`, `src/services/ExplorerService.test.ts` — tests.

### Backend — modify (additive only)
- `src/database/Database.ts` — add `CREATE TABLE IF NOT EXISTS` + indexes for new tables.
- `src/database/repositories/index.ts`, `src/interfaces/IRepositories.ts` — register new repos.
- `src/interfaces/IChainClient.ts` + `src/rpc/HttpChainClient.ts` — add `getBlockWithTransactions`,
  `getTransactionReceipts`, `getCode`.
- `src/config/env.ts` + `src/types/config.ts` — explorer feature flags + core-indexer tuning.
- `src/api/ApiServer.ts` — mount explorer router.
- `src/Application.ts` — construct/wire CoreIndexer + aggregator + ExplorerService behind flag.

### Frontend — add
- `lib/explorer/types.ts` — shared API types (mirrors backend), re-exports Maps graph types.
- `lib/explorer/client.ts` — server-side fetchers to `NEST_API_URL` explorer endpoints.
- `lib/explorer/flags.ts` — public feature flags.
- `lib/explorer/format.ts` — value/age/address formatting.
- `app/api/explorer/**/route.ts` — BFF proxy routes (overview, blocks, tx, address, token, contract, pool, search, graph, health).
- `app/explorer/**/page.tsx` + `*Client.tsx` — pages.
- `components/explorer/*` — shared components (see §20).

### Frontend — modify (additive only)
- `lib/env.ts` — add explorer flag env vars.
- `components/layout/Sidebar.tsx` — add "Nest Explorer" nav item.
- `.env.example` — document new env vars + flags.

**Non-goals honored:** no rewrite of DEX indexer, token analytics, swap, or Nest Maps routes.

---

## 4. Database changes (SQLite, additive, idempotent)

All new tables gated only by existence checks (`CREATE TABLE IF NOT EXISTS`). Big integers stored as
decimal **strings**; addresses stored **lowercased**. Key tables (full DDL in `Database.ts`):

- `blocks(number PK, hash UNIQUE, parent_hash, ts, miner, gas_used, gas_limit, base_fee, tx_count,
  native_value, token_transfer_count, contract_deployments, failed_tx_count, indexed_at)`
- `transactions(hash PK, block_number, block_hash, ts, tx_index, from_addr, to_addr, created_contract,
  nonce, value, gas, gas_price, max_fee, max_priority_fee, tx_type, input, method_selector, method_name,
  status, gas_used, effective_gas_price, fee, log_count, token_transfer_count, category, error)`
- `logs(tx_hash, log_index, block_number, ts, address, topic0..topic3, data, event_name, decoded,
  decoder, PK(tx_hash,log_index))`
- `token_transfers(chain_id, tx_hash, log_index, block_number, ts, token, from_addr, to_addr, amount,
  decimals, symbol, name, is_mint, is_burn, PK(tx_hash,log_index))`
- `native_transfers(tx_hash PK, block_number, ts, from_addr, to_addr, value, is_internal)`
- `contract_creations(address PK, creator, tx_hash, block_number, ts, bytecode_hash, is_proxy, implementation)`
- `address_relationships(src, dst, first_ts, last_ts, tx_count, success_count, fail_count,
  native_value, token_transfer_count, contract_calls, PK(src,dst))`
- `address_stats(address PK, first_seen_ts, last_seen_ts, first_seen_block, last_seen_block,
  sent_count, recv_count, is_contract, created_contracts, native_balance_cached)`
- `entity_labels(id PK, chain_id, address, name, category, source, confidence, is_public, origin,
  evidence, created_at, updated_at)` + `address_entities(address PK, chain_id, entity_type,
  entity_subtype, display_name, confidence, source, created_at, updated_at)`

**Composite indexes** (per §22): `transactions(from_addr, block_number)`, `(to_addr, block_number)`,
`(block_number)`, `(ts)`; `token_transfers(token, block_number)`, `(from_addr, block_number)`,
`(to_addr, block_number)`, `(ts)`; `logs(address, block_number)`, `(topic0, block_number)`;
`address_relationships(src, tx_count DESC)`, `(dst, tx_count DESC)`; `blocks(ts)`.

---

## 5. API design (backend `/api/explorer/*`)

Cursor pagination (`?cursor=&limit=`), bounded `limit`, sort allowlists, structured errors, no raw SQL
from clients.

```
GET /api/explorer/health          → indexer head/lag/decoderVersion/flags
GET /api/explorer/overview        → network + indexer metrics + latest blocks/txs
GET /api/explorer/blocks
GET /api/explorer/blocks/:numberOrHash
GET /api/explorer/transactions
GET /api/explorer/transactions/:hash        (+ /logs, /transfers via ?include)
GET /api/explorer/addresses/:address
GET /api/explorer/addresses/:address/transactions
GET /api/explorer/addresses/:address/transfers
GET /api/explorer/addresses/:address/counterparties
GET /api/explorer/addresses/:address/graph
GET /api/explorer/tokens/:address
GET /api/explorer/tokens/:address/transfers
GET /api/explorer/tokens/:address/holders
GET /api/explorer/tokens/:address/holder-graph
GET /api/explorer/contracts/:address
GET /api/explorer/pools/:address
GET /api/explorer/search?q=
GET /api/explorer/node/:address
```

The Next.js app re-exposes these under `/api/explorer/*` (BFF) so the browser never sees `NEST_API_URL`.

---

## 6. UI routes
`/explorer` (home), `/explorer/blocks`, `/explorer/block/:id`, `/explorer/transactions`,
`/explorer/tx/:hash`, `/explorer/address/:address`, `/explorer/token/:address`,
`/explorer/contract/:address`, `/explorer/pool/:address`, `/explorer/search`.
Convenience aliases `/tx/:hash`, `/block/:id`, `/address/:address` may redirect into `/explorer/*`
(the existing `/token/[tokenAddress]` DEX analytics route is left untouched; explorer uses
`/explorer/token/:address`).

---

## 7. Graph foundation (shared with Nest Maps)
Explorer reuses `NestGraph`/`NestNode`/`NestEdge` (`lib/maps/types.ts`) and `computeRadialLayout`.
A new richer contract (`GraphNode`/`GraphEdge`/`ExplorerGraphResponse` from the spec) is added in
`lib/explorer/types.ts` and mapped to/from `NestGraph` so both products interoperate and mini-graphs
render with the existing React Flow node/edge components. Endpoints:
`/addresses/:a/graph`, `/tokens/:a/holder-graph`, `/tx/:h/graph`, `/node/:a`. Node limits + cursor +
`truncated` flag enforced server-side. Layout is deterministic (no random positions).

---

## 8. Relationship strength (interaction strength, NOT ownership)
`strength = w1·log(tx_count) + w2·recency + w3·log1p(nativeValue) + w4·bidirectionalBonus +
w5·sharedTokenCount` normalized to 0..1. Stored per directional pair. Labeled **"interaction
strength"** in UI. Never presented as proof of common ownership. Every edge traces back to
`token_transfers`/`native_transfers`/`transactions` rows.

---

## 9. Implementation stages (this pass)
1. **Foundation** ✅ — doc, schema, models, repos, chain-client extension, entity/label model, health.
2. **Core explorer** ✅ — CoreIndexer, explorer API, home/block/tx/address/search pages.
3. **Token/contract** ✅ (core) — token/holders/transfers/contract/pool read models + pages.
4. **Counterparty intelligence** ✅ — aggregator + counterparty table + address graph endpoint + mini-graph.
5. **Visual tx intelligence** ✅ (core) — decoded flow + asset movement + related entities.
6. **Nest Maps foundation** ✅ — shared graph schema + holder/tx graph + Open in Nest Maps.
7. **Production hardening** ◻ partial — indexes, caching, query limits done; rate-limit/monitoring/reorg
   deep-validation are follow-ups.

---

## 10. Security considerations
- Strict input validation (regex for hash `0x[0-9a-f]{64}`, address `0x[0-9a-f]{40}`, integer block
  numbers, cursor allowlist, sort allowlist, bounded limit).
- Parameterized SQLite queries only; no client-controlled SQL/sort strings.
- Graph expansion bounded (max nodes/hops, timeout) → no DoS.
- No arbitrary RPC forwarding; no ABI execution; read/write-contract flagged off.
- Untrusted token names/symbols/labels sanitized on render (React escapes; no `dangerouslySetInnerHTML`),
  metadata URLs validated (`https:` only), SVG token logos not inlined.
- Internal DB errors never returned to clients (generic message in prod).

## 11. Performance considerations
Composite indexes on all hot query paths; cursor pagination; precomputed `address_relationships` +
`address_stats` (no full-history scan per graph open); cached overview metrics (`getOrSet`); bounded
graph size; retention/pruning to bound table growth; live tail chunked to keep API responsive.

## 12. Known limitations
- **No internal/trace data** (RPC assumed non-trace) → internal native transfers + "Internal Activity"
  tab hidden unless `EXPLORER_INTERNAL_TRACES_ENABLED=true`.
- **NFT** transfers architected but flagged off.
- **Verified source / read+write contract** not implemented (no ABI source) → flagged off, UI shows
  "decoded interaction limited".
- Native transfer capture is **top-level only** (from tx `value`), not internal calls.
- `bytecode_hash`/proxy detection requires `eth_getCode` and is best-effort.
- Counterparty aggregation is forward-only by watermark; a deep reorg requires re-aggregation of the
  affected range (ingestion writes are idempotent so re-run is safe).
- USD valuations only where a price reference already exists in the DEX pipeline; otherwise shown as
  "unavailable" rather than fabricated.

## 13. Feature flags
Backend: `EXPLORER_ENABLED`, `EXPLORER_CORE_INDEXER_ENABLED`, `EXPLORER_INTERNAL_TRACES_ENABLED`,
`EXPLORER_NFT_ENABLED`, `EXPLORER_READ_CONTRACT_ENABLED`, `EXPLORER_WRITE_CONTRACT_ENABLED`,
plus tuning (`EXPLORER_BACKFILL_BLOCKS`, `EXPLORER_MAX_GRAPH_NODES`).
Frontend public: `NEXT_PUBLIC_EXPLORER_ENABLED`, `NEXT_PUBLIC_EXPLORER_LIVE_ACTIVITY_ENABLED`,
`NEXT_PUBLIC_EXPLORER_GRAPH_ENABLED`, `NEXT_PUBLIC_EXPLORER_CHAIN_ID`. Frontend flags are UX-only;
all security is backend-enforced.

## 14. Delivered frontend (this stage)

### New frontend files
- `lib/explorer/flags.ts` — public UX feature flags.
- `lib/explorer/format.ts` — shared display formatters (address/hash/age/amounts/native/gwei/usd).
- `lib/explorer/types.ts` — API DTOs + the shared `GraphNode`/`GraphEdge`/`ExplorerGraphResponse` contract.
- `lib/explorer/client.ts` — server-side fetchers to `${NEST_API_URL}/explorer` (null-on-failure, timeouts).
- `lib/explorer/graph-adapter.ts` — converts the shared graph contract → Nest Maps `NestGraph`.
- `app/api/explorer/[...path]/route.ts` — hardened BFF proxy (GET only, allowlisted roots, safe segments).
- `components/explorer/*` — `ExplorerSearch`, `LiveActivity`, `TransactionFlow`, `AssetMovementList`,
  `EventLogViewer`, `ActivityTimeline`, `CounterpartyTable`, `TokenHolders`, `OpenInNestMapsButton`,
  `tables.tsx`, `graph/MiniGraph.tsx`, `graph/RelationshipGraphPanel.tsx`.
- `components/explorer/ui/*` — `AddressChip`, `CopyButton`, `BlockAge`, `Tabs`, `badges`,
  `primitives` (SectionCard/StatCard/DetailRow/CursorPager/Empty/Error/Skeleton), `IndexerStatusBanner`.
- `app/explorer/*` — `layout` (search + indexer status + tabs), `page` (homepage), `blocks`,
  `block/[id]`, `transactions`, `tx/[hash]`, `address/[address]`, `token/[address]`,
  `contract/[address]`, `pool/[address]`, `search`.
- Convenience aliases: `app/tx/[hash]`, `app/address/[address]`, `app/block/[id]` (redirect into /explorer).

### Modified frontend files
- `components/layout/Sidebar.tsx` — added the "Explorer" nav entry + icon.
- `lib/env.ts` — parses `NEXT_PUBLIC_EXPLORER_*` flags (done earlier this stage).
- `.env.example` / `backend/.env.example` — documented explorer flags.

### Graph / Maps interop
Explorer mini-graphs render through the same `NestGraph` model, radial layout (`lib/maps/layout`) and
node components (`components/maps/nodes`) used by Nest Maps. `OpenInNestMapsButton` deep-links to
`/nestmaps?address=…&mode=wallet` or `?token=…&mode=token`, so any graph seen in Explorer opens 1:1.

### Verification
- Frontend `tsc --noEmit`: pass. `next build`: pass (all /explorer routes emitted).
- Backend `tsc --noEmit`: pass. Backend tests: 8/8 pass.
- `next lint` is not configured in this repo (interactive setup prompt); type safety is covered by `tsc`.

### Current limitations / next steps for Nest Maps
- Live activity uses polling (8s) via the BFF; swap to SSE/WebSocket when backend streaming lands.
- Token holder balances are derived from indexed Transfer events; USD valuations only where the DEX
  price pipeline already has a reference.
- Graph expansion is one-hop from precomputed relationships; multi-hop expansion + persisted layouts
  are the natural next Maps increment (the shared `POST /graph/expand` contract is reserved for this).
- Internal/native trace edges remain gated behind `EXPLORER_INTERNAL_TRACES_ENABLED` until trace-capable
  RPC support is confirmed.
