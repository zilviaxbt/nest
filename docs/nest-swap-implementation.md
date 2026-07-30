# Nest Swap — Implementation Plan

Nest Swap adds non-custodial, provider-backed token swapping and cross-chain
onboarding to Nest, powered by the **Uniswap Trading API**. Nest does not deploy
an AMM or router. The browser never calls Uniswap directly; all provider traffic
flows through Nest's own API routes.

This document is the source of truth for the architecture. Companion docs:

- [`nest-swap-api.md`](./nest-swap-api.md) — endpoint contracts
- [`nest-swap-security.md`](./nest-swap-security.md) — security boundaries
- [`nest-swap-testing.md`](./nest-swap-testing.md) — test + manual checklist

---

## 1. Relevant existing architecture

Nest is a **Next.js 15 (App Router, Turbopack)** app.

| Concern | Where it lives today | Reuse for Swap |
|---|---|---|
| Framework | Next.js App Router | API routes under `app/api/swap/*` are the "Nest swap API" |
| Server domain modules | top-level `blockchain/` (providers/services/adapters) | Swap follows the same top-level module convention: `swap/` |
| RPC | `blockchain/providers/EvmProvider` (viem) | Reused for on-chain verification of tx receipts |
| Env validation | `lib/env.ts` (Zod, warn-and-default) | Swap adds a **fail-fast** `swap/config/swap-config.ts` for server-only secrets |
| API error shape | `lib/api-error.ts` (`{ error }`) | Extended with a structured `{ error, code, retryable, correlationId }` for swap |
| Request validation | Zod in each route (`app/api/*`) | Same pattern in `app/api/swap/*` |
| Wallet | viem EIP-6963 adapter `lib/wallet/context.tsx`, chain switch `lib/wallet/chain.ts` | Reused; swap adds a per-action network guard |
| Address utils | `lib/wallet/address.ts`, `blockchain/utils/address.ts` (viem `getAddress`/`isAddress`) | Reused |
| Cache | `lib/indexer/cache.ts` (in-memory TTL Map) | Quote/plan store uses the same interface, Redis-swappable |
| Design system | Tailwind + `components/ui/card.tsx`, dark theme tokens | Reused for all swap UI |
| Token data / indexer | `blockchain/services/tokens-service.ts`, `NestIndexer` → self-hosted `backend/` | Token selector + context panel pull Nest data |
| Tests | Vitest (`*.test.ts`), node env | Unit + mocked-provider integration tests |

The separate `backend/` service is an **indexer/analytics** server, not the
request-serving API. The user-facing request API in this repo is the Next.js
route layer, so the swap domain is consumed from `app/api/swap/*`. We therefore
place the cohesive swap domain in a top-level `swap/` module (mirroring
`blockchain/`) rather than in `backend/`, matching the repo's real conventions.

---

## 2. Module layout (files to add)

```
swap/                                # server-only swap domain (never imported by client)
├── config/swap-config.ts            # fail-fast server config + feature flags + fee policy
├── domain/
│   ├── chains.ts                    # SUPPORTED_CHAINS allowlist (1, 4663)
│   ├── native-token.ts              # canonical native repr + provider conversions
│   ├── token-ref.ts                 # TokenRef identity (chainId+address)
│   ├── route-kind.ts                # RouteKind / ExecutionKind enums
│   ├── swap-status.ts               # NestSwapStatus + allowed transitions
│   ├── fee-policy.ts                # FeeCollectionMode + server fee resolution
│   ├── errors.ts                    # SwapError + SwapErrorCode
│   └── types.ts                     # StoredSwapQuote, SwapRecord, provider I/O types
├── provider/
│   ├── swap-provider.ts             # SwapProvider abstraction (interface + I/O types)
│   ├── mock-swap-provider.ts        # local/test only; refuses to load in production
│   ├── provider-factory.ts          # selects Uniswap vs Mock, prod safeguard
│   └── uniswap/
│       ├── uniswap-client.ts        # HTTP client (timeout, retries, key redaction)
│       ├── uniswap-schemas.ts       # Zod schemas parsing raw `unknown` at the boundary
│       ├── uniswap-adapter.ts       # maps Uniswap types <-> Nest domain types
│       └── uniswap-errors.ts        # HTTP status -> SwapErrorCode mapping
├── stores/
│   ├── quote-store.ts               # QuoteStore interface + in-memory TTL impl
│   └── swap-repository.ts           # SwapRepository interface + in-memory impl
├── services/
│   ├── quote-service.ts
│   ├── approval-service.ts
│   ├── execution-service.ts
│   ├── chained-plan-service.ts
│   ├── transaction-status-service.ts
│   ├── reconciliation-service.ts
│   └── swap-analytics-service.ts
├── container.ts                     # composition root (getSwapServices())
└── index.ts

lib/swap/                            # client-safe shared code (importable by browser)
├── types.ts                         # public response types (NestSwapQuote, config, status)
├── actions.ts                       # SwapAction union
├── client.ts                        # typed fetch wrappers for /api/swap/*
├── format.ts                        # base-unit <-> human (bigint only, no float)
└── hooks/
    ├── useSwapConfig.ts
    ├── useSwapQuote.ts              # debounce + cancellation
    └── useSwapExecution.ts          # action runner state machine

app/api/swap/
├── config/route.ts                  # GET
├── quote/route.ts                   # POST
├── approval/route.ts                # POST
├── execute/route.ts                 # POST
├── plans/[planId]/advance/route.ts  # POST
├── [swapId]/status/route.ts         # GET
└── [swapId]/submission/route.ts     # POST

app/swap/page.tsx + SwapClient.tsx   # swap UI entry
components/swap/*                     # SwapCard, selectors, review, action modal, etc.
```

### Files to modify
- `.env.example` — add server-only swap vars (documented, no secrets).
- `components/layout/Header.tsx` (or nav) — add a **Swap** entry.
- `app/token/[tokenAddress]/TokenDetailClient.tsx` — add a **Buy / Swap** entry that
  preselects the viewed token as `tokenOut` (by chainId+address, never symbol).
- `README.md` — swap setup notes.

We do **not** touch unrelated indexer/maps/analytics code.

---

## 3. Data flow

```
Browser (lib/swap/client.ts + hooks)
  → app/api/swap/* (Zod validation, correlation id, rate limiting)
    → swap/services/* (policy: chain allowlist, fee, slippage, quote ownership/TTL)
      → swap/provider (SwapProvider): Uniswap adapter → uniswap-client → Uniswap Trading API
      → swap/stores: QuoteStore (short-lived) + SwapRepository (durable history)
      → blockchain/EvmProvider: RPC receipt verification (chain 1 & 4663)
  ← normalized NestSwapQuote / SwapAction / NestSwapStatus (sanitized)
Wallet signs/broadcasts; hashes reported back for verification.
```

Only the active step of a chained plan is executed; the API supplies the ordered
plan and we never fabricate bridge steps or hard-code a bridge provider.

---

## 4. Security boundaries

- Uniswap API key is server-only (`UNISWAP_API_KEY`), never a `NEXT_PUBLIC_*` var,
  never logged in full, never returned to the browser.
- Fee bps / recipient / treasury chosen **only** by the server. Client cannot set them.
- No Nest treasury private key exists in this app; only the public treasury address.
- Quotes are stored server-side, TTL-bound, ownership-bound, single-use on execute.
- The browser-supplied quote payload is never trusted; execution reloads the stored quote.
- Provider calldata (`to`/`data`/`value`/typed data/order/plan step) is never mutated.
- Chain IDs are validated against a server allowlist; only 1 and 4663 are permitted.
- `MockSwapProvider` refuses to load when `NODE_ENV=production`.

See `nest-swap-security.md` for the full list.

---

## 5. Same-chain execution flow (Robinhood, `CLASSIC`/`WRAP`/`UNWRAP`)

1. `POST /quote` → validate → server fee policy → `provider.getQuote` → store quote → return `quoteId` + sanitized `NestSwapQuote`.
2. `POST /approval` (or approval embedded in execute) → normalized `ApprovalRequirement` (NONE / TRANSACTION / TYPED_DATA).
3. `POST /execute` → reload stored quote (ownership, expiry, single-use, fee integrity) → `provider.buildExecution` → normalized `SEND_TRANSACTION` action.
4. Wallet signs & broadcasts → `POST /:swapId/submission` reports the hash.
5. `transaction-status-service` verifies the receipt via RPC (correct chain, sender, status).
6. `reconciliation-service` derives actual amounts/fee; status → `COMPLETED`.

### 5a. Approval strategy: Permit2 vs. proxy-approval (hybrid, auto-detected)

The default same-chain flow uses **Permit2** (ERC-20 approve to Permit2 + an
off-chain Permit2 signature). That signature is validated on-chain by Permit2 via
`ecrecover` for plain EOAs, but via **EIP-1271** for smart-contract accounts —
including EOAs upgraded through **EIP-7702** (code prefix `0xef0100…`). Many such
implementations reject the plain ECDSA signature produced by
`eth_signTypedData_v4`, so the Universal Router's `PERMIT2_PERMIT` command reverts
with `ExecutionFailed(0, 0x151d90fe)` and the swap fails.

To support both account types, the swapper is classified at quote time
(`isSmartAccount`, an `eth_getCode` check on the input chain, cached briefly):

- **EOA** → Permit2 flow (unchanged): approve-to-Permit2 (if needed) → permit
  signature → swap.
- **Smart account / EIP-7702** (same-chain only) → Uniswap's **proxy-approval
  flow** (`x-permit2-disabled: true` on `/check_approval`, `/quote`, `/swap`). No
  signature: a standard ERC-20 approval to the approval proxy, then the swap is
  routed through the proxy to the Universal Router. `permitData` is always null.
  UniswapX is unavailable in this flow (already disabled by feature flag).

The chosen strategy is persisted on the stored quote (`permit2Disabled`) so
approval and execution stay consistent. `execute` surfaces any required ERC-20
approval as the first `SEND_TRANSACTION` action **without consuming the quote**;
the client broadcasts it, waits for the receipt, then re-calls `execute` to build
the swap. The approval spender/allowance shown to the user is decoded from the
approve calldata (the tx `to` is the token, not the spender).

## 6. Cross-chain execution flow (`CHAINED`)

1. `POST /quote` returns `executionKind: CHAINED` (`permitData` always null).
2. `POST /execute` → `provider.createPlan` (`POST /plan`) → store `planId` + steps → return the active `SwapAction`.
3. Action runner executes the active step (SEND_TX or SIGN_MSG), reports proof to
   `POST /plans/:planId/advance` → `provider.advancePlan` (`PATCH /plan/:id`).
4. Poll `GET /:swapId/status` → `provider.getStatus` (`GET /plan/:id`) until the step
   confirms; move to the next step. Bridge steps can take minutes.
5. Completion is only declared when the **destination** step is `COMPLETE`, never after
   the source transaction alone.
6. Refreshing the page restores execution from server-stored plan state.

---

## 7. Database / cache requirements

- **Short-lived** quote + plan state → `QuoteStore` (in-memory TTL now; Redis in prod).
  TTL from `SWAP_QUOTE_TTL_SECONDS`; ownership binding; single-use flag.
- **Durable** swap history → `SwapRepository` (in-memory now; Postgres/existing DB in prod).
  Token amounts stored as base-unit **strings** (never JS floats).
- Both are behind interfaces so the storage engine is a one-line swap in `container.ts`.
- No migration is forced into `backend/`'s SQLite indexer DB; a `SwapRecord` table
  spec is documented for when a durable store is provisioned.

---

## 8. Testing strategy

- **Unit**: validation, chain allowlist, address/native normalization, base-unit
  conversion (bigint), fee policy + integrity, slippage clamps, quote expiry/ownership,
  route normalization, status transitions, provider error mapping, tx validation, plan step normalization.
- **Integration**: `MockSwapProvider` + a mocked `fetch` for the Uniswap adapter cover
  classic/no-route/wrap/uniswapX/chained quotes, fee application/unsupported, approval,
  permit, execution build, plan init/advance, timeout, rate-limit, malformed response,
  quote-expiry-between-review-and-execute, wallet mismatch, duplicate execute.
- **Frontend**: base-unit format helpers, quote debounce/cancellation logic.
- **E2E**: mocked provider for CI; opt-in live smoke script (`scripts/swap-smoke.ts`);
  manual tiny-value checklist in `nest-swap-testing.md`. No automatic live-value txns.

---

## 9. Known assumptions / unresolved live-API schema questions

Verified against the current Uniswap docs (Trading API v1, base
`https://trade-api.gateway.uniswap.org/v1`) on 2026-07-14:

- Confirmed: endpoints `/quote`, `/check_approval`, `/swap`, `/order`, `/swaps`,
  `/orders`, `/plan` (POST/PATCH/GET); `routing` enum incl. `CHAINED`; `TransactionRequest`
  shape; Permit2 `permitData` (`domain/types/values`); plan step `method`/`payloadType`/`status`.
- Fee field: docs show **`integratorFee: { bps, recipient }`** (a changelog also references
  `integratorFees`). We isolate this in the adapter and make the request field name
  configurable; fractional bps needs header `x-universal-router-version: 2.1.1`.
- Chained routes may not support an integrator fee → we fall back to `NO_FEE` and disclose it.
- The exact `aggregatedOutputs`/`fee` and chained per-step payload sub-fields are parsed
  defensively (`z.unknown()` passthrough) rather than assumed; the raw provider payload is
  preserved verbatim for execution and never reconstructed.
- Robinhood Chain (4663) is a supported Uniswap chain (UniswapX v3 live); the canonical
  Permit2 deployment is consumed from provider-returned/config values, not hard-coded inline.

All fields we cannot pin exactly are kept as opaque, preserved passthrough at the network
boundary, so a schema drift affects only `swap/provider/uniswap/*`.
