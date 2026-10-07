# Nest Swap — API Reference

All swap endpoints live under `app/api/swap/*` and are the only path through
which the browser reaches the Uniswap Trading API. The browser never receives
the Uniswap API key or raw upstream payloads.

Every response on failure uses the structured error body:

```jsonc
{
  "error": "Human-friendly message.",
  "code": "QUOTE_EXPIRED",          // stable machine code (SwapErrorCode)
  "retryable": false,
  "correlationId": "..",            // Nest correlation id for this request
  "requiresAcknowledgement": false, // present when the client must confirm a warning
  "token": { "chainId": 4663, "address": "0x..", "symbol": "NVDA" } // REGION_RESTRICTED only
}
```

Every error response is sent `Cache-Control: private, no-store`.

Correlation: every request generates a Nest correlation id (returned on errors,
attached to structured logs). The Uniswap request id, when present, is preserved
internally for debugging and never returned to the client.

### `REGION_RESTRICTED` (HTTP 451)

A swap with a Robinhood Stock Token on either side is refused when the
requester's country is restricted or cannot be verified (see
`docs/nest-swap-security.md` → Region restrictions). The body keeps the shape
above and adds `token`, the refused token (`address` lower-case, `symbol` a
sanitized ticker of at most 16 characters, or `null`). The input side is named
when both sides are Stock Tokens. A 451 is never retryable and also carries
`Link: </>; rel="blocked-by"` (RFC 7725). The country is never returned.

```http
HTTP/1.1 451 Unavailable For Legal Reasons
Cache-Control: private, no-store
Link: </>; rel="blocked-by"

{"error":"Tokenized Stock not available in your region","code":"REGION_RESTRICTED","retryable":false,"correlationId":"..","token":{"chainId":4663,"address":"0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec","symbol":"NVDA"}}
```

---

## `GET /api/swap/config`

Public, non-secret configuration + feature flags. Consumed by `useSwapConfig`.

```jsonc
{
  "enabled": true,
  "supportedChains": [
    { "chainId": 1, "name": "Ethereum" },
    { "chainId": 4663, "name": "Robinhood Chain" }
  ],
  // Base (Tier 1) fee — what a wallet pays with no $NEST holdings.
  "defaultFeeBps": 30,
  "defaultFeePercent": "0.30",
  // The full loyalty ladder, defined in code (NEST_FEE_TIERS).
  "feeTiers": [
    { "tier": 1, "name": "Tier 1", "minUsd": 0,    "bps": 30, "percent": "0.30",
      "airdropMultiplier": null, "stakingMultiplier": null },
    { "tier": 2, "name": "Tier 2", "minUsd": 100,  "bps": 25, "percent": "0.25",
      "airdropMultiplier": null, "stakingMultiplier": null },
    { "tier": 3, "name": "Tier 3", "minUsd": 500,  "bps": 20, "percent": "0.20",
      "airdropMultiplier": null, "stakingMultiplier": null },
    { "tier": 4, "name": "Tier 4", "minUsd": 1000, "bps": 15, "percent": "0.15",
      "airdropMultiplier": null, "stakingMultiplier": null },
    { "tier": 5, "name": "Tier 5", "minUsd": 5000, "bps": 10, "percent": "0.10",
      "airdropMultiplier": null, "stakingMultiplier": null }
  ],
  // false when NEST_TOKEN_ADDRESS is unset — holdings can't be valued, so every
  // wallet pays Tier 1.
  "feeTiersEnabled": true,
  "supportedTradeTypes": ["EXACT_INPUT"],
  "crossChainEnabled": true,
  "uniswapXEnabled": false,
  "defaultSlippageBps": 50,
  "maxSlippageBps": 500,
  "featureFlags": {
    "swapEnabled": true,
    "sameChainEnabled": true,
    "crossChainEnabled": true,
    "uniswapXEnabled": false,
    "ethereumToRobinhoodEthEnabled": true,
    "ethereumToRobinhoodTokenEnabled": false
  }
}
```

The Uniswap API key is never included.

---

## `GET /api/swap/token?chainId={id}&address={0x..}`

Resolves a `TokenRef` (identity = `chainId` + `address`). Native ETH resolves
without a network call; ERC-20 metadata is read from the chain RPC, and pasted
tokens are verified to have bytecode on the selected chain.

```jsonc
{
  "token": { "chainId": 4663, "address": "0x..", "symbol": "USDC", "name": "USD Coin", "decimals": 6, "isNative": false },
  // Per viewer: null = this viewer may swap the token. Set for a Robinhood Stock
  // Token when the viewer's country is restricted or unknown.
  "restriction": null // or { "code": "REGION_RESTRICTED" }
}
```

The response is per viewer, so it is sent `Cache-Control: private, no-store`.
It is always a 200 when the token resolves, never a 451, and never includes the
viewer's country. The swap ticket uses `restriction` to show the region state
before any quote. It is a display flag only: quote, approval and execute
enforce the rule again on the server.

Errors: `UNSUPPORTED_CHAIN`, `INVALID_TOKEN`, `PROVIDER_UNAVAILABLE` (no RPC).

---

## `POST /api/swap/quote`

Request (`NestQuoteRequest`):

```ts
{
  swapper: `0x${string}`;
  tokenInChainId: 1 | 4663;
  tokenOutChainId: 1 | 4663;
  tokenIn: `0x${string}`;   // 0x0..0 for native ETH
  tokenOut: `0x${string}`;
  amount: string;           // base-unit integer string
  tradeType: "EXACT_INPUT";
  slippageBps?: number;     // clamped to server max
}
```

Server behavior: validates wallet + chains + tokens + amount, rejects same
token on the same chain, enforces exact-input, clamps/rejects slippage, applies
the **server-side** fee policy, requests a provider quote, normalizes it,
persists the raw provider quote server-side (short TTL, ownership-bound), and
returns a sanitized `NestSwapQuote` including `quoteId`, `nestFeeDisplay`, route
summary, warnings, and estimated costs.

Rate limited per-IP and per-wallet.

Errors: `UNSUPPORTED_CHAIN`, `UNSUPPORTED_ROUTE`, `INVALID_TOKEN`,
`INVALID_AMOUNT`, `INVALID_SLIPPAGE`, `NO_ROUTE`, `PROVIDER_RATE_LIMITED`,
`PROVIDER_UNAVAILABLE`, `REGION_RESTRICTED` (451; checked before any RPC or
provider call for listed tokens, and again after token resolution).

---

## `POST /api/swap/approval`

Returns the normalized approval requirement for a stored quote:

```ts
type ApprovalRequirement =
  | { kind: "NONE" }
  | { kind: "TRANSACTION"; chainId: number; transaction: WalletTransactionRequest; token: TokenRef; spender: `0x${string}`; unlimited: boolean }
  | { kind: "TYPED_DATA"; chainId: number; typedData: TypedDataPayload };
```

The spender comes from the provider; Nest never guesses it and never routes an
approval to the treasury.

Errors: `QUOTE_NOT_FOUND`, `WALLET_MISMATCH`, `QUOTE_EXPIRED`,
`REGION_RESTRICTED` (451; judged on this request's country, before the
provider is called).

---

## `POST /api/swap/execute`

Request (`NestExecuteRequest`):

```ts
{ quoteId: string; walletAddress: `0x${string}`; permitSignature?: `0x${string}` }
```

Loads the server-stored quote and verifies ownership, expiry, single-use, fee
integrity, chains/tokens/amount/recipient. Returns the next normalized action
(`SwapExecutionResponse`):

```ts
{ swapId: string; status: NestSwapStatus; action: SwapAction; planId?: string }
```

- **Classic**: may first return `SIGN_TYPED_DATA` (Permit2), then, when re-called
  with `permitSignature`, a `SEND_TRANSACTION`. The quote is consumed only when a
  terminal on-chain action is produced.
- **UniswapX** (flagged): typed-data signing → order submission.
- **Chained**: initializes a plan and returns the first step's action.

Rate limited per-IP.

Errors include `REGION_RESTRICTED` (451): judged on THIS request's country, not
the quote's, before any provider call, the quote claim or the swap record, and
again on every re-call after an approval or permit. Plan advance and status are
not re-gated: a plan only begins through a checked execute.

---

## `POST /api/swap/plans/:planId/advance`

Request (`AdvancePlanRequest`):

```ts
{ quoteId: string; swapId: string; completedStepId?: string; transactionHash?: `0x${string}`; signature?: `0x${string}` }
```

The server determines the active step from live plan state (it does not trust a
client-supplied step index), verifies submitted transactions via RPC where
feasible, advances the Uniswap plan, and returns the next `SwapExecutionResponse`.

---

## `GET /api/swap/:swapId/status`

Normalized status (`SwapStatusResponse`):

```ts
{
  swapId: string;
  status: NestSwapStatus;
  action?: SwapAction;                    // next action, if any
  sourceTransactionHash?: string;
  destinationTransactionHash?: string;
  actualAmountOut?: string;
  failureCode?: string;
  failureMessage?: string;
}
```

Cross-chain swaps are never reported `COMPLETED` on source confirmation alone —
only when destination delivery is confirmed by the provider and/or chain.

---

## `POST /api/swap/:swapId/submission`

Reports a wallet-broadcast transaction hash for a classic swap
(`SubmissionReport`):

```ts
{ actionId: string; chainId: number; transactionHash: `0x${string}` }
```

The server validates format, correlates it with the expected action, verifies it
through RPC, records it against the swap, and returns the updated status.

---

## Status transitions

See `swap/domain/swap-status.ts` for the authoritative transition table.
Terminal states: `COMPLETED`, `FAILED`, `CANCELLED`, `QUOTE_EXPIRED`.
