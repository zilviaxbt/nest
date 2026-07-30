# Nest Swap — Security Model

Nest Swap moves user funds through the Uniswap Trading API while remaining
**completely non-custodial**. This document records the security boundaries and
the invariants the implementation enforces.

## Trust boundary

```
Browser  ──►  Nest API (app/api/swap/*)  ──►  Uniswap Trading API
  │                    │
  │                    ├── server-only secrets (UNISWAP_API_KEY, treasury address)
  │                    ├── server-side policy (fee, slippage cap, chain allowlist)
  │                    └── server-stored quotes (TTL, ownership, single-use)
  ▼
User wallet (signs everything; keys never leave the wallet)
```

- The browser **never** calls Uniswap directly and never sees the API key.
- The user's wallet signs and broadcasts every transaction/signature. Nest never
  signs for users and never requests seed phrases or private keys.

## Secrets & configuration

- `UNISWAP_API_KEY` is server-only. It is never prefixed `NEXT_PUBLIC_`, never
  returned by `/api/swap/config`, and never logged in full (see
  `swap/observability/logger.ts` redaction).
- `NEST_TREASURY_ADDRESS` is the **public** fee-recipient address. No treasury
  private key exists anywhere in this application.
- `swap/config/swap-config.ts` validates all variables at load and **fails fast**
  (invalid address, negative fee, or fee above the hard cap of 100 bps aborts
  boot) rather than silently defaulting for a money-moving feature.

## Fee policy (server-controlled)

- The client cannot set the fee bps, amount, recipient, treasury, or collection
  mode. It only *displays* fee details returned by the server.
- The fee uses Uniswap's supported integrator-fee mechanism for classic/UniswapX
  routes. When a route does not support it (e.g. chained/bridge), the server uses
  `NO_FEE` and discloses `$0.00`. Fee support is never fabricated.
- The fee is stored in the quote and re-verified at execution
  (`assertFeeIntegrity`); a changed policy invalidates the stored quote.
- No custom Nest fee-transfer contract is deployed and Nest never takes custody.

## Quote integrity

- The raw provider quote is stored **server-side** with a short TTL, bound to the
  owner wallet, and single-use for terminal actions. The browser-returned quote
  payload is never trusted for execution.
- At execute time the server re-checks ownership, expiry, single-use, fee
  integrity, and that chains/tokens/amount/recipient still match.
- Output recipient is required to equal the connected wallet in v1. The domain
  model supports custom recipients later, but they remain disabled until
  phishing/misuse protections are designed.

## Chain & route allowlist

- Only chain IDs `1` (Ethereum) and `4663` (Robinhood Chain) are accepted; the
  client cannot execute arbitrary chain IDs (`swap/domain/chains.ts`).
- The provider base URL is fixed by server config; arbitrary provider URLs are
  not accepted from the client.

## Transaction handling

- Provider-generated `to`, `data`, `value`, typed data, order payloads, and plan
  steps are passed through **verbatim** and never mutated.
- Before a wallet action the server validates chain id, non-empty `to`, valid hex
  `data`, non-negative integer `value`, and that the action belongs to the active
  quote/plan (`swap/domain/tx-validation.ts`).
- Broadcast transactions are verified via chain RPC (chain 1 → Ethereum RPC,
  chain 4663 → Robinhood RPC), including sender and success. Blockscout is not a
  source of truth; explorer links are a convenience only.

## Approvals / Permit2

- The spender always comes from the provider; Nest never guesses it and never
  routes an approval to the treasury.
- Approval chain is verified and the token + spender are disclosed to the user.
  Unlimited approvals, when returned, are clearly disclosed as a warning.
- An approval generated for one route is never reused for another.

## Cross-chain completion

- A cross-chain swap is **never** marked `COMPLETED` after only source-chain
  confirmation. Completion requires destination delivery confirmed by the
  provider and/or destination chain (`reconciliation-service.ts`).

## Abuse prevention

- Per-IP and per-wallet quote rate limiting; execution endpoint rate limiting;
  request body size limits; upstream timeouts; bounded retries for idempotent
  reads only (never for order/transaction submission).
- Errors return a stable code + user-safe message + retryable flag + correlation
  id. Stack traces and unredacted upstream payloads are never returned in
  production.

## Production safeguards

- `MockSwapProvider` throws if constructed under `NODE_ENV=production`, and
  `swap-config.ts` rejects `SWAP_PROVIDER=mock` in production. There is no mock
  execution fallback and no fabricated quote/route/success in production.
