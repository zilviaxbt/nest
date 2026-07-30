# Nest Swap — Testing & Manual Checklist

## Automated tests

Run the swap suites:

```bash
npx vitest run swap/ lib/swap/
```

Current coverage (all deterministic, no network):

| File | Covers |
|---|---|
| `swap/domain/swap-domain.test.ts` | chain allowlist, native-token normalization, route-kind mapping, status state machine, server-side fee policy + fee integrity |
| `lib/swap/format.test.ts` | base-unit conversion (no floating point), validation, display formatting |
| `swap/provider/uniswap/uniswap-errors.test.ts` | upstream HTTP → normalized error-code mapping, no-route upgrade, message sanitization |
| `swap/services/quote-service.test.ts` | classic quote + integrator fee, cross-chain (chained) `NO_FEE`, unsupported chain, zero amount, identical tokens, slippage cap, provider no-route |

Integration tests use `MockSwapProvider` (never selected in production) and a
stubbed token resolver so no RPC or Uniswap call is made.

### Suggested additional coverage (follow-up)

- Execution service: quote ownership mismatch, expiry between review and
  execute, single-use enforcement, Permit2-first classic flow.
- Chained plan: initialization, advancement with server-derived step index,
  destination confirmation gating.
- Frontend: amount debounce + stale-quote cancellation, warning acknowledgement
  gating, wallet rejection, network switch, page-refresh recovery.

## Live smoke test (opt-in)

A live smoke test must never run automatically in CI and must never move real
value without explicit human action.

1. Set real credentials in `.env.local`: `UNISWAP_API_KEY`, `ETHEREUM_RPC_URL`,
   `ROBINHOOD_RPC_URL`, `NEST_TREASURY_ADDRESS`, `SWAP_PROVIDER=uniswap`.
2. Start the app: `npm run dev`.
3. Request a **quote only** (no signing) for a same-chain Robinhood pair and for
   ETH(1) → ETH(4663), and confirm a live route + fee disclosure render.

## Manual tiny-value production test checklist

Perform with a burner wallet holding a **tiny** amount. Never automate.

### A. Robinhood same-chain (ETH → ERC-20)

1. Connect wallet; ensure it is on Robinhood Chain (4663).
2. Select ETH → target ERC-20; enter a tiny amount.
3. Verify the quote shows: minimum received, price impact, network cost, and the
   **Nest interface fee for the connected wallet's tier** — 0.30% with no `$NEST`
   held, down to 0.10% at $5,000 (ladder in `NEST_FEE_TIERS`). A test wallet with
   no `$NEST`, or any wallet when `NEST_TOKEN_ADDRESS` is unset, should show
   0.30%.
4. Review + Swap. Approve/Permit2 if prompted (verify token + spender disclosed).
5. Sign the swap; confirm the transaction hash appears and receipt is confirmed.
6. Verify the received amount and that the balance updated.

### B. Ethereum → Robinhood ETH (cross-chain bridge)

1. Connect wallet on **Ethereum** (1). Do not force a switch to Robinhood first.
2. Select ETH(Ethereum) → ETH(Robinhood); enter a tiny amount.
3. Verify the cross-chain quote shows source gas, bridge cost, **Nest fee $0.00**
   (chained route), estimated time, and the route provider.
4. Confirm the source Ethereum transaction; watch: source pending → source
   confirmed → bridging → destination.
5. Refresh the page mid-flight and confirm progress is restored from the server.
6. Confirm the swap is marked complete only after destination delivery, then
   verify ETH received on Robinhood Chain and offer the network switch.

### C. Ethereum → Robinhood token (chained, when enabled)

Only when `SWAP_ETH_TO_RH_TOKEN_ENABLED=true` and the live API returns a valid
chained route.

1. Open a Robinhood token page → **Buy / Swap** (preselects the token as output).
2. Select ETH(Ethereum) as input; confirm the full rendered route.
3. Execute each ordered plan action; confirm final token delivery on Robinhood
   Chain with the destination transaction hash and actual amount.

## Rollout checklist

- [ ] `UNISWAP_API_KEY`, RPCs, and `NEST_TREASURY_ADDRESS` set (server-only).
- [ ] `SWAP_PROVIDER=uniswap` (mock refused in production).
- [ ] Feature flags set intentionally (`SWAP_UNISWAPX_ENABLED`,
      `SWAP_ETH_TO_RH_TOKEN_ENABLED` default off).
- [ ] Fee bps and treasury verified; fee displays correctly in a live quote.
- [ ] Rate limits reviewed; consider Redis-backed quote store for multi-instance.
- [ ] Manual tiny-value tests A and B pass on the target deployment.
