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
