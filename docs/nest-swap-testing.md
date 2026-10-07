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
| `swap/services/quote-service.region.test.ts` | Stock Token region gates A and B: US buy/sell refused with no RPC and no Uniswap HTTP call (spy `fetchImpl` on the real Uniswap client), DE allowed, memecoin and NVDA impostor allowed, checksummed and lower-case, cross-chain destination, codehash-only token, unknown country |
| `swap/services/execution-service.test.ts`, `approval-service.test.ts` | region gate before any provider call, claim or record; stored verdicts honoured without RPC |
| `swap/domain/stock-tokens.test.ts`, `region-policy.test.ts` | registry integrity (204+ tokens), identity rule, the issuer codehash pin, refusal shape and symbol sanitizing |
| `lib/http/edge-country.test.ts`, `swap/config/region-config.test.ts` | edge header parser (forged, missing, malformed, unknown codes, rotation) and region env validation, including a config flip changing behaviour |
| `app/api/swap/{quote,execute,token}/route.test.ts`, `app/api/swap/_lib/*.test.ts` | the 451 contract end to end, spoofed headers ignored, the token route's per-viewer flag, the refusal log line |
| `swap/config/client-graph.test.ts` | the region code never enters the browser bundle |
| `lib/swap/widget-logic.test.ts`, `lib/swap/client.test.ts` | the ticket's region state and copy, and the client's 451 handling |

Integration tests use `MockSwapProvider` (never selected in production) and a
stubbed token resolver so no RPC or Uniswap call is made.

## Stock Token region block

### Local development

There is no Cloudflare edge on localhost, so without help every Stock Token
reads as "unknown country" and is refused. Set one line in `.env.local`:

- `SWAP_DEV_COUNTRY=DE` to trade Stock Tokens as an allowed country;
- `SWAP_DEV_COUNTRY=US` to see the region state: the ticket shows the token and
  disables the button as "Tokenized Stock not available in your region", the
  same wording for every Stock Token. No `/api/swap/quote` request is sent while
  it shows.

`SWAP_DEV_COUNTRY` is refused under `NODE_ENV=production`, which includes the
staging droplet.

### Staging and production check (from a US connection)

After the Cloudflare rule and the droplet env are in place
(`deploy/droplet/README.md` → Swap region block), use a browser session or an
Access service token (`CF-Access-Client-Id: [INSERT_ID]`,
`CF-Access-Client-Secret: [INSERT_SECRET]`):

1. Widget: open `/swap`, pick NVDA as the output. Before a wallet is connected
   the button reads "Tokenized Stock not available in your region" (disabled).
   Flip the pair: same state. Pick TSLA instead: same wording. An NVDA pair
   page's ticket shows it too. The Network tab shows no `/api/swap/quote`
   requests.
2. Token route:
   `curl -s -D- '<host>/api/swap/token?chainId=4663&address=0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec'`
   returns 200, `cache-control: private, no-store` and
   `"restriction":{"code":"REGION_RESTRICTED"}`.
3. Quote, buy:
   `curl -s -D- -X POST '<host>/api/swap/quote' -H 'content-type: application/json' -d '{"swapper":"0x0000000000000000000000000000000000000001","tokenInChainId":4663,"tokenOutChainId":4663,"tokenIn":"0x5fc5360d0400a0fd4f2af552add042d716f1d168","tokenOut":"0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec","amount":"1000000","tradeType":"EXACT_INPUT"}'`
   returns **451** with `"code":"REGION_RESTRICTED"` and the NVDA `token`
   (1 USDG = `1000000`; USDG has 6 decimals).
4. Sell: swap `tokenIn` and `tokenOut`; **451**.
5. Forged headers: repeat step 3 with
   `-H 'x-nest-edge-geo: v1|DE|guess' -H 'cf-ipcountry: DE' -H 'x-forwarded-for: 85.214.132.117' -H 'x-real-ip: 85.214.132.117'`;
   still **451**.
6. Non-stock control: ETH → the HOOD memecoin
   `0x32ac8c1d7672667d5ebdea22935f7b06fc8d496f` must not return 451 (staging
   without `UNISWAP_API_KEY` answers 503 `PROVIDER_UNAVAILABLE`; production
   returns a real quote).
7. Logs: one `region.config` line with `edgeGeoConfigured: true`;
   `region.refused` lines with `"country":"US","countryReason":"edge"` and no
   IP; zero `region.edge_geo_unverified` lines.

### The registry and its drift check

`swap/config/stock-tokens.json` is generated, never hand-edited (except to add a
new issuer codehash after verifying it on https://docs.robinhood.com/chain/contracts):

```bash
node scripts/stock-tokens/generate.mjs           # incremental: new factory logs + the official API, then write
node scripts/stock-tokens/generate.mjs --full    # rescan from block 0 and re-verify every token's code
node scripts/stock-tokens/generate.mjs --check   # no write; exit 1 on drift or a FAIL, 2 on network failure
```

It reads the public Robinhood Chain RPC sequentially, with pauses and
getLogs ranges of at most 5,000,000 blocks, and the official asset API. Review
the one-line-per-token diff and open a PR to `staging`. The
`Stock token list drift` workflow runs `--check` daily and on every merge to
`staging`. It is kept out of `ci.yml`, whose suites never touch the network.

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
- [ ] Cloudflare rule `nest-edge-geo` live and `SWAP_EDGE_GEO_SECRET` set; the
      Stock Token region checks above pass from a US connection.
