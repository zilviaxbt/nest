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

## Region restrictions (Stock Tokens)

Nest refuses to quote or build a swap with a Robinhood Stock Token on either
side when the requester's country is restricted **or unknown**, matching the
Uniswap interface. The Uniswap Trading API applies no such block for
integrators, so Nest enforces it on its own server. Swaps of every other token
are unchanged for every country. Prices, charts, token pages, search, the
picker, the screener and alerts stay visible to everyone; only swapping is
blocked.

**Owner ruling, 2026-10-07:** the block covers Stock Tokens only, including for
sanctioned jurisdictions. Swaps of every other token are not region-gated for
any country, matching Uniswap's interface, which blocks only tokenized stocks
for a US IP. The sanctioned jurisdictions stay in the Stock Token list as the
issuer's Prohibited Investors list requires.

**Identity** (`swap/domain/stock-tokens.ts`). A token is a Stock Token when its
(chainId, lower-case address) is in the committed registry
`swap/config/stock-tokens.json`, or in the add-only `SWAP_STOCK_TOKENS_EXTRA`
env list, or when keccak256 of its runtime code is the issuer's beacon-proxy
codehash. Symbol and name are never used: deployers control them, and dozens of
impostors carry the "• Robinhood Token" suffix. The registry is generated from
the issuer factory's `Deployed` log plus Robinhood's official asset API
(`scripts/stock-tokens/generate.mjs`), every entry is proven by its codehash,
and entries are only ever added. `uiMultiplier()` (ERC-8056) is not used:
other issuers can implement it, and it would put an RPC dependency on the
request path. The rule only ever blocks; a byte-identical copy of the issuer
proxy deployed by someone else is over-blocked, which is the safe direction.

**Country** (`lib/http/edge-country.ts`, `app/api/swap/_lib/region.ts`). The
country comes from exactly one header, `x-nest-edge-geo: v1|<CC>|<secret>`,
written by a Cloudflare Request Header Transform Rule whose "Set dynamic" action
overwrites any client copy. The secret binds the value to that rule, so a
request that bypasses Cloudflare carries no valid secret. `CF-IPCountry`,
`X-Forwarded-For`, `X-Real-IP` and every client-supplied field are ignored, and
the rate-limit IP setting plays no part. The secret is compared in constant time
over fixed-length digests and is never logged, echoed or forwarded. The country
counts as unknown, and is treated as restricted, when the header is missing,
malformed, carries the wrong secret, or the deployment has no secret; and when
the code is `XX`, `T1` (Tor), `EU` or anything else that is not an assigned
ISO 3166-1 code. The restricted list is the 22-code default in
`swap/config/region-config.ts` plus any codes in
`SWAP_STOCK_TOKEN_EXTRA_BLOCKED_COUNTRIES`, which a restart picks up. The env
can only add: every default code is a stated legal restriction, so removing one
is a reviewed code change, never an env edit.

**Enforcement sites.** One function, `assertRegionAllows`
(`swap/domain/region-policy.ts`), runs before the first provider call at every
place that can price a trade or hand out a signable action:

- `QuoteService.createQuote`, gate A: registry and extras only, before ANY I/O
  (no RPC, no backend call, no Uniswap call);
- `QuoteService.createQuote`, gate B: adds the codehash detector over bytecode
  the resolver already fetched, before the fee tier, the smart-account check
  and the provider;
- `ExecutionService.execute`: on THIS request's country, before
  `/check_approval`, the permit hand-out, the quote claim, the swap record and
  any `/swap` or `/plan` call, and again on every approval or permit re-call;
- `ApprovalService.getApproval`: before `/check_approval`.

The country context is a required, server-only parameter. It is never part of
the browser-shared request types, so a client can neither set it nor skip it.
Each side is classified on its own chain, so cross-chain swaps are checked at
the source AND the destination.

**Fail closed.** A deleted rule, a half-done secret rotation, an unset env
secret, or an RPC outage can only ever refuse Stock Token swaps; they never let
one through. Listed tokens are refused at gate A even with the RPC down. A
refusal is HTTP 451 with the structured error body plus the refused token, sent
`private, no-store`, and logged as `region.refused` without any IP. It is not
reported to Nest Ops as a failure. In production, a broken edge contract logs
`region.edge_geo_unverified {reason}` at most once per reason every 10 minutes.

**Out of scope, by design.** This is an interface-level control, the same
class as Uniswap Labs' own. It does not cover:

- VPNs and proxies (IP geolocation is the signal; Tor is refused);
- intermediate route hops through a Stock Token pool (only the input and
  output tokens are checked, as in Uniswap's interface);
- LP adds and removes, which are browser-built transactions that never touch
  the BFF;
- a requester whose country changes mid-plan: chained plans are authorized
  once, at execute. `/advance` and `/status` are not re-gated, because later
  steps exist only after the gated first one, and a 451 in the status poll
  would loop;
- trading on-chain directly or through other frontends;
- a Stock Token from a NEW issuer beacon, until the registry is regenerated.
  The daily drift check (`.github/workflows/stock-token-drift.yml`) flags API
  listings with unknown code, and `SWAP_STOCK_TOKENS_EXTRA` covers the same day.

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
