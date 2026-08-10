# Robinhood Chain Nitro archive node

Self-hosted **archive** RPC for Nest/MoonScreener so you can drop paid archive providers (e.g. Dwellir) once synced.

Official Robinhood guide: <https://docs.robinhood.com/chain/run-a-full-node/>  
Pinned image (ArbOS 61, re-check before launch): `offchainlabs/nitro-node:v3.11.2-3599aca`

## Host requirements

| Resource | Minimum | Preferred |
|----------|---------|-----------|
| CPU | 8 cores | 16+ |
| RAM | 64 GB | 128 GB |
| Disk | Local **NVMe**, several TB | Same + headroom for archive growth |
| OS | Linux x86_64 | Docker Engine + Compose v2, chrony/ntp |

Archive needs substantially more disk than a pruned full node. Never put `NITRO_DATA_DIR` on HDD or network storage.

### L1 dependency (still required)

Nitro needs **both**:

1. Ethereum mainnet **execution** HTTP RPC (`ETH_L1_RPC`)
2. Ethereum **beacon** API that serves EIP-4844 blobs (`ETH_BEACON_URL`)

You do **not** need an L1 archive node. A cheap synced execution + beacon pair is enough. Unsynced or missing beacon is the #1 cause of L2 sync stalls.

## Layout

```
infra/robinhood-nitro/
  config/robinhood-chain-info.json   # from Robinhood CDN
  config/robinhood-genesis.json
  docker-compose.yml                 # archive Nitro (PathDB)
  docker-compose.init-snapshot.yml   # optional --init.url first start
  .env.example
  nest-cutover.env                   # values to merge into backend/.env
  scripts/check-host.mjs
  scripts/verify-l1.mjs
  scripts/verify-sync.mjs
```

Config sources (re-download if Robinhood updates them):

- <https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-chain-info.json>
- <https://cdn.robinhood.com/assets/generated_assets/hoodchain_docsite/chain-node-configs/robinhood-genesis.json>

## Bring-up (server day 0)

```bash
cd infra/robinhood-nitro
cp .env.example .env
# Edit .env: ETH_L1_RPC, ETH_BEACON_URL, NITRO_DATA_DIR (NVMe path)

node scripts/check-host.mjs
node scripts/verify-l1.mjs

mkdir -p "$NITRO_DATA_DIR"
# nitro user inside the image must write here:
chmod 777 "$NITRO_DATA_DIR"   # or chown to the image UID

docker compose up -d
docker compose logs -f nitro
```

Optional faster first sync (only if you have a snapshot URL):

```bash
NITRO_INIT_URL=https://... docker compose \
  -f docker-compose.yml -f docker-compose.init-snapshot.yml up -d
# After init succeeds, recreate without the overlay so --init.url is not re-applied.
```

Firewall: allow SSH (+ Nest ports if co-located). **Do not** expose `:8547` / `:8548` to the public internet. Default bind is `127.0.0.1`.

## Sync verification (before Nest cutover)

```bash
# While catching up:
node scripts/verify-sync.mjs --allow-syncing

# Ready for cutover (must exit 0):
node scripts/verify-sync.mjs
```

Checks: `eth_chainId=4663`, `eth_syncing=false`, local tip within 50 blocks of `https://rpc.mainnet.chain.robinhood.com`, `eth_getLogs` works.

## Nest cutover

Full runbook with the post-cutover data tasks: `docs/production-deploy.md`
→ "Archive-node cutover" (repo root). Condensed:

1. Pass `verify-sync.mjs` (no `--allow-syncing`).
2. Deploy the backend by **fresh clone + `npm ci && npm run build`** — never
   copy a working directory. `dist/` is gitignored, pm2/systemd execute
   `dist/index.js` directly, and the process refuses to boot a build older than
   its `src/` (`DIST_FRESHNESS_CHECK=off` overrides in an emergency).
3. Merge [`nest-cutover.env`](./nest-cutover.env) into `backend/.env`:
   - `RPC_URL=http://127.0.0.1:8547`, `RPC_MONTHLY_CAP=0`
   - `RPC_MAX_RPS=0` — pacing OFF (supported since 2026-07-31; earlier builds
     clamp 0 to 1 rps). `RPC_MAX_CONCURRENCY` becomes the only governor —
     start ~64–128 and tune against the node.
   - `LOG_CHUNK_SIZE=20000`, `EXPLORER_MAX_LAG_BLOCKS=0` (catch up by
     throughput, never by gap-punching)
   - `EXPLORER_LIVE_RECEIPTS=true` — real receipts instead of synthesized
     NULL-status rows; raise the receipt-backfill knobs per the env comments
   - keep the old Dwellir URL commented as a 1–2 week fallback
4. Web app on the same host: set **both** `RPC_URL` and `ROBINHOOD_RPC_URL` to
   `http://127.0.0.1:8547` (the app reads each in different code paths). Keep
   `NEXT_PUBLIC_RPC_URL` on the **public** Robinhood RPC (browsers cannot
   reach your loopback).
5. Restart Nest roles; confirm indexer lag ~0–2, `ingest_gaps` drains to empty,
   and no 429 storms on the ops dashboard.
6. After a stable week, cancel/downgrade the paid archive plan.

## What Nest does not need on day one

- Classic (pre-Nitro) node — Robinhood has no Classic history
- Validator / BoLD
- `EXPLORER_INTERNAL_TRACES_ENABLED` (leave false until you want `debug` traces)

## Troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| Sync stuck | Bad/missing `ETH_BEACON_URL`, or L1 not synced |
| Very slow sync | Network disk / HDD — move to local NVMe |
| Permission errors on data dir | Fix ownership/mode on `NITRO_DATA_DIR` |
| Nest 429s after cutover | You still pointed at a provider — check `RPC_URL` |
| Disk filling | Archive growth — alert at 80%, expand NVMe |

Monitor L1 provider quota during initial sync; it is request-heavy.

## Cutover night runbook (WireGuard topology, 2026-08-10)

`<WG>` = the node's WireGuard tunnel IP. The complete Nest-side change set is
**three URLs** (backend RPC_URL, web RPC_URL, web ROBINHOOD_RPC_URL) plus the
tuning knobs in `nest-cutover.env`. Everything else — `NEXT_PUBLIC_RPC_URL`
(user wallets!), `ETHEREUM_RPC_URL` (Alchemy), all Blockscout/GeckoTerminal/
DexScreener URLs — is untouched.

### Phase 0 — gates (Nest host)
- [ ] token_balances seed finished (`explorer:token_balances_backfilled_numeric_v2` in meta; no "Seeding token_balances" in the current boot log)
- [ ] Explorer watermark advancing (don't cut over on top of a stalled explorer)
- [ ] `wg show` — latest-handshake < 2 min; `ping <WG>` works
- [ ] Nest-side WG peer has `PersistentKeepalive = 25` (a blackholed peer sends no RST; requests would hang minutes, silently)

### Phase 1 — node host
- [ ] `infra/robinhood-nitro/.env`: `NITRO_HTTP_BIND=<WG>` (default is loopback — without this everything is connection-refused), then `docker compose up -d`
- [ ] Firewall/AllowedIPs: 8547 reachable from the Nest host's tunnel IP only
- [ ] Boot order decided: docker after wg-quick (`systemctl edit docker` → `After=wg-quick@wg0.service`), or bind 0.0.0.0 + strict firewall

### Phase 2 — preflight (Nest host; ALL must pass)
```bash
npm run nitro:verify-sync    -- --rpc http://<WG>:8547
npm run nitro:verify-archive -- --rpc http://<WG>:8547
```
verify-archive gates: archive state at block 1 and ~30 days back,
eth_getBlockReceipts, 20k-block getLogs, hash match vs public at head-100,
tunnel p95 < 150ms. (The PUBLIC endpoint fails the archive gates — that's the
point of the node.)

### Phase 3 — flip
```bash
npm run nitro:cutover -- --rpc http://<WG>:8547            # dry-run, review
npm run nitro:cutover -- --rpc http://<WG>:8547 --write    # backs up backend/.env, writes
```
Then:
- [ ] Web `.env.local` (only if web host is on WG): `RPC_URL` + `ROBINHOOD_RPC_URL` → `http://<WG>:8547`. **Never `NEXT_PUBLIC_RPC_URL`.**
- [ ] Restart the three roles + web app
- [ ] **Ops dashboard (:9090): flip receipt-backfill toggle ON** — the persisted toggle overrides env; without this the ~60M-receipt drain never starts

### Phase 4 — verify (first 30 min)
- [ ] Dashboard rpcHost = `<WG>:8547`; budget bar reads uncapped
- [ ] Both watermarks advancing; explorer lag trending down
- [ ] Fresh tx page shows gas/status immediately (live receipts working)
- [ ] receiptsMissing decreasing (starts once explorer ≤5000 behind head)
- [ ] Zero 429s in logs (any 429 = something still on Dwellir)

### Rollback (<5 min)
`cp backend/.env.bak-<ts> backend/.env` (the cutover script wrote it), restore
the two web URLs, dashboard receipt toggle OFF, restart roles + web. Keep the
Dwellir key alive 1–2 weeks before revoking.

### First-24h watch
- **Silent-WG-drop signature: RPC calls/min ≈ 0 with ZERO errors + frozen watermarks.** Check `wg show` handshake age; bounce tunnel; restart roles if calls don't resume in 2 min. (App-side request timeout is a known gap — HttpChainClient can hang ~minutes per call on a blackholed peer.)
- Node CPU >85% or IO-saturated → drop RPC_MAX_CONCURRENCY 128→96; comfortable → step 128→200→400, one change at a time
- Receipt drain ≈ non-HOT UPDATE storm: watch Postgres WAL/checkpoints + disk (est. 30–125 GB WAL over the drain)
- Disk on the DB host: alert < 350 GB free, stop the drain < 250 GB. Baseline burn ~71 GB/day post-node — the 8TB move is the real fix
